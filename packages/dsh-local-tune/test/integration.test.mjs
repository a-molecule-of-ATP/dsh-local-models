// 端到端：local_model_tune 工具 → localModelsTuner 服务（真实 manager + 临时配置/GGUF，假 GPU）。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import * as plugin from '../lib/index.js'
import { createManager } from '../../dsh-local-models/lib/manager.js'

function u32(value) {
  const buffer = Buffer.alloc(4)
  buffer.writeUInt32LE(value >>> 0, 0)
  return buffer
}
function u64(value) {
  const buffer = Buffer.alloc(8)
  buffer.writeBigUInt64LE(BigInt(value), 0)
  return buffer
}
function ggufString(value) {
  const bytes = Buffer.from(value, 'utf8')
  return Buffer.concat([u64(bytes.length), bytes])
}
function metaString(key, value) {
  return Buffer.concat([ggufString(key), u32(8), ggufString(value)])
}
function metaU32(key, value) {
  return Buffer.concat([ggufString(key), u32(4), u32(value)])
}
function writeGguf(file, contextLength = 65536) {
  const entries = [
    metaString('general.architecture', 'llama'),
    metaU32('llama.block_count', 32),
    metaU32('llama.attention.head_count', 32),
    metaU32('llama.attention.head_count_kv', 8),
    metaU32('llama.attention.key_length', 128),
    metaU32('llama.attention.value_length', 128),
    metaU32('llama.embedding_length', 4096),
    metaU32('llama.context_length', contextLength),
  ]
  fs.writeFileSync(file, Buffer.concat([
    Buffer.from('GGUF', 'ascii'), u32(3), u64(0), u64(entries.length), ...entries,
  ]))
}

test('local_model_tune 端到端：list → preview → apply 写入配置并停止运行中模型', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-local-tune-e2e-'))
  const previous = process.env.DSH_LOCAL_MODELS_STATE_DIR
  process.env.DSH_LOCAL_MODELS_STATE_DIR = dir
  try {
    const gguf = path.join(dir, 'm1.gguf')
    writeGguf(gguf)
    const cfg = {
      enginePath: '',
      idleMinutes: 10,
      autoStartOnRequest: true,
      models: [{
        id: 'm1',
        name: 'Model 1',
        gguf,
        mmproj: null,
        contextWindow: 32768,
        maxTokens: 4096,
        vision: false,
        thinking: 'toggle',
        profileId: 'text-code',
        ngl: 99,
        fit: false,
        flashAttention: 'off',
        kvType: 'f16',
        parallel: 4,
        imageMinTokens: null,
        imageMaxTokens: null,
        extraArgs: [],
      }],
    }
    const runtimes = { m1: { state: 'running', pid: 4242, port: 18080, contextWindow: 32768 } }
    const events = []
    const supervisor = {
      listRuntime: () => runtimes,
      snapshot: (id) => runtimes[id] ?? { state: 'stopped', pid: null, port: null, contextWindow: null },
      async stop(id) {
        events.push(['stop', id])
        runtimes[id] = { state: 'stopped', pid: null, port: null, contextWindow: null }
      },
      async start() { throw new Error('not used') },
      async stopAll() {
        for (const id of Object.keys(runtimes)) await this.stop(id)
      },
    }
    const manager = createManager({
      ctx: { emit() {} },
      getConfig: () => cfg,
      log() {},
      supervisor,
      engineManager: { managed: () => [], snapshot: () => null, start() {}, cancel() {}, dispose() {} },
      presetView: () => ({ id: 'local-models', name: '本地模型', registered: true, error: null }),
      refreshPreset: () => {},
      notifyModelsUpdated: () => {},
      readCalibration: () => ({}),
      readProbeResults: () => ({}),
      detectGpu: async () => ({ name: 'Fake GPU', backend: 'cuda', totalMiB: 16384, freeMiB: 14000, processes: [] }),
      processMemory: async () => 2048,
    })
    const tools = []
    plugin.apply({
      localModelsTuner: {
        list: (payload) => manager.tuneList(payload),
        preview: (payload) => manager.tunePreview(payload),
        apply: (payload) => manager.tuneApply(payload),
      },
      tools: { register(tool) { tools.push(tool) } },
    }, {})
    const tool = tools[0]

    const listed = await tool.execute({ action: 'list' }, {})
    assert.equal(listed.ok, true)
    assert.equal(listed.data.models.length, 1)
    assert.equal(listed.data.models[0].running, true)
    assert.equal(listed.data.models[0].budget.freeMiB, 16048, '运行中模型预算按停后可用空闲（14000+2048）')

    const previewed = await tool.execute({ action: 'preview', modelId: 'm1' }, {})
    assert.equal(previewed.ok, true)
    assert.equal(previewed.data.presets.length, 3)
    const previewText = tool.output.render({ action: 'preview' }, previewed)[0].text
    assert.match(previewText, /local_model_tune|本地模型调优预览/)
    assert.match(previewText, /low-vram（省显存）— 可行/)
    assert.match(previewText, /long-context（长上下文优先）— 可行/)

    const dry = await tool.execute({ action: 'apply', modelId: 'm1', preset: 'low-vram', dryRun: true }, {})
    assert.equal(dry.data.applied, false)
    assert.equal(events.some((e) => e[0] === 'stop'), false)

    const applied = await tool.execute({ action: 'apply', modelId: 'm1', preset: 'low-vram' }, {})
    assert.equal(applied.ok, true)
    assert.equal(applied.data.applied, true)
    assert.equal(applied.data.params.contextWindow, 8192)
    assert.equal(applied.data.params.maxTokens, 2048)
    assert.equal(applied.data.params.kvType, 'q8_0')
    assert.equal(applied.data.params.flashAttention, 'on')
    assert.equal(applied.data.params.parallel, 1)
    assert.ok(events.some((e) => e[0] === 'stop' && e[1] === 'm1'))
    assert.equal(runtimes.m1.state, 'stopped')
    assert.equal(cfg.models[0].contextWindow, 8192)
    assert.equal(cfg.models[0].kvType, 'q8_0')
    const onDisk = JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8'))
    assert.equal(onDisk.models[0].contextWindow, 8192)
    assert.equal(onDisk.models[0].maxTokens, 2048)
    assert.equal(onDisk.models[0].flashAttention, 'on')
    assert.equal(onDisk.models[0].parallel, 1)
    const applyText = tool.output.render({ action: 'apply' }, applied)[0].text
    assert.match(applyText, /已应用预设 low-vram（省显存）到模型 m1/)
    assert.match(applyText, /已先停止/)
  } finally {
    if (previous === undefined) delete process.env.DSH_LOCAL_MODELS_STATE_DIR
    else process.env.DSH_LOCAL_MODELS_STATE_DIR = previous
    fs.rmSync(dir, { recursive: true, force: true })
  }
})