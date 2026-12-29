import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { rotateIfLarge } from '../logrotate.js'
import { discoverDeclaredTools, discoverPluginLabels, discoverToolOwners, parseInventorySnapshot } from './owner-discovery.js'
import {
  DEFAULT_DROP_CONTEXTS,
  DEFAULT_PROFILES,
  MAX_SECTION_TEXT,
  applyPanelOverride,
  catalogPath,
  buildCatalog,
  dropList,
  effectiveKeep,
  mapToolSections,
  matchModel,
  mergeToolDefs,
  profileRoots,
  readInstalledToolDefs,
  readPanelState,
  readPanelToolProfiles,
  stateDir,
} from './collector.js'

export {
  DEFAULT_DROP_CONTEXTS,
  DEFAULT_KEEP_META_SECTIONS,
  DEFAULT_PROFILES,
  buildCatalog,
  mapToolSections,
} from './collector.js'

export const name = 'local-profile'
export const inject = ['tools', 'systemPrompt', 'agents']

const LOG_MAX_BYTES = 2 * 1024 * 1024

function expandHome(value) {
  const text = String(value ?? '').trim()
  if (text === '~') return os.homedir()
  if (text.startsWith('~/') || text.startsWith('~\\')) return path.join(os.homedir(), text.slice(2))
  return path.resolve(text)
}

function rotateIfNeeded(file) {
  return rotateIfLarge(file, LOG_MAX_BYTES, 3)
}

export function apply(ctx, config = {}) {
  if (config.enabled === false) return

  const logFile = expandHome(config.logPath || (String(process.env.DSH_LOCAL_MODELS_STATE_DIR ?? '').trim()
    ? path.join(stateDir(), 'profile.log')
    : '~/.dsh/local-llm/profile.log'))
  const onUnmatched = config.onUnmatched === 'warn' ? 'warn' : 'pass'
  // 优先级：DEFAULT_PROFILES ← cordis.patch.yml 的 config.profiles ← 面板 toolProfiles 覆盖。
  // 面板改的是同一份 ~/.dsh/local-models/config.json，按 mtime 缓存，保存后下个轮询周期即生效。
  const baseProfiles = () => (Array.isArray(config.profiles) && config.profiles.length > 0
    ? config.profiles
    : DEFAULT_PROFILES
  ).map((item) => ({
    ...item,
    tools: item?.tools ? { ...item.tools, ...(Array.isArray(item.tools.allow) ? { allow: [...item.tools.allow] } : {}) } : undefined,
    ...(Array.isArray(item?.keepMeta) ? { keepMeta: [...item.keepMeta] } : {}),
    ...(item?.agentInstructions && typeof item.agentInstructions === 'object'
      ? { agentInstructions: { ...item.agentInstructions } }
      : {}),
  }))

  const profiles = () => {
    const overrides = readPanelToolProfiles()
    return baseProfiles().map((profile) => {
      const key = String(profile?.match?.model ?? '').replace(/\*$/, '')
      return applyPanelOverride(profile, overrides[key])
    })
  }

  const seenLogs = new Set()
  const log = (line) => {
    const signature = String(line).slice(0, 200)
    if (seenLogs.has(signature)) return
    seenLogs.add(signature)
    try {
      fs.mkdirSync(path.dirname(logFile), { recursive: true })
      rotateIfNeeded(logFile)
      fs.appendFileSync(logFile, `[${new Date().toISOString()}] ${line}\n`, 'utf8')
    } catch {
      /* logging must never break the plugin */
    }
  }

  // ---- 运行时清单采集：写 catalog.json 供面板勾选（工具 + 说明段） ----
  let catalogInstalled = []
  let catalogVisible = []
  let catalogLocked = []
  let catalogSections = []
  let catalogTimer = null
  let lastCatalogSignature = ''
  let catalogWarned = false
  let loaderInventory = null
  let loaderInventorySignature = ''
  let loaderInventoryWarned = false

  // Loader 是插件是否真正加载、以及宿主解析后显示名的权威来源；宿主未提供 service 或被禁用时退回 node_modules 扫描。
  const refreshLoaderInventory = async () => {
    let service = null
    try {
      service = typeof ctx.get === 'function' ? ctx.get('pluginInventory') : null
    } catch {
      service = null
    }
    if (!service || typeof service.list !== 'function') {
      loaderInventory = null
      loaderInventorySignature = ''
      return
    }
    try {
      const snapshot = await service.list()
      const next = parseInventorySnapshot(snapshot)
      const signature = JSON.stringify(next)
      if (signature !== loaderInventorySignature) {
        loaderInventorySignature = signature
        loaderInventory = next
      }
    } catch (error) {
      if (!loaderInventoryWarned) {
        loaderInventoryWarned = true
        log(`pluginInventory read failed, falling back to node_modules scan: ${error?.message ?? error}`)
      }
      loaderInventory = null
      loaderInventorySignature = ''
    }
  }

  // DSH 重启后先把上一次采集到的说明段清单 / 可见工具读回来作为基线：
  // 说明段只能由 system-prompt/assemble 重新采集，若起点是空数组，
  // 启动时的首采（refreshInstalledTools）会把磁盘上已有的清单冲成空。
  try {
    const saved = JSON.parse(fs.readFileSync(catalogPath(), 'utf8'))
    if (saved && saved.version === 1) {
      if (Array.isArray(saved.sections)) {
        catalogSections = saved.sections
          .map((section) => ({
            name: String(section?.name ?? '').trim(),
            chars: Math.max(0, Math.trunc(Number(section?.chars) || 0)),
            complete: section?.complete === true,
            text: typeof section?.text === 'string' ? section.text.slice(0, MAX_SECTION_TEXT) : '',
          }))
          .filter((section) => section.name)
      }
      if (Array.isArray(saved.tools)) {
        catalogVisible = saved.tools
          .filter((tool) => tool && tool.visible === true)
          .map((tool) => String(tool.name ?? '').trim())
          .filter(Boolean)
        catalogLocked = saved.tools
          .filter((tool) => tool && tool.locked === true)
          .map((tool) => String(tool.name ?? '').trim())
          .filter(Boolean)
      }
    }
  } catch { /* 首次运行或文件不可读：从空清单开始 */ }

  let catalogInstalledDefs = []
  let catalogScopedDefs = []
  let catalogGlobalDefs = []

  const writeCatalogNow = () => {
    catalogTimer = null
    try {
      const toolMeta = Object.fromEntries(catalogInstalledDefs.map((tool) => [tool.name, tool]))
      const toolNames = [...new Set([...catalogInstalled, ...catalogVisible, ...catalogLocked])]
        .filter((name) => name && name !== 'run_code')
      const roots = profileRoots()
      const inventory = loaderInventory
      const declared = discoverDeclaredTools({ roots, inventory })
      const scannedOwners = discoverToolOwners({
        toolNames,
        roots,
        inventory,
        cacheFile: path.join(stateDir(), 'owner-cache.json'),
      })
      const owners = { ...scannedOwners, ...declared.owners }
      const ownerSources = {}
      for (const name of Object.keys(declared.owners)) ownerSources[name] = 'declared'
      for (const name of Object.keys(scannedOwners)) if (!ownerSources[name]) ownerSources[name] = 'inferred'
      const pluginLabels = discoverPluginLabels({ roots, inventory })
      const signature = JSON.stringify([
        catalogInstalled,
        catalogVisible,
        catalogLocked,
        catalogSections,
        toolMeta,
        owners,
        ownerSources,
        declared.tools,
        pluginLabels,
        inventory?.map((item) => [item.name, item.displayName, item.enabled]) ?? null,
      ])
      if (signature === lastCatalogSignature) return
      const payload = buildCatalog({
        installed: catalogInstalled,
        visible: catalogVisible,
        locked: catalogLocked,
        sections: catalogSections,
        toolMeta,
        owners,
        ownerSources,
        declaredTools: declared.tools,
        pluginLabels,
      })
      const file = catalogPath()
      fs.mkdirSync(path.dirname(file), { recursive: true })
      const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
      fs.writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
      fs.renameSync(tmp, file)
      lastCatalogSignature = signature
    } catch (error) {
      if (!catalogWarned) {
        catalogWarned = true
        log(`catalog write failed: ${error?.message ?? error}`)
      }
    }
  }

  const scheduleCatalogWrite = () => {
    if (stopped) return
    if (catalogTimer) return
    catalogTimer = setTimeout(() => {
      catalogTimer = null
      void refreshLoaderInventory().then(() => {
        if (!stopped) writeCatalogNow()
      })
    }, 120)
    if (typeof catalogTimer.unref === 'function') catalogTimer.unref()
  }

  const setGlobalDefs = (defs) => {
    if (!Array.isArray(defs) || defs.length === 0) return
    catalogGlobalDefs = defs
    // 作用域采集只补全局视图里没有的预设专属工具；全局刷新后去掉重复项，工具下线时也能自然刷新。
    const globalNames = new Set(defs.map((tool) => tool.name))
    catalogScopedDefs = catalogScopedDefs.filter((tool) => !globalNames.has(tool.name))
  }
  const refreshInstalledTools = (scope) => {
    if (scope !== undefined) {
      const scoped = readInstalledToolDefs(ctx, scope)
      if (scoped.length > 0) catalogScopedDefs = mergeToolDefs(catalogScopedDefs, scoped)
    } else {
      setGlobalDefs(readInstalledToolDefs(ctx))
    }
    catalogInstalledDefs = mergeToolDefs(catalogScopedDefs, catalogGlobalDefs)
    catalogInstalled = catalogInstalledDefs.map((tool) => tool.name)
    scheduleCatalogWrite()
  }

  const FALLBACK_PROFILE_IDS = new Set(['vision-ocr', 'long-reason', 'text-code'])
  const resolveDynamicProfile = (provider, model) => {
    if (provider !== 'local-native') return undefined
    const panel = readPanelState()
    const cfgModel = panel.models[String(model)]
    let profileId = typeof cfgModel?.profileId === 'string' ? cfgModel.profileId.trim() : ''
    if (!FALLBACK_PROFILE_IDS.has(profileId)) {
      if (cfgModel?.vision === true) profileId = 'vision-ocr'
      else if (cfgModel?.thinking === 'always') profileId = 'long-reason'
      else profileId = 'text-code'
    }
    const base = baseProfiles()
    const template = base.find((item) => item?.id === profileId)
      || DEFAULT_PROFILES.find((item) => item?.id === profileId)
      || base.find((item) => item?.id === 'text-code')
      || DEFAULT_PROFILES.find((item) => item?.id === 'text-code')
    if (!template) return undefined
    const synthetic = { ...template, match: { ...(template.match ?? {}), provider, model } }
    return applyPanelOverride(synthetic, panel.toolProfiles[String(model)])
  }

  const resolveProfile = (provider, model) => {
    if (!provider || !model) return undefined
    for (const profile of profiles()) {
      if (profile?.match?.provider === provider && matchModel(profile.match.model, model)) return profile
    }
    // 自定义模型（不在 static match 中）：按 config.json 的 profileId / vision / thinking 回退，
    // 并同样应用面板为该模型保存的 toolProfiles 覆盖（否则自定义模型白名单保存不生效）。
    const dynamic = resolveDynamicProfile(provider, model)
    if (dynamic) return dynamic
    if (onUnmatched === 'warn') log(`unmatched ${provider}/${model}`)
    return undefined
  }

  const modelOf = (agent) => {
    try {
      const current = agent?.model?.current?.()
      if (current?.provider && current?.model) return current
    } catch { /* ignore */ }
    try {
      const options = agent?.options
      if (options?.provider && options?.model) {
        return { provider: options.provider, model: options.model }
      }
    } catch { /* ignore */ }
    return undefined
  }

  const records = new Map()
  let mutating = false
  let planPending = false
  let stopped = false

  const release = (agent) => {
    const record = records.get(agent)
    if (!record) return
    records.delete(agent)
    try { record.offRestrict?.() } catch (error) { log(`restrict dispose: ${error}`) }
    try { record.offGuard?.() } catch (error) { log(`guard dispose: ${error}`) }
  }

  const installRestrict = (tools, allow, deny) => {
    let candidates = [...allow]
    const learned = new Set()
    for (let round = 0; round < 4; round++) {
      try {
        return tools.restrict({
          allow: candidates,
          ...(deny?.length ? { deny } : {}),
        })
      } catch (error) {
        const text = String(error?.message ?? error)
        const match = /unknown inherited tool(?:s)? (.+?); known inherited tools:/.exec(text)
        if (!match) {
          log(`restrict skipped: ${text}`)
          return undefined
        }
        const names = [...match[1].matchAll(/"([^"]+)"/g)].map((item) => item[1])
        if (names.length === 0) return undefined
        for (const name of names) learned.add(name)
        const next = candidates.filter((name) => !learned.has(name))
        if (next.length === candidates.length) return undefined
        candidates = next
      }
    }
    return undefined
  }

  // 工具限制只在 profile 显式声明 tools.allow 时启用；默认不干预。
  const plan = (agent) => {
    if (stopped) return
    if (mutating) { planPending = true; return }
    const tools = agent?.ctx?.tools
    const model = modelOf(agent)
    const profile = model ? resolveProfile(model.provider, model.model) : undefined
    const current = records.get(agent)
    const hasAllow = Array.isArray(profile?.tools?.allow) && profile.tools.allow.length > 0
    const hasGuard = Array.isArray(profile?.tools?.guard) && profile.tools.guard.length > 0
    if (!profile || (!hasAllow && !hasGuard)) {
      if (current) { release(agent); log(`${agent?.id ?? 'agent'} → tool policy off`) }
      return
    }
    if (!tools || typeof tools.restrict !== 'function') return
    const signature = JSON.stringify([
      profile.id,
      profile.tools?.allow ?? [],
      profile.tools?.deny ?? [],
      profile.tools?.guard ?? [],
    ])
    if (current?.signature === signature) return
    release(agent)
    const outermost = !mutating
    mutating = true
    try {
      const record = { signature, profileId: profile.id }
      if (hasAllow) {
        record.offRestrict = installRestrict(
          tools,
          profile.tools.allow,
          Array.isArray(profile.tools?.deny) ? profile.tools.deny : [],
        )
      }
      if (hasGuard && typeof tools.guard === 'function') {
        const guarded = new Set(profile.tools.guard)
        record.offGuard = tools.guard((execution) => {
          if (!guarded.has(execution?.name)) return undefined
          return { reason: `工具 ${execution.name} 在当前本地模式下不可用，请直接回答。` }
        })
      }
      records.set(agent, record)
      log(`${agent?.id ?? 'agent'} @ ${model.provider}/${model.model} → ${profile.id} (tools restricted)`)
    } catch (error) {
      log(`plan failed: ${error?.message ?? error}`)
    } finally {
      if (outermost) {
        mutating = false
        if (planPending) { planPending = false; planAll() }
      }
    }
  }

  const listAgents = () => {
    try {
      const list = ctx.agents?.list?.()
      return Array.isArray(list) ? list : []
    } catch {
      return []
    }
  }
  const planAll = () => { for (const agent of listAgents()) plan(agent) }

  ctx.on('agent/created', ({ agent }) => {
    try { refreshInstalledTools(agent) } catch { /* catalog is best-effort */ }
    try { plan(agent) } catch (error) { log(`agent/created: ${error}`) }
    return undefined
  })
  ctx.on('agent/disposed', ({ agent }) => {
    try { release(agent) } catch { /* ignore */ }
  })
  ctx.on('session/event', (session, event) => {
    if (event?.type !== 'model/selection') return
    try {
      for (const agent of listAgents()) if (agent?.session === session) plan(agent)
    } catch (error) { log(`session/event: ${error}`) }
  })
  ctx.on('tools/change', () => {
    try { refreshInstalledTools() } catch { /* catalog is best-effort */ }
    try { planAll() } catch (error) { log(`tools/change: ${error}`) }
  })

  // 默认生效：过滤 skill 目录消息（不向本地模型注入 skill）与 agent-instructions
  // 注入的工作区指令消息（~/.dsh/AGENTS.md、AGENTS.md 等，由 @deepseek-ai/dsh-agent-instructions
  // 在它自己的 agent/pre-step 里以 source.kind='agent-instructions' 插入 decision.messages）。
  // 本处理器 prepend:true 且先 await next()，能拿到其插入后的最终 decision。
  // runtime-context 默认全部保留，只有 profile 显式声明 contexts.keep 才按白名单裁剪。
  ctx.on('agent/pre-step', async (payload, next) => {
    const decision = await next()
    if (decision?.kind !== 'enter') return decision
    try {
      const selection = payload?.modelSelection
      const profile = resolveProfile(selection?.provider, selection?.model)
      if (!profile) return decision
      const skillMode = profile.skillCatalog?.mode ?? 'hide'
      const instructionsMode = profile.agentInstructions?.mode === 'keep' ? 'keep' : 'hide'
      const keepContexts = Array.isArray(profile.contexts?.keep) ? profile.contexts.keep : null
      if (skillMode === 'keep' && instructionsMode === 'keep' && keepContexts === null) return decision
      let changed = false
      const kept = []
      for (const message of decision.messages ?? []) {
        const kind = message?.source?.kind
        if (kind === 'skill-catalog' && skillMode === 'hide') { changed = true; continue }
        if (kind === 'agent-instructions' && instructionsMode === 'hide') { changed = true; continue }
        if (kind === 'runtime-context' && keepContexts !== null) {
          const name = message?.source?.name ?? message?.name
          if (!keepContexts.includes(name)) { changed = true; continue }
        }
        kept.push(message)
      }
      return changed ? { ...decision, messages: kept } : decision
    } catch (error) {
      log(`pre-step: ${error?.message ?? error}`)
      return decision
    }
  }, { global: true, prepend: true })

  ctx.on('system-prompt/assemble', async (assembly, context, next) => {
    const result = await next()
    try {
      const agent = context?.agent
      const selection = context?.modelSelection ?? (agent ? modelOf(agent) : undefined)
      if (!selection) return result
      const profile = resolveProfile(selection.provider, selection.model)
      if (!profile) return result
      const sections = Array.isArray(result?.sections) ? result.sections : null
      if (!sections) return result
      const freshDefs = readInstalledToolDefs(ctx)
      if (freshDefs.length > 0) {
        setGlobalDefs(freshDefs)
        catalogInstalledDefs = mergeToolDefs(catalogScopedDefs, catalogGlobalDefs)
        catalogInstalled = catalogInstalledDefs.map((tool) => tool.name)
      }
      const toolSections = mapToolSections(catalogInstalledDefs, sections)
      const { keep, visible, missing, extra } = effectiveKeep(profile, context, sections, toolSections)
      if (visible) {
        log(`${profile.id}: visible=[${visible.join(',')}] missing=[${missing.join(',')}] extra=[${extra.join(',')}]`)
      }
      // 在置空之前记录清单：说明段名 / 原文 / 原文字数 / complete 标记；可见工具来自 toolStep。
      try {
        catalogSections = sections.map((section) => ({
          name: String(section?.name ?? '').trim(),
          chars: String(section?.text ?? '').length,
          complete: section?.complete === true,
          text: String(section?.text ?? '').slice(0, MAX_SECTION_TEXT),
        }))
        const declarations = context?.toolStep?.declarations
        if (Array.isArray(declarations)) {
          const visibleNames = declarations.map((tool) => String(tool?.name ?? '')).filter(Boolean)
          catalogVisible = visibleNames
          const expected = new Set((profile?.tools?.allow ?? []).map(String))
          const installedSet = new Set(catalogInstalled)
          // 宿主 agent scope 自注册（如 cua_run_code / glob / grep / read）的工具不在 root 全局注册表里，
          // tools.restrict 拿不掉；即使它们被写进 allow 也要标 locked。不能用「不在 allow 里」判断，
          // 否则会被白名单里的同名工具掩盖。
          const globalNames = new Set(catalogGlobalDefs.map((tool) => tool.name))
          const locked = []
          for (const name of visibleNames) {
            if (expected.has(name)) installedSet.add(name)
            if (globalNames.size > 0 && !globalNames.has(name)) locked.push(name)
          }
          catalogInstalled = [...installedSet]
          catalogLocked = locked
        }
        scheduleCatalogWrite()
      } catch { /* catalog is best-effort */ }
      const dropContexts = dropList(profile.dropContexts, DEFAULT_DROP_CONTEXTS)
      let dropped = 0
      let blanked = 0
      const nextSections = sections.map((section) => {
        if (section?.complete === true) return section
        const name = String(section?.name ?? '')
        if (keep.has(name)) return section
        if (String(section?.text ?? '').length > 0) blanked++
        dropped += String(section?.text ?? '').length
        return { ...section, text: '' }
      })
      const contexts = Array.isArray(result.contexts) ? result.contexts : null
      let contextsChanged = false
      let keptContexts = result.contexts
      if (contexts) {
        const filtered = contexts.filter((entry) => !dropContexts.has(String(entry?.name ?? '')))
        if (filtered.length !== contexts.length) { contextsChanged = true; keptContexts = filtered }
      }
      if (dropped === 0 && !contextsChanged) return result
      log(`${profile.id}: whitelist withdrew ${blanked} sections (${dropped} chars), ${contextsChanged ? 'contexts trimmed' : 'contexts unchanged'}`)
      return { ...result, sections: nextSections, contexts: keptContexts }
    } catch (error) {
      log(`assemble whitelist: ${error?.message ?? error}`)
      return result
    }
  }, { global: true, prepend: true })

  let pollTimer
  const dispose = () => {
    if (stopped) return
    stopped = true
    if (pollTimer) clearInterval(pollTimer)
    if (catalogTimer) clearTimeout(catalogTimer)
    for (const agent of [...records.keys()]) release(agent)
  }
  if (typeof ctx.effect === 'function') ctx.effect(() => dispose)
  else if (typeof ctx.on === 'function') ctx.on('dispose', dispose)

  // 先采集带作用域的完整工具清单（必须在安装 tools.restrict 之前，否则只看到白名单子集），
  // 再采集一次“工具清单、无说明段”的版本，用户不必先发消息就能在面板看到工具。
  try {
    for (const agent of listAgents()) {
      const defs = readInstalledToolDefs(ctx, agent)
      if (defs.length > 0) catalogScopedDefs = mergeToolDefs(catalogScopedDefs, defs)
    }
  } catch { /* ignore */ }
  refreshInstalledTools()
  planAll()
  for (const delay of [1000, 3000, 8000]) {
    const timer = setTimeout(() => {
      try { refreshInstalledTools() } catch { /* ignore */ }
      try { planAll() } catch { /* ignore */ }
    }, delay)
    if (typeof timer.unref === 'function') timer.unref()
  }
  // 面板保存到 config.json 后，下一次轮询若发现 toolProfiles 变化才重算 tools.restrict
  // （signature 变化时 release + 重装）；无变化不重复 planAll。
  let lastToolProfilesKey = JSON.stringify(readPanelToolProfiles())
  pollTimer = setInterval(() => {
    let key
    try { key = JSON.stringify(readPanelToolProfiles()) } catch { return }
    if (key === lastToolProfilesKey) return
    lastToolProfilesKey = key
    try { planAll() } catch { /* ignore */ }
  }, 2000)
  if (typeof pollTimer.unref === 'function') pollTimer.unref()
  log('local-profile applied (skill-only mode)')
}
