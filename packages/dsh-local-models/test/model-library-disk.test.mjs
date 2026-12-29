// 模型库磁盘管理：占用盘点、孤儿清理、外部模型移入模型库（含分片/mmproj/回滚）与 manager 路由。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { loadLib, makeTempDir, removeDir } from './helpers.mjs'

const {
  adoptModelToLibrary,
  isLibraryModelDir,
  removeLibraryModel,
  removeLibraryOrphan,
  scanLibraryDisk,
} = await loadLib('model-library.js')
const { createManager } = await loadLib('manager.js')
const { loadConfig } = await loadLib('store.js')

const u32 = (v) => { const b = Buffer.alloc(4); b.writeUInt32LE(v >>> 0, 0); return b }
const u64 = (v) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(v), 0); return b }
const gs = (v) => { const b = Buffer.from(v, 'utf8'); return Buffer.concat([u64(b.length), b]) }
const ms = (k, v) => Buffer.concat([gs(k), u32(8), gs(v)])
const mu = (k, v) => Buffer.concat([gs(k), u32(4), u32(v)])
const mb = (k, v) => Buffer.concat([gs(k), u32(7), Buffer.from([v ? 1 : 0])])
const ggufBuf = (entries, pad = 16) => Buffer.concat([Buffer.from('GGUF', 'ascii'), u32(3), u64(0), u64(entries.length), ...entries, Buffer.alloc(pad)])
const qwenEntries = (ctx = 32768, name = 'Disk Test') => [
  ms('general.architecture', 'qwen35'), ms('general.name', name),
  mu('qwen35.block_count', 32), mu('qwen35.context_length', ctx),
  ms('tokenizer.chat_template', '{{ if enable_thinking }}think{{ endif }} tool_call'),
]
const mmprojEntries = () => [ms('general.architecture', 'clip'), ms('clip.projector_type', 'qwen3vl_merger'), mb('clip.has_vision_encoder', true)]

function writeGguf(file, entries, pad = 16) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, ggufBuf(entries, pad))
  return file
}

function setup(t) {
  const dir = makeTempDir('dsh-lm-disk-')
  t.after(() => removeDir(dir))
  const root = path.join(dir, 'models')
  fs.mkdirSync(root, { recursive: true })
  return { dir, root }
}

function modelConfig(id, gguf, extra = {}) {
  return {
    id,
    name: id + ' 名称',
    gguf,
    mmproj: null,
    contextWindow: 8192,
    maxTokens: 2048,
    vision: false,
    thinking: 'toggle',
    extraArgs: [],
    ...extra,
  }
}

function managerSetup(cfg, stateDir) {
  process.env.DSH_LOCAL_MODELS_STATE_DIR = stateDir
  const events = []
  const supervisor = {
    listRuntime: () => ({}),
    snapshot: () => ({ state: 'stopped', pid: null, port: null, contextWindow: null }),
    async start(model) { return { state: 'running', pid: 1, port: 8080, contextWindow: model.contextWindow } },
    async stop() {},
    async stopAll() {},
  }
  const manager = createManager({
    ctx: { emit() {} },
    getConfig: () => cfg,
    log() {},
    supervisor,
    engineManager: { managed: () => [], snapshot: () => null, start() {}, cancel() {}, dispose() {} },
    presetView: () => ({ id: 'local-models', name: '本地模型', registered: true, error: null }),
    refreshPreset: () => events.push('refresh-preset'),
    notifyModelsUpdated: () => events.push('notify-models-updated'),
    readCalibration: () => ({}),
  })
  return { manager, events }
}

test('scanLibraryDisk：盘点已配置目录/孤儿目录/分片/mmproj/坏 meta/临时目录与外部模型', (t) => {
  const { dir, root } = setup(t)
  // 已配置模型目录（含 model.json）
  const configuredDir = path.join(root, 'qwen')
  const configuredGguf = writeGguf(path.join(configuredDir, 'model.gguf'), qwenEntries())
  fs.writeFileSync(path.join(configuredDir, 'mmproj.gguf'), ggufBuf(mmprojEntries()))
  fs.writeFileSync(path.join(configuredDir, 'model.json'), JSON.stringify({ id: 'qwen', name: 'Qwen', files: { model: 'model.gguf' } }))
  // 孤儿分片目录（无 model.json）
  const orphanDir = path.join(root, 'orphan-shards')
  const shard1 = writeGguf(path.join(orphanDir, 'big-00001-of-00002.gguf'), qwenEntries(), 100)
  writeGguf(path.join(orphanDir, 'big-00002-of-00002.gguf'), qwenEntries(), 50)
  fs.writeFileSync(path.join(orphanDir, 'notes.txt'), 'hello')
  // 坏 meta 孤儿
  const brokenDir = path.join(root, 'broken-meta')
  writeGguf(path.join(brokenDir, 'model.gguf'), qwenEntries())
  fs.writeFileSync(path.join(brokenDir, 'model.json'), '{not json')
  // 应被忽略：临时目录与根目录普通文件
  writeGguf(path.join(root, '.tmp-import-123', 'model.gguf'), qwenEntries())
  fs.writeFileSync(path.join(root, 'readme.txt'), 'ignore me')
  // 外部模型
  const external = writeGguf(path.join(dir, 'external', 'ext.gguf'), qwenEntries())

  const models = [
    modelConfig('qwen', configuredGguf, { vision: true, mmproj: path.join(configuredDir, 'mmproj.gguf') }),
    modelConfig('ext', external),
  ]
  const scan = scanLibraryDisk({ root, models })
  assert.equal(scan.root, path.resolve(root))
  assert.equal(scan.exists, true)
  assert.equal(scan.configuredCount, 1)
  assert.equal(scan.orphanCount, 2)
  assert.equal(scan.entries.length, 3)
  assert.equal(scan.entries.every((entry) => entry.id !== '.tmp-import-123'), true, '临时目录不应计入')
  assert.deepEqual(scan.entries.map((entry) => entry.id), ['qwen', 'orphan-shards', 'broken-meta'], '已配置优先，其余按占用降序')

  const qwen = scan.entries.find((entry) => entry.id === 'qwen')
  assert.equal(qwen.configured, true)
  assert.equal(qwen.orphan, false)
  assert.deepEqual(qwen.modelIds, ['qwen'])
  assert.equal(qwen.brokenMeta, false)
  assert.equal(qwen.metaName, 'Qwen')
  assert.equal(qwen.hasGguf, true)
  assert.equal(qwen.hasMmproj, true)
  assert.equal(qwen.shardCount, 0)
  assert.equal(qwen.fileCount, 3)
  assert.equal(qwen.totalBytes, fs.statSync(configuredGguf).size + fs.statSync(path.join(configuredDir, 'mmproj.gguf')).size + fs.statSync(path.join(configuredDir, 'model.json')).size)
  assert.deepEqual(qwen.files.map((file) => [file.name, file.role]), [
    ['mmproj.gguf', 'mmproj'], ['model.gguf', 'model'], ['model.json', 'meta'],
  ])

  const shards = scan.entries.find((entry) => entry.id === 'orphan-shards')
  assert.equal(shards.orphan, true)
  assert.equal(shards.configured, false)
  assert.equal(shards.hasGguf, true)
  assert.equal(shards.shardCount, 2)
  assert.equal(shards.modelFileCount, 2)
  assert.equal(shards.brokenMeta, true)
  assert.deepEqual(shards.files.find((file) => file.name === 'notes.txt').role, 'other')
  const expectedOrphanBytes = fs.statSync(shard1).size + fs.statSync(path.join(orphanDir, 'big-00002-of-00002.gguf')).size + fs.statSync(path.join(orphanDir, 'notes.txt')).size
  assert.equal(shards.totalBytes, expectedOrphanBytes)

  const broken = scan.entries.find((entry) => entry.id === 'broken-meta')
  assert.equal(broken.brokenMeta, true)
  assert.equal(broken.orphan, true)
  assert.equal(broken.hasGguf, true)

  const total = scan.entries.reduce((sum, entry) => sum + entry.totalBytes, 0)
  assert.equal(scan.totalBytes, total)
  assert.equal(scan.orphanBytes, shards.totalBytes + broken.totalBytes)
  assert.deepEqual(scan.externalModels, [{
    id: 'ext', name: 'ext 名称', gguf: external, mmproj: null, contextWindow: 8192,
  }])

  // 不存在的根目录安全返回空
  const missing = scanLibraryDisk({ root: path.join(dir, 'nope'), models: [] })
  assert.equal(missing.exists, false)
  assert.equal(missing.entries.length, 0)
  assert.equal(missing.totalBytes, 0)
})

test('removeLibraryOrphan：拒绝已配置/非法 id/不存在，成功删除孤儿目录', (t) => {
  const { dir, root } = setup(t)
  const configuredGguf = writeGguf(path.join(root, 'keep', 'model.gguf'), qwenEntries())
  const orphanDir = path.join(root, 'orphan')
  writeGguf(path.join(orphanDir, 'model.gguf'), qwenEntries())
  const models = [modelConfig('keep', configuredGguf)]

  assert.throws(() => removeLibraryOrphan('../evil', { root, models }), /id 不合法/)
  assert.throws(() => removeLibraryOrphan('keep', { root, models }), /仍被模型配置引用/)
  assert.throws(() => removeLibraryOrphan('missing', { root, models }), /没有目录/)
  assert.equal(fs.existsSync(orphanDir), true)
  assert.equal(removeLibraryOrphan('orphan', { root, models }), true)
  assert.equal(fs.existsSync(orphanDir), false)
  assert.equal(fs.existsSync(path.join(root, 'keep', 'model.gguf')), true)

  // 符号链接目录拒绝清理（平台不支持创建符号链接时跳过）
  let linkMade = false
  try {
    fs.symlinkSync(path.join(dir, 'target-dir'), path.join(root, 'link-dir'), process.platform === 'win32' ? 'junction' : 'dir')
    linkMade = true
  } catch { /* skip */ }
  if (linkMade) {
    assert.throws(() => removeLibraryOrphan('link-dir', { root, models }), /没有目录|符号链接/)
  }
})

test('adoptModelToLibrary：普通模型 + mmproj 入库、config metadata 正确、cleanupSource 删除源文件', async (t) => {
  const { dir, root } = setup(t)
  const srcDir = path.join(dir, 'external')
  const gguf = writeGguf(path.join(srcDir, 'orig-name.gguf'), qwenEntries(65536, 'Adopt Me'))
  const mmproj = writeGguf(path.join(srcDir, 'orig-mmproj.gguf'), mmprojEntries())
  const result = await adoptModelToLibrary({
    id: 'adopted', name: '移入模型', gguf, mmproj, vision: true,
  }, { destRoot: root, transfer: 'copy' })

  assert.equal(result.id, 'adopted')
  assert.equal(result.dir, path.join(root, 'adopted'))
  assert.equal(result.gguf, path.join(root, 'adopted', 'model.gguf'))
  assert.equal(result.mmproj, path.join(root, 'adopted', 'mmproj.gguf'))
  assert.equal(result.copied, true, 'copy 模式应标记 copied')
  assert.equal(fs.existsSync(result.gguf), true)
  assert.equal(fs.existsSync(result.mmproj), true)
  assert.equal(fs.existsSync(gguf), true, '入库本身不删除原文件')
  const meta = JSON.parse(fs.readFileSync(path.join(result.dir, 'model.json'), 'utf8'))
  assert.equal(meta.id, 'adopted')
  assert.equal(meta.source.kind, 'adopted')
  assert.equal(meta.files.model, 'model.gguf')
  assert.equal(meta.files.mmproj, 'mmproj.gguf')
  assert.equal(meta.capabilities.vision, true)
  assert.equal(meta.copied, true)
  assert.equal(typeof meta.adoptedAt, 'string')

  const removed = await result.cleanupSource()
  assert.equal(removed.length, 2)
  assert.equal(fs.existsSync(gguf), false)
  assert.equal(fs.existsSync(mmproj), false)
  assert.equal(fs.existsSync(result.gguf), true)
})

test('adoptModelToLibrary：分片模型保留分片文件名；已在库内/目标已存在/源缺失均拒绝', async (t) => {
  const { dir, root } = setup(t)
  const srcDir = path.join(dir, 'sharded-src')
  const s1 = writeGguf(path.join(srcDir, 'giant-00001-of-00002.gguf'), qwenEntries(), 20)
  const s2 = writeGguf(path.join(srcDir, 'giant-00002-of-00002.gguf'), qwenEntries(), 30)
  const result = await adoptModelToLibrary({ id: 'giant', name: 'Giant', gguf: s1, mmproj: null }, { destRoot: root, transfer: 'auto' })
  assert.equal(result.gguf, path.join(root, 'giant', 'giant-00001-of-00002.gguf'))
  assert.equal(result.mmproj, null)
  assert.equal(fs.existsSync(result.gguf), true)
  assert.equal(fs.existsSync(path.join(root, 'giant', 'giant-00002-of-00002.gguf')), true)
  const meta = JSON.parse(fs.readFileSync(path.join(root, 'giant', 'model.json'), 'utf8'))
  assert.equal(meta.shard.sharded, true)
  assert.equal(meta.shard.count, 2)
  assert.deepEqual(meta.files.modelFiles, ['giant-00001-of-00002.gguf', 'giant-00002-of-00002.gguf'])

  // 源已在模型库内
  await assert.rejects(
    () => adoptModelToLibrary({ id: 'other', gguf: result.gguf }, { destRoot: root }),
    /已在模型库内/,
  )
  // 目标目录已存在
  const another = writeGguf(path.join(dir, 'another.gguf'), qwenEntries())
  await assert.rejects(
    () => adoptModelToLibrary({ id: 'giant', gguf: another }, { destRoot: root }),
    /模型库目录已存在/,
  )
  // 源缺失
  await assert.rejects(
    () => adoptModelToLibrary({ id: 'missing', gguf: path.join(dir, 'missing.gguf') }, { destRoot: root }),
    /找不到|不存在|ENOENT/,
  )
  // 非法 id
  await assert.rejects(() => adoptModelToLibrary({ id: '../bad', gguf: another }, { destRoot: root }), /id 不合法/)
  // 分片清理掉全部源分片
  const removed = await result.cleanupSource()
  assert.equal(removed.length, 2)
  assert.equal(fs.existsSync(s1), false)
  assert.equal(fs.existsSync(s2), false)
})

test('isLibraryModelDir：按 models/<id>/ 精确判定（含 Windows 大小写）', () => {
  const root = path.join(path.sep === '\\' ? 'C:' : '/', 'lib-root', 'models')
  assert.equal(isLibraryModelDir(path.join(root, 'm1', 'model.gguf'), 'm1', { root }), true)
  assert.equal(isLibraryModelDir(path.join(root, 'm1', 'sub', 'model.gguf'), 'm1', { root }), false, '只认目录直下')
  assert.equal(isLibraryModelDir(path.join(root, 'm2', 'model.gguf'), 'm1', { root }), false)
  assert.equal(isLibraryModelDir(path.join(root, 'M1', 'model.gguf'), 'm1', { root }), process.platform === 'win32')
  assert.equal(isLibraryModelDir(path.join(root, 'm1', 'model.gguf'), '../m1', { root }), false)
})

test('manager：移入模型库更新配置并可选删源、孤儿清理需 confirm、getState 带 inLibrary/libraryDisk', async (t) => {
  const { dir, root } = setup(t)
  const src = writeGguf(path.join(dir, 'external', 'ext.gguf'), qwenEntries())
  const cfg = { enginePath: '', idleMinutes: 10, autoStartOnRequest: true, models: [modelConfig('ext', src)] }
  const { manager, events } = managerSetup(cfg, dir)
  t.after(() => { if (process.env.DSH_LOCAL_MODELS_STATE_DIR === dir) delete process.env.DSH_LOCAL_MODELS_STATE_DIR })

  let state = await manager.getState()
  assert.equal(state.models[0].inLibrary, false)
  assert.equal(state.libraryDisk.configuredCount, 0)
  assert.equal(state.libraryDisk.externalModels.length, 1)
  assert.equal(state.libraryDisk.root, root)
  assert.deepEqual(state.runHistory, [])

  await assert.rejects(() => manager.adoptModelToLibrary({ id: 'ghost' }), /没有这个模型/)
  const adopted = await manager.adoptModelToLibrary({ id: 'ext', transfer: 'copy', removeSource: true })
  assert.equal(adopted.adopted.id, 'ext')
  assert.equal(adopted.adopted.copied, true)
  assert.equal(adopted.adopted.removedSourceFiles, 1)
  assert.equal(adopted.state.models[0].gguf, path.join(root, 'ext', 'model.gguf'))
  assert.equal(adopted.state.models[0].inLibrary, true)
  assert.equal(adopted.state.libraryDisk.configuredCount, 1)
  assert.equal(adopted.state.libraryDisk.externalModels.length, 0)
  assert.equal(fs.existsSync(src), false, 'removeSource 应删除外部原文件')
  assert.equal(loadConfig().models[0].gguf, path.join(root, 'ext', 'model.gguf'))
  assert.ok(events.includes('notify-models-updated'))
  assert.ok(events.includes('refresh-preset'))
  // 已在库内时再次移入应拒绝
  await assert.rejects(() => manager.adoptModelToLibrary({ id: 'ext' }), /已在模型库内/)

  // 孤儿清理：无 confirm 拒绝；已配置目录拒绝；孤儿成功删除并释放
  const orphanDir = path.join(root, 'orphan')
  writeGguf(path.join(orphanDir, 'model.gguf'), qwenEntries())
  await assert.rejects(() => manager.removeLibraryOrphan({ id: 'orphan' }), /确认/)
  await assert.rejects(() => manager.removeLibraryOrphan({ id: 'ext', confirm: true }), /仍被模型配置引用/)
  const removed = await manager.removeLibraryOrphan({ id: 'orphan', confirm: true })
  assert.equal(removed.removed, true)
  assert.equal(fs.existsSync(orphanDir), false)
  assert.equal(removed.state.libraryDisk.orphanCount, 0)

  // 运行历史接口：空列表；清空需 confirm
  assert.deepEqual(manager.getRunHistory({ limit: 5 }), { runs: [] })
  assert.throws(() => manager.clearRunHistory({}), /确认/)
  assert.deepEqual(manager.clearRunHistory({ confirm: true }), { runs: [] })
})