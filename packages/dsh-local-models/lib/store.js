import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
export const THINKING_MODES = new Set(['toggle', 'always', 'none'])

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
  return { version: 1, enginePath: '', idleMinutes: 10, autoStartOnRequest: true, models: [] }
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
  const extraArgs = []
  if (input.extraArgs !== undefined) {
    if (!Array.isArray(input.extraArgs)) throw new Error('extraArgs 必须是字符串数组')
    for (const arg of input.extraArgs) {
      const text = String(arg ?? '').trim()
      if (text.length === 0) continue
      if (!text.startsWith('--')) throw new Error(`extraArgs 只接受以 -- 开头的参数：${text}`)
      extraArgs.push(text)
    }
    if (extraArgs.length > 32) throw new Error('extraArgs 最多 32 项')
  }
  return { id, name, gguf, mmproj, contextWindow, maxTokens, vision, thinking, extraArgs }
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
