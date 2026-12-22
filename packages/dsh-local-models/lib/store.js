import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
export const THINKING_MODES = new Set(['toggle', 'always', 'none'])
export const TOOL_PROFILE_MODELS = ['qwen3.5-4b', 'deepseek-r1-8b', 'qwen3.5-9b']
export const TOOL_PROFILE_ALLOWED_TOOLS = new Set([
  'read_image', 'read', 'grep', 'glob', 'im_read', 'im_history',
  'web_fetch', 'read_mcp_resource', 'skill',
])
export const TOOL_PROFILE_DEFAULTS = {
  'qwen3.5-4b': ['read_image', 'read', 'grep', 'glob', 'im_read', 'im_history'],
  'deepseek-r1-8b': ['read', 'grep', 'glob', 'im_read', 'im_history', 'web_fetch', 'read_mcp_resource'],
  'qwen3.5-9b': ['read', 'grep', 'glob', 'im_read', 'im_history', 'web_fetch', 'read_mcp_resource', 'skill'],
}
const SECTION_NAME_RE = /^[a-z][a-z0-9:_-]{0,79}$/

export function stateDir() {
  const explicit = String(process.env.DSH_LOCAL_MODELS_STATE_DIR ?? '').trim()
  if (explicit) return path.resolve(explicit)
  const dshHome = String(process.env.DSH_HOME ?? '').trim() || path.join(os.homedir(), '.dsh')
  return path.join(dshHome, 'local-models')
}

export function configPath() {
  return path.join(stateDir(), 'config.json')
}

export function logPath(id) {
  return path.join(stateDir(), 'logs', `${id}.log`)
}

export function defaultConfig() {
  return { version: 1, enginePath: '', idleMinutes: 10, autoStartOnRequest: true, models: [], toolProfiles: {} }
}

/** 面板保存的模型工具白名单覆盖；无效条目静默丢弃，保证面板/插件不被写坏。 */
export function normalizeToolProfiles(raw) {
  const out = {}
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return out
  for (const key of TOOL_PROFILE_MODELS) {
    const entry = raw[key]
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) continue
    const allow = []
    if (Array.isArray(entry.allow)) {
      for (const item of entry.allow) {
        const name = String(item ?? '').trim()
        if (TOOL_PROFILE_ALLOWED_TOOLS.has(name) && !allow.includes(name)) allow.push(name)
      }
    }
    if (allow.length === 0) continue
    const norm = { allow }
    if (Array.isArray(entry.keepMeta)) {
      const keepMeta = []
      for (const item of entry.keepMeta) {
        const name = String(item ?? '').trim()
        if (SECTION_NAME_RE.test(name) && !keepMeta.includes(name) && keepMeta.length < 16) keepMeta.push(name)
      }
      if (keepMeta.length > 0) norm.keepMeta = keepMeta
    }
    out[key] = norm
  }
  return out
}

export function validateModel(input) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('模型配置必须是对象')
  }
  const id = String(input.id ?? '').trim()
  if (!MODEL_ID_RE.test(id)) {
    throw new Error('模型 id 只能包含字母、数字、点、下划线和短横线，且以字母或数字开头（最长 64）')
  }
  const gguf = String(input.gguf ?? '').trim()
  if (gguf.length === 0) throw new Error('gguf 路径不能为空')
  const rawName = String(input.name ?? '').trim()
  const name = rawName.length > 0 ? rawName : id
  const mmprojRaw = input.mmproj
  const mmproj = typeof mmprojRaw === 'string' && mmprojRaw.trim().length > 0 ? mmprojRaw.trim() : null
  const contextWindow = toInt(input.contextWindow, 32768)
  if (contextWindow < 2048 || contextWindow > 1048576) throw new Error('contextWindow 需在 2048–1048576 之间')
  const maxTokens = toInt(input.maxTokens, Math.min(4096, Math.floor(contextWindow / 4)))
  if (maxTokens < 256 || maxTokens > 32768) throw new Error('maxTokens 需在 256–32768 之间')
  const thinking = input.thinking === undefined ? 'toggle' : String(input.thinking)
  if (!THINKING_MODES.has(thinking)) throw new Error('thinking 只能是 toggle / always / none')
  const vision = input.vision === undefined ? mmproj !== null : Boolean(input.vision)
  if (vision && !mmproj) throw new Error('视觉模型需要配置 mmproj 投影文件')
  const ngl = toInt(input.ngl, 99)
  if (ngl < 0 || ngl > 999) throw new Error('ngl 需在 0–999 之间')
  const fit = input.fit === undefined ? false : Boolean(input.fit)
  const flashAttention = input.flashAttention === undefined ? 'on' : String(input.flashAttention)
  if (!['on', 'off', 'auto'].includes(flashAttention)) throw new Error('flashAttention 只能是 on / off / auto')
  const kvType = input.kvType === undefined ? 'q8_0' : String(input.kvType)
  if (!['q8_0', 'f16'].includes(kvType)) throw new Error('kvType 只能是 q8_0 / f16')
  const parallel = toInt(input.parallel, 1)
  if (parallel < 1 || parallel > 8) throw new Error('parallel 需在 1–8 之间')
  const imageMinTokens = optionalInt(input.imageMinTokens, 0, 4096, 'imageMinTokens')
  const imageMaxTokens = optionalInt(input.imageMaxTokens, 0, 8192, 'imageMaxTokens')
  if (imageMinTokens !== null && imageMaxTokens !== null && imageMinTokens > imageMaxTokens) {
    throw new Error('imageMinTokens 不能大于 imageMaxTokens')
  }
  const extraArgs = []
  if (input.extraArgs !== undefined) {
    if (!Array.isArray(input.extraArgs)) throw new Error('extraArgs 必须是字符串数组')
    for (let index = 0; index < input.extraArgs.length; index++) {
      const text = String(input.extraArgs[index] ?? '').trim()
      if (text.length === 0) continue
      if (extraArgs.length === 0 && !text.startsWith('--')) {
        throw new Error(`extraArgs 必须以 -- 参数开头：${text}`)
      }
      extraArgs.push(text)
    }
    if (extraArgs.length > 32) throw new Error('extraArgs 最多 32 项')
  }
  return {
    id,
    name,
    gguf,
    mmproj,
    contextWindow,
    maxTokens,
    vision,
    thinking,
    ngl,
    fit,
    flashAttention,
    kvType,
    parallel,
    imageMinTokens,
    imageMaxTokens,
    extraArgs,
  }
}

function optionalInt(value, min, max, label) {
  if (value === undefined || value === null || value === '') return null
  const num = Number(value)
  if (!Number.isFinite(num)) throw new Error(`${label} 必须是数字`)
  const int = Math.trunc(num)
  if (int < min || int > max) throw new Error(`${label} 需在 ${min}–${max} 之间`)
  return int
}

function toInt(value, fallback) {
  const num = Number(value)
  if (!Number.isFinite(num)) return fallback
  return Math.trunc(num)
}

export function normalizeConfig(raw) {
  const base = defaultConfig()
  if (raw === null || typeof raw !== 'object') return base
  const models = []
  const seen = new Set()
  for (const item of Array.isArray(raw.models) ? raw.models : []) {
    try {
      const model = validateModel(item)
      if (seen.has(model.id)) continue
      seen.add(model.id)
      models.push(model)
    } catch {
      /* skip invalid entries, keep the panel / plugin alive */
    }
  }
  const idleRaw = Number(raw.idleMinutes)
  const idleMinutes = Number.isFinite(idleRaw) ? Math.min(1440, Math.max(0, idleRaw)) : base.idleMinutes
  return {
    version: 1,
    enginePath: typeof raw.enginePath === 'string' ? raw.enginePath : base.enginePath,
    idleMinutes,
    autoStartOnRequest: raw.autoStartOnRequest === undefined ? true : Boolean(raw.autoStartOnRequest),
    models,
    toolProfiles: normalizeToolProfiles(raw.toolProfiles),
  }
}

export function loadConfig() {
  try {
    const text = fs.readFileSync(configPath(), 'utf8')
    return normalizeConfig(JSON.parse(text))
  } catch {
    return defaultConfig()
  }
}

export function saveConfig(config) {
  const dir = stateDir()
  fs.mkdirSync(dir, { recursive: true })
  const file = configPath()
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
  const normalized = normalizeConfig(config)
  fs.writeFileSync(tmp, `${JSON.stringify(normalized, null, 2)}\n`, 'utf8')
  fs.renameSync(tmp, file)
  return normalized
}
