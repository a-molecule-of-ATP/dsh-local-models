// Model library: Ollama/GGUF import, hardlink/EXDEV fallback, shards, capability inference, safe delete.
import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { deriveGgufCapabilities, suggestImportContextWindow } from '../lib/gguf.js'
import {
  importLocalGguf,
  importOllamaModel,
  inspectGgufFile,
  isLibraryModelDir,
  listLibraryModels,
  parseOllamaManifestEntry,
  removeLibraryModel,
  scanOllamaModels,
  transferFile,
} from '../lib/model-library.js'

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-lm-lib-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}
const u32 = (v) => { const b = Buffer.alloc(4); b.writeUInt32LE(v >>> 0, 0); return b }
const u64 = (v) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(v), 0); return b }
const gs = (v) => { const b = Buffer.from(v, 'utf8'); return Buffer.concat([u64(b.length), b]) }
const ms = (k, v) => Buffer.concat([gs(k), u32(8), gs(v)])
const mu = (k, v) => Buffer.concat([gs(k), u32(4), u32(v)])
const mb = (k, v) => Buffer.concat([gs(k), u32(7), Buffer.from([v ? 1 : 0])])
const gguf = (entries, pad = 8) => Buffer.concat([Buffer.from('GGUF', 'ascii'), u32(3), u64(0), u64(entries.length), ...entries, Buffer.alloc(pad)])

const qwen = (ctx = 262144, name = 'Qwen3.5 Test', template = '{{ if enable_thinking }}think{{ endif }} tool_call') => [
  ms('general.architecture', 'qwen35'), ms('general.name', name),
  mu('qwen35.block_count', 32), mu('qwen35.context_length', ctx), ms('tokenizer.chat_template', template),
]
const r1 = () => [
  ms('general.architecture', 'qwen3'), ms('general.name', 'DeepSeek-R1-Distill-Qwen-8B'),
  mu('qwen3.block_count', 36), mu('qwen3.context_length', 131072),
  ms('tokenizer.chat_template', '{% for m in messages %}{{ m.content }}{% endfor %}'),
]
const mmproj = () => [ms('general.architecture', 'clip'), ms('clip.projector_type', 'qwen3vl_merger'), mb('clip.has_vision_encoder', true)]

function writeGguf(file, entries, pad = 16) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, gguf(entries, pad))
  return file
}
const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex')

function writeOllama(root, { name = 'qwen3.5', tag = '4b', entries = qwen(), projector = false, badJson = false, missingBlob = false, badDigest = false } = {}) {
  const manifestPath = path.join(root, 'manifests', 'registry.ollama.ai', 'library', name, tag)
  fs.mkdirSync(path.dirname(manifestPath), { recursive: true })
  if (badJson) { fs.writeFileSync(manifestPath, '{nope'); return { manifestPath } }
  const layers = []
  const add = (mediaType, buf, from) => {
    const hex = sha(buf)
    if (!missingBlob) {
      fs.mkdirSync(path.join(root, 'blobs'), { recursive: true })
      fs.writeFileSync(path.join(root, 'blobs', `sha256-${hex}`), buf)
    }
    layers.push({ mediaType, digest: badDigest ? 'sha256:bad' : `sha256:${hex}`, size: buf.length, from })
  }
  if (projector) add('application/vnd.ollama.image.projector', gguf(mmproj(), 4), 'mmproj.gguf')
  add('application/vnd.ollama.image.model', gguf(entries, 12), 'model.gguf')
  layers.push({ mediaType: 'application/vnd.ollama.image.template', digest: `sha256:${'a'.repeat(64)}`, size: 13 })
  fs.writeFileSync(manifestPath, JSON.stringify({ schemaVersion: 2, layers }))
  return { manifestPath }
}

test('deriveGgufCapabilities / suggestImportContextWindow：R1 always、模板 toggle、普通 none、上下文章取', () => {
  const q = deriveGgufCapabilities({ architecture: 'qwen35', contextLength: 262144, raw: { 'general.architecture': 'qwen35', 'tokenizer.chat_template': '{{ if enable_thinking }}x{{ endif }} tool_call' } })
  assert.equal(q.chatTemplate, true)
  assert.equal(q.thinking, 'toggle')
  assert.equal(q.toolCall, true)
  assert.equal(q.reasoningContent, false)
  const r = deriveGgufCapabilities({ architecture: 'qwen3', raw: { 'general.name': 'DeepSeek-R1-Distill-Qwen-8B' } })
  assert.equal(r.thinking, 'always')
  assert.equal(r.reasoningContent, true)
  const plain = deriveGgufCapabilities({ architecture: 'llama', raw: {} })
  assert.equal(plain.thinking, 'none')
  assert.equal(plain.chatTemplate, false)
  assert.equal(suggestImportContextWindow(262144), 32768)
  assert.equal(suggestImportContextWindow(8192), 8192)
  assert.equal(suggestImportContextWindow(1024), 2048)
  assert.equal(suggestImportContextWindow(null), 32768)
})

test('inspectGgufFile：能力、mmproj projector 类型、草稿建议；拒绝坏文件', (t) => {
  const dir = tmpDir(t)
  const model = writeGguf(path.join(dir, 'm.gguf'), qwen())
  const proj = writeGguf(path.join(dir, 'p.gguf'), mmproj())
  const info = inspectGgufFile(model, { mmprojPath: proj })
  assert.equal(info.metadata.architecture, 'qwen35')
  assert.equal(info.metadata.contextLength, 262144)
  assert.equal(info.capabilities.thinking, 'toggle')
  assert.equal(info.capabilities.vision, true)
  assert.equal(info.capabilities.projectorType, 'qwen3vl_merger')
  assert.deepEqual(info.suggested, { contextWindow: 32768, maxTokens: 4096, vision: true, thinking: 'toggle' })
  assert.equal(info.mmproj.projectorType, 'qwen3vl_merger')
  assert.equal(inspectGgufFile(writeGguf(path.join(dir, 'small.gguf'), qwen(1024))).suggested.maxTokens, 512)
  const bad = path.join(dir, 'bad.gguf'); fs.writeFileSync(bad, 'nope')
  assert.throws(() => inspectGgufFile(bad), /GGUF 文件无效/)
  assert.throws(() => inspectGgufFile(path.join(dir, 'missing.gguf')), /不存在/)
  assert.throws(() => inspectGgufFile(model, { mmprojPath: bad }), /mmproj 文件无效/)
})

test('inspectGgufFile：未指定 mmproj 时自动探测同目录 mmproj*.gguf（跳过分片与符号链接）', (t) => {
  const dir = tmpDir(t)
  const model = writeGguf(path.join(dir, 'qwen3.5-4b.gguf'), qwen())
  const proj = writeGguf(path.join(dir, 'qwen3.5-4b-mmproj.gguf'), mmproj())
  const auto = inspectGgufFile(model)
  assert.equal(auto.autoDetectedMmproj, true)
  assert.equal(auto.files.mmproj, proj)
  assert.equal(auto.capabilities.vision, true)
  assert.equal(auto.suggested.vision, true)
  assert.deepEqual(auto.autoMmprojCandidates, [proj])
  const explicit = inspectGgufFile(model, { mmprojPath: proj })
  assert.equal(explicit.autoDetectedMmproj, false)
  assert.equal(explicit.files.mmproj, proj)
  const disabled = inspectGgufFile(model, { autoDetectMmproj: false })
  assert.equal(disabled.files.mmproj, null)
  assert.equal(disabled.capabilities.vision, false)
  assert.deepEqual(disabled.autoMmprojCandidates, [])

  // 多候选按文件名排序返回全部；默认只取第一个，用户可在确认页更换
  const proj2 = writeGguf(path.join(dir, 'z-mmproj.gguf'), mmproj())
  const multi = inspectGgufFile(model)
  assert.equal(multi.files.mmproj, proj)
  assert.deepEqual(multi.autoMmprojCandidates, [proj, proj2])

  // 符号链接被跳过并如实回报，不误判为「没有 mmproj 文件」
  const link = path.join(dir, 'link-mmproj.gguf')
  try {
    fs.symlinkSync(proj, link)
    const withLink = inspectGgufFile(model)
    assert.ok(withLink.autoMmprojSkippedSymlinks.includes('link-mmproj.gguf'))
    assert.deepEqual(withLink.autoMmprojCandidates, [proj, proj2])
  } catch (error) {
    if (error.code !== 'EPERM' && error.code !== 'EACCES') throw error
  }

  // 分片 mmproj 命名不被误认成投影文件
  const other = tmpDir(t)
  const model2 = writeGguf(path.join(other, 'm.gguf'), qwen())
  writeGguf(path.join(other, 'mmproj-00001-of-00002.gguf'), mmproj())
  assert.equal(inspectGgufFile(model2).files.mmproj, null)
})

test('分片 GGUF：自动收集同目录切片，缺片明确报错', (t) => {
  const dir = tmpDir(t)
  const files = []
  for (let i = 1; i <= 3; i++) {
    files.push(writeGguf(path.join(dir, `mm-${String(i).padStart(5, '0')}-of-00003.gguf`), qwen(), 4))
  }
  const fromSecond = inspectGgufFile(files[1])
  assert.equal(fromSecond.shard.sharded, true)
  assert.equal(fromSecond.shard.count, 3)
  assert.equal(fromSecond.shard.index, 2)
  assert.equal(fromSecond.files.model, files[0])
  assert.deepEqual(fromSecond.files.modelFiles, files)
  fs.rmSync(files[1])
  assert.throws(() => inspectGgufFile(files[2]), /分片不完整.*00002-of-00003/)
})

test('importLocalGguf：单文件入库、硬链接、自动去重；显式 id 冲突拒绝', async (t) => {
  const dir = tmpDir(t)
  const destRoot = path.join(dir, 'library')
  const modelPath = writeGguf(path.join(dir, 'Qwen3.5-Demo.gguf'), qwen())
  const mmprojPath = writeGguf(path.join(dir, 'proj.gguf'), mmproj())
  const first = await importLocalGguf({ modelPath, mmprojPath }, { destRoot })
  assert.equal(first.id, 'Qwen3.5-Demo')
  assert.equal(first.model.gguf, path.join(destRoot, 'Qwen3.5-Demo', 'model.gguf'))
  assert.equal(first.model.mmproj, path.join(destRoot, 'Qwen3.5-Demo', 'mmproj.gguf'))
  assert.equal(first.model.vision, true)
  assert.equal(first.model.thinking, 'toggle')
  assert.equal(first.model.profileId, 'vision-ocr')
  assert.equal(first.model.contextWindow, 32768)
  assert.equal(first.model.maxTokens, 4096)
  assert.equal(first.copied, false)
  assert.ok(fs.statSync(first.model.gguf).nlink >= 2, '同盘应硬链接')
  const meta = JSON.parse(fs.readFileSync(path.join(first.dir, 'model.json'), 'utf8'))
  assert.equal(meta.source.kind, 'local-gguf')
  assert.deepEqual(meta.files, { model: 'model.gguf', modelFiles: ['model.gguf'], mmproj: 'mmproj.gguf' })

  const second = await importLocalGguf({ modelPath }, { destRoot })
  assert.equal(second.id, 'Qwen3.5-Demo-2')
  assert.equal(second.model.vision, false)
  await assert.rejects(() => importLocalGguf({ modelPath }, { destRoot, id: 'Qwen3.5-Demo' }), /模型 id 已存在/)
  await assert.rejects(() => importLocalGguf({ modelPath }, { destRoot, id: 'taken', takenIds: ['taken'] }), /模型 id 已存在/)
  await assert.rejects(() => importLocalGguf({ modelPath }, { destRoot, id: 'bad id' }), /模型 id 不合法/)
})

test('importLocalGguf：分片保留原名并记录首片；profileId 生效；copy 模式实际复制', async (t) => {
  const dir = tmpDir(t)
  const destRoot = path.join(dir, 'library')
  const files = []
  for (let i = 1; i <= 3; i++) files.push(writeGguf(path.join(dir, 'src', `r1-x-${String(i).padStart(5, '0')}-of-00003.gguf`), r1(), 4))
  const out = await importLocalGguf({ modelPath: files[2] }, { destRoot, profileId: 'long-reason', name: '我的 R1', transfer: 'copy' })
  assert.equal(out.id, 'r1-x')
  assert.equal(out.copied, true)
  assert.equal(out.model.name, '我的 R1')
  assert.equal(out.model.profileId, 'long-reason')
  assert.equal(out.model.thinking, 'always')
  assert.equal(out.model.gguf, path.join(out.dir, 'r1-x-00001-of-00003.gguf'))
  assert.deepEqual(fs.readdirSync(out.dir).sort(), [
    'model.json', 'r1-x-00001-of-00003.gguf', 'r1-x-00002-of-00003.gguf', 'r1-x-00003-of-00003.gguf',
  ])
  const meta = JSON.parse(fs.readFileSync(path.join(out.dir, 'model.json'), 'utf8'))
  assert.deepEqual(meta.shard, { sharded: true, count: 3, index: 3 })
  assert.deepEqual(meta.files.modelFiles, ['r1-x-00001-of-00003.gguf', 'r1-x-00002-of-00003.gguf', 'r1-x-00003-of-00003.gguf'])
  assert.equal(fs.statSync(out.model.gguf).ino === fs.statSync(files[0]).ino, false)
  await assert.rejects(() => importLocalGguf({ modelPath: files[0], mmprojPath: files[1] }, { destRoot }), /mmproj 不支持分片/)
  await assert.rejects(() => importLocalGguf({ modelPath: files[0] }, { destRoot, profileId: 'bad' }), /profileId 只能是/)
})

test('transferFile：auto 硬链接；EXDEV 回退复制并转发进度；link 模式不吞错；copy 模式不尝试硬链接', async (t) => {
  const dir = tmpDir(t)
  const src = path.join(dir, 'src.bin')
  fs.writeFileSync(src, 'abc'.repeat(200))
  const linked = await transferFile(src, path.join(dir, 'linked.bin'), {})
  assert.deepEqual(linked, { linked: true, copied: false })
  assert.equal(fs.statSync(path.join(dir, 'linked.bin')).ino, fs.statSync(src).ino)

  const events = []
  const fallback = await transferFile(src, path.join(dir, 'copied.bin'), {
    linkImpl: async () => { throw Object.assign(new Error('xdev'), { code: 'EXDEV' }) },
    copyImpl: async (from, to, opts) => {
      await fsp.copyFile(from, to)
      opts.onProgress({ phase: 'copying', asset: 'src.bin', received: 600, total: 600, percent: 100 })
    },
    onProgress: (e) => events.push(e.percent),
  })
  assert.deepEqual(fallback, { linked: false, copied: true })
  assert.deepEqual(events, [100])
  assert.equal(fs.readFileSync(path.join(dir, 'copied.bin'), 'utf8'), 'abc'.repeat(200))

  await assert.rejects(() => transferFile(src, path.join(dir, 'x.bin'), {
    mode: 'link', linkImpl: async () => { throw Object.assign(new Error('xdev'), { code: 'EXDEV' }) },
  }), /xdev/)
  let linkCalls = 0
  await transferFile(src, path.join(dir, 'manual.bin'), {
    mode: 'copy', linkImpl: async () => { linkCalls++ }, copyImpl: async (from, to) => { await fsp.copyFile(from, to) },
  })
  assert.equal(linkCalls, 0)
})

test('scanOllamaModels / parseOllamaManifestEntry：有效项、坏清单与缺失 blob 记录 errors', (t) => {
  const dir = tmpDir(t)
  const root = path.join(dir, 'models')
  writeOllama(root, { name: 'qwen3.5', tag: '4b', projector: true })
  writeOllama(root, { name: 'deepseek-r1', tag: '8b', entries: r1() })
  writeOllama(root, { name: 'broken', tag: 'x', badJson: true })
  writeOllama(root, { name: 'missing', tag: 'x', entries: qwen(4096, 'Missing Unique'), missingBlob: true })
  writeOllama(root, { name: 'baddigest', tag: 'x', badDigest: true })
  const scan = scanOllamaModels(root)
  assert.equal(scan.root, root)
  assert.deepEqual(scan.models.map((m) => `${m.id}|${m.ref}|${m.hasProjector}`), [
    'deepseek-r1-8b|deepseek-r1:8b|false',
    'qwen3.5-4b|qwen3.5:4b|true',
  ])
  assert.equal(scan.errors.length, 3)
  const q = scan.models.find((m) => m.id === 'qwen3.5-4b')
  assert.equal(q.name, 'qwen3.5')
  assert.equal(q.tag, '4b')
  assert.equal(q.sizeBytes > 0, true)
  assert.deepEqual(Object.keys(q.blobs).sort(), ['model', 'projector'])
  assert.ok(fs.existsSync(q.blobs.model) && fs.existsSync(q.blobs.projector))
  assert.ok(q.manifestPath.endsWith(path.join('library', 'qwen3.5', '4b')))
  assert.ok(!Number.isNaN(Date.parse(q.modifiedAt)))
  assert.deepEqual(scanOllamaModels(path.join(dir, 'absent')), { root: path.join(dir, 'absent'), models: [], errors: [] })

  const outside = writeGguf(path.join(dir, 'outside.gguf'), qwen())
  assert.throws(() => parseOllamaManifestEntry(outside, root), /不在模型根目录内/)
  const mp = path.join(root, 'manifests', 'x', 'y')
  fs.mkdirSync(path.dirname(mp), { recursive: true })
  fs.writeFileSync(mp, JSON.stringify({ schemaVersion: 2, layers: [{ mediaType: 'application/vnd.ollama.image.license', digest: `sha256:${'a'.repeat(64)}`, size: 1 }] }))
  assert.throws(() => parseOllamaManifestEntry(mp, root), /缺少 image.model/)
  fs.writeFileSync(mp, JSON.stringify({ schemaVersion: 1, layers: [] }))
  assert.throws(() => parseOllamaManifestEntry(mp, root), /schemaVersion 2/)
})

test('importOllamaModel：硬链接入库、能力与 model.json；显式重名拒绝；EXDEV 回退复制；不信任伪造 blob 字段', async (t) => {
  const dir = tmpDir(t)
  const ollamaRoot = path.join(dir, 'ollama-models')
  const destRoot = path.join(dir, 'library')
  writeOllama(ollamaRoot, { name: 'qwen3.5', tag: '4b', projector: true })
  const [entry] = scanOllamaModels(ollamaRoot).models
  const out = await importOllamaModel(entry, { destRoot })
  assert.equal(out.id, 'qwen3.5-4b')
  assert.equal(out.model.gguf, path.join(destRoot, 'qwen3.5-4b', 'model.gguf'))
  assert.equal(out.model.mmproj, path.join(destRoot, 'qwen3.5-4b', 'mmproj.gguf'))
  assert.equal(out.model.name, 'qwen3.5:4b')
  assert.equal(out.model.vision, true)
  assert.equal(out.model.thinking, 'toggle')
  assert.equal(out.model.contextWindow, 32768)
  assert.equal(out.model.profileId, 'vision-ocr')
  assert.equal(out.model.maxTokens, 4096)
  assert.equal(out.copied, false)
  assert.equal(fs.statSync(out.model.gguf).ino, fs.statSync(entry.blobs.model).ino)
  const meta = JSON.parse(fs.readFileSync(path.join(out.dir, 'model.json'), 'utf8'))
  assert.equal(meta.source.kind, 'ollama')
  assert.equal(meta.source.ref, 'qwen3.5:4b')
  assert.equal(meta.copied, false)
  assert.equal(listLibraryModels(destRoot).length, 1)
  assert.equal(isLibraryModelDir(out.model.gguf, 'qwen3.5-4b', { root: destRoot }), true)
  assert.equal(isLibraryModelDir(out.model.gguf, 'other', { root: destRoot }), false)

  await assert.rejects(() => importOllamaModel({ manifestPath: entry.manifestPath }, { destRoot, id: 'qwen3.5-4b' }), /模型 id 已存在/)
  const copied = await importOllamaModel({ manifestPath: entry.manifestPath, blobs: { model: 'C:/fake' } }, {
    destRoot,
    id: 'copied-ollama',
    linkImpl: async () => { throw Object.assign(new Error('xdev'), { code: 'EXDEV' }) },
    copyImpl: async (from, to) => { await fsp.copyFile(from, to) },
  })
  assert.equal(copied.copied, true)
  assert.notEqual(fs.statSync(copied.model.gguf).ino, fs.statSync(entry.blobs.model).ino)
  await assert.rejects(() => importOllamaModel({}, { destRoot }), /缺少 Ollama 模型清单路径/)
})

test('removeLibraryModel / listLibraryModels：只删库内完整目录；坏条目跳过', (t) => {
  const dir = tmpDir(t)
  const root = path.join(dir, 'library')
  fs.mkdirSync(path.join(root, 'demo'), { recursive: true })
  fs.writeFileSync(path.join(root, 'demo', 'model.gguf'), 'x')
  fs.writeFileSync(path.join(root, 'demo', 'model.json'), JSON.stringify({ id: 'demo', name: 'Demo', files: { model: 'model.gguf' } }))
  fs.mkdirSync(path.join(root, 'bad-json'), { recursive: true })
  fs.writeFileSync(path.join(root, 'bad-json', 'model.json'), '{nope')
  fs.mkdirSync(path.join(root, 'missing'), { recursive: true })
  fs.writeFileSync(path.join(root, 'missing', 'model.json'), JSON.stringify({ id: 'missing', files: { model: 'model.gguf' } }))
  fs.mkdirSync(path.join(root, '.tmp-x'), { recursive: true })
  const list = listLibraryModels(root)
  assert.deepEqual(list.map((m) => m.id), ['demo'])
  assert.equal(list[0].modelPath, path.join(root, 'demo', 'model.gguf'))

  fs.writeFileSync(path.join(dir, 'outside.txt'), 'keep')
  for (const bad of ['../outside.txt', '..', '', 'a/b', 'bad id']) {
    assert.throws(() => removeLibraryModel(bad, { root }), /id 不合法|模型库外/)
  }
  assert.equal(fs.existsSync(path.join(dir, 'outside.txt')), true)
  fs.writeFileSync(path.join(root, 'afile'), 'x')
  assert.throws(() => removeLibraryModel('afile', { root }), /不是目录/)
  assert.equal(removeLibraryModel('demo', { root }), true)
  assert.equal(fs.existsSync(path.join(root, 'demo')), false)
  assert.equal(removeLibraryModel('demo', { root }), false)
})
