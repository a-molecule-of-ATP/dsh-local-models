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
