// 一键实测上下文控制器：真实起停 llama-server 二分探出「用了绝不超」的最大上下文。
// 仿 import-manager.js 的 job / snapshot / cancel 结构：start 立即返回初始快照并后台二分，
// snapshot 供面板每 2 秒轮询进度，cancel 中止当前档并停止已起服务。
// 二分算法来自 context-probe.js；真实起停判定作为 probe 回调，可用假 supervisor 单测编排流程。
import { candidateTiers, searchMaxFittingContext } from './context-probe.js'

const TERMINAL = new Set(['done', 'error', 'canceled'])

/**
 * @param {object} options
 * @param {() => object} options.getConfig 读配置（定位模型）
 * @param {(id:string)=>object|undefined} options.findModel 按 id 找模型
 * @param {object} options.supervisor createSupervisor 实例（start/stop）
 * @param {(supervisor, exceptId)=>Promise<void>} options.stopOtherModels 起前停掉别的模型
 * @param {(id:string)=>void} options.stopModel 停止目标模型（= supervisor.stop 包装）
 * @param {(model:{id:string,contextWindow:number})=>Promise<any>} options.saveContext 测成回填上下文
 * @param {(line:string)=>void} options.log
 * @param {(model:object,ctx:number)=>Promise<boolean>} [options.probe] 注入起停判定（缺省用 supervisor）
 */
export function createProbeManager(options = {}) {
  const getConfig = typeof options.getConfig === 'function' ? options.getConfig : () => ({ models: [] })
  const findModel = typeof options.findModel === 'function' ? options.findModel : (id) => (getConfig().models || []).find((m) => m.id === id)
  const supervisor = options.supervisor
  const stopOtherModels = typeof options.stopOtherModels === 'function' ? options.stopOtherModels : async () => {}
  const stopModel = typeof options.stopModel === 'function' ? options.stopModel : async (id) => { if (supervisor) await supervisor.stop(id) }
  const saveContext = typeof options.saveContext === 'function' ? options.saveContext : async () => {}
  const log = typeof options.log === 'function' ? options.log : () => {}
  const now = typeof options.now === 'function' ? options.now : () => new Date()

  let job = null
  let canceled = false
  let runSeq = 0

  const isActive = () => job !== null && !TERMINAL.has(job.state)
  const snapshot = () => (job === null ? null : { ...job })

  // 默认 probe：以候选 ctx 真起 llama-server，就绪即「可行」，起不来/fit 失败/超时即「不可行」，随后停止。
  // supervisor.start 内部会按该 ctx 写一条 calibration 记录（key 含 ctx），采纳该档后正好命中，口径闭环。
  async function defaultProbe(model, ctx) {
    const probeModel = { ...model, contextWindow: ctx }
    await stopOtherModels(supervisor, probeModel.id)
    try {
      await supervisor.start(probeModel)
      return true
    } catch {
      return false
    } finally {
      try { await stopModel(probeModel.id) } catch { /* ignore */ }
    }
  }
  const probe = typeof options.probe === 'function' ? options.probe : defaultProbe

  function start(payload = {}) {
    if (isActive()) throw new Error('已有实测任务进行中，请等待完成或先取消')
    const id = String(payload?.id ?? '').trim()
    if (id.length === 0) throw new Error('缺少模型 id')
    const model = findModel(id)
    if (!model) throw new Error(`没有这个模型：${id}`)

    const native = Number.isFinite(Number(payload?.nativeContext)) && Number(payload.nativeContext) > 0
      ? Number(payload.nativeContext)
      : (Number.isFinite(Number(model.nativeContextLength)) && Number(model.nativeContextLength) > 0 ? Number(model.nativeContextLength) : null)
    const tiers = candidateTiers(native)

    const seq = ++runSeq
    canceled = false
    job = {
      id: seq,
      seq,
      state: 'probing',
      modelId: id,
      tiers,
      currentContext: null,
      bestContext: null,
      tested: 0,
      total: tiers.length,
      steps: 0,
      error: null,
      startedAt: now().toISOString(),
      finishedAt: null,
    }
    log(`context probe start: ${id} tiers=${tiers.length}`)

    async function run() {
      try {
        // 逐档 probe 会 supervisor.start；若目标已在运行会因端口占用/已运行而失败，先停一次保证干净起点。
        try { await stopModel(id) } catch { /* ignore */ }
        const result = await searchMaxFittingContext(tiers, (ctx) => {
          if (canceled) throw new Error('PROBE_CANCELED')
          if (job && job.id === seq) job = { ...job, currentContext: ctx }
          return probe(model, ctx).then((fits) => {
            if (job && job.id === seq) {
              // 新算法为"锚点+激进上探+收敛"，探测非升序；bestContext 须取历史最大可行档，不能停在首个成功档。
              const nextBest = fits ? Math.max(job.bestContext || 0, ctx) : (job.bestContext || null)
              job = { ...job, tested: (job.tested || 0) + 1, bestContext: nextBest === 0 ? null : nextBest }
            }
            return fits
          })
        }, {
          isCancelled: () => canceled,
          // 以模型当前上下文为保守估算种子：锚点取严格低于它的最高档（估算能装时的"低一档"）。
          seedContext: Number.isFinite(Number(model.contextWindow)) && Number(model.contextWindow) > 0 ? Number(model.contextWindow) : null,
          onStep: (info) => { if (job && job.id === seq) log(`context probe step ${info.tested}/${info.total}: ctx=${info.context} fits=${info.fits}`) },
        })
        if (!job || job.id !== seq) return
        if (result.error === 'PROBE_CANCELED' || result.canceled) {
          setEnd('canceled', result.context, null)
          return
        }
        if (result.context === null) {
          setEnd('done', null, { message: '当前空闲显存连最低档都装不下，请先停止其它占用显存的模型后重试' })
          return
        }
        // 采纳：回填该模型上下文并落配置，面板推荐值随即与之一致。
        try { await saveContext({ id, contextWindow: result.context }) } catch (err) { log(`context probe save failed: ${err?.message ?? err}`) }
        setEnd('done', result.context, null)
        log(`context probe done: ${id} recommended=${result.context} steps=${result.steps}`)
      } catch (error) {
        if (!job || job.id !== seq) return
        const code = error && typeof error.code === 'string' ? error.code : null
        setEnd(canceled || code === 'PROBE_CANCELED' ? 'canceled' : 'error', job.bestContext ?? null, { code, message: String(error?.message ?? error) })
        log(`context probe ${canceled ? 'canceled' : 'failed'}: ${error?.message ?? error}`)
      }
    }
    void run()
    return snapshot()
  }

  function setEnd(state, bestContext, error) {
    if (!job) return
    job = { ...job, state, bestContext, currentContext: null, error, finishedAt: now().toISOString() }
    // 收尾兜底停掉可能残留的探测进程。
    if (job.modelId) { try { void stopModel(job.modelId) } catch { /* ignore */ } }
  }

  function cancel() {
    if (!isActive()) return false
    canceled = true
    return true
  }

  function dispose() { canceled = true }

  return { start, cancel, dispose, snapshot, isActive }
}
