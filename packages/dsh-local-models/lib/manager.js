// 本地模型 manager：状态装配、模型与设置读写、导入/引擎任务、日志尾部。
// 从 lib/index.js 拆出；对外接口与 bridge 路由保持不变。
import fs from 'node:fs'
import path from 'node:path'
import { listEngineBackends } from './engine-plans.js'
import { runtimeRoot } from './engine-install.js'
import { budgetBasis, estimateModelVram, readGgufMetadata } from './gguf.js'
import { detectGpu, invalidateGpuCache, processMemoryMiBForPid } from './gpu.js'
import { predictContextMiB, predictForModel, probeResultsKey } from './probe-results.js'
import { readCatalog } from './catalog.js'
import { ERROR_CODES, ERROR_TEMPLATES, localModelsError } from './error-codes.js'
import {
  adoptModelToLibrary,
  inspectGgufFile,
  isLibraryModelDir,
  removeLibraryModel,
  removeLibraryOrphan as removeOrphanDir,
  scanLibraryDisk,
  scanOllamaModels as scanOllamaLibrary,
} from './model-library.js'
import { createRunHistory, runParamsOf } from './run-history.js'
import { searchModels } from './model-search.js'
import { resolveTunePlan, tunePresetCatalog, pickTuneParams, TUNE_PRESET_IDS } from './tuner.js'
import { normalizeEvalCandidates, runTuneEvaluation } from './tune-eval.js'
import { createImportManager } from './import-manager.js'
import { createProbeManager } from './probe-manager.js'
import { externalApiBase, isExternalModel, logPath, MODEL_ID_RE, normalizeSectionPresets, normalizeToolPresets, normalizeToolProfiles, saveConfig, validateModel } from './store.js'
import { buildWhitelistModels, TOOL_PROFILE_MODELS } from './whitelist.js'

// 停掉其它运行/启动中的托管模型；多模型并行后 manager.start 不再调用，仅一键实测（probe）前用于腾出完整显存。
export async function stopOtherModels(supervisor, exceptId, reason = 'switch') {
  const runtimes = supervisor.listRuntime()
  for (const [id, rt] of Object.entries(runtimes)) {
    if (id === exceptId) continue
    if (rt.state === 'running' || rt.state === 'starting') {
      await supervisor.stop(id, reason)
    }
  }
}

// 停模型后显存释放有短暂延迟（进程 exit 后驱动/NVML 才看到空闲回升），且 detectGpu 有 5 秒缓存。
// 不处理的话，面板在「已停止」状态下仍会读到模型运行时的旧低空闲，把预算算成全超限；
// 固定等 400ms 又太慢且可能等过头仍没回升、反而把偏低值锁进 5 秒缓存。
// 改为：停止前记下运行时的空闲基线 → 停完从 60ms 起短间隔强制重探，一旦空闲相对基线回升 ≥32 MiB（显存已释放）立即返回；
// 最长等 700ms，若一直没回升/stale 则清掉缓存，避免把偏低值锁 5 秒，让后续状态刷新立刻重探。
const GPU_RELEASE_POLL_FIRST_MS = 60
const GPU_RELEASE_POLL_MS = 100
const GPU_RELEASE_MAX_WAIT_MS = 700
const GPU_RELEASE_RISE_MIB = 32
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function readFreshFreeMiB() {
  try {
    const gpu = await detectGpu({ force: true })
    if (!gpu || gpu.stale === true) return null
    const free = Number(gpu.freeMiB)
    return Number.isFinite(free) ? free : null
  } catch {
    return null
  }
}

async function settleGpuAfterStop(baselineFreeMiB) {
  invalidateGpuCache()
  const baseline = baselineFreeMiB !== null && baselineFreeMiB !== undefined && Number.isFinite(Number(baselineFreeMiB))
    ? Number(baselineFreeMiB)
    : null
  const started = Date.now()
  let wait = GPU_RELEASE_POLL_FIRST_MS
  let sawFresh = false
  let freshFree = null
  while (Date.now() - started < GPU_RELEASE_MAX_WAIT_MS) {
    await delay(wait)
    wait = GPU_RELEASE_POLL_MS
    const free = await readFreshFreeMiB()
    if (free === null) continue
    sawFresh = true
    freshFree = free
    if (baseline === null || free >= baseline + GPU_RELEASE_RISE_MIB) break
  }
  if (!sawFresh || (baseline !== null && freshFree !== null && freshFree < baseline + GPU_RELEASE_RISE_MIB)) {
    // 没等到空闲回升：别让缓存把偏低值锁 5 秒，交给下一次轮询/加载重新探测。
    invalidateGpuCache()
  }
}

// 停止运行中模型并等显存释放可见：先强制读一次运行时空闲作基线，再 stop → settle。
async function stopWithGpuSettle(sup, id, reason = 'user') {
  const baseline = await readFreshFreeMiB()
  await sup.stop(id, reason)
  await settleGpuAfterStop(baseline)
}

// 读取 GGUF 元数据里的原生上下文长度（仅用于界面标注/实测选档，不影响配置）。
function readNativeContextCaps(model) {
  try {
    if (typeof model.gguf !== 'string' || model.gguf.trim().length === 0) return null
    if (!fs.existsSync(model.gguf)) return null
    const meta = readGgufMetadata(model.gguf)
    const value = Number(meta?.contextLength)
    return { nativeContextLength: Number.isFinite(value) && value > 0 ? Math.trunc(value) : null }
  } catch {
    return null
  }
}

// 实测曲线覆盖：若该模型有一键实测固化成果，用「曲线 + 当前实时空闲」预测推荐最大档，
// 使面板推荐随显存变化自动重算、无需重测；无成果则返回空对象，预算完全走原有静态估算。
export function probeBudgetOverlay(model, probeResults, caps, basis, base) {
  if (!probeResults || typeof probeResults !== 'object') return {}
  const record = probeResults[probeResultsKey(model)]
  if (!record || !record.curve) return {}
  const rawNative = caps?.nativeContextLength ?? model.nativeContextLength
  const native = Number.isFinite(Number(rawNative)) && Number(rawNative) > 0 ? Number(rawNative) : null
  const rawFree = basis?.basisFreeMiB
  const freeNum = rawFree === null || rawFree === undefined || rawFree === '' ? NaN : Number(rawFree)
  const free = Number.isFinite(freeNum) ? freeNum : null
  const predicted = predictForModel(record, { nativeContext: native, freeMiB: free })
  const overlay = {
    probeCurve: {
      kind: record.curve.kind || null,
      pointCount: record.curve.pointCount ?? 0,
      r2: record.curve.r2 ?? null,
      maxFeasibleContext: record.maxFeasibleContext ?? record.curve.maxFeasibleContext ?? null,
      updatedAt: record.updatedAt ?? null,
    },
    predictedMaxContext: predicted,
  }
  const curve = record.curve
  // 下发曲线参数，供前端拖动滑轨时按曲线口径实时折算预算（消除静态估算与实测推荐的矛盾）。
  if (curve.kind === 'linear') {
    overlay.curveInterceptMiB = curve.interceptMiB
    overlay.curveSlopeMiBPer1k = curve.slopeMiBPer1k
  }
  const predictedNow = predictContextMiB(curve, model.contextWindow)
  if (predictedNow !== null) {
    overlay.predictedContextMiB = predictedNow
    // 预算条改用实测曲线口径：静态估算的固定开销与每 token KV 成本都是近似，
    // 曲线直接采自 llama-server 真实起停，用它判定「装不装得下」才与「推荐最大」自洽，
    // 不再出现「实测推荐能用、预算条却报超预算」的自相矛盾。
    if (free !== null && base && Number.isFinite(Number(base.weightsMiB))) {
      const weights = Math.round(Number(base.weightsMiB))
      const runtime = Math.round(Number(base.runtimeMiB) || 0)
      const safety = Math.round(Number(base.safetyMiB) || 0)
      const kvCurve = Math.max(0, Math.round(predictedNow) - weights - runtime - safety)
      const est = weights + kvCurve + runtime + safety
      const fits = est <= free
      const headroom = free - est
      overlay.measuredByCurve = true
      overlay.estimatedMiB = est
      overlay.kvMiB = kvCurve
      overlay.fits = fits
      overlay.strictFits = fits
      overlay.headroomMiB = headroom
      overlay.toleranceMiB = 0
      overlay.note = fits ? undefined : '预计超出空闲显存 ' + Math.abs(headroom) + ' MiB（按实测曲线）'
      if (fits) {
        overlay.suggestedContextWindow = null
      } else {
        // 超限时建议值也必须走曲线口径：曲线预测出可行档就用它（且不低于面板最小档 4K），
        // 预测不出（空闲连曲线截距都不够）就留 null，不能沿用静态估算留下的 2048 之类的假建议。
        const suggested = Number.isFinite(predicted) && predicted >= 4096 ? predicted : null
        const current = Number(model.contextWindow)
        overlay.suggestedContextWindow = suggested !== null && Number.isFinite(current) && current > 0
          ? Math.min(current, suggested)
          : suggested
      }
    }
  }
  // 仅在能预测出档位时才覆盖 fitContextWindow（前端「推荐最大」取数处），不动 suggestedContextWindow。
  if (predicted) overlay.fitContextWindow = predicted
  return overlay
}

export function createManager({ ctx, getConfig, log, supervisor, engineManager, importManager: providedImportManager, presetView, refreshPreset, notifyModelsUpdated, readCalibration, readProbeResults, saveProbeResult, runHistory: providedRunHistory, detectGpu: providedDetectGpu, processMemory: providedProcessMemory, fetchImpl, evalReportPath }) {
  const findModel = (id) => getConfig().models.find((model) => model.id === id)
  const tuneDetectGpu = typeof providedDetectGpu === 'function' ? providedDetectGpu : detectGpu
  const tuneProcessMemory = typeof providedProcessMemory === 'function' ? providedProcessMemory : processMemoryMiBForPid
  const runHistory = providedRunHistory || createRunHistory()
  const lastUsed = new Map()
  // 外部进程模型（配置了 baseUrl）：插件只负责把请求路由到该 OpenAI 兼容端点，不启动、不结束、不探测其显存。
  // 默认视为「可直接接入」；用户点「停止」只在本插件内停用路由，不会结束外部进程；点「启动」会探测端点可达性。
  const externalDisabled = new Set()
  const externalState = new Map()
  const externalRuntimeSnapshot = (model) => {
    const info = externalState.get(model.id) ?? {}
    const disabled = externalDisabled.has(model.id)
    return {
      state: disabled ? (info.lastError ? 'error' : 'stopped') : 'running',
      external: true,
      baseUrl: model.baseUrl,
      pid: null,
      port: null,
      contextWindow: model.contextWindow,
      startedAt: info.startedAt ?? null,
      lastError: info.lastError ?? null,
    }
  }
  const probeExternalEndpoint = async (model) => {
    const apiBase = externalApiBase(model.baseUrl)
    const url = `${apiBase}/models`
    let response
    try {
      response = await fetch(url, { method: 'GET', signal: AbortSignal.timeout(4000) })
    } catch (error) {
      throw new Error(`无法连接外部服务（${model.baseUrl}）：${error?.message ?? String(error)}`)
    }
    if (!response.ok) {
      throw new Error(`外部服务返回 HTTP ${response.status}（${url}），请确认它是 OpenAI 兼容端点`)
    }
    try {
      await response.arrayBuffer()
    } catch { /* 能拿到 2xx 即可，响应体解析不是必需 */ }
    return apiBase
  }
  const externalBudgetFor = (model, gpu, runtime) => {
    const free = gpu?.freeMiB ?? null
    const total = gpu?.totalMiB ?? null
    return {
      external: true,
      running: runtime?.state === 'running',
      measuredTotalMiB: null,
      measuredBy: null,
      estimatedMiB: null,
      weightsMiB: null,
      kvMiB: null,
      runtimeMiB: null,
      computeMiB: null,
      driverMiB: null,
      visionMiB: null,
      safetyMiB: null,
      fits: null,
      strictFits: null,
      headroomMiB: null,
      fitContextWindow: null,
      suggestedContextWindow: null,
      freeMiB: free,
      liveFreeMiB: free,
      basisFreeMiB: null,
      totalMiB: total,
      calibrated: false,
      calibrationSource: null,
      kvBytesPerToken: null,
      architectureNote: null,
      note: '外部进程由外部程序管理：本插件不启动/不结束它，也不对其做显存预算校验；上方显存为系统实时值。',
    }
  }
  let importManager = providedImportManager || null
  const ensureImportManager = () => {
    if (!importManager) {
      importManager = createImportManager({ getConfig, log, saveModel: (model) => manager.saveModel(model) })
    }
    return importManager
  }
  const probeManager = createProbeManager({
    getConfig,
    findModel,
    supervisor,
    stopOtherModels: (sup, exceptId) => stopOtherModels(sup, exceptId, 'probe'),
    stopModel: (id) => supervisor.stop(id, 'probe'),
    readCalibration: readCalibration || (() => ({})),
    saveProbeResult: saveProbeResult || (async () => {}),
    readFreeMiB: async () => {
      try {
        // 必须强制刷新：面板 2 秒轮询 getState 会不断把"探测模型占着显存时"的低空闲值写进 detectGpu 的 5 秒缓存，
        // 读缓存会把旧值当成起服瞬间空闲，导致 envWarning 误报；stale 回退值同样不可信。
        const g = await detectGpu({ force: true })
        if (!g || g.stale === true) return null
        const free = Number(g.freeMiB)
        return Number.isFinite(free) ? free : null
      } catch { return null }
    },
    log,
    saveContext: async ({ id, contextWindow }) => {
      const cfg = getConfig()
      const model = cfg.models.find((item) => item.id === id)
      if (!model) return
      model.contextWindow = Math.trunc(Number(contextWindow) || model.contextWindow)
      saveConfig(cfg)
      notifyModelsUpdated()
      void refreshPreset()
      log(`context probe saved: ${id} ctx=${model.contextWindow}`)
    },
  })

  // ---- 参数预设 / 一键调优（agent 工具 local_model_tune 的后端能力） ----
  const tuneBudgetFor = (env, candidate, caps) => {
    if (isExternalModel(candidate)) return externalBudgetFor(candidate, env.gpu, env.runtime)
    const base = estimateModelVram(candidate, env.gpu, { calibration: env.calibration })
    const basis = budgetBasis(env.gpu)
    return {
      ...base,
      ...probeBudgetOverlay(candidate, env.probeResults, caps, basis, base),
      basisFreeMiB: basis.basisFreeMiB,
      liveFreeMiB: basis.liveFreeMiB,
    }
  }
  // 运行中的模型：apply/saveModel 会先停掉它；推荐预算按「停掉后能回收自身占用」的口径计算。
  const tuneEnvironment = async (model, baseGpu) => {
    let gpu = baseGpu
    const runtime = model
      ? (isExternalModel(model) ? externalRuntimeSnapshot(model) : supervisor.snapshot(model.id))
      : null
    if (model && !isExternalModel(model) && runtime && (runtime.state === 'running' || runtime.state === 'starting')) {
      const free = Number(gpu?.freeMiB)
      const pid = runtime.pid
      if (gpu && Number.isFinite(free) && pid !== null && pid !== undefined) {
        try {
          const mib = await tuneProcessMemory(pid, gpu?.processes, { force: true })
          const used = Number(mib)
          if (Number.isFinite(used) && used > 0) gpu = { ...gpu, freeMiB: Math.round((free + used) * 10) / 10 }
        } catch { /* 取不到实测占用时退回实时空闲 */ }
      }
    }
    const calibration = (readCalibration ? readCalibration() : null) || {}
    const probeResults = (readProbeResults ? readProbeResults() : null) || {}
    return { gpu: gpu ?? null, runtime, calibration, probeResults }
  }
  const tuneGpuSummary = (gpu) => (gpu && typeof gpu === 'object'
    ? {
        name: gpu.name ?? null,
        backend: gpu.backend ?? null,
        totalMiB: Number.isFinite(Number(gpu.totalMiB)) ? Number(gpu.totalMiB) : null,
        freeMiB: Number.isFinite(Number(gpu.freeMiB)) ? Number(gpu.freeMiB) : null,
        stale: gpu.stale === true,
      }
    : { name: null, backend: null, totalMiB: null, freeMiB: null, stale: false })
  const tuneModelSummary = (model, env, caps) => {
    const runtime = env.runtime
    const active = runtime?.state === 'running' || runtime?.state === 'starting'
    const raw = tuneBudgetFor(env, model, caps)
    const fitRaw = Number.isFinite(Number(raw.fitContextWindow)) ? Math.trunc(Number(raw.fitContextWindow)) : null
    const native = caps?.nativeContextLength ?? null
    const fit = fitRaw !== null && native !== null ? Math.min(fitRaw, native) : fitRaw
    return {
      id: model.id,
      name: model.name,
      gguf: model.gguf,
      ...(isExternalModel(model) ? { external: true, baseUrl: model.baseUrl } : {}),
      running: active,
      runtimeState: runtime?.state ?? 'stopped',
      nativeContextLength: native,
      params: pickTuneParams(model),
      budget: {
        estimatedMiB: Number.isFinite(Number(raw.estimatedMiB)) ? Number(raw.estimatedMiB) : null,
        freeMiB: Number.isFinite(Number(raw.freeMiB)) ? Number(raw.freeMiB) : null,
        totalMiB: Number.isFinite(Number(raw.totalMiB)) ? Number(raw.totalMiB) : null,
        fits: raw.fits === null || raw.fits === undefined ? null : Boolean(raw.fits),
        headroomMiB: Number.isFinite(Number(raw.headroomMiB)) ? Number(raw.headroomMiB) : null,
        fitContextWindow: fit,
        suggestedContextWindow: Number.isFinite(Number(raw.suggestedContextWindow)) ? Math.trunc(Number(raw.suggestedContextWindow)) : null,
        predictedMaxContext: Number.isFinite(Number(raw.predictedMaxContext)) ? Math.trunc(Number(raw.predictedMaxContext)) : null,
        calibrated: raw.calibrated === true,
        confidence: raw.confidence ?? null,
        note: raw.note ?? null,
      },
    }
  }
  const tuneTarget = (payload) => {
    const input = payload && typeof payload === 'object' ? payload : {}
    const id = String(input.modelId ?? input.id ?? '').trim()
    if (!id) {
      const available = getConfig().models.map((model) => model.id)
      throw new Error(`缺少 modelId（可用模型：${available.length > 0 ? available.join(', ') : '(无)'}）`)
    }
    const model = findModel(id)
    if (!model) {
      const available = getConfig().models.map((item) => item.id)
      throw new Error(`没有这个模型：${id}（可用模型：${available.length > 0 ? available.join(', ') : '(无)'}）`)
    }
    return { input, model, id }
  }
  const tuneGpuOnce = async () => {
    try {
      return await tuneDetectGpu({ force: true })
    } catch {
      return null
    }
  }
  const TUNE_LOG_ERROR_RE = /\b(error|fatal|panic|failed|failure|out of memory|oom|cuda error|invalid argument|unsupported|exceed|abort|crash)\b/i
  const TUNE_LOG_OOM_RE = /out of memory|oom|cuda error|failed to allocate|unable to allocate|insufficient memory|alloc[a-z]*\s+fail/i
  const stripAnsi = (text) => String(text ?? '').replace(/\x1b\[[0-9;]*[A-Za-z]/g, '')
  const readTuneLogTail = (id, bytes) => {
    if (!MODEL_ID_RE.test(id)) throw new Error('模型 id 不合法')
    const size = Math.min(65536, Math.max(0, Number(bytes) || 8192))
    const file = logPath(id)
    try {
      const stat = fs.statSync(file)
      const want = Math.min(size, stat.size)
      if (want === 0) return ''
      const fd = fs.openSync(file, 'r')
      try {
        const buffer = Buffer.allocUnsafe(want)
        fs.readSync(fd, buffer, 0, want, stat.size - want)
        return buffer.toString('utf8')
      } finally {
        fs.closeSync(fd)
      }
    } catch {
      return ''
    }
  }
  const tuneLogSummary = (id, rawText) => {
    const clean = stripAnsi(rawText)
    const allLines = clean.split(/\r?\n/).map((line) => line.trimEnd()).filter((line) => line.length > 0)
    const errorLines = allLines.filter((line) => TUNE_LOG_ERROR_RE.test(line)).slice(-12)
    return {
      modelId: id,
      text: clean,
      lineCount: allLines.length,
      errorLines,
      oomSuspected: TUNE_LOG_OOM_RE.test(clean),
    }
  }
  const tuneLogsFor = (id, input = {}) => {
    const bytes = Math.min(65536, Math.max(256, Math.trunc(Number(input.bytes ?? input.logBytes) || 8192)))
    const rawText = readTuneLogTail(id, bytes)
    const summary = tuneLogSummary(id, rawText)
    const allLines = summary.text.split(/\r?\n/).map((line) => line.trimEnd())
    const maxLines = Math.min(200, Math.max(1, Math.trunc(Number(input.maxLines ?? input.logLines) || 80)))
    let pattern = null
    const grepRaw = typeof input.grep === 'string' ? input.grep.trim() : ''
    if (grepRaw) {
      try {
        pattern = new RegExp(grepRaw, 'i')
      } catch {
        throw new Error(`grep 正则无效：${grepRaw}`)
      }
    }
    const filtered = pattern ? allLines.filter((line) => pattern.test(line)) : allLines
    const kept = filtered.slice(-maxLines)
    return {
      bytes,
      text: kept.join('\n'),
      lineCount: summary.lineCount,
      returnedLines: kept.length,
      truncated: filtered.length > kept.length,
      grep: grepRaw || null,
      errorLines: summary.errorLines,
      oomSuspected: summary.oomSuspected,
      empty: summary.lineCount === 0,
    }
  }
  const compactTuneRun = (run, requestLimit = 3) => {
    const limit = Math.max(0, Math.trunc(Number(requestLimit) || 0))
    const requests = Array.isArray(run?.requests) ? (limit > 0 ? run.requests.slice(-limit) : []) : []
    return {
      id: run?.id ?? null,
      status: run?.status ?? null,
      origin: run?.origin ?? null,
      stopReason: run?.stopReason ?? null,
      error: run?.error ?? null,
      startedAt: run?.startedAt ?? null,
      endedAt: run?.endedAt ?? null,
      durationMs: run?.durationMs ?? null,
      params: run?.params ?? null,
      peakVramMiB: run?.peakVramMiB ?? null,
      requestCount: run?.requestCount ?? 0,
      ttftMs: run?.ttftMs ?? null,
      avgTtftMs: run?.avgTtftMs ?? null,
      tokensPerSec: run?.tokensPerSec ?? null,
      avgTokensPerSec: run?.avgTokensPerSec ?? null,
      inputTokens: run?.inputTokens ?? 0,
      outputTokens: run?.outputTokens ?? 0,
      totalTokens: run?.totalTokens ?? 0,
      lastRequestAt: run?.lastRequestAt ?? null,
      recentRequests: requests,
    }
  }
  const tunePlansFor = (input, model, env, caps) => {
    const evaluate = (candidate) => tuneBudgetFor(env, candidate, caps)
    const nativeContextLength = caps?.nativeContextLength ?? null
    const requested = input.preset === undefined || input.preset === null || String(input.preset).trim() === ''
      ? null
      : String(input.preset).trim()
    const hasCustom = input.params !== undefined || input.contextWindow !== undefined || input.maxTokens !== undefined
    if (requested) {
      return [resolveTunePlan({
        model,
        presetId: requested,
        patch: input.params,
        contextWindow: input.contextWindow,
        maxTokens: input.maxTokens,
        nativeContextLength,
        evaluate,
      })]
    }
    if (hasCustom) {
      return [resolveTunePlan({
        model,
        patch: input.params,
        contextWindow: input.contextWindow,
        maxTokens: input.maxTokens,
        nativeContextLength,
        evaluate,
      })]
    }
    return [...TUNE_PRESET_IDS].map((presetId) => resolveTunePlan({ model, presetId, nativeContextLength, evaluate }))
  }
  const buildTuneSignals = ({ model, summary, budgetRaw, runs, logInfo, gpu }) => {
    const signals = []
    const push = (text) => { if (text) signals.push(text) }
    const budget = summary?.budget ?? {}
    if (!gpu || budget.freeMiB === null) push('显存探测不可用：无法计算可靠预算或推荐上下文，apply 会被拒绝。')
    if (summary?.running) push('模型当前运行中：保存新参数会先停止它；apply 带 start:true 可在保存后立即重启验证。')
    if (budget.fits === false) {
      push(`当前参数预计超出空闲显存（预估 ${budget.estimatedMiB ?? '未知'} MiB / 空闲 ${budget.freeMiB ?? '未知'} MiB），启动会被预算校验拒绝；可降低 contextWindow、改 kvType=q8_0、flashAttention=on 或 parallel=1 后重新 preview。`)
    }
    const native = summary?.nativeContextLength ?? null
    if (native !== null && Number(model?.contextWindow) > native) {
      push(`当前 contextWindow ${model.contextWindow} 超过模型原生上限 ${native}，可能被引擎截断或启动异常。`)
    }
    const fit = budgetRaw?.fitContextWindow
    if (Number.isFinite(Number(fit)) && fit > 0 && Number(model?.contextWindow) > Number(fit)) {
      push(`按当前 KV/并行设置，空闲显存最多容纳约 ${Math.trunc(Number(fit))} tokens，当前 contextWindow=${model.contextWindow} 超出可容纳上限，建议降到不高于 ${Math.trunc(Number(fit))}。`)
    }
    if (model?.kvType === 'f16') push('当前 kvType=f16：KV cache 约是 q8_0 的两倍，显存紧张时改 q8_0 能显著降低占用。')
    if (model?.flashAttention === 'off') push('当前 flashAttention=off：通常比 on/auto 更慢且更耗显存，可考虑改为 on。')
    if (Number(model?.parallel) > 1) push(`当前 parallel=${model.parallel}：并行槽位会放大 KV/上下文占用，单对话场景 parallel=1 更省显存。`)
    if (budgetRaw?.probeCurve && Number.isFinite(Number(budgetRaw.probeCurve.maxFeasibleContext))) {
      push(`已有实测曲线：最大可行上下文约 ${budgetRaw.probeCurve.maxFeasibleContext} tokens（${budgetRaw.probeCurve.pointCount ?? '?'} 个实测点）。`)
    }
    const lastRun = runs?.[0]
    const failureRun = Array.isArray(runs) ? runs.find((run) => run.status === 'failed' || run.status === 'crashed') : null
    if (failureRun) {
      if (failureRun.status === 'failed') {
        push(`最近一次启动失败（${failureRun.stopReason || 'start-failed'}）：${failureRun.error || '无错误信息'}；结合日志排查（常见：显存不足、上下文过大、引擎路径或额外参数错误）。`)
      } else {
        push(`最近一次运行异常退出（${failureRun.stopReason || 'crashed'}）：${failureRun.error || '无错误信息'}；查看日志确认是否 OOM / CUDA 错误。`)
      }
    }
    if (lastRun) {
      const speed = lastRun.avgTokensPerSec ?? lastRun.tokensPerSec
      const ttft = lastRun.avgTtftMs ?? lastRun.ttftMs
      if (speed !== null || ttft !== null) {
        push(`最近运行性能：平均速度 ${speed ?? '未知'} tokens/s，平均 TTFT ${ttft ?? '未知'} ms，显存峰值 ${lastRun.peakVramMiB ?? '未知'} MiB，请求 ${lastRun.requestCount ?? 0} 次。`)
      }
      if (Array.isArray(lastRun.recentRequests) && lastRun.recentRequests.some((item) => item?.error)) {
        push('最近运行中有请求返回错误；查看 history 的 recentRequests 与日志定位是上下文超限、超时还是引擎错误。')
      }
    } else {
      push('还没有运行历史：可 apply（带 start:true 试启动）后再次 diagnose 查看日志、失败原因或性能。')
    }
    if (logInfo?.oomSuspected) push('日志中发现疑似 OOM / 显存分配失败关键词：优先降低 contextWindow 或 KV 显存（q8_0 + Flash Attention on），并确认没有其它程序占显存。')
    if (logInfo?.errorLines?.length) push(`日志末尾有 ${logInfo.errorLines.length} 条错误/警告关键词行，可用 action:"logs"（grep）进一步查看。`)
    else if (logInfo?.empty && !summary?.running) push('日志为空或模型尚未启动过；apply 后可用 start:true 试启动并再次 diagnose。')
    return signals
  }

  const manager = {
    lastUsed,
    touch: (id) => lastUsed.set(id, Date.now()),
    async getState(options = {}) {
      const cfg = getConfig()
      const runtimes = supervisor.listRuntime()
      const gpu = await detectGpu({ force: options?.forceGpu === true })
      const runtimeFor = (model) => (isExternalModel(model) ? externalRuntimeSnapshot(model) : (runtimes[model.id] ?? supervisor.snapshot(model.id)))
      const runningModelIds = cfg.models
        .filter((model) => {
          const rt = runtimeFor(model)
          return rt.state === 'running' || rt.state === 'starting'
        })
        .map((model) => model.id)
      const runningModelId = runningModelIds[0] ?? null
      const enginePath = String(cfg.enginePath ?? '')
      let engineExists = false
      if (enginePath.length > 0) {
        try {
          engineExists = fs.existsSync(enginePath)
        } catch {
          engineExists = false
        }
      }
      const fileExists = (value) => {
        if (typeof value !== 'string' || value.trim().length === 0) return null
        try {
          return fs.existsSync(value)
        } catch {
          return false
        }
      }
      // 读取 GGUF 元数据里的原生上下文长度（如 qwen3.5-4b 的 262144），仅用于界面标注，不影响配置。
      const ggufCapabilitiesOf = (model) => {
        try {
          if (typeof model.gguf !== 'string' || model.gguf.trim().length === 0) return null
          if (!fs.existsSync(model.gguf)) return null
          const meta = readGgufMetadata(model.gguf)
          const value = Number(meta?.contextLength)
          return {
            nativeContextLength: Number.isFinite(value) && value > 0 ? Math.trunc(value) : null,
          }
        } catch {
          return null
        }
      }
      // 预算一律按当前实时空闲显存估算：运行中 llama-server 的占用已在 nvidia-smi 中扣过，
      // 不再加回估算占用；显存预算允许时多个托管模型可同时驻留，新模型启动前按此刻剩余空闲校验。
      const calibration = readCalibration()
      const probeResults = readProbeResults ? readProbeResults() : {}
      const libraryDisk = scanLibraryDisk({ models: cfg.models })
      const basis = budgetBasis(gpu)
      // 面板实测按 PID 取数：先 nvidia-smi，取不到（消费级 WDDM 恒 N/A）再惰性回落 Windows PDH。
      const measuredByPid = new Map()
      for (const model of cfg.models) {
        const runtime = runtimeFor(model)
        const pid = runtime?.pid
        if (pid === null || pid === undefined || measuredByPid.has(pid)) continue
        measuredByPid.set(pid, await processMemoryMiBForPid(pid, gpu?.processes, { force: options?.forceGpu === true }))
      }
      return {
        version: 1,
        errorCodes: ERROR_CODES,
        errorTemplates: ERROR_TEMPLATES,
        engine: {
          path: enginePath,
          exists: engineExists,
          runningModelId,
          runningModelIds,
          runtimeRoot: runtimeRoot(),
          managed: engineManager.managed(),
          job: engineManager.snapshot(),
          backends: listEngineBackends(),
        },
        importJob: importManager ? importManager.snapshot() : null,
        probeJob: probeManager.snapshot(),
        runHistory: runHistory.list({ limit: runHistory.limit }),
        libraryDisk,
        gpu,
        preset: presetView(),
        idleMinutes: cfg.idleMinutes,
        autoStartOnRequest: cfg.autoStartOnRequest,
        prewarmEngine: cfg.prewarmEngine !== false,
        toolProfiles: cfg.toolProfiles ?? {},
        whitelist: {
          models: buildWhitelistModels(cfg.models),
          catalog: readCatalog(),
          toolPresets: cfg.toolPresets ?? [],
          sectionPresets: cfg.sectionPresets ?? [],
        },
        models: cfg.models.map((model) => {
          const external = isExternalModel(model)
          const runtime = runtimeFor(model)
          const caps = ggufCapabilitiesOf(model)
          const isActive = runtime.state === 'running' || runtime.state === 'starting' || runtime.state === 'stopping'
          // 运行中模型已由 llama-server 实际占用显存：不再套用「全量 offload 静态估算 vs 实时空闲」的启动预算判定，
          // 以 PID 实测显存为准展示「显存使用情况」（权重 + KV + 计算与运行 = 实测占用，其余为其他占用与空闲）。
          const measuredTotalMiB = runtime.pid !== null && runtime.pid !== undefined
            ? measuredByPid.get(runtime.pid) ?? null
            : null
          const budget = external
            ? externalBudgetFor(model, gpu, runtime)
            : isActive
            ? (() => {
                const est = estimateModelVram(model, basis.gpu, { calibration })
                const free = gpu?.freeMiB ?? null
                const total = gpu?.totalMiB ?? null
                let usedMiB = measuredTotalMiB
                let runtimeMiB = est.runtimeMiB ?? null
                let safetyMiB = est.safetyMiB ?? null
                if (usedMiB !== null && usedMiB !== undefined) {
                  // 用实测总占用反推「计算与运行」段：实测占用 - 权重 - KV；
                  // 实测值已包含真实运行开销，不再额外叠安全余量。
                  const w = Number(est.weightsMiB)
                  const k = Number(est.kvMiB)
                  if (Number.isFinite(w) && Number.isFinite(k)) {
                    runtimeMiB = Math.max(0, Math.round((usedMiB - w - k) * 10) / 10)
                  }
                  safetyMiB = 0
                } else if (est.calibrated === true && Number.isFinite(Number(est.estimatedMiB))) {
                  // 取不到 PID 实测（如进程刚起 / PDH 暂不可用）：退回经实测校准的估算占用。
                  usedMiB = Number(est.estimatedMiB)
                }
                const hasUsed = usedMiB !== null && usedMiB !== undefined && Number.isFinite(Number(usedMiB))
                const fits = hasUsed && total !== null && total !== undefined && total > 0 ? Number(usedMiB) <= Number(total) : null
                // 运行中模型的「可用显存」= 实时空闲 + 本模型实测占用（停掉自己后可回收的部分）。
                // 直接拿被自己占掉后的空闲（如 1148 MiB）去算 fit 会把正在跑的 24K 判成「超出可用显存 / 不足以容纳 4K」，
                // 所以按「空闲 + 实测占用」重算一次可重启容纳的最大档与建议档，供滑轨超限区/推荐最大使用。
                const restartFreeMiB = hasUsed && free !== null && free !== undefined
                  ? Math.round((Number(free) + Number(usedMiB)) * 10) / 10
                  : null
                let fitContextWindow = null
                let suggestedContextWindow = null
                if (restartFreeMiB !== null && gpu) {
                  const restart = estimateModelVram(model, { ...gpu, freeMiB: restartFreeMiB }, { calibration })
                  fitContextWindow = restart.fitContextWindow ?? null
                  suggestedContextWindow = restart.suggestedContextWindow ?? null
                }
                return {
                  running: true,
                  measuredTotalMiB,
                  measuredBy: measuredTotalMiB !== null && measuredTotalMiB !== undefined ? 'pid' : (hasUsed ? 'calibration' : null),
                  estimatedMiB: hasUsed ? Number(usedMiB) : null,
                  weightsMiB: est.weightsMiB ?? null,
                  kvMiB: est.kvMiB ?? null,
                  runtimeMiB,
                  computeMiB: est.computeMiB ?? null,
                  driverMiB: est.driverMiB ?? null,
                  visionMiB: est.visionMiB ?? null,
                  safetyMiB,
                  fits,
                  strictFits: fits,
                  headroomMiB: hasUsed && total !== null && total !== undefined ? Math.round((Number(total) - Number(usedMiB)) * 10) / 10 : null,
                  fitContextWindow,
                  suggestedContextWindow,
                  freeMiB: free,
                  liveFreeMiB: free,
                  basisFreeMiB: restartFreeMiB !== null ? restartFreeMiB : free,
                  totalMiB: total,
                  calibrated: est.calibrated === true,
                  calibrationSource: est.calibrationSource ?? null,
                  kvBytesPerToken: est.kvBytesPerToken ?? null,
                  architectureNote: est.architectureNote ?? null,
                  note: measuredTotalMiB !== null && measuredTotalMiB !== undefined
                    ? '按 llama-server 进程实测显存（含部分层 offload 到 CPU 的实际结果）；停止后再按实时空闲估算启动预算。'
                    : hasUsed
                      ? '未取到进程实测占用，按 llama-server 实测校准值展示；停止后再按实时空闲估算启动预算。'
                      : '模型运行中，暂未取到实测显存；停止后再按实时空闲估算启动预算。',
                }
              })()
            : (() => {
                const base = estimateModelVram(model, basis.gpu, { calibration })
                return {
                  ...base,
                  ...probeBudgetOverlay(model, probeResults, caps, basis, base),
                  basisFreeMiB: basis.basisFreeMiB,
                  liveFreeMiB: basis.liveFreeMiB,
                }
              })()
          return {
            ...model,
            external,
            mmprojExists: fileExists(model.mmproj),
            inLibrary: external ? false : isLibraryModelDir(model.gguf, model.id),
            nativeContextLength: caps ? caps.nativeContextLength : null,
            budget,
            runtime,
          }
        }),
      }
    },

    async start(id, options = {}) {
      const model = findModel(id)
      if (!model) throw new Error(`没有这个模型：${id}`)
      if (isExternalModel(model)) {
        // 外部进程：只做端点可达性校验并标记接入；不启动子进程、不做显存预算校验。
        try {
          await probeExternalEndpoint(model)
        } catch (error) {
          externalDisabled.add(id)
          externalState.set(id, { ...(externalState.get(id) ?? {}), lastError: error?.message ?? String(error) })
          throw error
        }
        externalDisabled.delete(id)
        externalState.set(id, { startedAt: Date.now(), lastError: null })
        lastUsed.set(id, Date.now())
        log(`external model connected: ${id} baseUrl=${model.baseUrl}`)
        return externalRuntimeSnapshot(model)
      }
      if (model.vision === true && typeof model.mmproj === 'string' && model.mmproj.trim().length > 0) {
        let exists = false
        try {
          exists = fs.existsSync(model.mmproj)
        } catch {
          exists = false
        }
        if (!exists) throw localModelsError(ERROR_CODES.MMPROJ_MISSING)
      }
      // 允许多个托管模型同时驻留：不再先停其它模型；启动前按此刻实时空闲显存校验，新模型放得下就并行启动。
      // 清掉启动前的 GPU 缓存，保证预算校验读到的是当前真实空闲（其他运行中模型的占用已扣除）。
      invalidateGpuCache()
      // 启动前预算校验必须与面板同口径：静态估算 + 实测曲线覆盖（probeBudgetOverlay）。
      // 只做静态估算会出现「面板显示可容纳 7241 / 空闲 7899，点启动却报预计需要 8580 无法启动」的自相矛盾。
      const evaluateStartBudget = async () => {
        const gpuNow = await detectGpu({ force: true })
        const basisNow = budgetBasis(gpuNow)
        const base = estimateModelVram(model, gpuNow, { calibration })
        return {
          ...base,
          ...probeBudgetOverlay(model, probeResults, caps, basisNow, base),
        }
      }
      const calibration = readCalibration()
      const probeResults = readProbeResults ? readProbeResults() : {}
      const caps = readNativeContextCaps(model)
      let estimate = await evaluateStartBudget()
      if (estimate.fits === false) {
        // 进程退出/其他模型加载后显存释放可能有短暂延迟，等 400ms 再强制重探测一次。
        await new Promise((resolve) => setTimeout(resolve, 400))
        estimate = await evaluateStartBudget()
      }
      if (estimate.fits === false) {
        throw localModelsError(ERROR_CODES.VRAM_INSUFFICIENT, {
          estimatedMiB: estimate.estimatedMiB,
          freeMiB: estimate.freeMiB,
        })
      }
      lastUsed.set(id, Date.now())
      const origin = options?.origin === 'request' ? 'request' : 'manual'
      const started = await supervisor.start(model, { origin })
      // 模型启动占用了显存：清掉启动前的 GPU 缓存，避免面板短时间仍读到启动前的高空闲。
      invalidateGpuCache()
      // 模型运行中预算走运行分支，等下一次轮询用真实占用即可。
      return started
    },

    async ensureRunning(id) {
      const cfg = getConfig()
      const model = cfg.models.find((item) => item.id === id)
      if (!model) throw new Error(`没有这个模型：${id}`)
      if (isExternalModel(model)) {
        if (externalDisabled.has(id)) {
          throw new Error(`外部模型已在插件中停用（不影响外部进程）：${id}；请在「本地模型」面板点击启动重新接入`)
        }
        return { baseUrl: externalApiBase(model.baseUrl), contextWindow: model.contextWindow }
      }
      const rt = supervisor.snapshot(id)
      if (rt.state === 'running') return { port: rt.port, contextWindow: rt.contextWindow }
      if (rt.state === 'starting') {
        const started = await supervisor.start(model, { origin: 'request' })
        return { port: started.port, contextWindow: started.contextWindow }
      }
      if (cfg.autoStartOnRequest === false) {
        throw new Error('模型未启动：请在插件页「本地模型」里点击启动，或开启「首条消息自动启动」')
      }
      const started = await this.start(id, { origin: 'request' })
      return { port: started.port, contextWindow: started.contextWindow }
    },

    async stop(id) {
      if (id === undefined) {
        const cfg = getConfig()
        for (const model of cfg.models) {
          if (!isExternalModel(model)) continue
          externalDisabled.add(model.id)
          externalState.set(model.id, { ...(externalState.get(model.id) ?? {}), lastError: null })
        }
        const baseline = await readFreshFreeMiB()
        await supervisor.stopAll('user')
        await settleGpuAfterStop(baseline)
        return
      }
      if (!MODEL_ID_RE.test(id)) throw new Error('模型 id 不合法')
      const model = findModel(id)
      if (model && isExternalModel(model)) {
        // 外部模型只解除本插件路由，不结束外部进程。
        externalDisabled.add(id)
        externalState.set(id, { ...(externalState.get(id) ?? {}), lastError: null })
        log(`external model detached (external process left untouched): ${id}`)
        return
      }
      const rt = supervisor.snapshot(id)
      if (rt && (rt.state === 'running' || rt.state === 'starting' || rt.state === 'stopping')) {
        await stopWithGpuSettle(supervisor, id, 'user')
      } else {
        await supervisor.stop(id, 'user')
        invalidateGpuCache()
      }
    },

    async saveModel(input) {
      const model = validateModel(input)
      const cfg = getConfig()
      const previous = cfg.models.find((item) => item.id === model.id) ?? null
      const externalNow = isExternalModel(model)
      const externalBefore = previous ? isExternalModel(previous) : false
      // mmproj 已绑定但文件被删/移动：保存与启动都拦截，要求重选或解除绑定。
      if (model.vision === true && typeof model.mmproj === 'string' && model.mmproj.trim().length > 0) {
        let exists = false
        try {
          exists = fs.existsSync(model.mmproj)
        } catch {
          exists = false
        }
        if (!exists) throw localModelsError(ERROR_CODES.MMPROJ_MISSING)
      }
      if (externalNow) {
        // 外部模型：若之前是托管模型则停掉旧进程；外部进程本身不归本插件管，不结束。
        if (previous && !externalBefore) {
          const rt = supervisor.snapshot(model.id)
          if (rt.state !== 'stopped' && rt.state !== 'error') await stopWithGpuSettle(supervisor, model.id, 'config')
        }
        externalDisabled.delete(model.id)
        externalState.set(model.id, { startedAt: null, lastError: null })
      } else {
        if (externalBefore) {
          externalDisabled.delete(model.id)
          externalState.delete(model.id)
        }
        const rt = supervisor.snapshot(model.id)
        if (rt.state !== 'stopped' && rt.state !== 'error') await stopWithGpuSettle(supervisor, model.id, 'config')
      }
      const index = cfg.models.findIndex((item) => item.id === model.id)
      if (index >= 0) cfg.models[index] = model
      else cfg.models.push(model)
      saveConfig(cfg)
      notifyModelsUpdated()
      void refreshPreset()
      return this.getState()
    },

    async deleteModel(id, options = {}) {
      if (!MODEL_ID_RE.test(id)) throw new Error('模型 id 不合法')
      const cfg = getConfig()
      const target = cfg.models.find((model) => model.id === id)
      if (!target) throw new Error(`没有这个模型：${id}`)
      if (isExternalModel(target)) {
        externalDisabled.delete(id)
        externalState.delete(id)
      } else {
        const rt = supervisor.snapshot(id)
        if (rt.state !== 'stopped' && rt.state !== 'error') await stopWithGpuSettle(supervisor, id, 'delete')
      }
      // 仅当 gguf 位于本插件模型库 models/<id>/ 且显式要求时清理文件；外部路径/外部模型只删配置项。
      if (options?.removeFiles === true && typeof target.gguf === 'string' && target.gguf.trim().length > 0 && isLibraryModelDir(target.gguf, id)) {
        const removed = removeLibraryModel(id)
        if (removed) log(`removed library model: ${id}`)
      }
      cfg.models = cfg.models.filter((model) => model.id !== id)
      saveConfig(cfg)
      notifyModelsUpdated()
      void refreshPreset()
      return this.getState()
    },

    getRunHistory(payload = {}) {
      const modelId = typeof payload?.modelId === 'string' && payload.modelId.trim().length > 0 ? payload.modelId.trim() : null
      const limitNum = Number(payload?.limit)
      const limit = Number.isFinite(limitNum) && limitNum > 0 ? Math.min(runHistory.limit, Math.trunc(limitNum)) : runHistory.limit
      return { runs: runHistory.list({ modelId, limit }) }
    },

    clearRunHistory(payload = {}) {
      if (payload?.confirm !== true) throw new Error('清空运行历史需要用户确认（confirm: true）')
      const modelId = typeof payload?.modelId === 'string' && payload.modelId.trim().length > 0 ? payload.modelId.trim() : null
      const removed = runHistory.clear(modelId)
      log(`run history cleared: model=${modelId ?? 'all'} removed=${removed}`)
      return { runs: runHistory.list({ limit: runHistory.limit }) }
    },

    // 参数预设 / 一键调优：列出模型与预设、按显存预算预览、应用预设（供 agent 工具调用）。
    async tuneList(payload = {}) {
      const input = payload && typeof payload === 'object' ? payload : {}
      const filterId = String(input.modelId ?? input.id ?? '').trim()
      const cfg = getConfig()
      if (filterId && !cfg.models.some((model) => model.id === filterId)) {
        const available = cfg.models.map((model) => model.id)
        throw new Error(`没有这个模型：${filterId}（可用模型：${available.length > 0 ? available.join(', ') : '(无)'}）`)
      }
      const selected = filterId ? cfg.models.filter((model) => model.id === filterId) : cfg.models
      const baseGpu = await tuneGpuOnce()
      const models = []
      for (const model of selected) {
        const env = await tuneEnvironment(model, baseGpu)
        const caps = readNativeContextCaps(model)
        models.push(tuneModelSummary(model, env, caps))
      }
      return { gpu: tuneGpuSummary(baseGpu), presets: tunePresetCatalog(), models }
    },

    async tunePreview(payload = {}) {
      const { input, model } = tuneTarget(payload)
      const gpu = await tuneGpuOnce()
      const env = await tuneEnvironment(model, gpu)
      const caps = readNativeContextCaps(model)
      const plans = tunePlansFor(input, model, env, caps)
      return {
        model: tuneModelSummary(model, env, caps),
        gpu: tuneGpuSummary(env.gpu),
        plan: plans[0],
        presets: plans,
      }
    },

    async tuneApply(payload = {}) {
      const { input, model, id } = tuneTarget(payload)
      if (isExternalModel(model)) {
        throw new Error(`外部模型 ${id} 由外部进程提供服务，本插件无法修改其启动参数或显存预算；请直接调整外部服务`)
      }
      const hasPreset = input.preset !== undefined && input.preset !== null && String(input.preset).trim() !== ''
      const hasCustom = input.params !== undefined || input.contextWindow !== undefined || input.maxTokens !== undefined
      if (!hasPreset && !hasCustom) {
        throw new Error(`缺少调参参数：请提供 preset（可用：${TUNE_PRESET_IDS.join(' / ')}）或 params 自定义字段（可先 action:"preview" 对比）`)
      }
      const gpu = await tuneGpuOnce()
      const env = await tuneEnvironment(model, gpu)
      const caps = readNativeContextCaps(model)
      const plans = tunePlansFor(input, model, env, caps)
      const plan = plans[0]
      const modelSummary = tuneModelSummary(model, env, caps)
      const result = { model: modelSummary, gpu: tuneGpuSummary(env.gpu), ...plan }
      if (input.dryRun === true) {
        return { applied: false, dryRun: true, wasRunning: modelSummary.running, ...result }
      }
      if (!plan.feasible) {
        const label = plan.preset === 'custom' ? '自定义参数' : `预设「${plan.presetName}」`
        throw new Error(`无法应用${label}：${plan.reason || '显存预算不足'}。请先用 action:"preview" 调整参数，或释放显存后重试。`)
      }
      const wasRunning = modelSummary.running
      await this.saveModel({ ...model, ...plan.params })
      const wantStart = input.start === true
      let started = null
      let startError = null
      let runtime = null
      let startupLog = null
      if (wantStart) {
        try {
          await this.start(id)
          started = true
        } catch (error) {
          started = false
          startError = error?.message ?? String(error)
        }
        const rt = supervisor.snapshot(id)
        runtime = { state: rt?.state ?? 'stopped', pid: rt?.pid ?? null, port: rt?.port ?? null }
        if (!started) startupLog = stripAnsi(readTuneLogTail(id, 4096)).slice(-2000)
      }
      log(`tune applied: ${id} preset=${plan.preset} ctx=${plan.params.contextWindow} maxTokens=${plan.params.maxTokens} started=${wantStart ? started : 'no'}`)
      return {
        applied: true,
        dryRun: false,
        wasRunning,
        model: {
          id: model.id,
          name: model.name,
          running: started === true,
          runtimeState: runtime?.state ?? 'stopped',
        },
        gpu: tuneGpuSummary(env.gpu),
        startRequested: wantStart,
        started,
        startError,
        runtime,
        startupLog,
        ...plan,
      }
    },

    // 自动调参评测循环：逐个候选应用参数、启动、发固定基准请求、记录速度/TTFT/显存，结束后恢复原参数与原运行状态。
    async tuneEvaluate(payload = {}) {
      const { input, model, id } = tuneTarget(payload)
      if (isExternalModel(model)) throw new Error(`外部模型 ${id} 由外部进程提供服务，不支持自动调参评测`)
      const candidates = normalizeEvalCandidates(input.candidates, TUNE_PRESET_IDS.map((preset) => ({ preset })))
      if (candidates.length === 0) throw new Error('没有可评测的候选（需要 preset 或 params）')
      const original = { ...model }
      const wasRunning = supervisor.snapshot(id)?.state === 'running'
      const fetchFn = typeof fetchImpl === 'function' ? fetchImpl : fetch
      let report
      try {
        report = await runTuneEvaluation({
          modelId: id,
          candidates,
          runs: input.runs,
          prompt: input.prompt,
          maxTokens: input.maxTokens,
          saveReport: async (value) => {
            if (!evalReportPath) return
            fs.mkdirSync(path.dirname(evalReportPath), { recursive: true })
            fs.writeFileSync(evalReportPath, JSON.stringify(value, null, 2), 'utf8')
          },
          runCandidate: async (candidate) => {
            let applied
            try {
              applied = await this.tuneApply({
                modelId: id,
                preset: candidate.preset,
                params: candidate.params,
                dryRun: true,
              })
            } catch (error) {
              return { infeasible: true, reason: error?.message ?? String(error) }
            }
            if (!applied.feasible) return { infeasible: true, reason: applied.reason || '显存预算不足', params: applied.params }
            const run = await this.tuneApply({
              modelId: id,
              preset: candidate.preset,
              params: candidate.params,
              start: true,
            })
            if (!run.started) return { ok: false, error: run.startError || '试启动失败', params: run.params }
            const rt = supervisor.snapshot(id)
            if (!rt?.port) return { ok: false, error: '启动后没有可用端口', params: run.params }
            const started = Date.now()
            let body = null
            let response = null
            try {
              response = await fetchFn(`http://127.0.0.1:${rt.port}/v1/chat/completions`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  model: id,
                  messages: [{ role: 'user', content: candidate.prompt }],
                  max_tokens: candidate.maxTokens,
                  temperature: 0,
                  stream: false,
                }),
                signal: AbortSignal.timeout(120000),
              })
              if (!response.ok) throw new Error(`基准请求 HTTP ${response.status}`)
              body = await response.json()
            } catch (error) {
              try { await this.stop(id) } catch { /* ignore */ }
              return { ok: false, error: error?.message ?? String(error), params: run.params }
            }
            const elapsedMs = Date.now() - started
            let peakVramMiB = null
            try {
              const gpu = await tuneDetectGpu({ force: true })
              peakVramMiB = await tuneProcessMemory(rt.pid, gpu?.processes)
            } catch { /* 显存取不到不影响评测 */ }
            try { await this.stop(id) } catch { /* ignore */ }
            const completionTokens = Number(body?.usage?.completion_tokens ?? 0)
            const promptTokens = Number(body?.usage?.prompt_tokens ?? 0)
            const timingSpeed = Number(body?.timings?.predicted_per_second ?? NaN)
            const promptMs = Number(body?.timings?.prompt_ms ?? NaN)
            const tokensPerSec = Number.isFinite(timingSpeed) && timingSpeed > 0
              ? Math.round(timingSpeed * 100) / 100
              : completionTokens > 0 ? Math.round((completionTokens / Math.max(1, elapsedMs - (Number.isFinite(promptMs) ? promptMs : 0))) * 100000) / 100 : null
            return {
              ok: true,
              tokensPerSec,
              ttftMs: Number.isFinite(promptMs) ? Math.round(promptMs) : null,
              peakVramMiB,
              elapsedMs,
              promptTokens,
              completionTokens,
              params: run.params,
            }
          },
        })
      } finally {
        try {
          await this.stop(id)
        } catch { /* ignore */ }
        try {
          await this.saveModel(original)
          if (wasRunning) await this.start(id).catch(() => {})
        } catch (error) {
          log?.(`tune evaluate restore failed: ${error?.message ?? error}`)
        }
      }
      log?.(`tune evaluated: ${id} candidates=${report.candidates.length} best=${report.best?.label ?? 'none'}`)
      return report
    },

    // 给 Agent 看诊断信息：当前参数/预算/实测曲线/信号 + 最近运行历史 + 日志尾部，用于自主决定下一轮调参。
    async tuneDiagnose(payload = {}) {
      const { input, model, id } = tuneTarget(payload)
      const gpu = await tuneGpuOnce()
      const env = await tuneEnvironment(model, gpu)
      const caps = readNativeContextCaps(model)
      const summary = tuneModelSummary(model, env, caps)
      const budgetRaw = tuneBudgetFor(env, model, caps)
      const historyLimit = Math.min(50, Math.max(1, Math.trunc(Number(input.historyLimit ?? input.historyRuns) || 10)))
      const runs = runHistory.list({ modelId: id, limit: historyLimit }).map((run) => compactTuneRun(run, 3))
      const logBytes = Math.min(65536, Math.max(256, Math.trunc(Number(input.logBytes ?? input.bytes) || 8192)))
      const logSummary = tuneLogSummary(id, readTuneLogTail(id, logBytes))
      const logInfo = {
        bytes: logBytes,
        text: logSummary.text,
        lineCount: logSummary.lineCount,
        errorLines: logSummary.errorLines,
        oomSuspected: logSummary.oomSuspected,
        empty: logSummary.lineCount === 0,
      }
      const signals = buildTuneSignals({ model, summary, budgetRaw, runs, logInfo, gpu: env.gpu })
      if (isExternalModel(model)) {
        signals.unshift(`外部模型：${model.baseUrl} 由外部进程管理，本插件不估算/校验其显存，也不修改它的启动参数；请直接调整外部服务。`)
      }
      return {
        model: summary,
        gpu: tuneGpuSummary(env.gpu),
        budget: summary.budget,
        probeCurve: budgetRaw?.probeCurve ?? null,
        signals,
        recentRuns: runs,
        log: logInfo,
        tunables: {
          contextWindow: '2048–1048576 的整数',
          maxTokens: '256–32768 的整数',
          kvType: 'q8_0 / f16',
          flashAttention: 'on / off / auto',
          parallel: '1–8 的整数',
          ngl: '0–999 的整数（整数层数，99 通常表示尽量全部 offload 到 GPU）',
          fit: '布尔值 true / false',
          extraArgs: '字符串数组（首项以 -- 开头，最多 32 项）',
          cpuMoe: '布尔值 true / false；--cpu-moe，全部 MoE 专家权重留 CPU',
          nCpuMoe: '0–999 的整数（>0 生效）；--n-cpu-moe N，前 N 层 MoE 专家放 CPU；与 cpuMoe 互斥',
          moeCacheMiB: '0–1048576 的整数（>0 生效）；--moe-cache-mib N，为 CPU 侧 MoE 专家设 GPU 缓存（MiB）',
          moeCacheCpuShare: '0–1 的数字；--moe-cache-cpu-share F，缓存满后未命中部分由 CPU 计算的比例（需 moeCacheMiB>0）',
          specType: `null 或投机解码类型：${['draft-simple', 'draft-eagle3', 'draft-mtp', 'draft-dflash', 'draft-dspark', 'draft-dflash2', 'draft-lilicorr', 'ngram-simple', 'ngram-map-k', 'ngram-map-k4v', 'ngram-mod', 'ngram-cache'].join(' / ')}（可逗号组合；none/空=关闭）；--spec-type`,
          specDraftModel: '草稿模型 GGUF 路径（-md）；draft-simple/eagle3/dflash/dspark/dflash2/lilicorr 必填，draft-mtp 可选',
          specDraftMax: '1–64 的整数；--spec-draft-n-max N，每轮最多起草 token 数',
          specDraftMin: '0–64 的整数；--spec-draft-n-min N，触发投机解码的最少草稿 token 数',
          specDraftNgl: '0–999 的整数；--spec-draft-ngl N，草稿模型 offload 层数',
          specDraftUbatch: '32–4096 的整数；--spec-draft-n-ubatch N，草稿物理批大小（省显存）',
          specDraftCpuMoe: '布尔值 true / false；--spec-draft-cpu-moe，草稿模型 MoE 专家放 CPU',
          cacheRamMiB: '-1–1048576 的整数；--cache-ram N，主机内存提示缓存上限 MiB（-1 不限 / 0 关闭）',
          ctxCheckpoints: '0–1024 的整数；--ctx-checkpoints N，每路保留的上下文检查点数（0 关闭）',
        },
      }
    },

    async tuneLogs(payload = {}) {
      const { input, id } = tuneTarget(payload)
      const info = tuneLogsFor(id, input)
      return { modelId: id, ...info }
    },

    tuneHistory(payload = {}) {
      const input = payload && typeof payload === 'object' ? payload : {}
      const filterId = String(input.modelId ?? input.id ?? '').trim()
      if (filterId && !findModel(filterId)) {
        const available = getConfig().models.map((model) => model.id)
        throw new Error(`没有这个模型：${filterId}（可用模型：${available.length > 0 ? available.join(', ') : '(无)'}）`)
      }
      const limit = Math.min(100, Math.max(1, Math.trunc(Number(input.limit ?? input.historyLimit) || 20)))
      const requestRaw = input.requestLimit === undefined || input.requestLimit === null || input.requestLimit === '' ? NaN : Number(input.requestLimit)
      const requestLimit = Number.isFinite(requestRaw) ? Math.min(20, Math.max(0, Math.trunc(requestRaw))) : 3
      const runs = runHistory.list({ modelId: filterId || null, limit }).map((run) => compactTuneRun(run, requestLimit))
      return { modelId: filterId || null, limit, runs }
    },

    async modelSearch(payload = {}) {
      return searchModels(payload, { fetchImpl })
    },

    async adoptModelToLibrary(payload = {}) {
      const id = String(payload?.id ?? '').trim()
      if (!MODEL_ID_RE.test(id)) throw new Error('模型 id 不合法')
      const cfg = getConfig()
      const index = cfg.models.findIndex((item) => item.id === id)
      if (index < 0) throw new Error(`没有这个模型：${id}`)
      const model = cfg.models[index]
      if (isExternalModel(model)) throw new Error('外部模型由外部进程提供服务，没有本地 GGUF 文件，无需移入模型库')
      if (isLibraryModelDir(model.gguf, id)) throw new Error('模型已在模型库内，无需移入')
      if (typeof model.gguf !== 'string' || model.gguf.trim().length === 0 || !fs.existsSync(model.gguf)) {
        throw new Error(`找不到模型文件：${model.gguf ?? '(未设置)'}`)
      }
      if (typeof model.mmproj === 'string' && model.mmproj.trim().length > 0 && !fs.existsSync(model.mmproj)) {
        throw localModelsError(ERROR_CODES.MMPROJ_MISSING)
      }
      const rt = supervisor.snapshot(id)
      if (rt.state !== 'stopped' && rt.state !== 'error') await stopWithGpuSettle(supervisor, id, 'config')
      const transfer = payload?.transfer === 'copy' || payload?.transfer === 'link' ? payload.transfer : 'auto'
      const adopted = await adoptModelToLibrary(model, { transfer })
      let nextModel
      try {
        nextModel = validateModel({ ...model, gguf: adopted.gguf, mmproj: adopted.mmproj })
      } catch (error) {
        try { removeLibraryModel(id) } catch { /* best-effort rollback */ }
        throw error
      }
      cfg.models[index] = nextModel
      try {
        saveConfig(cfg)
      } catch (error) {
        cfg.models[index] = model
        try { removeLibraryModel(id) } catch { /* best-effort rollback */ }
        throw error
      }
      notifyModelsUpdated()
      void refreshPreset()
      let removedSourceFiles = []
      if (payload?.removeSource === true) {
        try { removedSourceFiles = await adopted.cleanupSource() } catch { /* 原文件删除失败不影响入库 */ }
      }
      log(`model adopted into library: ${id} copied=${adopted.copied} removedSourceFiles=${removedSourceFiles.length}`)
      return {
        state: await this.getState(),
        adopted: {
          id,
          dir: adopted.dir,
          gguf: adopted.gguf,
          mmproj: adopted.mmproj,
          copied: adopted.copied,
          removedSourceFiles: removedSourceFiles.length,
        },
      }
    },

    async removeLibraryOrphan(payload = {}) {
      if (payload?.confirm !== true) throw new Error('删除孤儿目录需要用户确认（confirm: true）')
      const id = String(payload?.id ?? '').trim()
      if (!MODEL_ID_RE.test(id)) throw new Error('模型 id 不合法')
      const removed = removeOrphanDir(id, { models: getConfig().models })
      if (removed) log(`library orphan removed: ${id}`)
      return { state: await this.getState(), removed }
    },

    async scanOllamaModels() {
      return scanOllamaLibrary()
    },

    async inspectModel(payload = {}) {
      const input = payload && typeof payload === 'object' ? payload : {}
      const kind = input.kind === 'ollama' ? 'ollama' : 'gguf'
      if (kind === 'ollama') {
        const scan = scanOllamaLibrary()
        const wantedId = String(input.id ?? '').trim()
        const wantedManifest = String(input.entry?.manifestPath ?? input.manifestPath ?? '').trim()
        const hit = scan.models.find((item) => (wantedId && item.id === wantedId) || (wantedManifest && item.manifestPath === path.resolve(wantedManifest)))
        if (!hit) throw new Error(`未找到可用的 Ollama 模型：${wantedId || wantedManifest || '(未指定)'}`)
        const inspection = inspectGgufFile(hit.blobs.model, { mmprojPath: hit.blobs.projector })
        return {
          ...inspection,
          kind: 'ollama',
          entry: hit,
          name: hit.name,
          tag: hit.tag,
          ref: hit.ref,
          id: hit.id,
        }
      }
      const file = input.path ?? input.modelPath
      if (typeof file !== 'string' || file.trim().length === 0) throw new Error('缺少 GGUF 文件路径')
      const inspection = inspectGgufFile(file, {
        mmprojPath: input.mmprojPath ?? null,
        autoDetectMmproj: input.autoDetectMmproj !== false,
      })
      return { ...inspection, kind: 'gguf', suggestedName: path.basename(inspection.files.model).replace(/-\d{5}-of-\d{5}\.gguf$/i, '').replace(/\.gguf$/i, '') }
    },

    async importModel(payload = {}) {
      const importJob = ensureImportManager().start(payload && typeof payload === 'object' ? payload : {})
      return { importJob }
    },

    async cancelImport() {
      ensureImportManager().cancel()
      return this.getState()
    },

    async startProbe(payload = {}) {
      const id = String(payload?.id ?? '').trim()
      const probeModel = findModel(id)
      if (probeModel && isExternalModel(probeModel)) {
        throw new Error('外部模型由外部进程提供服务，不支持一键实测（请直接调整外部服务参数）')
      }
      const caps = (() => {
        try {
          const file = findModel(id)?.gguf
          if (typeof file !== 'string' || file.trim().length === 0 || !fs.existsSync(file)) return null
          const value = Number(readGgufMetadata(file)?.contextLength)
          return Number.isFinite(value) && value > 0 ? Math.trunc(value) : null
        } catch {
          return null
        }
      })()
      const probeJob = probeManager.start({ id, nativeContext: caps, minTokensPerSec: payload?.minTokensPerSec })
      return { probeJob }
    },

    async cancelProbe() {
      probeManager.cancel()
      return this.getState()
    },

    async startEngineInstall(payload = {}) {
      engineManager.start({
        version: payload?.version,
        backend: payload?.backend,
        confirm: payload?.confirm === true,
      })
      return this.getState()
    },

    async cancelEngineInstall() {
      engineManager.cancel()
      return this.getState()
    },

    async saveSettings(patch) {
      let cfg = getConfig()
      if (patch.enginePath !== undefined) cfg.enginePath = String(patch.enginePath ?? '').trim()
      if (patch.idleMinutes !== undefined) {
        const value = Number(patch.idleMinutes)
        if (!Number.isFinite(value)) throw new Error('idleMinutes 必须是数字')
        cfg.idleMinutes = Math.min(1440, Math.max(0, Math.trunc(value)))
      }
      if (patch.autoStartOnRequest !== undefined) cfg.autoStartOnRequest = Boolean(patch.autoStartOnRequest)
      if (patch.prewarmEngine !== undefined) cfg.prewarmEngine = Boolean(patch.prewarmEngine)
      if (patch.toolProfiles !== undefined) {
        if (patch.toolProfiles === null) {
          cfg.toolProfiles = {}
        } else if (typeof patch.toolProfiles === 'object' && !Array.isArray(patch.toolProfiles)) {
          const merged = { ...(cfg.toolProfiles ?? {}) }
          const configuredIds = new Set(cfg.models.map((model) => model.id))
          for (const [key, value] of Object.entries(patch.toolProfiles)) {
            if (!TOOL_PROFILE_MODELS.includes(key) && !configuredIds.has(key)) throw new Error(`未知本地模型配置：${key}`)
            if (value === null || value === undefined) {
              delete merged[key]
            } else if (typeof value !== 'object' || Array.isArray(value)) {
              throw new Error(`模型 ${key} 的工具配置必须是对象`)
            } else if (Array.isArray(value.allow) && value.allow.length === 0) {
              // 空 allow 语义 = 删除覆盖、回退默认（面板禁止直接保存空工具集）。
              delete merged[key]
            } else {
              merged[key] = value
            }
          }
          cfg.toolProfiles = normalizeToolProfiles(merged)
        } else {
          throw new Error('toolProfiles 必须是对象')
        }
      }
      if (patch.toolPresets !== undefined) {
        if (!Array.isArray(patch.toolPresets)) throw new Error('toolPresets 必须是数组')
        cfg.toolPresets = normalizeToolPresets(patch.toolPresets)
      }
      if (patch.sectionPresets !== undefined) {
        if (!Array.isArray(patch.sectionPresets)) throw new Error('sectionPresets 必须是数组')
        cfg.sectionPresets = normalizeSectionPresets(patch.sectionPresets)
      }
      cfg = saveConfig(cfg)
      return this.getState()
    },

    async logTail(id, bytes) {
      if (!MODEL_ID_RE.test(id)) throw new Error('模型 id 不合法')
      const size = Math.min(65536, Math.max(0, Number(bytes) || 8192))
      const file = logPath(id)
      try {
        const stat = fs.statSync(file)
        const want = Math.min(size, stat.size)
        if (want === 0) return ''
        const fd = fs.openSync(file, 'r')
        try {
          const buffer = Buffer.allocUnsafe(want)
          fs.readSync(fd, buffer, 0, want, stat.size - want)
          return buffer.toString('utf8')
        } finally {
          fs.closeSync(fd)
        }
      } catch {
        return ''
      }
    },
  }

  return manager
}
