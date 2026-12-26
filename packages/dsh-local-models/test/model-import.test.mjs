// End-to-end integration via real plugin apply(): import GGUF -> saveModel -> whitelist custom -> delete files.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { apply } from '../lib/index.js'
import { makeTempDir, removeDir } from './helpers.mjs'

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
  const routes = []
  const cleanups = []
  const ctx = {
    llm: { registerAdapter() { return () => {} } },
    inject(deps, callback) {
      callback({
        webServer: { register(route) { routes.push(route) } },
        effect(fn) { const d = fn(); if (typeof d === 'function') cleanups.push(d) },
      })
    },
    effect(fn) { const d = fn(); if (typeof d === 'function') cleanups.push(d) },
    get() { return undefined },
    emit() {},
  }
  apply(ctx, { enginePath: '', idleMinutes: 10, autoStartOnRequest: true, models: initialModels, ...initialConfig })
  const route = (name) => routes.find((r) => r.path === `/api/dsh-local-models/${name}`)
  const post = (name, payload = {}) => new Promise((resolve, reject) => {
    const r = route(name)
    if (!r) { reject(new Error(`missing route ${name}`)); return }
    const req = {
      method: 'POST',
      socket: { remoteAddress: '127.0.0.1' },
      headers: { host: '127.0.0.1' },
      on(event, fn) {
        if (event === 'data') queueMicrotask(() => fn(Buffer.from(JSON.stringify(payload))))
        if (event === 'end') queueMicrotask(() => fn())
      },
    }
    const res = {
      statusCode: 0,
      setHeader() {},
      end(text) { resolve(JSON.parse(text)) },
    }
    r.handler(req, res)
  })
  const cleanup = () => {
    for (const d of cleanups.splice(0)) { try { d() } catch { /* ignore */ } }
    if (previous === undefined) delete process.env.DSH_LOCAL_MODELS_STATE_DIR
    else process.env.DSH_LOCAL_MODELS_STATE_DIR = previous
    removeDir(root)
  }
  return { root, stateDir: path.join(root, 'state'), post, cleanup, routes }
}

test('models-import（GGUF）：入库、保存 config、自定义白名单可按模型保存；inspect 返回能力', async (t) => {
  const app = bootPlugin()
  t.after(app.cleanup)
  const dir = makeTempDir('dsh-lm-import-src-')
  t.after(() => removeDir(dir))
  const modelPath = writeGguf(path.join(dir, 'custom-vision.gguf'), qwenEntries())
  const mmprojPath = writeGguf(path.join(dir, 'custom-vision-mmproj.gguf'), mmprojEntries())

  assert.equal(app.routes.length, 13)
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
  assert.equal(imported.imported.id, 'my-custom')
  assert.equal(imported.imported.kind, 'gguf')
  assert.equal(imported.model.id, 'my-custom')
  assert.equal(imported.model.name, '我的视觉模型')
  assert.equal(imported.model.profileId, 'vision-ocr')
  assert.equal(imported.model.vision, true)
  assert.equal(imported.model.thinking, 'toggle')
  assert.equal(imported.model.contextWindow, 32768)
  assert.equal(imported.model.maxTokens, 4096)
  assert.equal(imported.state.models.some((m) => m.id === 'my-custom'), true)
  assert.equal(imported.state.whitelist.models.some((m) => m.id === 'my-custom' && m.label === '我的视觉模型' && m.profileId === 'vision-ocr'), true)
  assert.equal(fs.existsSync(imported.imported.dir), true)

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
  const dirBefore = imported.imported.dir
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
  const imported = await app.post('models-import', { kind: 'gguf', path: external, id: 'lib-keep' })
  assert.equal(imported.ok, true, imported.error)

  const kept = await app.post('delete-model', { id: 'lib-keep' })
  assert.equal(kept.ok, true)
  assert.equal(fs.existsSync(imported.imported.dir), true, '未指定 removeFiles 不清理库文件')

  const removed = await app.post('delete-model', { id: 'ext-model', removeFiles: true })
  assert.equal(removed.ok, true)
  assert.equal(fs.existsSync(external), true, '外部 gguf 永不删除')
  assert.equal(removed.state.models.some((m) => m.id === 'ext-model'), false)

  const badImport = await app.post('models-import', { kind: 'gguf', path: path.join(dir, 'missing.gguf') })
  assert.equal(badImport.ok, false)
})
