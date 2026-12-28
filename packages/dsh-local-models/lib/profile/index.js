import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { fileURLToPath } from 'node:url'
import { discoverToolOwners } from './owner-discovery.js'

export const name = 'local-profile'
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
function isWordChar(ch) {
  return ch !== '' && /[A-Za-z0-9_]/.test(ch)
}

function textHasToolName(text, name) {
  let from = 0
  while (from <= text.length) {
    const idx = text.indexOf(name, from)
    if (idx < 0) return false
    const before = idx === 0 ? '' : text[idx - 1]
    const after = idx + name.length >= text.length ? '' : text[idx + name.length]
    if (!isWordChar(before) && !isWordChar(after)) return true
    from = idx + 1
  }
  return false
}

/**
 * 工具 → 工具说明段绑定表（section → 归属工具集合）。
 * - 每个工具自带的 guidance.section（或默认 tool:<工具名>）直接绑定；
 * - DSH 有些旧工具/插件用独立的 systemPrompt.section 注册共享说明段（tool:goal / tool:jobs /
 *   tool:pty / tool:schedule / tool:workflow / tool:dsh-builtin-browser 等），不经过
 *   ToolDefinition.guidance，这里按「段名 token ↔ 工具名 token」「正文里提到的工具名 / 工具名首段」
 *   动态反推归属，不维护写死的工具名清单。
 * 无法归属到任何已安装工具的 tool:* 段返回空集合，会被视为孤儿段（不单独保留）。
 */
export function mapToolSections(toolDefs = [], sections = []) {
  const names = []
  const explicitByTool = new Map()
  for (const def of Array.isArray(toolDefs) ? toolDefs : []) {
    const name = typeof def === 'string' ? def : String(def?.name ?? '').trim()
    if (!name) continue
    if (!names.includes(name)) names.push(name)
    if (def && typeof def === 'object') {
      const guidance = def.guidance
      const sec = typeof guidance?.section === 'string' && guidance.section
        ? guidance.section
        : (typeof def.guidanceSection === 'string' ? def.guidanceSection : '')
      if (sec) explicitByTool.set(name, sec)
    }
  }
  const sectionNames = new Set()
  const sectionText = new Map()
  for (const sec of Array.isArray(sections) ? sections : []) {
    const n = String(sec?.name ?? '').trim()
    if (!n) continue
    sectionNames.add(n)
    sectionText.set(n, typeof sec?.text === 'string' ? sec.text : '')
  }
  const map = new Map()
  const add = (sec, tool) => {
    if (!sec || !tool) return
    let set = map.get(sec)
    if (!set) { set = new Set(); map.set(sec, set) }
    set.add(tool)
  }
  const toolInfo = new Map()
  for (const tool of names) {
    const lower = tool.toLowerCase()
    const parts = lower.split(/[^a-z0-9]+/).filter(Boolean)
    toolInfo.set(tool, { lower, parts })
    const exact = 'tool:' + tool
    if (sectionNames.has(exact)) add(exact, tool)
    const explicit = explicitByTool.get(tool)
    if (explicit && sectionNames.has(explicit)) add(explicit, tool)
  }
  for (const sec of sectionNames) {
    if (!sec.startsWith('tool:')) continue
    const suffix = sec.slice(5).toLowerCase()
    if (!suffix) continue
    const tokens = new Set()
    for (const raw of suffix.split(/[^a-z0-9]+/).filter(Boolean)) {
      if (raw.length >= 3) tokens.add(raw)
      if (raw.length > 3 && raw.endsWith('s')) tokens.add(raw.slice(0, -1))
    }
    for (const tool of names) {
      if (map.get(sec)?.has(tool)) continue
      const { lower, parts } = toolInfo.get(tool)
      if (lower === suffix) { add(sec, tool); continue }
      let hit = false
      for (const token of tokens) {
        if (parts.includes(token) || (lower.startsWith(token) && token.length >= 3)
          || lower.endsWith('_' + token) || lower.endsWith('-' + token)) {
          hit = true
          break
        }
      }
      if (hit) add(sec, tool)
    }
    const text = sectionText.get(sec) || ''
    if (!text) continue
    const words = new Set(text.toLowerCase().split(/[^a-z0-9_]+/).filter((w) => w.length >= 5))
    for (const tool of names) {
      if (map.get(sec)?.has(tool)) continue
      // 已有自己独立 tool:<name> 说明段的工具（read/write/edit 等）不会被共享段误绑。
      if (sectionNames.has('tool:' + tool)) continue
      if (textHasToolName(text, tool)) { add(sec, tool); continue }
      // 正文里出现工具名首段关键词（如 tool:pty → terminal_*）。
      const first = toolInfo.get(tool)?.parts?.[0] || ''
      if (first.length >= 5 && words.has(first)) add(sec, tool)
    }
  }
  return map
}

export function buildCatalog({ installed = [], visible = [], locked = [], sections = [], toolMeta = {}, owners = {}, updatedAt = new Date().toISOString() } = {}) {
  const installedSet = new Set(installed.map((name) => String(name ?? '').trim()).filter(Boolean))
  const visibleSet = new Set(visible.map((name) => String(name ?? '').trim()).filter(Boolean))
  const lockedSet = new Set(locked.map((name) => String(name ?? '').trim()).filter(Boolean))
  const metaOf = (name) => {
    const entry = toolMeta && typeof toolMeta === 'object' ? toolMeta[name] : null
    if (!entry || typeof entry !== 'object') return {}
    const description = typeof entry.description === 'string' ? entry.description.slice(0, 1000) : ''
    const owner = owners && typeof owners[name] === 'string' ? owners[name] : ''
    return {
      ...(description ? { description } : {}),
      ...(owner ? { ownerPackage: owner } : {}),
    }
  }
  // run_code 是 PTC 根保留的程序入口（restrict 也禁止点名），不作为可选工具写入清单。
  const toolNames = [...new Set([...installedSet, ...visibleSet, ...lockedSet])]
    .filter((name) => name && name !== 'run_code')
    .sort()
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
      ...(lockedSet.has(name) ? { locked: true } : {}),
      ...metaOf(name),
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
    tools: { allow: ['read_image', 'read', 'grep', 'glob'] },
    skillCatalog: { mode: 'hide' },
    agentInstructions: { mode: 'hide' },
  },
  {
    id: 'long-reason',
    match: { provider: 'local-native', model: 'deepseek-r1-8b*' },
    // 用途：长文/长日志压缩、健康指标结构化、群聊摘要。只出压缩要点，不下结论。
    tools: { allow: ['read', 'grep', 'glob', 'web_fetch'] },
    skillCatalog: { mode: 'hide' },
    agentInstructions: { mode: 'hide' },
  },
  {
    id: 'text-code',
    match: { provider: 'local-native', model: 'qwen3.5-9b' },
    // 用途：插件报错归类、代码片段定位、中文解释、素材整理、页面文本提取。
    tools: { allow: ['read', 'grep', 'glob', 'web_fetch'] },
    skillCatalog: { mode: 'hide' },
    agentInstructions: { mode: 'hide' },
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

  const applyPanelOverride = (profile, override) => {
    if (!override || typeof override !== 'object' || !Array.isArray(override.allow)) return profile
    const allow = override.allow.map((name) => String(name ?? '').trim()).filter(Boolean)
    if (allow.length === 0) return profile
    const next = { ...profile, tools: { ...(profile.tools ?? {}), allow } }
    if (Array.isArray(override.keepMeta)) {
      // 显式数组（含空数组）都采用：[] = 用户撤回了全部独立说明段。
      next.keepMeta = override.keepMeta.map((name) => String(name ?? '').trim()).filter(Boolean)
    }
    if (override.agentInstructions === 'keep' || override.agentInstructions === 'hide') {
      next.agentInstructions = { ...(next.agentInstructions ?? {}), mode: override.agentInstructions }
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
  let catalogLocked = []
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
  const mergeToolDefs = (first, second) => {
    const byName = new Map()
    for (const def of [...(first ?? []), ...(second ?? [])]) {
      if (!def || !def.name) continue
      const prev = byName.get(def.name)
      if (!prev || (!prev.guidanceSection && def.guidanceSection)) byName.set(def.name, def)
    }
    return [...byName.values()].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
  }
  // scope 缺省读全局视图；传入 agent 可读到 agent/预设作用域注册的工具（read/grep/glob、
  // goal/jobs/schedule 等）。agent 作用域在我们安装 tools.restrict 后只看得到白名单子集，
  // 所以带 scope 的采集必须发生在 restrict 之前。
  const readInstalledToolDefs = (scope) => {
    try {
      const service = ctx.tools
      if (!service || typeof service.getAll !== 'function') return []
      const list = scope === undefined ? service.getAll() : service.getAll(scope)
      if (!Array.isArray(list)) return []
      const out = []
      for (const tool of list) {
        const name = typeof tool === 'string' ? tool : String(tool?.name ?? '')
        if (!name) continue
        const guidance = tool && typeof tool === 'object' ? tool.guidance : undefined
        const guidanceSection = typeof guidance?.section === 'string' && guidance.section
          ? guidance.section
          : ''
        // ToolDefinition 继承 ToolSchema，自带宿主 description；新工具也应有可读说明。
        const description = tool && typeof tool.description === 'string' ? tool.description : ''
        out.push({ name, description, guidanceSection })
      }
      return out
    } catch {
      return []
    }
  }

  const profileRoots = () => {
    const explicit = String(process.env.DSH_LOCAL_MODELS_STATE_DIR ?? '').trim()
    if (explicit) {
      const root = path.join(path.dirname(path.resolve(explicit)), 'profiles')
      return fs.existsSync(root) ? [root] : []
    }
    const dshHome = String(process.env.DSH_HOME ?? '').trim() || path.join(os.homedir(), '.dsh')
    return [path.join(dshHome, 'profiles')]
  }

  const writeCatalogNow = () => {
    catalogTimer = null
    try {
      const toolMeta = Object.fromEntries(catalogInstalledDefs.map((tool) => [tool.name, tool]))
      const toolNames = [...new Set([...catalogInstalled, ...catalogVisible, ...catalogLocked])]
        .filter((name) => name && name !== 'run_code')
      const owners = discoverToolOwners({
        toolNames,
        roots: profileRoots(),
        cacheFile: path.join(stateDir(), 'owner-cache.json'),
      })
      const signature = JSON.stringify([
        catalogInstalled,
        catalogVisible,
        catalogLocked,
        catalogSections,
        toolMeta,
        owners,
      ])
      if (signature === lastCatalogSignature) return
      const payload = buildCatalog({
        installed: catalogInstalled,
        visible: catalogVisible,
        locked: catalogLocked,
        sections: catalogSections,
        toolMeta,
        owners,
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

  const setGlobalDefs = (defs) => {
    if (!Array.isArray(defs) || defs.length === 0) return
    catalogGlobalDefs = defs
    // 作用域采集只补全局视图里没有的预设专属工具；全局刷新后去掉重复项，工具下线时也能自然刷新。
    const globalNames = new Set(defs.map((tool) => tool.name))
    catalogScopedDefs = catalogScopedDefs.filter((tool) => !globalNames.has(tool.name))
  }
  const refreshInstalledTools = (scope) => {
    if (scope !== undefined) {
      const scoped = readInstalledToolDefs(scope)
      if (scoped.length > 0) catalogScopedDefs = mergeToolDefs(catalogScopedDefs, scoped)
    } else {
      setGlobalDefs(readInstalledToolDefs())
    }
    catalogInstalledDefs = mergeToolDefs(catalogScopedDefs, catalogGlobalDefs)
    catalogInstalled = catalogInstalledDefs.map((tool) => tool.name)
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

  // 静态层：严格白名单来自 profile.tools.allow（写死在 DEFAULT_PROFILES），不注入正文。
  // 只保留白名单工具对应的原生 guidance 段 + 少量元信息，其余段置空撤回
  // （DSH assembleSystemAdmission 规定：省略已提交段不会撤回，置空才会）。
  // 带 complete:true 的段由宿主重建，无法撤回，跳过。
  const allowedSections = (profile, sections, toolSections) => {
    const meta = Array.isArray(profile?.keepMeta) ? profile.keepMeta : DEFAULT_KEEP_META_SECTIONS
    const keep = new Set()
    for (const name of meta) {
      // 工具说明段只跟工具绑定，不允许作为独立说明段保留（兼容旧配置里的 tool:* 选择）。
      if (typeof name === 'string' && !name.startsWith('tool:')) keep.add(name)
    }
    const allowed = new Set((profile?.tools?.allow ?? []).map(String))
    const sectionNames = new Set()
    for (const section of Array.isArray(sections) ? sections : []) {
      const n = String(section?.name ?? '').trim()
      if (n) sectionNames.add(n)
    }
    for (const tool of allowed) {
      const exact = `tool:${tool}`
      if (sectionNames.has(exact)) keep.add(exact)
    }
    for (const [section, owners] of toolSections || []) {
      if (!section.startsWith('tool:')) continue
      for (const owner of owners) {
        if (allowed.has(owner)) { keep.add(section); break }
      }
    }
    return keep
  }

  const sectionOwners = (section, toolSections) => {
    const mapped = toolSections?.get(section)
    if (mapped && mapped.size > 0) return mapped
    if (section.startsWith('tool:')) return new Set([section.slice(5)])
    return new Set()
  }

  // 动态层：以本步 context.toolStep.declarations 校准静态白名单。
  // toolStep 由 ToolStep.capture(tools, agent) = tools.getAll(agent) 捕获，已应用
  // shadowing 与 restrict，与 request/header.tools 同源。只收紧不放宽：
  // - 白名单里实际未声明的工具，其工具说明段（含 tool:pty/tool:jobs 等共享段）一起撤回；
  // - toolStep 里多出的工具（如 agent scope 自注册的 cua_run_code）不会放行任何段；
  // - toolStep 缺失（诊断性 assembly）时降级为纯静态白名单。
  const effectiveKeep = (profile, context, sections, toolSections) => {
    const keep = allowedSections(profile, sections, toolSections)
    const declarations = context?.toolStep?.declarations
    const expected = profile?.tools?.allow ?? []
    if (!Array.isArray(declarations)) return { keep, visible: undefined, missing: [], extra: [] }
    const visible = new Set(declarations.map((tool) => String(tool?.name ?? '')).filter(Boolean))
    for (const name of [...keep]) {
      if (!name.startsWith('tool:')) continue
      const owners = sectionOwners(name, toolSections)
      let anyVisible = false
      for (const owner of owners) {
        if (visible.has(owner)) { anyVisible = true; break }
      }
      if (!anyVisible) keep.delete(name)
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
      const freshDefs = readInstalledToolDefs()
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
      const defs = readInstalledToolDefs(agent)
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
