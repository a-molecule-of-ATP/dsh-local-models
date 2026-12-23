import fs from 'node:fs'
import path from 'node:path'
import { Config, resolveConfig } from './config.js'
import { createAdapter, PROVIDER_ID } from './adapter.js'
import { createBridgeRoutes } from './bridge.js'
import { readCatalog } from './catalog.js'
import { detectGpu } from './gpu.js'
import { budgetBasis, estimateModelVram } from './gguf.js'
import { rotateIfLarge } from './logrotate.js'
import { createSupervisor } from './supervisor.js'
import { listEngineBackends } from './engine-plans.js'
import { createEngineManager } from './engine-manager.js'
import { runtimeRoot } from './engine-install.js'
import { configPath, loadConfig, logPath, MODEL_ID_RE, normalizeConfig, normalizeSectionPresets, normalizeToolPresets, normalizeToolProfiles, saveConfig, stateDir, TOOL_PROFILE_MODELS, validateModel } from './store.js'
import { WHITELIST_MODELS } from './whitelist.js'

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

  const supervisor = createSupervisor({ getEnginePath: () => getConfig().enginePath })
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
    async getState() {
      const cfg = getConfig()
      const runtimes = supervisor.listRuntime()
      const gpu = await detectGpu()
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
      // 预算按“没有本地模型运行时的空闲显存”估算：切换模型会先停旧再起新。
      // 只把本插件正在运行的模型占用加回；gpu 顶层仍保留实时值供引擎卡展示。
      const runningModel = runningModelId ? cfg.models.find((model) => model.id === runningModelId) : undefined
      const basis = budgetBasis(gpu, runningModel ?? null)
      return {
        version: 1,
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
          models: WHITELIST_MODELS.map((item) => ({
            id: item.id,
            label: item.label,
            defaultAllow: [...item.defaultAllow],
            defaultKeepMeta: [...item.defaultKeepMeta],
          })),
          catalog: readCatalog(),
          toolPresets: cfg.toolPresets ?? [],
          sectionPresets: cfg.sectionPresets ?? [],
        },
        models: cfg.models.map((model) => ({
          ...model,
          budget: {
            ...estimateModelVram(model, basis.gpu),
            basisFreeMiB: basis.basisFreeMiB,
            liveFreeMiB: basis.liveFreeMiB,
          },
          runtime: runtimes[model.id] ?? supervisor.snapshot(model.id),
        })),
      }
    },

    async start(id) {
      const model = findModel(id)
      if (!model) throw new Error(`没有这个模型：${id}`)
      await stopOtherModels(id)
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

    async deleteModel(id) {
      if (!MODEL_ID_RE.test(id)) throw new Error('模型 id 不合法')
      const cfg = getConfig()
      const rt = supervisor.snapshot(id)
      if (rt.state !== 'stopped' && rt.state !== 'error') await supervisor.stop(id)
      const before = cfg.models.length
      cfg.models = cfg.models.filter((model) => model.id !== id)
      if (cfg.models.length === before) throw new Error(`没有这个模型：${id}`)
      saveConfig(cfg)
      notifyModelsUpdated()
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
          for (const [key, value] of Object.entries(patch.toolProfiles)) {
            if (!TOOL_PROFILE_MODELS.includes(key)) throw new Error(`未知本地模型配置：${key}`)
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
