import fs from 'node:fs'
import path from 'node:path'
import { modelsRoot } from './model-inspect.js'
import { MODEL_ID_RE } from './store.js'

export {
  MODEL_LIBRARY_DIR,
  MAX_TOKENS_CAP,
  defaultOllamaRoot,
  inspectGgufFile,
  modelsRoot,
} from './model-inspect.js'
export {
  adoptModelToLibrary,
  importLocalGguf,
  importOllamaModel,
  parseOllamaManifestEntry,
  scanOllamaModels,
  transferFile,
} from './model-import.js'

function readJsonFile(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'))
}

function samePath(a, b) {
  const left = path.resolve(String(a ?? ''))
  const right = path.resolve(String(b ?? ''))
  return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right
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

function pathInsideDir(parentDir, targetPath) {
  const text = String(targetPath ?? '').trim()
  if (text.length === 0) return false
  const rel = path.relative(path.resolve(parentDir), path.resolve(text))
  if (rel.length === 0 || rel.startsWith('..') || path.isAbsolute(rel)) return false
  return true
}

function fileRole(name) {
  const lower = String(name ?? '').toLowerCase()
  if (lower === 'model.json') return 'meta'
  if (/mmproj/i.test(lower) && lower.endsWith('.gguf')) return 'mmproj'
  if (/-\d{5}-of-\d{5}\.gguf$/i.test(lower)) return 'shard'
  if (lower.endsWith('.gguf')) return 'model'
  return 'other'
}

function scanDirFiles(dir) {
  const files = []
  const walk = (current, prefix, depth) => {
    if (depth > 5) return
    let entries
    try {
      entries = fs.readdirSync(current, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(current, entry.name)
      const relName = prefix ? `${prefix}/${entry.name}` : entry.name
      if (entry.isSymbolicLink()) {
        files.push({ name: relName, role: 'symlink', sizeBytes: 0, symlink: true })
        continue
      }
      if (entry.isDirectory()) {
        walk(full, relName, depth + 1)
        continue
      }
      if (!entry.isFile()) continue
      let sizeBytes = 0
      try { sizeBytes = fs.statSync(full).size } catch { /* ignore */ }
      files.push({ name: relName, role: fileRole(entry.name), sizeBytes })
    }
  }
  walk(dir, '', 0)
  return files
}

/**
 * 模型库磁盘占用盘点：逐目录列出文件/大小、是否仍被配置引用、孤儿目录，以及未入库的外部模型。
 * 纯只读；坏目录/坏 model.json 不会被跳过，而是标 brokenMeta 仍纳入占用统计与清理入口。
 */
export function scanLibraryDisk(options = {}) {
  const root = modelsRoot(options.root ?? options.destRoot)
  const models = Array.isArray(options.models) ? options.models : []
  let exists = false
  let dirEntries = []
  try {
    exists = fs.existsSync(root)
    if (exists) dirEntries = fs.readdirSync(root, { withFileTypes: true })
  } catch {
    exists = false
  }
  const modelRefs = models.map((model) => ({
    id: String(model?.id ?? ''),
    name: String(model?.name ?? model?.id ?? ''),
    gguf: typeof model?.gguf === 'string' ? path.resolve(model.gguf) : '',
    mmproj: typeof model?.mmproj === 'string' && model.mmproj ? path.resolve(model.mmproj) : '',
  }))
  const entries = []
  for (const entry of dirEntries) {
    if (entry.isSymbolicLink()) continue
    if (!entry.isDirectory()) continue
    if (entry.name.startsWith('.tmp-')) continue
    const dir = path.join(root, entry.name)
    const files = scanDirFiles(dir)
    const totalBytes = files.reduce((sum, item) => sum + (Number(item.sizeBytes) || 0), 0)
    let meta = null
    let brokenMeta = true
    try {
      const raw = readJsonFile(path.join(dir, 'model.json'))
      if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
        meta = { id: typeof raw.id === 'string' ? raw.id : '', name: typeof raw.name === 'string' ? raw.name : '', adoptedAt: raw.adoptedAt ?? null, importedAt: raw.importedAt ?? null }
        brokenMeta = false
      }
    } catch {
      brokenMeta = true
    }
    const referencedBy = modelRefs.filter((model) =>
      (model.gguf && pathInsideDir(dir, model.gguf)) || (model.mmproj && pathInsideDir(dir, model.mmproj)))
    const hasGguf = files.some((item) => item.role === 'model' || item.role === 'shard')
    const hasMmproj = files.some((item) => item.role === 'mmproj')
    const shardCount = files.filter((item) => item.role === 'shard').length
    const modelFileCount = files.filter((item) => item.role === 'model' || item.role === 'shard').length
    entries.push({
      id: entry.name,
      dir,
      totalBytes,
      fileCount: files.filter((item) => item.role !== 'symlink').length,
      files,
      configured: referencedBy.length > 0,
      orphan: referencedBy.length === 0,
      modelIds: referencedBy.map((model) => model.id),
      modelNames: referencedBy.map((model) => model.name || model.id),
      metaId: meta?.id ?? null,
      metaName: meta?.name ?? null,
      brokenMeta,
      hasGguf,
      hasMmproj,
      shardCount,
      modelFileCount,
      symlinkCount: files.filter((item) => item.symlink).length,
    })
  }
  entries.sort((a, b) => {
    if (a.configured !== b.configured) return a.configured ? -1 : 1
    if (b.totalBytes !== a.totalBytes) return b.totalBytes - a.totalBytes
    return a.id.localeCompare(b.id)
  })
  const totalBytes = entries.reduce((sum, item) => sum + item.totalBytes, 0)
  const orphanEntries = entries.filter((item) => item.orphan)
  const externalModels = models
    .filter((model) => {
      const gguf = String(model?.gguf ?? '').trim()
      if (!gguf) return false
      return !pathInsideDir(root, gguf)
    })
    .map((model) => ({
      id: String(model.id ?? ''),
      name: String(model.name ?? model.id ?? ''),
      gguf: String(model.gguf ?? ''),
      mmproj: typeof model.mmproj === 'string' && model.mmproj ? model.mmproj : null,
      contextWindow: Number.isFinite(Number(model.contextWindow)) ? Math.trunc(Number(model.contextWindow)) : null,
    }))
  return {
    root,
    exists,
    totalBytes,
    configuredCount: entries.filter((item) => item.configured).length,
    orphanCount: orphanEntries.length,
    orphanBytes: orphanEntries.reduce((sum, item) => sum + item.totalBytes, 0),
    entries,
    externalModels,
  }
}

/** 删除模型库内孤儿目录：重新盘点确认当前没有被任何配置模型引用，拒绝符号链接与越界。 */
export function removeLibraryOrphan(id, options = {}) {
  const value = String(id ?? '').trim()
  if (!MODEL_ID_RE.test(value)) throw new Error('模型 id 不合法')
  const root = modelsRoot(options.root ?? options.destRoot)
  const scan = scanLibraryDisk({ root, models: options.models ?? [] })
  const entry = scan.entries.find((item) => item.id === value)
  if (!entry) throw new Error(`模型库中没有目录：${value}`)
  if (entry.configured) throw new Error(`目录仍被模型配置引用，拒绝删除：${value}`)
  const target = path.resolve(root, value)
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
