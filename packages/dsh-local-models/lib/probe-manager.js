// 一键实测上下文控制器：真实起停 llama-server 二分探出「用了绝不超」的最大上下文。
// 仿 import-manager.js 的 job / snapshot / cancel 结构：start 立即返回初始快照并后台二分，
// snapshot 供面板每 2 秒轮询进度，cancel 中止当前档并停止已起服务。
// 二分算法来自 context-probe.js；真实起停判定作为 probe 回调，可用假 supervisor 单测编排流程。
import { candidateTiers, searchMaxFittingContext } from './context-probe.js'
import { buildProbeResult, probeResultsKey } from './probe-results.js'
import { calibrationKey } from './vram-budget.js'

// 从 calibration 记录合成该档实测总显存：优先 totalMiB（gpu-process 口径），
// 否则用日志分项 weights+kv+compute 合成。取不到返回 null（该点不进曲线）。
function measuredTotalFromCal(cal) {
  if (!cal || typeof cal !== 'object') return null
  const total = Number(cal.totalMiB)
  if (Number.isFinite(total) && total > 0) return Math.round(total)
  const parts = [cal.weightsMiB, cal.kvMiB, cal.computeMiB].map(Number).filter((v) => Number.isFinite(v) && v > 0)
  if (parts.length === 0) return null
  return Math.round(parts.reduce((a, b) => a + b, 0))
}

const TERMINAL = new Set(['done', 'error', 'canceled'])

/**
 * @param {object} options
 * @param {() => object} options.getConfig 读配置（定位模型）
 * @param {(id:string)=>object|undefined} options.findModel 按 id 找模型
 * @param {object} options.supervisor createSupervisor 实例（start/stop）
 * @param {(supervisor, exceptId)=>Promise<void>} options.stopOtherModels 起前停掉别的模型
 * @param {(id:string)=>void} options.stopModel 停止目标模型（= supervisor.stop 包装）
 * @param {(model:{id:string,contextWindow:number})=>Promise<any>} options.saveContext 测成回填上下文
 * @param {() => object} [options.readCalibration] 读 calibration.json（合成每档实测显存点）
 * @param {(record:object)=>Promise<any>} [options.saveProbeResult] 落盘实测曲线成果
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
  const readCalibration = typeof options.readCalibration === 'function' ? options.readCalibration : () => ({})
  const saveProbeResult = typeof options.saveProbeResult === 'function' ? options.saveProbeResult : async () => {}
  const log = typeof options.log === 'function' ? options.log : () => {}
  const now = typeof options.now === 'function' ? options.now : () => new Date()

  let job = null
  let canceled = false
  let runSeq = 0

  const isActive = () => job !== null && !TERMINAL.has(job.state)
  const snapshot = () => (job === null ? null : { ...job })

  // 默认 probe：以候选 ctx 真起 llama-server。判据不只是「进程起来」——真溢出到 CPU 会让 token 慢到不可用。
  // 但不能用 fitFailed：强制 -ngl 99 时 llama.cpp 每次启动都打印
  // 「failed to fit params to free device memory … abort」（含义是「用户已指定 ngl，跳过自动回退」），
  // 是噪声、恒为 true，用它会把所有档误判为装不下。真正代表层被挪到 CPU 的证据只有
  // offloadedLayers < totalLayers（部分 offload）。起服后读该档 calibration，出现部分 offload 即判不可行。
  async function defaultProbe(model, ctx) {
    const probeModel = { ...model, contextWindow: ctx }
    await stopOtherModels(supervisor, probeModel.id)
    try {
      await supervisor.start(probeModel)
      let spilled = false
      try {
        const cal = readCalibration()[calibrationKey(probeModel)]
        if (cal && typeof cal === 'object') {
          const off = Number(cal.offloadedLayers)
          const tot = Number(cal.totalLayers)
          if (Number.isFinite(off) && Number.isFinite(tot) && tot > 0 && off < tot) spilled = true
        }
      } catch { /* 读不到 offload 证据时保守认为可行，不因此判失败 */ }
      return !spilled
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

    const probePoints = []
    const failedContexts = []

    // 固化实测曲线：把逐档 (ctx→实测 MiB) 点拟合落盘。取消/异常时只要已采到点也固化，
    // 让下次换显存/换上下文能直接复用，不必从头重测。定义在 run 外，正常与异常路径都能调用。
    const persistCurve = async (maxFeasible) => {
      if (probePoints.length === 0) return null
      try {
        const minInfeasible = failedContexts.length > 0 ? Math.min(...failedContexts) : null
        const record = buildProbeResult({
          modelId: id,
          signature: probeResultsKey(model),
          points: probePoints,
          nativeContext: native,
          maxFeasibleContext: maxFeasible,
          minInfeasibleContext: minInfeasible,
          now,
        })
        if (record) { await saveProbeResult(record); if (job && job.id === seq) job = { ...job, curve: record.curve }; return record }
      } catch (err) { log(`context probe curve save failed: ${err?.message ?? err}`) }
      return null
    }

    async function run() {
      try {
        // 逐档 probe 会 supervisor.start；若目标已在运行会因端口占用/已运行而失败，先停一次保证干净起点。
        try { await stopModel(id) } catch { /* ignore */ }
        const result = await searchMaxFittingContext(tiers, (ctx) => {
          if (canceled) throw new Error('PROBE_CANCELED')
          if (job && job.id === seq) job = { ...job, currentContext: ctx }
          return probe(model, ctx).then((fits) => {
            // 采集该档实测显存点：supervisor.start 已按 contextWindow=ctx 写 calibration 记录，
            // 读回合成 totalMiB。失败档记入 failedContexts 供曲线标注"到 X 就超"。
            if (fits) {
              try {
                const cal = readCalibration()[calibrationKey({ ...model, contextWindow: ctx })]
                const mi = measuredTotalFromCal(cal)
                if (mi !== null) probePoints.push({ context: ctx, totalMiB: mi })
              } catch { /* 采集是尽力而为，不影响主流程 */ }
            } else {
              failedContexts.push(ctx)
            }
            if (job && job.id === seq) {
              // 新算法为"锚点+激进上探+收敛"，探测非升序；bestContext 须取历史最大可行档，不能停在首个成功档。
              const nextBest = fits ? Math.max(job.bestContext || 0, ctx) : (job.bestContext || null)
              job = { ...job, tested: (job.tested || 0) + 1, bestContext: nextBest === 0 ? null : nextBest, points: probePoints.length }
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
          await persistCurve(result.context)
          setEnd('canceled', result.context, null)
          return
        }
        if (result.context === null) {
          setEnd('done', null, { message: '当前空闲显存连最低档都装不下，请先停止其它占用显存的模型后重试' })
          return
        }
        // 采纳：回填该模型上下文并落配置，面板推荐值随即与之一致。
        try { await saveContext({ id, contextWindow: result.context }) } catch (err) { log(`context probe save failed: ${err?.message ?? err}`) }
        await persistCurve(result.context)
        setEnd('done', result.context, null)
        log(`context probe done: ${id} recommended=${result.context} steps=${result.steps}`)
      } catch (error) {
        if (!job || job.id !== seq) return
        const code = error && typeof error.code === 'string' ? error.code : null
        await persistCurve(job.bestContext ?? null)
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
