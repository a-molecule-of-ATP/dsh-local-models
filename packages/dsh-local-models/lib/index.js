import fs from 'node:fs'
import path from 'node:path'
import { Config, resolveConfig } from './config.js'
import { createAdapter, PROVIDER_ID } from './adapter.js'
import { createBridgeRoutes } from './bridge.js'
import { readCatalog } from './catalog.js'
import { detectGpu, gpuProcessMemoryMiB } from './gpu.js'
import { budgetBasis, calibrationKey, estimateModelVram, readGgufMetadata } from './gguf.js'
import { rotateIfLarge } from './logrotate.js'
import { createSupervisor } from './supervisor.js'
import { listEngineBackends } from './engine-plans.js'
import { createEngineManager } from './engine-manager.js'
import { runtimeRoot } from './engine-install.js'
import { ERROR_CODES, ERROR_TEMPLATES, localModelsError } from './error-codes.js'
import {
  importLocalGguf,
  importOllamaModel,
  inspectGgufFile,
  isLibraryModelDir,
  removeLibraryModel,
  scanOllamaModels as scanOllamaLibrary,
} from './model-library.js'
import { configPath, loadConfig, logPath, MODEL_ID_RE, normalizeConfig, normalizeSectionPresets, normalizeToolPresets, normalizeToolProfiles, saveConfig, stateDir, validateModel } from './store.js'
import { buildWhitelistModels, TOOL_PROFILE_MODELS } from './whitelist.js'

export const name = 'dsh-local-models'
export const inject = ['llm']
export { Config }

export function apply(ctx, config) {
  const pluginLog = () => path.join(stateDir(), 'plugin.log')
  const log = (line) => {
    try {
      fs.mkdirSync(stateDir(), { recursive: true })
      rotateIfLarge(pluginLog(), 2 * 1024 * 1024)
      fs.appendFileSync(pluginLog(), `[${new Date().toISOString()}] ${line}\n`, 'utf8')
    } catch {
      /* logging must never break the plugin */
    }
  }
  log('apply start')
  try {
    const settings = typeof ctx.get === 'function' ? ctx.get('settings') : undefined
    const rows = settings?.describe?.(undefined)
    const row = Array.isArray(rows) ? rows.find((item) => item?.ns === 'compaction-basic') : undefined
    log(`compaction runtime config: ${JSON.stringify(row ?? null)}`)
  } catch (error) {
    log(`compaction runtime config read failed: ${error?.message ?? error}`)
  }
  const liveConfig = () => normalizeConfig(resolveConfig(config))

  const getConfig = () => {
    if (fs.existsSync(configPath())) return loadConfig()
    const live = liveConfig()
    return live.enginePath.length > 0 || live.models.length > 0 ? live : loadConfig()
  }

  // llama-server 启动日志实测校准：按「模型 + 参数签名」存到 stateDir/calibration.json，预算优先用实测值。
  const calibrationPath = () => path.join(stateDir(), 'calibration.json')
  const readCalibration = () => {
    try {
      const raw = JSON.parse(fs.readFileSync(calibrationPath(), 'utf8'))
      return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
    } catch {
      return {}
    }
  }
  const saveCalibration = ({ model, calibration }) => {
    if (!model || !calibration || typeof calibration !== 'object') return
    try {
      const entry = {
        ...calibration,
        contextWindow: Math.trunc(Number(model.contextWindow) || 0),
        recordedAt: new Date().toISOString(),
      }
      const all = readCalibration()
      all[calibrationKey(model)] = entry
      fs.mkdirSync(stateDir(), { recursive: true })
      fs.writeFileSync(calibrationPath(), JSON.stringify(all, null, 2), 'utf8')
      log(`vram calibration saved: ${calibrationKey(model)} ${JSON.stringify(entry)}`)
    } catch (error) {
      log(`vram calibration save failed: ${error?.message ?? error}`)
    }
  }
  const supervisor = createSupervisor({ getEnginePath: () => getConfig().enginePath, onCalibration: saveCalibration })
  const lastUsed = new Map()
  let disposed = false

  const engineManager = createEngineManager({
    getConfig,
    log,
    saveEnginePath: (exePath) => {
      const cfg = getConfig()
      cfg.enginePath = exePath
      saveConfig(cfg)
      log(`enginePath updated to managed runtime: ${exePath}`)
    },
  })

  const findModel = (id) => getConfig().models.find((model) => model.id === id)

  const stopOtherModels = async (exceptId) => {
    const runtimes = supervisor.listRuntime()
    for (const [id, rt] of Object.entries(runtimes)) {
      if (id === exceptId) continue
      if (rt.state === 'running' || rt.state === 'starting') {
        await supervisor.stop(id)
      }
    }
  }

  const manager = {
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
      // 读取 GGUF 元数据里的原生上下文长度（如 qwen3.5-4b 的 262144），用于界面标注，不影响已保存配置。
      const nativeContextLengthOf = (model) => {
        try {
          if (typeof model.gguf !== 'string' || model.gguf.trim().length === 0) return null
          if (!fs.existsSync(model.gguf)) return null
          const meta = readGgufMetadata(model.gguf)
          const value = Number(meta?.contextLength)
          return Number.isFinite(value) && value > 0 ? Math.trunc(value) : null
        } catch {
          return null
        }
      }
      // 预算一律按当前实时空闲显存估算：运行中 llama-server 的占用已在 nvidia-smi 中扣过，
      // 不再加回估算占用；切换模型时先停旧，再重新探测实时空闲校验。
      const calibration = readCalibration()
      const basis = budgetBasis(gpu)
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
        gpu,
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
          const isActive = runningModelId === model.id ||
            runtime.state === 'running' || runtime.state === 'starting' || runtime.state === 'stopping'
          // 运行中模型已由 llama-server 实际占用显存（已在 nvidia-smi 实时空闲里扣除），
          // 不再套用「全量 offload 静态估算 vs 实时空闲」的启动预算判定，避免假超限；
          // 只展示按 PID 查询的进程实测占用。
          const measuredTotalMiB = runtime.pid !== null && runtime.pid !== undefined
            ? gpuProcessMemoryMiB(runtime.pid, gpu?.processes)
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
            : {
                ...estimateModelVram(model, basis.gpu, { calibration }),
                basisFreeMiB: basis.basisFreeMiB,
                liveFreeMiB: basis.liveFreeMiB,
              }
          return {
            ...model,
            mmprojExists: fileExists(model.mmproj),
            nativeContextLength: nativeContextLengthOf(model),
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
      await stopOtherModels(id)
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
      const input = payload && typeof payload === 'object' ? payload : {}
      const kind = input.kind === 'ollama' ? 'ollama' : 'gguf'
      const cfg = getConfig()
      const takenIds = cfg.models.map((model) => model.id)
      const copyRaw = input.copy !== undefined ? input.copy : input.transfer
      const transfer = copyRaw === true || copyRaw === 'copy'
        ? 'copy'
        : copyRaw === 'link'
          ? 'link'
          : 'auto'
      const common = {
        id: typeof input.id === 'string' ? input.id.trim() : undefined,
        name: typeof input.name === 'string' ? input.name.trim() : undefined,
        profileId: input.profileId,
        transfer,
        takenIds,
      }
      let result
      if (kind === 'ollama') {
        let entry = input.entry && typeof input.entry === 'object' ? input.entry : null
        if (!entry && typeof input.manifestPath === 'string' && input.manifestPath.trim()) entry = { manifestPath: input.manifestPath.trim() }
        if (!entry) {
          const wantedId = String(input.id ?? '').trim()
          const hit = scanOllamaLibrary().models.find((item) => item.id === wantedId)
          if (hit) entry = hit
        }
        if (!entry) throw new Error('缺少 Ollama 模型条目（先扫描并选择要导入的模型）')
        result = await importOllamaModel(entry, common)
      } else {
        const modelPath = input.path ?? input.modelPath
        if (typeof modelPath !== 'string' || modelPath.trim().length === 0) throw new Error('缺少 GGUF 文件路径')
        result = await importLocalGguf({
          modelPath,
          mmprojPath: input.mmprojPath ?? null,
          autoDetectMmproj: input.autoDetectMmproj !== false,
        }, common)
      }
      try {
        await this.saveModel(result.model)
      } catch (error) {
        try { if (isLibraryModelDir(result.model.gguf, result.id)) removeLibraryModel(result.id) } catch { /* best-effort rollback */ }
        throw error
      }
      const state = await this.getState()
      log(`model imported: ${result.id} (${kind}, copied=${result.copied === true})`)
      return {
        state,
        model: result.model,
        imported: {
          id: result.id,
          dir: result.dir,
          copied: result.copied === true,
          kind,
          name: result.model.name,
        },
      }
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

  function notifyModelsUpdated() {
    try {
      if (typeof ctx.emit === 'function') ctx.emit('llm/models-updated', PROVIDER_ID)
    } catch {
      /* best-effort */
    }
  }

  const ensureRunning = async (id) => {
    const cfg = getConfig()
    const model = cfg.models.find((item) => item.id === id)
    if (!model) throw new Error(`没有这个模型：${id}`)
    const rt = supervisor.snapshot(id)
    if (rt.state === 'running') return { port: rt.port, contextWindow: rt.contextWindow }
    if (rt.state === 'starting') {
      const started = await supervisor.start(model)
      return { port: started.port, contextWindow: started.contextWindow }
    }
    if (cfg.autoStartOnRequest === false) {
      throw new Error('模型未启动：请在插件页「本地模型」里点击启动，或开启「首条消息自动启动」')
    }
    await stopOtherModels(id)
    const started = await supervisor.start(model)
    return { port: started.port, contextWindow: started.contextWindow }
  }

  let attachments
  try {
    attachments = typeof ctx.get === 'function' ? ctx.get('attachments') : undefined
  } catch {
    attachments = undefined
  }

  const adapter = createAdapter({
    listModels: () => getConfig().models,
    getModel: findModel,
    ensureRunning,
    touch: (id) => lastUsed.set(id, Date.now()),
    attachments,
    log,
  })

  log('before registerAdapter')
  const registration = ctx.llm.registerAdapter([PROVIDER_ID], adapter)
  log('after registerAdapter')

  try {
    if (typeof ctx.llm.registerConfigurableProviders === 'function') {
      const ns = (() => {
        try {
          return ctx.fiber?.entry?.options?.id ?? 'local-models'
        } catch {
          return 'local-models'
        }
      })()
      ctx.llm.registerConfigurableProviders([
        { provider: PROVIDER_ID, displayName: '本地模型（llama.cpp）', settingsNs: ns, settingsPath: [] },
      ])
    }
  } catch {
    /* optional directory row */
  }

  // Bridge routes (loopback-guarded POST endpoints; see docs/CONTRACT-phase1.md).
  // Register both eagerly (when the service is already available) and via injection;
  // the flag prevents duplicate route registration.
  let bridgeRegistered = false
  const registerBridge = (sctx) => {
    const ws = sctx?.webServer
    if (!ws || typeof ws.register !== 'function') {
      log('bridge: webServer unavailable')
      return
    }
    if (bridgeRegistered) return
    try {
      const routes = createBridgeRoutes(manager)
      if (typeof sctx.effect === 'function') sctx.effect(() => routes.map((route) => ws.register(route)))
      else for (const route of routes) ws.register(route)
      bridgeRegistered = true
      log(`bridge registered: ${routes.length} routes`)
    } catch (error) {
      log(`bridge register failed: ${error?.stack ?? error}`)
    }
  }
  try {
    const ws = typeof ctx.get === 'function' ? ctx.get('webServer') : undefined
    if (ws) registerBridge({ webServer: ws, effect: ctx.effect?.bind(ctx) })
  } catch (error) {
    log(`bridge eager lookup failed: ${error?.stack ?? error}`)
  }
  if (!bridgeRegistered && typeof ctx.inject === 'function') {
    try {
      ctx.inject(['webServer'], registerBridge)
      log('bridge injection scheduled')
    } catch (error) {
      log(`bridge inject failed: ${error?.stack ?? error}`)
    }
  }
  if (!bridgeRegistered && typeof ctx.on === 'function') {
    try {
      ctx.on('ready', () => {
        if (bridgeRegistered) return
        try {
          const ws = typeof ctx.get === 'function' ? ctx.get('webServer') : undefined
          if (ws) registerBridge({ webServer: ws, effect: ctx.effect?.bind(ctx) })
        } catch (error) {
          log(`bridge ready retry failed: ${error?.stack ?? error}`)
        }
      })
      log('bridge ready retry scheduled')
    } catch (error) {
      log(`bridge ready hook failed: ${error?.stack ?? error}`)
    }
  }

  const idleTimer = setInterval(() => {
    if (disposed) return
    const cfg = getConfig()
    if (!(cfg.idleMinutes > 0)) return
    const now = Date.now()
    for (const model of cfg.models) {
      const rt = supervisor.snapshot(model.id)
      if (rt.state !== 'running') continue
      const since = lastUsed.get(model.id) ?? rt.startedAt ?? now
      if (now - since >= cfg.idleMinutes * 60 * 1000) {
        void supervisor.stop(model.id).catch(() => {})
      }
    }
  }, 30000)
  if (typeof idleTimer.unref === 'function') idleTimer.unref()

  const dispose = () => {
    if (disposed) return
    disposed = true
    clearInterval(idleTimer)
    engineManager.dispose()
    void supervisor.stopAll().catch(() => {})
    try {
      if (typeof registration === 'function') registration()
      else if (typeof registration?.dispose === 'function') registration.dispose()
    } catch {
      /* ignore */
    }
  }
  log('apply complete')
  if (typeof ctx.effect === 'function') ctx.effect(() => dispose)
  else if (typeof ctx.on === 'function') ctx.on('dispose', dispose)
}
