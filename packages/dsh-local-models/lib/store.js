import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  defaultProfileIdFor,
  normalizeProfileId,
  normalizeSectionPresets,
  normalizeToolPresets,
  normalizeToolProfiles,
  TOOL_PROFILE_DEFAULTS,
  TOOL_PROFILE_MODELS,
  WHITELIST_MODELS,
} from './whitelist.js'

export {
  defaultProfileIdFor,
  normalizeProfileId,
  normalizeSectionPresets,
  normalizeToolPresets,
  normalizeToolProfiles,
  TOOL_PROFILE_DEFAULTS,
  TOOL_PROFILE_MODELS,
  WHITELIST_MODELS,
}

export const MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
export const THINKING_MODES = new Set(['toggle', 'always', 'none'])

/** 外部进程模型：配置了 OpenAI 兼容服务根地址（baseUrl）的模型，不由本插件托管进程。 */
export function isExternalModel(model) {
  return Boolean(model && typeof model.baseUrl === 'string' && model.baseUrl.trim().length > 0)
}

/** 外部服务的 OpenAI API 根（补 `/v1`；配置里的 baseUrl 已剥掉末尾 `/v1`）。 */
export function externalApiBase(baseUrl) {
  const root = String(baseUrl ?? '').trim().replace(/\/+$/, '')
  if (!root) return ''
  return /\/v1$/i.test(root) ? root : `${root}/v1`
}

/** 规范化外部服务地址：只接受 http/https，去掉末尾斜杠与 `/v1`，拒绝查询串/锚点。 */
export function normalizeBaseUrl(value) {
  if (value === undefined || value === null) return null
  const raw = typeof value === 'string' ? value.trim() : String(value).trim()
  if (raw.length === 0) return null
  let url
  try {
    url = new URL(raw)
  } catch {
    throw new Error(`baseUrl 不是合法 URL：${raw}`)
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('baseUrl 只支持 http:// 或 https://')
  }
  if (url.username || url.password) throw new Error('baseUrl 不支持内嵌用户名/密码')
  if (url.search || url.hash) throw new Error('baseUrl 不支持查询串或锚点')
  let pathname = url.pathname.replace(/\/+$/, '')
  if (/\/v1$/i.test(pathname)) pathname = pathname.slice(0, -3)
  return `${url.origin}${pathname}`
}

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
  return {
    version: 1,
    enginePath: '',
    idleMinutes: 10,
    autoStartOnRequest: true,
    models: [],
    toolProfiles: {},
    toolPresets: [],
    sectionPresets: [],
  }
}

export function validateModel(input) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('模型配置必须是对象')
  }
  const id = String(input.id ?? '').trim()
  if (!MODEL_ID_RE.test(id)) {
    throw new Error('模型 id 只能包含字母、数字、点、下划线和短横线，且以字母或数字开头（最长 64）')
  }
  const baseUrl = normalizeBaseUrl(input.baseUrl)
  const external = baseUrl !== null
  const gguf = String(input.gguf ?? '').trim()
  if (gguf.length === 0 && !external) throw new Error('gguf 路径不能为空（或填写 baseUrl 以接入外部 OpenAI 兼容服务）')
  const remoteModelRaw = String(input.remoteModel ?? '').trim()
  const remoteModel = external && remoteModelRaw.length > 0 ? remoteModelRaw : null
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
  if (vision && !mmproj && !external) throw new Error('视觉模型需要配置 mmproj 投影文件')
  // 用途档位：内置模型保留原用途；新导入模型缺省按视觉→vision-ocr、否则 text-code。
  const profileRaw = input.profileId
  let profileId
  if (profileRaw === undefined || profileRaw === null || String(profileRaw).trim() === '') {
    profileId = defaultProfileIdFor(id, vision)
  } else {
    profileId = normalizeProfileId(profileRaw)
    if (!profileId) throw new Error('profileId 只能是 vision-ocr / long-reason / text-code')
  }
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
    ...(external ? { baseUrl, ...(remoteModel ? { remoteModel } : {}) } : {}),
    mmproj,
    contextWindow,
    maxTokens,
    vision,
    thinking,
    profileId,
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
    toolPresets: normalizeToolPresets(raw.toolPresets),
    sectionPresets: normalizeSectionPresets(raw.sectionPresets),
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
