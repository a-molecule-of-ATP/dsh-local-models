import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'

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
export function stateDir() {
  const explicit = String(process.env.DSH_LOCAL_MODELS_STATE_DIR ?? '').trim()
  if (explicit) return path.resolve(explicit)
  const dshHome = String(process.env.DSH_HOME ?? '').trim() || path.join(os.homedir(), '.dsh')
  return path.join(dshHome, 'local-models')
}

function panelConfigPath() {
  return path.join(stateDir(), 'config.json')
}

export function catalogPath() {
  return path.join(stateDir(), 'catalog.json')
}

/** 每个说明段原文存入 catalog.json 的上限（字符）；面板预览用。 */
export const MAX_SECTION_TEXT = 20000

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

export function buildCatalog({ installed = [], visible = [], locked = [], sections = [], toolMeta = {}, owners = {}, ownerSources = {}, declaredTools = {}, pluginLabels = {}, updatedAt = new Date().toISOString() } = {}) {
  const installedSet = new Set(installed.map((name) => String(name ?? '').trim()).filter(Boolean))
  const visibleSet = new Set(visible.map((name) => String(name ?? '').trim()).filter(Boolean))
  const lockedSet = new Set(locked.map((name) => String(name ?? '').trim()).filter(Boolean))
  const metaOf = (name) => {
    const entry = toolMeta && typeof toolMeta === 'object' ? toolMeta[name] : null
    if (!entry || typeof entry !== 'object') return {}
    const description = typeof entry.description === 'string' ? entry.description.slice(0, 1000) : ''
    const owner = owners && typeof owners[name] === 'string' ? owners[name] : ''
    const ownerLabel = owner && pluginLabels && typeof pluginLabels[owner] === 'string' ? pluginLabels[owner] : ''
    const declared = declaredTools && typeof declaredTools[name] === 'object' && declaredTools[name] ? declaredTools[name] : null
    const ownerSource = ownerSources && typeof ownerSources[name] === 'string' ? ownerSources[name] : ''
    return {
      ...(description ? { description } : {}),
      ...(owner ? { ownerPackage: owner } : {}),
      ...(ownerLabel ? { ownerLabel } : {}),
      ...(ownerSource ? { ownerSource } : {}),
      ...(declared?.displayName ? { displayName: declared.displayName } : {}),
      ...(declared?.displayNameEn ? { displayNameEn: declared.displayNameEn } : {}),
      ...(declared?.userDescription ? { userDescription: declared.userDescription } : {}),
      ...(declared?.modelDescription ? { modelDescription: declared.modelDescription } : {}),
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

export function readPanelState() {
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

export function readPanelToolProfiles() {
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

export const applyPanelOverride = (profile, override) => {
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
export const mergeToolDefs = (first, second) => {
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
export const readInstalledToolDefs = (ctx, scope) => {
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

export const profileRoots = () => {
  const explicit = String(process.env.DSH_LOCAL_MODELS_STATE_DIR ?? '').trim()
  if (explicit) {
    const root = path.join(path.dirname(path.resolve(explicit)), 'profiles')
    return fs.existsSync(root) ? [root] : []
  }
  const dshHome = String(process.env.DSH_HOME ?? '').trim() || path.join(os.homedir(), '.dsh')
  return [path.join(dshHome, 'profiles')]
}

export const matchModel = (pattern, model) => {
  const p = String(pattern ?? '')
  const m = String(model ?? '')
  if (p === '*' || p === m) return true
  if (p.endsWith('*') && m.startsWith(p.slice(0, -1))) return true
  return false
}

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
export const effectiveKeep = (profile, context, sections, toolSections) => {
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

export const dropList = (value, fallback) => {
  if (Array.isArray(value)) return new Set(value.map(String))
  return new Set(fallback)
}
