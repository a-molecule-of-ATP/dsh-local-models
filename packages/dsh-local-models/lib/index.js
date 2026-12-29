import fs from 'node:fs'
import path from 'node:path'
import { Config, resolveConfig } from './config.js'
import { createAdapter, PROVIDER_ID } from './adapter.js'
import { createBridgeRoutes } from './bridge.js'
import { detectGpu, invalidateGpuCache, processMemoryMiBForPid } from './gpu.js'
import { createRunHistory, runParamsOf } from './run-history.js'
import { calibrationKey } from './gguf.js'
import { rotateIfLarge } from './logrotate.js'
import { createSupervisor } from './supervisor.js'
import { createEngineManager } from './engine-manager.js'
import { createImportManager } from './import-manager.js'
import { configPath, isExternalModel, loadConfig, normalizeConfig, saveConfig, stateDir } from './store.js'
import { createManager } from './manager.js'
import { createPresetSync } from './preset-sync.js'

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
  const lastModelPath = () => path.join(stateDir(), 'last-model.json')
  const readLastModelId = () => {
    try {
      const raw = JSON.parse(fs.readFileSync(lastModelPath(), 'utf8'))
      return typeof raw?.modelId === 'string' && raw.modelId.trim() ? raw.modelId.trim() : null
    } catch {
      return null
    }
  }
  const rememberLastModel = (modelId) => {
    if (!modelId) return
    try {
      fs.mkdirSync(stateDir(), { recursive: true })
      fs.writeFileSync(lastModelPath(), JSON.stringify({ modelId, at: new Date().toISOString() }, null, 2), 'utf8')
    } catch {
      /* best-effort */
    }
  }
  const runHistory = createRunHistory({ filePath: path.join(stateDir(), 'run-history.json') })
  const activeRuns = new Map()
  let lastVramSampleAt = 0
  const recordLifecycle = (event) => {
    if (!event || typeof event !== 'object' || event.recordHistory === false) return
    try {
      const modelId = typeof event.modelId === 'string' ? event.modelId : (event.model?.id ?? '')
      if (!modelId) return
      if (event.type === 'started') {
        if (event.origin !== 'probe') rememberLastModel(modelId)
        const id = runHistory.startRun({
          modelId,
          modelName: event.model?.name || modelId,
          origin: event.origin || 'manual',
          startedAt: new Date(event.at || Date.now()).toISOString(),
          params: runParamsOf(event.model),
          peakVramMiB: event.peakVramMiB,
        })
        if (id) activeRuns.set(modelId, id)
        return
      }
      if (event.type === 'start-failed') {
        if (activeRuns.has(modelId)) return
        runHistory.recordStartFailure({
          modelId,
          modelName: event.model?.name || modelId,
          origin: event.origin || 'manual',
          params: runParamsOf(event.model),
          error: String(event.error ?? '启动失败'),
        })
        return
      }
      if (event.type === 'stopped' || event.type === 'crashed') {
        const activeId = activeRuns.get(modelId)
        if (!activeId) return
        activeRuns.delete(modelId)
        const endedAt = new Date(event.at || Date.now()).toISOString()
        if (event.type === 'stopped') {
          runHistory.finishRun(activeId, {
            status: 'stopped',
            stopReason: event.reason || 'user',
            endedAt,
          })
        } else {
          runHistory.finishRun(activeId, {
            status: 'crashed',
            stopReason: 'crashed',
            error: String(event.error ?? 'llama-server 意外退出'),
            endedAt,
          })
        }
      }
    } catch (error) {
      log(`run history failed: ${error?.message ?? error}`)
    }
  }
  const supervisor = createSupervisor({
    getEnginePath: () => getConfig().enginePath,
    onCalibration: saveCalibration,
    onLifecycle: recordLifecycle,
  })
  let disposed = false

  // 一键实测曲线成果：按「模型 id + 去 ctx 参数签名」存到 stateDir/probe-results.json，
  // 换上下文或换空闲显存时直接复用曲线预测，无需重测；仅模型/参数/原生上限变化才重测。
  const probeResultsPath = () => path.join(stateDir(), 'probe-results.json')
  const readProbeResults = () => {
    try {
      const raw = JSON.parse(fs.readFileSync(probeResultsPath(), 'utf8'))
      return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
    } catch {
      return {}
    }
  }
  const saveProbeResult = (record) => {
    if (!record || typeof record !== 'object' || !record.signature) return
    try {
      const all = readProbeResults()
      all[record.signature] = record
      fs.mkdirSync(stateDir(), { recursive: true })
      fs.writeFileSync(probeResultsPath(), JSON.stringify(all, null, 2), 'utf8')
      log(`probe curve saved: ${record.signature} points=${record.pointCount} maxCtx=${record.maxFeasibleContext}`)
    } catch (error) {
      log(`probe curve save failed: ${error?.message ?? error}`)
    }
  }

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

  const importManager = createImportManager({
    getConfig,
    log,
    saveModel: (model) => manager.saveModel(model),
  })

  const findModel = (id) => getConfig().models.find((model) => model.id === id)

  const presetSync = createPresetSync({ ctx, getConfig, log })
  const manager = createManager({
    ctx,
    getConfig,
    log,
    supervisor,
    engineManager,
    importManager,
    presetView: presetSync.view,
    refreshPreset: presetSync.refresh,
    readCalibration,
    readProbeResults,
    saveProbeResult,
    runHistory,
    notifyModelsUpdated,
  })

  // 参数预设/一键调优服务：供独立插件包 dsh-local-tune 的 agent 工具注入调用。
  // 使用 ctx.provide 注册为 Cordis 服务，dsh-local-models 停用/卸载时自动回收。
  let releaseTunerService = null
  try {
    if (typeof ctx.provide === 'function') {
      releaseTunerService = ctx.provide('localModelsTuner', {
        list: (payload) => manager.tuneList(payload),
        diagnose: (payload) => manager.tuneDiagnose(payload),
        logs: (payload) => manager.tuneLogs(payload),
        history: (payload) => manager.tuneHistory(payload),
        preview: (payload) => manager.tunePreview(payload),
        apply: (payload) => manager.tuneApply(payload),
      })
      log('localModelsTuner service provided')
    }
  } catch (error) {
    log(`localModelsTuner provide failed: ${error?.message ?? error}`)
  }

  function notifyModelsUpdated() {
    try {
      if (typeof ctx.emit === 'function') ctx.emit('llm/models-updated', PROVIDER_ID)
    } catch {
      /* best-effort */
    }
  }

  const ensureRunning = async (id) => {
    return manager.ensureRunning(id)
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
    touch: manager.touch,
    attachments,
    log,
    recordRequest: (modelId, metrics) => {
      const runId = activeRuns.get(modelId)
      if (!runId) return
      runHistory.addRequest(runId, metrics)
      // 请求结束后异步采样一次该 PID 的实测显存，更新本次运行的显存峰值（不阻塞对话）。
      void (async () => {
        try {
          const now = Date.now()
          if (now - lastVramSampleAt < 1000) return
          lastVramSampleAt = now
          const rt = supervisor.snapshot(modelId)
          if (!rt || rt.pid === null || rt.pid === undefined) return
          const gpu = await detectGpu({ force: true })
          const mib = await processMemoryMiBForPid(rt.pid, gpu?.processes, { force: true })
          if (mib !== null && mib !== undefined) runHistory.noteVram(runId, mib)
        } catch {
          /* 显存采样失败不影响性能记录 */
        }
      })()
    },
  })

  log('before registerAdapter')
  const registration = ctx.llm.registerAdapter([PROVIDER_ID], adapter)
  log('after registerAdapter')

  // 注册「本地模型」会话 preset（含 compaction modelPolicies）；agentPresets 可能稍后才就绪，用 inject 兜底。
  try {
    if (presetSync.serviceAvailable()) void presetSync.refresh()
    else if (typeof ctx.inject === 'function') ctx.inject(['agentPresets'], () => { void presetSync.refresh() })
    else log('local preset skipped: agentPresets unavailable')
  } catch (error) {
    log(`local preset boot failed: ${error?.message ?? error}`)
  }
  presetSync.registerHooks()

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
      const since = manager.lastUsed.get(model.id) ?? rt.startedAt ?? now
      if (now - since >= cfg.idleMinutes * 60 * 1000) {
        void supervisor.stop(model.id, 'idle').then(() => invalidateGpuCache(), () => {})
      }
    }
  }, 30000)
  if (typeof idleTimer.unref === 'function') idleTimer.unref()

  // 可选预热：DSH 启动后若开启了 prewarmLastModel，提前拉起上次运行过的托管模型，
  // 首条消息无需再等 llama-server 冷启动。失败只记日志，不影响后续按需启动。
  let prewarmStarted = false
  let prewarmTimer = null
  const prewarmLastModel = async () => {
    if (prewarmStarted || disposed) return
    prewarmStarted = true
    try {
      const cfg = getConfig()
      if (cfg.prewarmLastModel !== true) return
      const modelId = readLastModelId()
      if (!modelId) return
      const model = cfg.models.find((item) => item.id === modelId)
      if (!model || isExternalModel(model)) return
      if (!cfg.enginePath || !fs.existsSync(cfg.enginePath)) {
        log(`prewarm skipped: engine missing (${modelId})`)
        return
      }
      if (!model.gguf || !fs.existsSync(model.gguf)) {
        log(`prewarm skipped: model file missing (${modelId})`)
        return
      }
      const rt = supervisor.snapshot(modelId)
      if (rt.state === 'running' || rt.state === 'starting') return
      log(`prewarm start: ${modelId}`)
      await manager.start(modelId, { origin: 'prewarm' })
      log(`prewarm ready: ${modelId}`)
    } catch (error) {
      log(`prewarm failed: ${error?.message ?? error}`)
    }
  }
  if (typeof ctx.on === 'function') {
    try {
      ctx.on('ready', () => { void prewarmLastModel() })
    } catch {
      /* optional ready hook */
    }
  }
  prewarmTimer = setTimeout(() => { void prewarmLastModel() }, 3000)
  if (typeof prewarmTimer.unref === 'function') prewarmTimer.unref()

  const dispose = () => {
    if (disposed) return
    disposed = true
    log('dispose start')
    clearInterval(idleTimer)
    if (prewarmTimer) clearTimeout(prewarmTimer)
    try {
      if (typeof releaseTunerService === 'function') releaseTunerService()
    } catch {
      /* ignore */
    }
    engineManager.dispose()
    importManager.dispose()
    void supervisor.stopAll('shutdown').catch(() => {})
    void presetSync.dispose().then(() => log('local preset released'))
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
