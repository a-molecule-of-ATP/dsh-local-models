import crypto from 'node:crypto'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { deriveGgufCapabilities, readGgufMetadata, suggestImportContextWindow } from './gguf.js'
import { MODEL_ID_RE, stateDir, validateModel } from './store.js'
import { defaultProfileIdFor, normalizeProfileId } from './whitelist.js'

export const MODEL_LIBRARY_DIR = 'models'
export const MAX_TOKENS_CAP = 4096
const OLLAMA_MANIFEST_MAX_BYTES = 1024 * 1024
const SHARD_RE = /^(.*)-(\d{5})-of-(\d{5})\.gguf$/i
const OLLAMA_DIGEST_RE = /^sha256:([0-9a-f]{64})$/

function errorText(error) {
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

function normalizeSlug(input, fallback = 'model') {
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

function requireRegularFile(file, label) {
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

function shardParts(file) {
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

function takenIdSet(destRoot, takenIds = null) {
  const taken = new Set()
  if (takenIds !== null && takenIds !== undefined) {
    for (const id of takenIds) taken.add(String(id))
  }
  try {
    for (const entry of fs.readdirSync(destRoot, { withFileTypes: true })) {
      if (entry.name.startsWith('.tmp-')) continue
      taken.add(entry.name)
    }
  } catch { /* destRoot not created yet */ }
  return taken
}

function resolveAvailableId(destRoot, preferred, takenIds, explicit) {
  const base = normalizeSlug(preferred, 'model')
  const taken = takenIdSet(destRoot, takenIds)
  if (!taken.has(base)) return base
  if (explicit) throw new Error(`模型 id 已存在：${base}`)
  for (let suffix = 2; suffix <= 999; suffix++) {
    const candidate = `${base.slice(0, 64 - String(suffix).length - 1)}-${suffix}`
    if (!taken.has(candidate)) return candidate
  }
  throw new Error(`无法为模型生成未占用的 id：${base}`)
}

function makeDraft({ id, name, profileId, gguf, mmproj, contextWindow, thinking, vision }) {
  let chosenProfile
  if (profileId === undefined || profileId === null || String(profileId).trim() === '') {
    chosenProfile = defaultProfileIdFor(id, vision === true)
  } else {
    chosenProfile = normalizeProfileId(profileId)
    if (!chosenProfile) throw new Error('profileId 只能是 vision-ocr / long-reason / text-code')
  }
  const ctx = suggestImportContextWindow(contextWindow)
  return validateModel({
    id,
    name: String(name ?? '').trim() || id,
    gguf,
    mmproj,
    contextWindow: ctx,
    maxTokens: Math.max(256, Math.min(MAX_TOKENS_CAP, Math.floor(ctx / 4))),
    vision: vision === true,
    thinking,
    profileId: chosenProfile,
  })
}

function ensureCopySpace(dest, bytes) {
  const need = Math.max(0, Number(bytes) || 0)
  let free = null
  try {
    const stat = fs.statfsSync(path.dirname(dest))
    free = Number(stat.bavail) * Number(stat.bsize)
  } catch { /* statfs 不可用时交给实际复制报错 */ }
  if (Number.isFinite(free) && free < need) {
    const mib = (value) => Math.ceil(value / (1024 * 1024))
    throw new Error(`磁盘剩余空间不足：需要约 ${mib(need)} MiB，可用 ${mib(free)} MiB`)
  }
}

async function copyWithProgress(src, dest, onProgress) {
  const stat = await fsp.stat(src)
  const total = stat.size
  ensureCopySpace(dest, total)
  let copied = 0
  let lastReported = 0
  const meter = new Transform({
    transform(chunk, _encoding, callback) {
      copied += chunk.length
      if (onProgress && (copied === total || copied - lastReported >= 4 * 1024 * 1024)) {
        lastReported = copied
        try {
          onProgress({
            phase: 'copying',
            asset: path.basename(src),
            received: copied,
            total,
            percent: total > 0 ? Math.min(100, Math.round((copied / total) * 100)) : 100,
          })
        } catch { /* progress callback must not break import */ }
      }
      callback(null, chunk)
    },
  })
  await pipeline(fs.createReadStream(src), meter, fs.createWriteStream(dest, { flags: 'wx' }))
}

/**
 * 优先硬链接；同盘/跨盘回退复制（EXDEV）。mode='copy' 永远复制，mode='link' 只硬链接。
 * 返回 { linked, copied }；linkImpl / copyImpl 仅用于单测注入。
 */
export async function transferFile(src, dest, options = {}) {
  const mode = options.mode === 'copy' || options.mode === 'link' ? options.mode : 'auto'
  const linkImpl = typeof options.linkImpl === 'function' ? options.linkImpl : fsp.link
  const copyImpl = typeof options.copyImpl === 'function' ? options.copyImpl : copyWithProgress
  if (mode !== 'copy') {
    try {
      await linkImpl(src, dest)
      return { linked: true, copied: false }
    } catch (error) {
      if (mode === 'link') throw error
      const code = String(error?.code ?? '')
      if (code !== 'EXDEV' && code !== 'EPERM' && code !== 'ENOTSUP') throw error
    }
  }
  await copyImpl(src, dest, { onProgress: options.onProgress })
  return { linked: false, copied: true }
}

function normalizeTransferMode(value) {
  return value === 'copy' || value === 'link' ? value : 'auto'
}

async function makeTempDir(destRoot, id) {
  await fsp.mkdir(destRoot, { recursive: true })
  const temp = path.join(destRoot, `.tmp-${id}-${crypto.randomBytes(4).toString('hex')}`)
  await fsp.mkdir(temp, { recursive: false })
  return temp
}

async function writeJson(file, payload) {
  await fsp.writeFile(file, `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
}

async function renameIntoPlace(temp, finalDir) {
  try {
    await fsp.rename(temp, finalDir)
  } catch (error) {
    if (error?.code === 'EEXIST' || error?.code === 'ENOTEMPTY' || error?.code === 'EPERM') {
      throw new Error(`目标模型库目录已存在：${finalDir}`)
    }
    throw error
  }
}

function readJsonFile(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'))
}

function samePath(a, b) {
  const left = path.resolve(String(a ?? ''))
  const right = path.resolve(String(b ?? ''))
  return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right
}

// ---------------- Ollama ----------------

export function parseOllamaManifestEntry(manifestPath, root = defaultOllamaRoot()) {
  const rootAbs = path.resolve(root)
  const manifestAbs = path.resolve(String(manifestPath ?? ''))
  const manifestsRoot = path.join(rootAbs, 'manifests')
  const rel = path.relative(manifestsRoot, manifestAbs)
  if (rel.length === 0 || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`Ollama 清单不在模型根目录内：${manifestAbs}`)
  }
  const { stat } = requireRegularFile(manifestAbs, 'Ollama 清单')
  if (stat.size > OLLAMA_MANIFEST_MAX_BYTES) throw new Error('Ollama 清单过大')
  let manifest
  try {
    manifest = JSON.parse(fs.readFileSync(manifestAbs, 'utf8'))
  } catch (error) {
    throw new Error(`Ollama 清单不是合法 JSON：${errorText(error)}`)
  }
  if (manifest?.schemaVersion !== 2) throw new Error('不支持的 Ollama 清单版本（需要 schemaVersion 2）')
  const layers = Array.isArray(manifest.layers) ? manifest.layers : []
  const modelLayer = layers.find((layer) => typeof layer?.mediaType === 'string' && layer.mediaType.endsWith('.image.model'))
  if (!modelLayer) throw new Error('Ollama 清单缺少 image.model 层')
  const projectorLayer = layers.find((layer) => typeof layer?.mediaType === 'string' && layer.mediaType.endsWith('.image.projector')) ?? null
  const blobsRoot = path.join(rootAbs, 'blobs')
  const blobOf = (layer) => {
    const match = OLLAMA_DIGEST_RE.exec(String(layer?.digest ?? '').trim())
    if (!match) throw new Error(`Ollama 层 digest 不合法：${String(layer?.digest ?? '')}`)
    const blob = path.join(blobsRoot, `sha256-${match[1]}`)
    const { stat: blobStat } = requireRegularFile(blob, 'Ollama blob')
    return { path: blob, size: blobStat.size, digest: String(layer.digest) }
  }
  const modelBlob = blobOf(modelLayer)
  const projectorBlob = projectorLayer ? blobOf(projectorLayer) : null
  const parts = rel.split(path.sep).filter(Boolean)
  if (parts.length < 2) throw new Error(`Ollama 清单路径缺少模型名/标签：${rel}`)
  const tag = parts[parts.length - 1]
  const name = parts[parts.length - 2]
  const ref = `${name}:${tag}`
  return {
    id: normalizeSlug(`${name}-${tag}`, 'ollama-model'),
    name,
    tag,
    ref,
    sizeBytes: modelBlob.size + (projectorBlob ? projectorBlob.size : 0),
    hasProjector: projectorBlob !== null,
    manifestPath: manifestAbs,
    blobs: { model: modelBlob.path, projector: projectorBlob ? projectorBlob.path : null },
    modifiedAt: stat.mtime.toISOString(),
  }
}

/**
 * 扫描本机 Ollama 模型库（只读 manifests，不启动 Ollama、不调用其 API）。
 * 坏清单/缺失 blob 跳过并写进 errors，不中断其余条目。
 */
export function scanOllamaModels(root = defaultOllamaRoot()) {
  const rootAbs = path.resolve(String(root ?? defaultOllamaRoot()))
  const manifestsRoot = path.join(rootAbs, 'manifests')
  const models = []
  const errors = []
  const walk = (dir) => {
    let entries
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      const full = path.join(dir, entry.name)
      if (entry.isSymbolicLink()) continue
      if (entry.isDirectory()) {
        walk(full)
        continue
      }
      if (!entry.isFile()) continue
      try {
        models.push(parseOllamaManifestEntry(full, rootAbs))
      } catch (error) {
        errors.push({ path: full, error: errorText(error) })
      }
    }
  }
  walk(manifestsRoot)
  // 同名/同 tag 不同命名空间可能产生相同 slug：按路径稳定去重 id
  const seen = new Map()
  for (const item of models) {
    const count = seen.get(item.id) || 0
    seen.set(item.id, count + 1)
    if (count > 0) item.id = `${item.id}-${count + 1}`
  }
  return { root: rootAbs, models, errors }
}

/**
 * 导入一个 Ollama 模型到模型库：硬链接/复制 model 与 projector blob 为
 * `model.gguf` / `mmproj.gguf`，校验 GGUF 并写 model.json，最后原子重命名目录。
 * entry 只用于定位 manifestPath；blob 路径一律从清单重新解析并校验位于清单根目录内。
 */
export async function importOllamaModel(entry, options = {}) {
  const manifestPath = entry?.manifestPath
  if (typeof manifestPath !== 'string' || manifestPath.trim().length === 0) {
    throw new Error('缺少 Ollama 模型清单路径（manifestPath）')
  }
  const manifestResolved = path.resolve(manifestPath)
  const marker = `${path.sep}manifests${path.sep}`
  const lower = manifestResolved.toLowerCase()
  const at = lower.lastIndexOf(marker.toLowerCase())
  if (at < 0) throw new Error(`Ollama 清单路径不在 manifests 目录内：${manifestPath}`)
  const root = manifestResolved.slice(0, at)
  const parsed = parseOllamaManifestEntry(manifestResolved, root)
  const destRoot = modelsRoot(options.destRoot)
  const explicit = typeof options.id === 'string' && options.id.trim().length > 0
  if (explicit && !MODEL_ID_RE.test(options.id.trim())) throw new Error('模型 id 不合法')
  const id = resolveAvailableId(destRoot, explicit ? options.id.trim() : (options.id ?? parsed.id), options.takenIds, explicit)
  const mode = normalizeTransferMode(options.transfer)
  const finalDir = path.join(destRoot, id)
  const temp = await makeTempDir(destRoot, id)
  try {
    const modelTmp = path.join(temp, 'model.gguf')
    const mmprojTmp = parsed.hasProjector ? path.join(temp, 'mmproj.gguf') : null
    let copied = false
    const transferModel = await transferFile(parsed.blobs.model, modelTmp, {
      mode,
      linkImpl: options.linkImpl,
      copyImpl: options.copyImpl,
      onProgress: options.onProgress,
    })
    if (transferModel.copied) copied = true
    if (parsed.hasProjector) {
      const transferProj = await transferFile(parsed.blobs.projector, mmprojTmp, {
        mode,
        linkImpl: options.linkImpl,
        copyImpl: options.copyImpl,
        onProgress: options.onProgress,
      })
      if (transferProj.copied) copied = true
    }
    const inspection = inspectGgufFile(modelTmp, { mmprojPath: mmprojTmp })
    const finalModel = path.join(finalDir, 'model.gguf')
    const finalMmproj = parsed.hasProjector ? path.join(finalDir, 'mmproj.gguf') : null
    const model = makeDraft({
      id,
      name: options.name ?? parsed.ref,
      profileId: options.profileId,
      gguf: finalModel,
      mmproj: finalMmproj,
      contextWindow: inspection.suggested.contextWindow,
      thinking: inspection.suggested.thinking,
      vision: inspection.suggested.vision,
    })
    const metadata = {
      version: 1,
      id,
      name: model.name,
      source: {
        kind: 'ollama',
        ref: parsed.ref,
        name: parsed.name,
        tag: parsed.tag,
        manifestPath: parsed.manifestPath,
      },
      files: {
        model: 'model.gguf',
        modelFiles: ['model.gguf'],
        mmproj: parsed.hasProjector ? 'mmproj.gguf' : null,
      },
      capabilities: inspection.capabilities,
      metadata: inspection.metadata,
      copied,
      importedAt: new Date().toISOString(),
    }
    await writeJson(path.join(temp, 'model.json'), metadata)
    await renameIntoPlace(temp, finalDir)
    return { model, metadata, id, dir: finalDir, copied, inspection }
  } catch (error) {
    try { await fsp.rm(temp, { recursive: true, force: true }) } catch { /* ignore */ }
    throw error
  }
}

// ---------------- Local GGUF ----------------

/**
 * 导入本机 GGUF（含分片）与可选 mmproj 到模型库。
 * 单个模型文件存为 model.gguf；分片保留原文件名（model-00001-of-0000N.gguf 等）；
 * mmproj 存为 mmproj.gguf；model.json 记录来源、能力与文件列表。
 */
export async function importLocalGguf(input, options = {}) {
  if (!input || typeof input !== 'object') throw new Error('缺少导入参数')
  const modelInput = typeof input.modelPath === 'string' ? input.modelPath : input.path
  if (typeof modelInput !== 'string' || modelInput.trim().length === 0) throw new Error('缺少 GGUF 文件路径')
  const mmprojInput = input.mmprojPath ?? input.mmproj ?? null
  const inspection = inspectGgufFile(modelInput, {
    mmprojPath: mmprojInput,
    autoDetectMmproj: input.autoDetectMmproj !== false,
  })
  const destRoot = modelsRoot(options.destRoot)
  const parts = shardParts(inspection.files.model)
  const stem = parts ? parts.prefix : path.basename(inspection.files.model).replace(/\.gguf$/i, '')
  const explicit = typeof options.id === 'string' && options.id.trim().length > 0
  if (explicit && !MODEL_ID_RE.test(options.id.trim())) throw new Error('模型 id 不合法')
  const id = resolveAvailableId(destRoot, explicit ? options.id.trim() : (options.id ?? normalizeSlug(stem, 'gguf-model')), options.takenIds, explicit)
  const mode = normalizeTransferMode(options.transfer)
  const finalDir = path.join(destRoot, id)
  const temp = await makeTempDir(destRoot, id)
  try {
    const plan = []
    let finalModel
    if (inspection.shard.sharded) {
      for (const source of inspection.files.modelFiles) {
        const name = path.basename(source)
        plan.push({ source, name })
      }
      finalModel = path.join(finalDir, plan[0].name)
    } else {
      plan.push({ source: inspection.files.model, name: 'model.gguf' })
      finalModel = path.join(finalDir, 'model.gguf')
    }
    let mmName = null
    if (inspection.mmproj) {
      mmName = 'mmproj.gguf'
      plan.push({ source: inspection.mmproj.path, name: mmName })
    }
    let copied = false
    for (const item of plan) {
      const result = await transferFile(item.source, path.join(temp, item.name), {
        mode,
        linkImpl: options.linkImpl,
        copyImpl: options.copyImpl,
        onProgress: options.onProgress,
      })
      if (result.copied) copied = true
    }
    const finalMmproj = mmName ? path.join(finalDir, mmName) : null
    const model = makeDraft({
      id,
      name: options.name ?? stem,
      profileId: options.profileId,
      gguf: finalModel,
      mmproj: finalMmproj,
      contextWindow: inspection.suggested.contextWindow,
      thinking: inspection.suggested.thinking,
      vision: inspection.suggested.vision,
    })
    const metadata = {
      version: 1,
      id,
      name: model.name,
      source: {
        kind: 'local-gguf',
        modelPath: inspection.files.model,
        mmprojPath: inspection.mmproj ? inspection.mmproj.path : null,
      },
      files: {
        model: path.basename(finalModel),
        modelFiles: plan.filter((item) => item.name !== mmName).map((item) => item.name),
        mmproj: mmName,
      },
      shard: {
        sharded: inspection.shard.sharded,
        count: inspection.shard.count,
        index: inspection.shard.index,
      },
      capabilities: inspection.capabilities,
      metadata: inspection.metadata,
      copied,
      importedAt: new Date().toISOString(),
    }
    await writeJson(path.join(temp, 'model.json'), metadata)
    await renameIntoPlace(temp, finalDir)
    return { model, metadata, id, dir: finalDir, copied, inspection }
  } catch (error) {
    try { await fsp.rm(temp, { recursive: true, force: true }) } catch { /* ignore */ }
    throw error
  }
}

// ---------------- Library listing / deletion ----------------

/** 列出模型库中的有效条目（读取 model.json）；坏目录静默跳过。 */
export function listLibraryModels(root) {
  const destRoot = modelsRoot(root)
  let entries
  try {
    entries = fs.readdirSync(destRoot, { withFileTypes: true })
  } catch {
    return []
  }
  const out = []
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue
    const dir = path.join(destRoot, entry.name)
    try {
      const meta = readJsonFile(path.join(dir, 'model.json'))
      if (!meta || typeof meta !== 'object' || Array.isArray(meta)) continue
      const id = String(meta.id ?? entry.name)
      if (!MODEL_ID_RE.test(id)) continue
      const modelRel = String(meta.files?.model ?? 'model.gguf')
      const modelPath = path.resolve(dir, modelRel)
      const rel = path.relative(path.resolve(dir), modelPath)
      if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) continue
      if (!fs.existsSync(modelPath)) continue
      out.push({ ...meta, id, dir, modelPath })
    } catch { /* skip invalid library entry */ }
  }
  return out
}

/** 仅删除模型库内的 `models/<id>`；拒绝符号链接与越界路径。 */
export function removeLibraryModel(id, options = {}) {
  const value = String(id ?? '').trim()
  if (!MODEL_ID_RE.test(value)) throw new Error('模型 id 不合法')
  const destRoot = modelsRoot(options.root ?? options.destRoot)
  const target = path.resolve(destRoot, value)
  if (path.dirname(target) !== path.resolve(destRoot)) throw new Error('拒绝删除模型库外的路径')
  let stat
  try {
    stat = fs.lstatSync(target)
  } catch (error) {
    if (error?.code === 'ENOENT') return false
    throw error
  }
  if (stat.isSymbolicLink()) throw new Error('拒绝删除符号链接形式的模型目录')
  if (!stat.isDirectory()) throw new Error('模型库目标不是目录')
  fs.rmSync(target, { recursive: true, force: false })
  return true
}

/** 模型是否来自库目录 `models/<id>/`：仅此时删除配置项才可连带清理文件。 */
export function isLibraryModelDir(ggufPath, id, options = {}) {
  const value = String(id ?? '').trim()
  if (!MODEL_ID_RE.test(value)) return false
  const destRoot = modelsRoot(options.root ?? options.destRoot)
  const expected = path.resolve(destRoot, value)
  return samePath(path.dirname(String(ggufPath ?? '')), expected)
}
