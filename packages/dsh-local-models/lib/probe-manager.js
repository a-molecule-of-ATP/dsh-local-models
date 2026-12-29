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

// 可用吞吐下限（token/s）。低于此值即便进程能起、显存没封顶，实际也慢到不可用（用户实测 24K 仅 5 token/s）。
// 默认 30；面板提供可填输入框，用户可自行调整，每次实测经 start(payload.minTokensPerSec) 覆盖。
const DEFAULT_MIN_TOKENS_PER_SEC = 30

// 某档测速没过线时，若起服瞬间空闲显存明显低于该档实测需求，说明大概率是被别的程序抢了显存
// 触发 WDDM 溢出塌速，而非该档本身不可行。据此提示用户关占用程序后重测，避免把"环境抖动"误当"档位不行"。
const ENV_LOW_FREE_WARNING = '部分高档在起服瞬间空闲显存明显偏低（疑似被其他程序占用显存），已保守判为不可用；关闭占用显存的程序后重测，推荐值可能更高。'

// 用已采可行档（未溢出、够快，故 calibration totalMiB 可信）中最近两点线性外推 ctx 档的真实显存需求。
// KV 随 ctx 近似线性，外推比封顶后的溢出档 calibration 值更靠谱；可行档不足两点返回 null（无法外推）。
function extrapolateDemand(demandMap, ctx) {
  const arr = [...demandMap.entries()].filter(([c]) => c < ctx).sort((a, b) => a[0] - b[0])
  if (arr.length < 2) return null
  const [c1, m1] = arr[arr.length - 2]
  const [c2, m2] = arr[arr.length - 1]
  if (c2 === c1) return null
  const slope = (m2 - m1) / (c2 - c1)
  return m2 + slope * (ctx - c2)
}

// 真发一个短生成请求，测该档生成吞吐（token/s）。优先用 llama-server 自身上报的 timing，
// 取不到再按返回文本粗估。拿不到端口/请求失败/超时返回 null（调用方保守跳过测速，不误杀）。
async function defaultMeasureTokensPerSec(port, timeoutMs = 60000) {
  if (!port) return null
  const url = `http://127.0.0.1:${port}/completion`
  const body = JSON.stringify({ prompt: 'Hello', n_predict: 32, temperature: 0, cache_prompt: false })
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  const t0 = Date.now()
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body,
      signal: controller.signal,
    })
    if (!res.ok) return null
    const data = await res.json().catch(() => null)
    if (!data || typeof data !== 'object') return null
    const t = data.timing && typeof data.timing === 'object' ? data.timing : {}
    const genMs = Number(t.predicted_ms)
    const genTokens = Number(t.predicted)
    if (Number.isFinite(genMs) && genMs > 0 && Number.isFinite(genTokens) && genTokens > 0) {
      return (genTokens / genMs) * 1000
    }
    const txt = typeof data.content === 'string' ? data.content.trim() : ''
    if (txt.length === 0) return null
    const approxTokens = Math.max(1, Math.round(txt.split(/\s+/).length * 1.3))
    const ms = Date.now() - t0
    if (ms <= 0) return null
    return (approxTokens / ms) * 1000
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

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
  const stopModel = typeof options.stopModel === 'function' ? options.stopModel : async (id) => { if (supervisor) await supervisor.stop(id, 'probe') }
  const saveContext = typeof options.saveContext === 'function' ? options.saveContext : async () => {}
  const readCalibration = typeof options.readCalibration === 'function' ? options.readCalibration : () => ({})
  const saveProbeResult = typeof options.saveProbeResult === 'function' ? options.saveProbeResult : async () => {}
  const log = typeof options.log === 'function' ? options.log : () => {}
  const now = typeof options.now === 'function' ? options.now : () => new Date()
  const minTokensPerSec = Number.isFinite(Number(options.minTokensPerSec)) && Number(options.minTokensPerSec) > 0
    ? Number(options.minTokensPerSec)
    : DEFAULT_MIN_TOKENS_PER_SEC
  const measureTokensPerSec = typeof options.measureTokensPerSec === 'function'
    ? options.measureTokensPerSec
    : defaultMeasureTokensPerSec
  // 实时空闲显存读取（缺省返回 null，不据此判环境，保持无注入时行为不变）。
  const readFreeMiB = typeof options.readFreeMiB === 'function' ? options.readFreeMiB : async () => null

  let job = null
  let canceled = false
  let runSeq = 0
  // 本次实测采用的吞吐可用线（由面板输入框经 payload.minTokensPerSec 传入）；null 表示回落到装配默认。
  let activeMinTps = null

  const isActive = () => job !== null && !TERMINAL.has(job.state)
  const snapshot = () => (job === null ? null : { ...job })

  // 每档实测吞吐（token/s），按 ctx 记录，供采集曲线点时带出。每次 run 开始清空。
  const speedLog = new Map()
  // 可行档（未溢出、够快）的实测显存需求 ctx→MiB，供失败档外推判断环境是否被抢。每次 run 开始清空。
  const feasibleDemand = new Map()
  // 测速没过线、但起服瞬间空闲显存明显低于该档外推需求的档——疑似环境被抢而非档位真不行。每次 run 开始清空。
  const envLowFreeContexts = new Set()

  // 默认 probe：以候选 ctx 真起 llama-server。判据不只是「进程起来」——
  // 真机证据：deepseek-r1-8b 在 24K 能起进程、显存也没封顶，实测却只有 5 token/s，根本不可用。
  // 故可行性 = 进程能起 且 未部分 offload 到 CPU 且 实测吞吐不低于可用线。
  // 注意不能用 fitFailed：强制 -ngl 99 时 llama.cpp 每次启动都打印
  // 「failed to fit params to free device memory … abort」（含义是「用户已指定 ngl，跳过自动回退」），
  // 是恒为 true 的噪声，用它会把所有档误判为装不下。
  async function defaultProbe(model, ctx) {
    const probeModel = { ...model, contextWindow: ctx }
    await stopOtherModels(supervisor, probeModel.id)
    // 起服前读一次空闲显存：失败档据此判断"塌速是环境被抢还是档位真不行"。
    // 注意 Number(null) === 0，必须先排除 null/undefined/空串，否则取不到空闲会被当成 0 MiB 导致误报。
    let freeBefore = null
    try {
      const f = await readFreeMiB()
      const n = f === null || f === undefined || f === '' ? NaN : Number(f)
      freeBefore = Number.isFinite(n) ? n : null
    } catch { freeBefore = null }
    try {
      await supervisor.start(probeModel, { origin: 'probe' })
      let spilled = false
      let offloadSpilled = false
      let demandMiB = null
      try {
        const cal = readCalibration()[calibrationKey(probeModel)]
        if (cal && typeof cal === 'object') {
          const off = Number(cal.offloadedLayers)
          const tot = Number(cal.totalLayers)
          if (Number.isFinite(off) && Number.isFinite(tot) && tot > 0 && off < tot) { spilled = true; offloadSpilled = true }
          demandMiB = measuredTotalFromCal(cal)
        }
      } catch { /* 读不到 offload 证据时不据此判失败 */ }
      // 真发请求测吞吐：这是唯一能抓出「能起但慢到不可用」（WDDM 把 KV 搬进内存、日志无 offload 行）的判据。
      if (!spilled) {
        let port = null
        try { port = (supervisor.snapshot && supervisor.snapshot(probeModel.id)?.port) ?? null } catch { port = null }
        const tps = await measureTokensPerSec(port, ctx)
        if (tps !== null && Number.isFinite(tps)) {
          speedLog.set(ctx, Math.round(tps * 100) / 100)
          if (tps < (activeMinTps ?? minTokensPerSec)) {
            spilled = true
            // 测速没过线但层没溢出：若起服前空闲已低于该档外推需求，判为环境被抢而非档位真不行。
            if (!offloadSpilled) {
              const demand = extrapolateDemand(feasibleDemand, ctx)
              if (freeBefore !== null && demand !== null && freeBefore < demand) envLowFreeContexts.add(ctx)
            }
          }
        }
      }
      // 可行档记录真实显存需求（未溢出，calibration totalMiB 可信），供后续失败档外推。
      if (!spilled && demandMiB !== null) feasibleDemand.set(ctx, demandMiB)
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
    const rawMinTps = Number(payload?.minTokensPerSec)
    activeMinTps = Number.isFinite(rawMinTps) && rawMinTps > 0 ? rawMinTps : null
    job = {
      id: seq,
      seq,
      state: 'probing',
      modelId: id,
      tiers,
      minTokensPerSec: activeMinTps ?? minTokensPerSec,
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
      speedLog.clear()
      feasibleDemand.clear()
      envLowFreeContexts.clear()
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
                if (mi !== null) {
                  const point = { context: ctx, totalMiB: mi }
                  const tps = speedLog.get(ctx)
                  if (tps !== undefined) point.tokensPerSec = tps
                  probePoints.push(point)
                }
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
    const envWarning = state === 'done' && envLowFreeContexts.size > 0 ? ENV_LOW_FREE_WARNING : null
    job = { ...job, state, bestContext, currentContext: null, error, envWarning, finishedAt: now().toISOString() }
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
