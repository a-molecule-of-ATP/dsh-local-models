// 本地模型 manager：状态装配、模型与设置读写、导入/引擎任务、日志尾部。
// 从 lib/index.js 拆出；对外接口与 bridge 路由保持不变。
import fs from 'node:fs'
import path from 'node:path'
import { listEngineBackends } from './engine-plans.js'
import { runtimeRoot } from './engine-install.js'
import { budgetBasis, estimateModelVram, readGgufMetadata } from './gguf.js'
import { detectGpu, processMemoryMiBForPid } from './gpu.js'
import { predictContextMiB, predictForModel, probeResultsKey } from './probe-results.js'
import { readCatalog } from './catalog.js'
import { ERROR_CODES, ERROR_TEMPLATES, localModelsError } from './error-codes.js'
import {
  inspectGgufFile,
  isLibraryModelDir,
  removeLibraryModel,
  scanOllamaModels as scanOllamaLibrary,
} from './model-library.js'
import { createImportManager } from './import-manager.js'
import { createProbeManager } from './probe-manager.js'
import { logPath, MODEL_ID_RE, normalizeSectionPresets, normalizeToolPresets, normalizeToolProfiles, saveConfig, validateModel } from './store.js'
import { buildWhitelistModels, TOOL_PROFILE_MODELS } from './whitelist.js'

// 切换模型前停掉其它运行/启动中的模型；仅依赖 supervisor，供 manager.start 与 adapter.ensureRunning 共用。
export async function stopOtherModels(supervisor, exceptId) {
  const runtimes = supervisor.listRuntime()
  for (const [id, rt] of Object.entries(runtimes)) {
    if (id === exceptId) continue
    if (rt.state === 'running' || rt.state === 'starting') {
      await supervisor.stop(id)
    }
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
  const free = Number(basis?.basisFreeMiB)
  const predicted = predictForModel(record, { nativeContext: native, freeMiB: Number.isFinite(free) ? free : null })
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
    if (Number.isFinite(free) && base && Number.isFinite(Number(base.weightsMiB))) {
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
      if (fits) overlay.suggestedContextWindow = null
    }
  }
  // 仅在能预测出档位时才覆盖 fitContextWindow（前端「推荐最大」取数处），不动 suggestedContextWindow。
  if (predicted) overlay.fitContextWindow = predicted
  return overlay
}

export function createManager({ ctx, getConfig, log, supervisor, engineManager, importManager: providedImportManager, presetView, refreshPreset, notifyModelsUpdated, readCalibration, readProbeResults, saveProbeResult }) {
  const findModel = (id) => getConfig().models.find((model) => model.id === id)
  const lastUsed = new Map()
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
    stopOtherModels,
    stopModel: (id) => supervisor.stop(id),
    readCalibration: readCalibration || (() => ({})),
    saveProbeResult: saveProbeResult || (async () => {}),
    readFreeMiB: async () => {
      try { const g = await detectGpu(); return g?.freeMiB ?? null } catch { return null }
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
  const manager = {
    lastUsed,
    touch: (id) => lastUsed.set(id, Date.now()),
    async getState(options = {}) {
      const cfg = getConfig()
      const runtimes = supervisor.listRuntime()
      const gpu = await detectGpu({ force: options?.forceGpu === true })
      const runningModelId = Object.entries(runtimes).find(([, rt]) => rt.state === 'running' || rt.state === 'starting')?.[0] ?? null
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
      // 不再加回估算占用；切换模型时先停旧，再重新探测实时空闲校验。
      const calibration = readCalibration()
      const probeResults = readProbeResults ? readProbeResults() : {}
      const basis = budgetBasis(gpu)
      // 面板实测按 PID 取数：先 nvidia-smi，取不到（消费级 WDDM 恒 N/A）再惰性回落 Windows PDH。
      const measuredByPid = new Map()
      for (const model of cfg.models) {
        const runtime = runtimes[model.id] ?? supervisor.snapshot(model.id)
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
          runtimeRoot: runtimeRoot(),
          managed: engineManager.managed(),
          job: engineManager.snapshot(),
          backends: listEngineBackends(),
        },
        importJob: importManager ? importManager.snapshot() : null,
        probeJob: probeManager.snapshot(),
        gpu,
        preset: presetView(),
        idleMinutes: cfg.idleMinutes,
        autoStartOnRequest: cfg.autoStartOnRequest,
        toolProfiles: cfg.toolProfiles ?? {},
        whitelist: {
          models: buildWhitelistModels(cfg.models),
          catalog: readCatalog(),
          toolPresets: cfg.toolPresets ?? [],
          sectionPresets: cfg.sectionPresets ?? [],
        },
        models: cfg.models.map((model) => {
          const runtime = runtimes[model.id] ?? supervisor.snapshot(model.id)
          const caps = ggufCapabilitiesOf(model)
          const isActive = runningModelId === model.id ||
            runtime.state === 'running' || runtime.state === 'starting' || runtime.state === 'stopping'
          // 运行中模型已由 llama-server 实际占用显存（已在 nvidia-smi 实时空闲里扣除），
          // 不再套用「全量 offload 静态估算 vs 实时空闲」的启动预算判定，避免假超限；
          // 只展示按 PID 查询的进程实测占用。
          const measuredTotalMiB = runtime.pid !== null && runtime.pid !== undefined
            ? measuredByPid.get(runtime.pid) ?? null
            : null
          const budget = isActive
            ? {
                running: true,
                measuredTotalMiB,
                estimatedMiB: null,
                fits: null,
                strictFits: null,
                headroomMiB: null,
                fitContextWindow: null,
                suggestedContextWindow: null,
                freeMiB: gpu?.freeMiB ?? null,
                totalMiB: gpu?.totalMiB ?? null,
                note: '模型运行中，显存由 llama-server 实际占用；停止后再按实时空闲估算启动预算。',
              }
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
            mmprojExists: fileExists(model.mmproj),
            nativeContextLength: caps ? caps.nativeContextLength : null,
            budget,
            runtime,
          }
        }),
      }
    },

    async start(id) {
      const model = findModel(id)
      if (!model) throw new Error(`没有这个模型：${id}`)
      if (model.vision === true && typeof model.mmproj === 'string' && model.mmproj.trim().length > 0) {
        let exists = false
        try {
          exists = fs.existsSync(model.mmproj)
        } catch {
          exists = false
        }
        if (!exists) throw localModelsError(ERROR_CODES.MMPROJ_MISSING)
      }
      // 切换模型时先停掉其它运行中的模型，再按停完后的实时空闲显存校验；
      // 若顺序颠倒，运行中模型占用的显存会被算进「空闲不足」，导致连重启当前模型都被误拒。
      await stopOtherModels(supervisor, id)
      const calibration = readCalibration()
      let estimate = estimateModelVram(model, await detectGpu({ force: true }), { calibration })
      if (estimate.fits === false) {
        // 进程退出后显存释放可能有短暂延迟，等 400ms 再强制重探测一次。
        await new Promise((resolve) => setTimeout(resolve, 400))
        estimate = estimateModelVram(model, await detectGpu({ force: true }), { calibration })
      }
      if (estimate.fits === false) {
        throw localModelsError(ERROR_CODES.VRAM_INSUFFICIENT, {
          estimatedMiB: estimate.estimatedMiB,
          freeMiB: estimate.freeMiB,
        })
      }
      lastUsed.set(id, Date.now())
      return supervisor.start(model)
    },

    async stop(id) {
      if (id === undefined) {
        await supervisor.stopAll()
        return
      }
      if (!MODEL_ID_RE.test(id)) throw new Error('模型 id 不合法')
      await supervisor.stop(id)
    },

    async saveModel(input) {
      const model = validateModel(input)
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
      const cfg = getConfig()
      const rt = supervisor.snapshot(model.id)
      if (rt.state !== 'stopped' && rt.state !== 'error') await supervisor.stop(model.id)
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
      const rt = supervisor.snapshot(id)
      if (rt.state !== 'stopped' && rt.state !== 'error') await supervisor.stop(id)
      // 仅当 gguf 位于本插件模型库 models/<id>/ 且显式要求时清理文件；外部路径只删配置项。
      if (options?.removeFiles === true && isLibraryModelDir(target.gguf, id)) {
        const removed = removeLibraryModel(id)
        if (removed) log(`removed library model: ${id}`)
      }
      cfg.models = cfg.models.filter((model) => model.id !== id)
      saveConfig(cfg)
      notifyModelsUpdated()
      void refreshPreset()
      return this.getState()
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
