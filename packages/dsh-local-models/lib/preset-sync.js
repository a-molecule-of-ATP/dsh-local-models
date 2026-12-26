// 「本地模型」会话 preset：运行时注册 + 按模型自动切换。
// 从 lib/index.js 拆出，保持对外行为不变；index.js 只负责装配与生命周期。
import {
  buildLocalPresetDefinition,
  LOCAL_PRESET_ID,
  LOCAL_PRESET_NAME,
  LOCAL_PRESET_PROVIDER,
} from './local-preset.js'

export function createPresetSync({ ctx, getConfig, log }) {
  // 「本地模型」会话 preset：运行时通过 agentPresets 服务注册，compaction-basic 的
  // modelPolicies 随本地模型配置重建；不改用户 profile、不动官方 preset。
  const presetState = { registered: false, error: null }
  let unregisterPreset = null
  let presetChain = Promise.resolve()
  // HMR 重载时旧实例的清理可能晚于新实例 apply，用跨模块实例的全局槽兜底注销旧定义。
  const PRESET_UNREGISTER_SLOT = Symbol.for('dsh-local-models.preset-unregister')
  const takeStoredUnregister = () => {
    try {
      const fn = globalThis[PRESET_UNREGISTER_SLOT]
      if (typeof fn === 'function') {
        globalThis[PRESET_UNREGISTER_SLOT] = null
        return fn
      }
    } catch {
      /* ignore */
    }
    return null
  }
  const storeUnregister = (fn) => {
    try {
      globalThis[PRESET_UNREGISTER_SLOT] = typeof fn === 'function' ? fn : null
    } catch {
      /* ignore */
    }
  }
  const clearStoredUnregister = (onlyIf) => {
    try {
      if (globalThis[PRESET_UNREGISTER_SLOT] === onlyIf) globalThis[PRESET_UNREGISTER_SLOT] = null
    } catch {
      /* ignore */
    }
  }
  // 只注销本实例自己注册的定义；不碰 global 槽里可能已被新实例替换的新定义。
  const releaseLocalPreset = async () => {
    const local = unregisterPreset
    unregisterPreset = null
    if (typeof local === 'function') {
      try {
        await local()
      } catch {
        /* ignore */
      }
      clearStoredUnregister(local)
    }
    presetState.registered = false
  }
  // 重新注册前：清掉本实例与遗留在 global 槽里的旧定义（HMR 旧实例未及清理时）。
  const releasePresetForRefresh = async () => {
    await releaseLocalPreset()
    const stale = takeStoredUnregister()
    if (typeof stale === 'function') {
      try {
        await stale()
      } catch {
        /* ignore */
      }
    }
  }
  const agentPresetsService = () => {
    try {
      return typeof ctx.get === 'function' ? ctx.get('agentPresets') : undefined
    } catch {
      return undefined
    }
  }
  const agentsService = () => {
    try {
      return typeof ctx.get === 'function' ? ctx.get('agents') : undefined
    } catch {
      return undefined
    }
  }
  const refreshPreset = () => {
    presetChain = presetChain.then(async () => {
      const svc = agentPresetsService()
      if (!svc || typeof svc.register !== 'function') {
        presetState.registered = false
        presetState.error = '未找到 agentPresets 服务'
        return
      }
      try {
        await releasePresetForRefresh()
        const definition = buildLocalPresetDefinition(getConfig().models)
        let registerError = null
        try {
          unregisterPreset = await svc.register(definition)
        } catch (error) {
          registerError = error
        }
        // 自愈：HMR 丢弃旧实例且未执行其注销时（旧代码无全局槽），本 id 会残留定义；
        // 若注册报重复且注册表暴露 definitions，删掉同 id 残留后重试一次。
        if (registerError && /Duplicate agent preset/i.test(String(registerError?.message ?? registerError))) {
          const defs = svc.definitions
          if (defs && typeof defs.has === 'function' && defs.has(LOCAL_PRESET_ID) && typeof defs.delete === 'function') {
            defs.delete(LOCAL_PRESET_ID)
            log('local preset stale definition dropped')
            registerError = null
            try {
              unregisterPreset = await svc.register(definition)
            } catch (error) {
              registerError = error
            }
          }
        }
        if (registerError) throw registerError
        storeUnregister(unregisterPreset)
        presetState.registered = true
        presetState.error = null
        log(`local preset registered: ${LOCAL_PRESET_ID} (${definition.plugins.length} plugins)`)
      } catch (error) {
        presetState.registered = false
        presetState.error = String(error?.message ?? error)
        log(`local preset register failed: ${presetState.error}`)
      }
    }).catch((error) => {
      log(`local preset refresh failed: ${error?.message ?? error}`)
    })
    return presetChain
  }
  const presetView = () => {
    const svc = agentPresetsService()
    return {
      id: LOCAL_PRESET_ID,
      name: LOCAL_PRESET_NAME,
      registered: presetState.registered === true,
      error: presetState.error,
    }
  }

  // 按模型自动切换会话 preset：只对 local-native 的空白/新会话启用 local-models，
  // 切回云端模型时还原进入前的 preset；不改全局默认 selectedDefault。
  // 已开始首轮的会话会被 registry 以 agent-preset/locked 拒绝，直接跳过。
  const autoPresetPrevious = new Map() // sessionId -> 进入 local-models 前的 preset id
  const autoPresetQueues = new Map() // sessionId -> 串行化 Promise 链
  const isPresetLockedError = (error) => {
    const code = String(error?.code ?? '')
    return code === 'agent-preset/locked' || /agent-preset\/locked|has already started/i.test(String(error?.message ?? error))
  }
  const isMainSessionAgent = (agent) => {
    const header = agent && agent.session ? agent.session.header : null
    if (!header || typeof header !== 'object') return true
    if (header.parentSession !== undefined && header.parentSession !== null) return false
    if (typeof header.delegationDepth === 'number' && header.delegationDepth > 0) return false
    return true
  }
  const currentPresetOf = (svc, agent) => {
    try {
      const recorded = typeof svc.presetForSession === 'function' ? svc.presetForSession(agent.session) : null
      if (typeof recorded === 'string' && recorded.length > 0) return recorded
    } catch {
      /* ignore */
    }
    try {
      const composed = typeof svc.composedPreset === 'function' ? svc.composedPreset(agent.ctx) : null
      if (typeof composed === 'string' && composed.length > 0) return composed
    } catch {
      /* ignore */
    }
    return null
  }
  const selectionProviderOf = (agent, selection) => {
    if (selection && typeof selection.provider === 'string' && selection.provider.length > 0) return selection.provider
    try {
      if (agent && agent.model && typeof agent.model.current === 'function') {
        const current = agent.model.current()
        if (current && typeof current.provider === 'string' && current.provider.length > 0) return current.provider
      }
    } catch {
      /* ignore */
    }
    return null
  }
  const enqueuePresetSync = (agent, selection) => {
    if (!agent || !agent.session || typeof agent.session.id !== 'string') return
    if (!isMainSessionAgent(agent)) return
    const sessionId = agent.session.id
    const previous = autoPresetQueues.get(sessionId) ?? Promise.resolve()
    const task = previous.then(async () => {
      const svc = agentPresetsService()
      if (!svc || typeof svc.select !== 'function') return
      const provider = selectionProviderOf(agent, selection)
      const current = currentPresetOf(svc, agent)
      if (provider === LOCAL_PRESET_PROVIDER) {
        if (current === LOCAL_PRESET_ID) return
        try {
          await svc.select(agent, LOCAL_PRESET_ID)
          if (typeof current === 'string' && current.length > 0 && current !== LOCAL_PRESET_ID) autoPresetPrevious.set(sessionId, current)
          log(`session preset -> ${LOCAL_PRESET_ID} (${sessionId})`)
        } catch (error) {
          if (!isPresetLockedError(error)) log(`session preset switch skipped: ${error?.code ?? error?.message ?? error}`)
        }
        return
      }
      if (provider === null || current !== LOCAL_PRESET_ID) return
      const fallback = typeof svc.defaultId === 'string' && svc.defaultId.length > 0 && svc.defaultId !== LOCAL_PRESET_ID ? svc.defaultId : 'ptc'
      const target = autoPresetPrevious.get(sessionId) || fallback
      if (target === LOCAL_PRESET_ID) return
      try {
        await svc.select(agent, target)
        autoPresetPrevious.delete(sessionId)
        log(`session preset -> ${target} (${sessionId})`)
      } catch (error) {
        if (!isPresetLockedError(error)) log(`session preset restore skipped: ${error?.code ?? error?.message ?? error}`)
      }
    }).catch((error) => {
      log(`session preset sync failed: ${error?.message ?? error}`)
    })
    const next = task.finally(() => {
      if (autoPresetQueues.get(sessionId) === next) autoPresetQueues.delete(sessionId)
    })
    autoPresetQueues.set(sessionId, next)
  }
  const autoPresetOffs = []
  const registerAutoPresetHooks = () => {
    if (typeof ctx.on !== 'function') return
    try {
      const offCreated = ctx.on('agent/created', ({ agent } = {}) => {
        if (!agent) return
        // 等 agent/created 串行派发与创建返回后再切换，避免在创建流程中重装 preset。
        const timer = setTimeout(() => enqueuePresetSync(agent, null), 0)
        if (timer && typeof timer.unref === 'function') timer.unref()
      })
      if (typeof offCreated === 'function') autoPresetOffs.push(offCreated)
      const offEvent = ctx.on('session/event', (session, event) => {
        if (!session || !event || typeof event.type !== 'string') return
        if (event.type === 'agent-preset/selected') {
          const id = event.data && typeof event.data.agentPreset === 'string' ? event.data.agentPreset : null
          if (id && id !== LOCAL_PRESET_ID) autoPresetPrevious.delete(session.id)
          return
        }
        if (event.type !== 'model/selection') return
        const agents = agentsService()
        const agent = agents && typeof agents.get === 'function' ? agents.get(session.id) : undefined
        if (agent) enqueuePresetSync(agent, event.data)
      })
      if (typeof offEvent === 'function') autoPresetOffs.push(offEvent)
      const offDisposed = ctx.on('agent/disposed', ({ agent } = {}) => {
        const id = agent && agent.session ? agent.session.id : null
        if (typeof id === 'string') autoPresetPrevious.delete(id)
      })
      if (typeof offDisposed === 'function') autoPresetOffs.push(offDisposed)
    } catch (error) {
      log(`auto preset hook failed: ${error?.message ?? error}`)
    }
  }

  const dispose = async () => {
    for (const off of autoPresetOffs.splice(0)) {
      try {
        off()
      } catch {
        /* ignore */
      }
    }
    autoPresetPrevious.clear()
    autoPresetQueues.clear()
    await releaseLocalPreset()
  }

  return {
    view: presetView,
    refresh: refreshPreset,
    registerHooks: registerAutoPresetHooks,
    serviceAvailable: agentPresetsService,
    dispose,
  }
}
