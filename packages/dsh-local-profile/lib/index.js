import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { fileURLToPath } from 'node:url'

export const name = 'dsh-local-profile'
export const inject = ['tools', 'systemPrompt', 'agents']

const LOG_MAX_BYTES = 2 * 1024 * 1024

// 精简层 v3：按用途给每个本地模型分配对口工具集；不注入提示词、删掉 DSH 原生无用段落、
// 屏蔽 skill 目录。注意区分：不注入 = 我们不加正文；删段 = 移除 DSH 原生段落。
// 工具集按 2026-12-20 定义：4B=视觉 OCR / R1=长文压缩推理 / 9B=中文与代码初筛。
// 只有 profile 显式声明了对应字段才启用该能力，缺省即用下面的默认清单。

// 严格白名单：不维护会漏项的黑名单，也不做动态映射。
// 只保留「白名单工具对应的原生 guidance 段」+ 少量必要元信息，其余段一律置空撤回。
// 不注入任何正文：保留的仍是 DSH 原生文本，置空只是撤回历史指令。
export const DEFAULT_KEEP_META_SECTIONS = [
  // @ 路径语法说明（文件引用元信息，不是工具清单）
  'context:file-reference',
]

export const DEFAULT_DROP_CONTEXTS = ['mnemon:memory-view', 'mnemon:runtime-memory', 'soul:recall']

/** 与 dsh-local-models 共享同一份 stateDir（config.json 与 catalog.json）。 */
function stateDir() {
  const explicit = String(process.env.DSH_LOCAL_MODELS_STATE_DIR ?? '').trim()
  if (explicit) return path.resolve(explicit)
  const dshHome = String(process.env.DSH_HOME ?? '').trim() || path.join(os.homedir(), '.dsh')
  return path.join(dshHome, 'local-models')
}

function panelConfigPath() {
  return path.join(stateDir(), 'config.json')
}

function catalogPath() {
  return path.join(stateDir(), 'catalog.json')
}

/** 每个说明段原文存入 catalog.json 的上限（字符）；面板预览用。 */
const MAX_SECTION_TEXT = 20000

/**
 * 生成 catalog.json 的原始结构（未做来源/中文标注，标注由 dsh-local-models 读取时完成）。
 * 由运行时工具清单 + 本步可见工具 + 系统提示词段落组成，供面板展示勾选清单。
 */
export function buildCatalog({ installed = [], visible = [], sections = [], updatedAt = new Date().toISOString() } = {}) {
  const installedSet = new Set(installed.map((name) => String(name ?? '').trim()).filter(Boolean))
  const visibleSet = new Set(visible.map((name) => String(name ?? '').trim()).filter(Boolean))
  const toolNames = [...new Set([...installedSet, ...visibleSet])].sort()
  const seenSections = new Set()
  const sectionList = []
  for (const section of Array.isArray(sections) ? sections : []) {
    const name = String(section?.name ?? '').trim()
    if (!name || seenSections.has(name)) continue
    seenSections.add(name)
    // text：置空前采集到的原文（按 MAX_SECTION_TEXT 截断），供面板「预览」展示。
    const rawText = typeof section?.text === 'string' ? section.text : ''
    sectionList.push({
      name,
      chars: Math.max(0, Math.trunc(Number(section?.chars) || 0)),
      complete: section?.complete === true,
      text: rawText.length > MAX_SECTION_TEXT ? rawText.slice(0, MAX_SECTION_TEXT) : rawText,
    })
  }
  return {
    version: 1,
    updatedAt,
    tools: toolNames.map((name) => ({
      name,
      installed: installedSet.has(name),
      visible: visibleSet.has(name),
    })),
    sections: sectionList,
  }
}

let panelCache = { key: '', toolProfiles: {}, models: {} }

function readPanelState() {
  try {
    const file = panelConfigPath()
    const stat = fs.statSync(file)
    const key = `${file}:${stat.mtimeMs}:${stat.size}`
    if (key === panelCache.key) return panelCache
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
    const toolProfiles = raw && typeof raw.toolProfiles === 'object' && raw.toolProfiles !== null && !Array.isArray(raw.toolProfiles)
      ? raw.toolProfiles
      : {}
    const models = {}
    if (raw && Array.isArray(raw.models)) {
      for (const model of raw.models) {
        const id = String(model?.id ?? '').trim()
        if (id && !Object.prototype.hasOwnProperty.call(models, id)) models[id] = model
      }
    }
    panelCache = { key, toolProfiles, models }
    return panelCache
  } catch {
    panelCache = { key: '', toolProfiles: {}, models: {} }
    return panelCache
  }
}

function readPanelToolProfiles() {
  return readPanelState().toolProfiles
}

export const DEFAULT_PROFILES = [
  {
    id: 'vision-ocr',
    match: { provider: 'local-native', model: 'qwen3.5-4b' },
    // 用途：图片 OCR、截图识别、带图消息读取、图片元数据定位。只读，不写文件、不发送消息。
    tools: { allow: ['read_image', 'read', 'grep', 'glob', 'im_read', 'im_history'] },
    skillCatalog: { mode: 'hide' },
  },
  {
    id: 'long-reason',
    match: { provider: 'local-native', model: 'deepseek-r1-8b*' },
    // 用途：长文/长日志压缩、健康指标结构化、群聊摘要。只出压缩要点，不下结论。
    tools: { allow: ['read', 'grep', 'glob', 'im_read', 'im_history', 'web_fetch', 'read_mcp_resource'] },
    skillCatalog: { mode: 'hide' },
  },
  {
    id: 'text-code',
    match: { provider: 'local-native', model: 'qwen3.5-9b' },
    // 用途：插件报错归类、代码片段定位、中文解释、素材整理、页面文本提取。
    // skill 仅用于专用只读提取模板（可选）；skill 目录不注入，模型仅在用户显式调用时可用。
    tools: { allow: ['read', 'grep', 'glob', 'im_read', 'im_history', 'web_fetch', 'read_mcp_resource', 'skill'] },
    skillCatalog: { mode: 'hide' },
  },
]

function expandHome(value) {
  const text = String(value ?? '').trim()
  if (text === '~') return os.homedir()
  if (text.startsWith('~/') || text.startsWith('~\\')) return path.join(os.homedir(), text.slice(2))
  return path.resolve(text)
}

function rotateIfNeeded(file) {
  try {
    if (fs.statSync(file).size < LOG_MAX_BYTES) return
    const backup = `${file}.1`
    try { fs.rmSync(backup, { force: true }) } catch { /* ignore */ }
    fs.renameSync(file, backup)
  } catch {
    /* ignore */
  }
}

export function apply(ctx, config = {}) {
  if (config.enabled === false) return

  const logFile = expandHome(config.logPath || '~/.dsh/local-llm/profile.log')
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
  }))

  const applyPanelOverride = (profile, override) => {
    if (!override || typeof override !== 'object' || !Array.isArray(override.allow)) return profile
    const allow = override.allow.map((name) => String(name ?? '').trim()).filter(Boolean)
    if (allow.length === 0) return profile
    const next = { ...profile, tools: { ...(profile.tools ?? {}), allow } }
    if (Array.isArray(override.keepMeta)) {
      // 显式数组（含空数组）都采用：[] = 用户撤回了全部独立说明段。
      next.keepMeta = override.keepMeta.map((name) => String(name ?? '').trim()).filter(Boolean)
    }
    return next
  }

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
  let catalogSections = []
  let catalogTimer = null
  let lastCatalogSignature = ''
  let catalogWarned = false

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
      }
    }
  } catch { /* 首次运行或文件不可读：从空清单开始 */ }

  const readInstalledToolNames = () => {
    try {
      const service = ctx.tools
      if (!service || typeof service.getAll !== 'function') return []
      const list = service.getAll()
      if (!Array.isArray(list)) return []
      return list
        .map((tool) => (typeof tool === 'string' ? tool : String(tool?.name ?? '')))
        .filter(Boolean)
    } catch {
      return []
    }
  }

  const writeCatalogNow = () => {
    catalogTimer = null
    try {
      const signature = JSON.stringify([
        catalogInstalled,
        catalogVisible,
        catalogSections,
      ])
      if (signature === lastCatalogSignature) return
      const payload = buildCatalog({
        installed: catalogInstalled,
        visible: catalogVisible,
        sections: catalogSections,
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
    catalogTimer = setTimeout(writeCatalogNow, 120)
    if (typeof catalogTimer.unref === 'function') catalogTimer.unref()
  }

  const refreshInstalledTools = () => {
    catalogInstalled = readInstalledToolNames()
    scheduleCatalogWrite()
  }

  const matchModel = (pattern, model) => {
    const p = String(pattern ?? '')
    const m = String(model ?? '')
    if (p === '*' || p === m) return true
    if (p.endsWith('*') && m.startsWith(p.slice(0, -1))) return true
    return false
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

  // 唯一默认生效的行为：过滤 skill 目录消息（不向本地模型注入 skill）。
  // runtime-context 默认全部保留，只有 profile 显式声明 contexts.keep 才按白名单裁剪。
  ctx.on('agent/pre-step', async (payload, next) => {
    const decision = await next()
    if (decision?.kind !== 'enter') return decision
    try {
      const selection = payload?.modelSelection
      const profile = resolveProfile(selection?.provider, selection?.model)
      if (!profile) return decision
      const mode = profile.skillCatalog?.mode ?? 'hide'
      const keepContexts = Array.isArray(profile.contexts?.keep) ? profile.contexts.keep : null
      if (mode === 'keep' && keepContexts === null) return decision
      let changed = false
      const kept = []
      for (const message of decision.messages ?? []) {
        const kind = message?.source?.kind
        if (kind === 'skill-catalog' && mode === 'hide') { changed = true; continue }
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

  // 静态层：严格白名单来自 profile.tools.allow（写死在 DEFAULT_PROFILES），不注入正文。
  // 只保留白名单工具对应的原生 guidance 段 + 少量元信息，其余段置空撤回
  // （DSH assembleSystemAdmission 规定：省略已提交段不会撤回，置空才会）。
  // 带 complete:true 的段由宿主重建，无法撤回，跳过。
  const allowedSections = (profile) => {
    const meta = Array.isArray(profile?.keepMeta) ? profile.keepMeta : DEFAULT_KEEP_META_SECTIONS
    const keep = new Set(meta)
    for (const tool of profile?.tools?.allow ?? []) keep.add(`tool:${tool}`)
    return keep
  }

  // 动态层：以本步 context.toolStep.declarations 校准静态白名单。
  // toolStep 由 ToolStep.capture(tools, agent) = tools.getAll(agent) 捕获，已应用
  // shadowing 与 restrict，与 request/header.tools 同源。只收紧不放宽：
  // - 白名单里实际未声明的工具，其 tool:<name> 段也撤回（如 im_read/read_mcp_resource
  //   被 installRestrict 剔除后，避免残留独立注册的同名说明段）；
  // - toolStep 里多出的工具（如 agent scope 自注册的 cua_run_code）不会放行任何段；
  // - toolStep 缺失（诊断性 assembly）时降级为纯静态白名单。
  const effectiveKeep = (profile, context) => {
    const keep = allowedSections(profile)
    const declarations = context?.toolStep?.declarations
    const expected = profile?.tools?.allow ?? []
    if (!Array.isArray(declarations)) return { keep, visible: undefined, missing: [], extra: [] }
    const visible = new Set(declarations.map((tool) => String(tool?.name ?? '')).filter(Boolean))
    for (const name of [...keep]) {
      if (name.startsWith('tool:') && !visible.has(name.slice(5))) keep.delete(name)
    }
    return {
      keep,
      visible: [...visible].sort(),
      missing: expected.filter((name) => !visible.has(name)),
      extra: [...visible].filter((name) => !expected.includes(name)),
    }
  }

  const dropList = (value, fallback) => {
    if (Array.isArray(value)) return new Set(value.map(String))
    return new Set(fallback)
  }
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
      const { keep, visible, missing, extra } = effectiveKeep(profile, context)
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
          catalogVisible = declarations.map((tool) => String(tool?.name ?? '')).filter(Boolean)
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

  planAll()
  for (const delay of [1000, 3000, 8000]) {
    const timer = setTimeout(() => { try { planAll() } catch { /* ignore */ } }, delay)
    if (typeof timer.unref === 'function') timer.unref()
  }
  // 先采集一次“工具清单、无说明段”的版本，用户不必先发消息就能在面板看到工具。
  refreshInstalledTools()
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
