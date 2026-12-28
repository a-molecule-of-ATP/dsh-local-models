import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { deriveGgufCapabilities, readGgufMetadata, suggestImportContextWindow } from './gguf.js'
import { MODEL_ID_RE, stateDir } from './store.js'

export const MODEL_LIBRARY_DIR = 'models'
export const MAX_TOKENS_CAP = 4096
const SHARD_RE = /^(.*)-(\d{5})-of-(\d{5})\.gguf$/i

export function errorText(error) {
  return String(error?.message ?? error)
}

/** 模型库根目录：`<stateDir>/models`（可由参数覆盖，测试用临时目录）。 */
export function modelsRoot(root) {
  if (typeof root === 'string' && root.trim().length > 0) return path.resolve(root)
  return path.join(stateDir(), MODEL_LIBRARY_DIR)
}

export function defaultOllamaRoot() {
  return path.join(os.homedir(), '.ollama', 'models')
}

export function normalizeSlug(input, fallback = 'model') {
  const text = String(input ?? '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\.gguf$/i, '')
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[^A-Za-z0-9]+/, '')
    .replace(/[._-]+$/, '')
    .slice(0, 64)
  return MODEL_ID_RE.test(text) ? text : fallback
}

export function requireRegularFile(file, label) {
  const absolute = path.resolve(String(file ?? ''))
  let stat
  try {
    stat = fs.lstatSync(absolute)
  } catch {
    throw new Error(`${label} 不存在：${absolute}`)
  }
  if (stat.isSymbolicLink()) throw new Error(`${label} 不能是符号链接：${absolute}`)
  if (!stat.isFile()) throw new Error(`${label} 不是普通文件：${absolute}`)
  return { file: absolute, stat }
}

export function shardParts(file) {
  const match = SHARD_RE.exec(path.basename(file))
  if (!match) return null
  const index = Number(match[2])
  const total = Number(match[3])
  if (!Number.isInteger(total) || total < 1 || index < 1 || index > total) return null
  return { prefix: match[1], index, total }
}

function collectShards(primary) {
  const parts = shardParts(primary)
  if (!parts) return { files: [primary], primary, sharded: false, count: 1, index: 1 }
  if (parts.total === 1) return { files: [primary], primary, sharded: false, count: 1, index: 1 }
  const dir = path.dirname(primary)
  const files = []
  const missing = []
  for (let i = 1; i <= parts.total; i++) {
    const name = `${parts.prefix}-${String(i).padStart(5, '0')}-of-${String(parts.total).padStart(5, '0')}.gguf`
    const expect = path.join(dir, name)
    try {
      const st = fs.lstatSync(expect)
      if (st.isSymbolicLink() || !st.isFile()) throw new Error('not a regular file')
      files.push(expect)
    } catch {
      missing.push(name)
    }
  }
  if (missing.length > 0) {
    throw new Error(`GGUF 分片不完整：缺少 ${missing.join(', ')}`)
  }
  return {
    files,
    primary: files[0],
    sharded: true,
    count: parts.total,
    index: files.indexOf(primary) + 1,
  }
}

/** 在主 GGUF 同目录自动探测 mmproj*.gguf（只认普通文件，跳过符号链接与分片）。 */
function detectSiblingMmproj(modelFile) {
  let entries
  let dir
  try {
    dir = path.dirname(modelFile)
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    return { candidates: [], skippedSymlinks: [] }
  }
  const candidates = []
  const skippedSymlinks = []
  for (const entry of entries) {
    const base = entry.name
    if (!/\.gguf$/i.test(base) || !/mmproj/i.test(base) || shardParts(base)) continue
    if (entry.isSymbolicLink()) {
      skippedSymlinks.push(base)
      continue
    }
    if (!entry.isFile()) continue
    candidates.push(path.join(dir, base))
  }
  candidates.sort()
  return { candidates, skippedSymlinks }
}

function inspectMmproj(mmprojPath) {
  if (mmprojPath === undefined || mmprojPath === null || String(mmprojPath).trim() === '') return null
  const { file, stat } = requireRegularFile(mmprojPath, 'mmproj 文件')
  if (shardParts(file)) throw new Error(`mmproj 不支持分片：${file}`)
  let metadata
  try {
    metadata = readGgufMetadata(file)
  } catch (error) {
    throw new Error(`mmproj 文件无效：${errorText(error)}`)
  }
  const raw = metadata.raw ?? {}
  const projectorTypeRaw = raw['clip.projector_type'] ?? raw['clip.projector_type_name']
  const projectorType = typeof projectorTypeRaw === 'string' && projectorTypeRaw.trim().length > 0
    ? projectorTypeRaw.trim()
    : null
  return {
    path: file,
    bytes: stat.size,
    architecture: String(metadata.architecture ?? ''),
    contextLength: Number.isFinite(Number(metadata.contextLength)) ? Number(metadata.contextLength) : null,
    projectorType,
    hasVisionEncoder: raw['clip.has_vision_encoder'] !== false,
  }
}

/**
 * 检查一个本地 GGUF 模型文件（含分片）与可选 mmproj，推导能力与建议草稿字段。
 * 不写配置、不建目录。源文件必须是普通文件（不跟随符号链接）。
 */
export function inspectGgufFile(modelPath, options = {}) {
  if (typeof modelPath !== 'string' || modelPath.trim().length === 0) throw new Error('缺少 GGUF 文件路径')
  const { file, stat } = requireRegularFile(modelPath, 'GGUF 文件')
  const shards = collectShards(file)
  let metadata
  try {
    metadata = readGgufMetadata(shards.primary)
  } catch (error) {
    throw new Error(`GGUF 文件无效：${errorText(error)}`)
  }
  const capabilities = deriveGgufCapabilities(metadata)
  const explicitMmproj = options.mmprojPath ?? null
  const autoDetect = options.autoDetectMmproj !== false &&
    (explicitMmproj === null || String(explicitMmproj).trim().length === 0)
  const detection = autoDetect ? detectSiblingMmproj(file) : { candidates: [], skippedSymlinks: [] }
  const mmprojCandidate = autoDetect ? (detection.candidates[0] || null) : explicitMmproj
  const mmproj = inspectMmproj(mmprojCandidate)
  const contextWindow = suggestImportContextWindow(capabilities.contextLength)
  const totalBytes = shards.files.reduce((sum, item) => {
    try { return sum + fs.statSync(item).size } catch { return sum }
  }, 0)
  return {
    path: file,
    kind: 'gguf',
    bytes: totalBytes,
    autoDetectedMmproj: autoDetect && mmproj !== null,
    autoMmprojCandidates: detection.candidates,
    autoMmprojSkippedSymlinks: detection.skippedSymlinks,
    files: {
      model: shards.primary,
      modelFiles: shards.files,
      mmproj: mmproj ? mmproj.path : null,
    },
    shard: { sharded: shards.sharded, count: shards.count, index: shards.index },
    metadata: {
      architecture: capabilities.architecture,
      name: capabilities.name,
      contextLength: capabilities.contextLength,
      blockCount: Number.isFinite(Number(metadata.blockCount)) ? Number(metadata.blockCount) : null,
      embeddingLength: Number.isFinite(Number(metadata.embeddingLength)) ? Number(metadata.embeddingLength) : null,
      fileBytes: stat.size,
    },
    capabilities: {
      chatTemplate: capabilities.chatTemplate,
      thinking: capabilities.thinking,
      reasoning: capabilities.reasoning,
      reasoningContent: capabilities.reasoningContent,
      toolCall: capabilities.toolCall,
      vision: mmproj !== null,
      projectorType: mmproj ? mmproj.projectorType : null,
    },
    mmproj,
    suggested: {
      contextWindow,
      maxTokens: Math.max(256, Math.min(MAX_TOKENS_CAP, Math.floor(contextWindow / 4))),
      vision: mmproj !== null,
      thinking: capabilities.thinking,
    },
  }
}
