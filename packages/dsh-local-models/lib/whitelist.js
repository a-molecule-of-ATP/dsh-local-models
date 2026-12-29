import crypto from 'node:crypto'

export const DEFAULT_KEEP_META_SECTIONS = ['context:file-reference']
export const TOOL_NAME_RE = /^[A-Za-z][A-Za-z0-9_.:-]{0,79}$/
export const SECTION_NAME_RE = /^[a-z][a-z0-9:_-]{0,79}$/
export const PRESET_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/
const MAX_TOOLS = 300
const MAX_KEEP_META = 300
const MAX_PRESETS = 30
const MAX_PRESET_NAME = 32

// 与 store.js 保持一致：排除 Windows 保留设备名（CON/NUL/COM1 等）与尾随点。
export const MODEL_ID_RE = /^(?!(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$))[A-Za-z0-9](?:[A-Za-z0-9._-]{0,62}[A-Za-z0-9_-])?$/i

export const PROFILE_IDS = ['vision-ocr', 'long-reason', 'text-code']

/** 按用途的默认工具集；与 lib/profile DEFAULT_PROFILES 对齐（同包测试守护）。 */
export const PROFILE_DEFAULTS = {
  'vision-ocr': {
    allow: ['read_image', 'read', 'grep', 'glob'],
    keepMeta: DEFAULT_KEEP_META_SECTIONS,
  },
  'long-reason': {
    allow: ['read', 'grep', 'glob', 'web_fetch'],
    keepMeta: DEFAULT_KEEP_META_SECTIONS,
  },
  'text-code': {
    allow: ['read', 'grep', 'glob', 'web_fetch'],
    keepMeta: DEFAULT_KEEP_META_SECTIONS,
  },
}

export const WHITELIST_MODELS = [
  {
    id: 'qwen3.5-4b',
    profileId: 'vision-ocr',
    label: '4B 视觉 OCR',
    defaultAllow: [...PROFILE_DEFAULTS['vision-ocr'].allow],
    defaultKeepMeta: [...PROFILE_DEFAULTS['vision-ocr'].keepMeta],
  },
  {
    id: 'deepseek-r1-8b',
    profileId: 'long-reason',
    label: 'R1 长文推理',
    defaultAllow: [...PROFILE_DEFAULTS['long-reason'].allow],
    defaultKeepMeta: [...PROFILE_DEFAULTS['long-reason'].keepMeta],
  },
  {
    id: 'qwen3.5-9b',
    profileId: 'text-code',
    label: '9B 中文与代码',
    defaultAllow: [...PROFILE_DEFAULTS['text-code'].allow],
    defaultKeepMeta: [...PROFILE_DEFAULTS['text-code'].keepMeta],
  },
]

/** 内置模型保留既有用途；自定义模型按计划缺省：vision → vision-ocr，否则 text-code。 */
export function defaultProfileIdFor(id, vision = false) {
  const builtin = WHITELIST_MODELS.find((item) => item.id === id)
  if (builtin) return builtin.profileId
  return vision === true ? 'vision-ocr' : 'text-code'
}

export function normalizeProfileId(value) {
  const text = String(value ?? '').trim()
  return PROFILE_IDS.includes(text) ? text : ''
}

/**
 * 面板白名单模型清单：按当前配置的模型动态生成。
 * - 三个内置 id 仍使用原来的 label/defaultAllow/defaultKeepMeta；
 * - 自定义模型按 profileId（缺省按 vision）取对应用途的默认 allow / keepMeta；
 * - 配置为空时回退内置 3 项（兼容旧状态调用）。
 */
export function buildWhitelistModels(models = null) {
  const configured = Array.isArray(models)
    ? models.filter((item) => item && typeof item === 'object' && MODEL_ID_RE.test(String(item.id ?? '').trim()))
    : []
  const source = configured.length > 0
    ? configured
    : WHITELIST_MODELS.map((item) => ({ id: item.id, name: item.label, profileId: item.profileId, vision: item.id === 'qwen3.5-4b' }))
  const seen = new Set()
  const out = []
  for (const model of source) {
    const id = String(model.id ?? '').trim()
    if (seen.has(id)) continue
    seen.add(id)
    const builtin = WHITELIST_MODELS.find((item) => item.id === id)
    if (builtin) {
      out.push({
        id,
        label: builtin.label,
        profileId: builtin.profileId,
        defaultAllow: [...builtin.defaultAllow],
        defaultKeepMeta: [...builtin.defaultKeepMeta],
      })
      continue
    }
    const profileId = normalizeProfileId(model.profileId) || defaultProfileIdFor(id, model.vision === true)
    const preset = PROFILE_DEFAULTS[profileId] || PROFILE_DEFAULTS['text-code']
    const name = String(model.name ?? '').trim()
    out.push({
      id,
      label: name.length > 0 ? name : id,
      profileId,
      defaultAllow: [...preset.allow],
      defaultKeepMeta: [...preset.keepMeta],
    })
  }
  return out
}

export const TOOL_PROFILE_MODELS = WHITELIST_MODELS.map((item) => item.id)
export const TOOL_PROFILE_DEFAULTS = Object.fromEntries(
  WHITELIST_MODELS.map((item) => [item.id, [...item.defaultAllow]]),
)


// 来源分类与中文词典拆到 lib/tool-dictionary.js；此处保留同名导出，避免调用方改 import。
export { toolLabel, sectionLabel, classifyTool, classifySection } from './tool-dictionary.js'


function normalizeList(input, pattern, limit) {
  const out = []
  if (!Array.isArray(input)) return out
  for (const item of input) {
    const name = String(item ?? '').trim()
    if (!pattern.test(name) || out.includes(name)) continue
    out.push(name)
    if (out.length >= limit) break
  }
  return out
}

/** 模型工具白名单覆盖：allow 非空才保留；keepMeta 显式给出数组就保留（含 []）；agentInstructions 仅接受 keep/hide。 */
export function normalizeToolProfiles(raw, allowedIds = null) {
  const out = {}
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return out
  const allowed = allowedIds === null || allowedIds === undefined
    ? null
    : (allowedIds instanceof Set ? allowedIds : new Set(Array.from(allowedIds, String)))
  for (const key of Object.keys(raw)) {
    if (!MODEL_ID_RE.test(key)) continue
    if (allowed !== null && !allowed.has(key)) continue
    const entry = raw[key]
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) continue
    const allow = normalizeList(entry.allow, TOOL_NAME_RE, MAX_TOOLS)
    if (allow.length === 0) continue
    const norm = { allow }
    if (Array.isArray(entry.keepMeta)) {
      // 显式数组（包括空数组）都保留：[] 表示用户撤回了全部独立说明段。
      norm.keepMeta = normalizeList(entry.keepMeta, SECTION_NAME_RE, MAX_KEEP_META)
    }
    if (entry.agentInstructions === 'keep' || entry.agentInstructions === 'hide') {
      norm.agentInstructions = entry.agentInstructions
    }
    out[key] = norm
  }
  return out
}

function cleanPresetName(value) {
  const name = String(value ?? '').trim()
  if (name.length === 0 || name.length > MAX_PRESET_NAME) return ''
  return name
}

function makePresetId(prefix, taken) {
  for (let i = 0; i < 8; i++) {
    const id = `${prefix}-${crypto.randomBytes(4).toString('hex')}`
    if (!taken.has(id)) return id
  }
  return `${prefix}-${Date.now().toString(36)}`
}

function normalizePresets(raw, { prefix, pattern, field }) {
  const out = []
  if (!Array.isArray(raw)) return out
  const takenIds = new Set()
  for (const item of raw) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) continue
    const name = cleanPresetName(item.name)
    if (!name) continue
    const values = normalizeList(item[field], pattern, MAX_TOOLS)
    if (values.length === 0) continue
    let id = String(item.id ?? '').trim()
    if (!PRESET_ID_RE.test(id) || takenIds.has(id)) id = makePresetId(prefix, takenIds)
    takenIds.add(id)
    const preset = { id, name, [field]: values }
    // 同名保存视为覆盖原预设。
    const existing = out.findIndex((entry) => entry.name === name)
    if (existing >= 0) out[existing] = preset
    else if (out.length < MAX_PRESETS) out.push(preset)
  }
  return out
}

export function normalizeToolPresets(raw) {
  return normalizePresets(raw, { prefix: 'tp', pattern: TOOL_NAME_RE, field: 'tools' })
}

export function normalizeSectionPresets(raw) {
  return normalizePresets(raw, { prefix: 'sp', pattern: SECTION_NAME_RE, field: 'sections' })
}

/**
 * 工具说明段：DSH 的 tool:<name> 段既有「一个工具一段」，也有多个工具共享一段
 * （tool:goal / tool:jobs / tool:pty / tool:dsh-builtin-browser 等）。它们都随
 * 「允许的工具」自动保留/撤回，不再在「保留的说明段」卡片里作为独立开关出现；
 * 绑定关系由精简层从真实工具定义与说明段动态推导，不在这里写死工具名。
 */
export function isAutoToolSection(sectionName) {
  const name = String(sectionName ?? '')
  return name.startsWith('tool:')
}

export function whitelistDefaults(models = null) {
  return Object.fromEntries(buildWhitelistModels(models).map((item) => [
    item.id,
    { allow: [...item.defaultAllow], keepMeta: [...item.defaultKeepMeta] },
  ]))
}
