// End-to-end integration via real plugin apply(): import GGUF -> saveModel -> whitelist custom -> delete files.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { apply } from '../lib/index.js'
import { makeStubHost, makeTempDir, removeDir } from './helpers.mjs'

function u32(v) { const b = Buffer.alloc(4); b.writeUInt32LE(v >>> 0, 0); return b }
function u64(v) { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(v), 0); return b }
const gs = (v) => { const b = Buffer.from(v, 'utf8'); return Buffer.concat([u64(b.length), b]) }
const ms = (k, v) => Buffer.concat([gs(k), u32(8), gs(v)])
const mu = (k, v) => Buffer.concat([gs(k), u32(4), u32(v)])
function writeGguf(file, entries) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, Buffer.concat([Buffer.from('GGUF', 'ascii'), u32(3), u64(0), u64(entries.length), ...entries, Buffer.alloc(16)]))
  return file
}
function qwenEntries() {
  return [
    ms('general.architecture', 'qwen35'),
    ms('general.name', 'Custom Qwen'),
    mu('qwen35.block_count', 32),
    mu('qwen35.context_length', 131072),
    ms('tokenizer.chat_template', '{{ if enable_thinking }}x{{ endif }}'),
  ]
}
function mmprojEntries() {
  return [ms('general.architecture', 'clip'), ms('clip.projector_type', 'qwen3vl_merger')]
}

function bootPlugin(initialConfig = {}, initialModels = []) {
  const root = makeTempDir('dsh-lm-import-')
  const previous = process.env.DSH_LOCAL_MODELS_STATE_DIR
  process.env.DSH_LOCAL_MODELS_STATE_DIR = path.join(root, 'state')
  const host = makeStubHost()
  apply(host.ctx, { enginePath: '', idleMinutes: 10, autoStartOnRequest: true, models: initialModels, ...initialConfig })
  const cleanup = () => {
    host.dispose()
    if (previous === undefined) delete process.env.DSH_LOCAL_MODELS_STATE_DIR
    else process.env.DSH_LOCAL_MODELS_STATE_DIR = previous
    removeDir(root)
  }
  return { root, stateDir: path.join(root, 'state'), post: host.post, cleanup, routes: host.routes }
}

// models-import 现改为后台单任务：轮询 state.importJob 直到终态，返回最终快照。
async function waitForImport(app) {
  for (let attempt = 0; attempt < 400; attempt++) {
    const res = await app.post('state', {})
    const job = res && res.state ? res.state.importJob : null
    if (job && (job.state === 'done' || job.state === 'error' || job.state === 'canceled')) return job
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  throw new Error('导入任务未在预期时间内结束')
}

test('models-import（GGUF）：入库、保存 config、自定义白名单可按模型保存；inspect 返回能力', async (t) => {
  const app = bootPlugin()
  t.after(app.cleanup)
  const dir = makeTempDir('dsh-lm-import-src-')
  t.after(() => removeDir(dir))
  const modelPath = writeGguf(path.join(dir, 'custom-vision.gguf'), qwenEntries())
  const mmprojPath = writeGguf(path.join(dir, 'custom-vision-mmproj.gguf'), mmprojEntries())

  assert.equal(app.routes.length, 20)
  const inspected = await app.post('models-inspect', { kind: 'gguf', path: modelPath, mmprojPath })
  assert.equal(inspected.ok, true)
  assert.equal(inspected.inspection.capabilities.vision, true)
  assert.equal(inspected.inspection.capabilities.thinking, 'toggle')
  assert.equal(inspected.inspection.suggested.contextWindow, 32768)
  const badInspect = await app.post('models-inspect', { kind: 'gguf', path: path.join(dir, 'missing.gguf') })
  assert.equal(badInspect.ok, false)

  const imported = await app.post('models-import', {
    kind: 'gguf', path: modelPath, mmprojPath, id: 'my-custom', name: '我的视觉模型', profileId: 'vision-ocr',
  })
  assert.equal(imported.ok, true, imported.error)
  assert.ok(['preparing', 'copying'].includes(imported.importJob.state))
  assert.equal(imported.importJob.kind, 'gguf')
  const job = await waitForImport(app)
  assert.equal(job.state, 'done', job.error && job.error.message)
  assert.equal(job.result.id, 'my-custom')
  assert.equal(job.result.kind, 'gguf')
  const model = job.result.model
  assert.equal(model.id, 'my-custom')
  assert.equal(model.name, '我的视觉模型')
  assert.equal(model.profileId, 'vision-ocr')
  assert.equal(model.vision, true)
  assert.equal(model.thinking, 'toggle')
  assert.equal(model.contextWindow, 32768)
  assert.equal(model.maxTokens, 4096)
  const stateAfter = await app.post('state', {})
  assert.equal(stateAfter.state.models.some((m) => m.id === 'my-custom'), true)
  assert.equal(stateAfter.state.whitelist.models.some((m) => m.id === 'my-custom' && m.label === '我的视觉模型' && m.profileId === 'vision-ocr'), true)
  assert.equal(fs.existsSync(job.result.dir), true)

  // 自定义模型独立保存白名单，不触碰内置 3 个模型
  const saved = await app.post('save-settings', { toolProfiles: { 'my-custom': { allow: ['read', 'grep'], keepMeta: [] } } })
  assert.equal(saved.ok, true, saved.error)
  assert.deepEqual(saved.state.toolProfiles, { 'my-custom': { allow: ['read', 'grep'], keepMeta: [] } })
  assert.equal(Object.keys(saved.state.toolProfiles).includes('qwen3.5-4b'), false)
  const savedBad = await app.post('save-settings', { toolProfiles: { ghost: { allow: ['read'] } } })
  assert.equal(savedBad.ok, false)
  assert.match(savedBad.error, /未知本地模型配置/)

  const scan = await app.post('models-scan-ollama')
  assert.equal(scan.ok, true)
  assert.equal(Array.isArray(scan.ollama.models), true)
  assert.equal(Array.isArray(scan.ollama.errors), true)

  // 删除：removeFiles 只删库内目录
  const dirBefore = job.result.dir
  const deleted = await app.post('delete-model', { id: 'my-custom', removeFiles: true })
  assert.equal(deleted.ok, true, deleted.error)
  assert.equal(deleted.state.models.some((m) => m.id === 'my-custom'), false)
  assert.equal(fs.existsSync(dirBefore), false, '库内模型目录应被清理')
})

test('delete-model：外部 gguf 不删原文件；removeFiles 缺省不清理库目录', async (t) => {
  const dir = makeTempDir('dsh-lm-import-ext-')
  t.after(() => removeDir(dir))
  const external = writeGguf(path.join(dir, 'external.gguf'), qwenEntries())
  const app = bootPlugin({}, [{ id: 'ext-model', name: 'Ext', gguf: external, contextWindow: 8192, maxTokens: 2048 }])
  t.after(app.cleanup)
  const started = await app.post('models-import', { kind: 'gguf', path: external, id: 'lib-keep' })
  assert.equal(started.ok, true, started.error)
  const job = await waitForImport(app)
  assert.equal(job.state, 'done', job.error && job.error.message)
  const dirPath = job.result.dir

  const kept = await app.post('delete-model', { id: 'lib-keep' })
  assert.equal(kept.ok, true)
  assert.equal(fs.existsSync(dirPath), true, '未指定 removeFiles 不清理库文件')

  const removed = await app.post('delete-model', { id: 'ext-model', removeFiles: true })
  assert.equal(removed.ok, true)
  assert.equal(fs.existsSync(external), true, '外部 gguf 永不删除')
  assert.equal(removed.state.models.some((m) => m.id === 'ext-model'), false)

  const badImport = await app.post('models-import', { kind: 'gguf', path: path.join(dir, 'missing.gguf') })
  assert.equal(badImport.ok, true, badImport.error)
  const badJob = await waitForImport(app)
  assert.equal(badJob.state, 'error')
})
