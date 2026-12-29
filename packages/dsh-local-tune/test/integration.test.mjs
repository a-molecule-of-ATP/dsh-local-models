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
        diagnose: (payload) => manager.tuneDiagnose(payload),
        logs: (payload) => manager.tuneLogs(payload),
        history: (payload) => manager.tuneHistory(payload),
        preview: (payload) => manager.tunePreview(payload),
        apply: (payload) => manager.tuneApply(payload),
      },
      tools: { register(tool) { tools.push(tool) } },
    }, {})
    const byName = (name) => {
      const found = tools.find((item) => item.name === name)
      assert.ok(found, `应注册工具 ${name}`)
      return found
    }
    const status = byName('local_model_status')
    const diagnose = byName('local_model_diagnose')
    const logs = byName('local_model_logs')
    const history = byName('local_model_history')
    const tune = byName('local_model_tune')

    const listed = await status.execute({}, {})
    assert.equal(listed.ok, true)
    assert.equal(listed.data.models.length, 1)
    assert.equal(listed.data.models[0].running, true)
    assert.equal(listed.data.models[0].budget.freeMiB, 16048, '运行中模型预算按停后可用空闲（14000+2048）')

    const previewed = await tune.execute({ modelId: 'm1' }, {})
    assert.equal(previewed.ok, true)
    assert.equal(previewed.data.presets.length, 3)
    const previewText = tune.output.render({}, previewed)[0].text
    assert.match(previewText, /local_model_tune|本地模型调优预览/)
    assert.match(previewText, /low-vram（省显存）— 可行/)
    assert.match(previewText, /long-context（长上下文优先）— 可行/)

    const dry = await tune.execute({ modelId: 'm1', preset: 'low-vram', dryRun: true }, {})
    assert.equal(dry.data.applied, false)
    assert.equal(events.some((e) => e[0] === 'stop'), false)

    const applied = await tune.execute({ modelId: 'm1', preset: 'low-vram' }, {})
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
    const applyText = tune.output.render({}, applied)[0].text
    assert.match(applyText, /已应用预设 low-vram（省显存）到模型 m1/)
    assert.match(applyText, /已先停止/)

    // 写一条日志并调用 diagnose / logs，确认 agent 能看到诊断信号与日志
    fs.mkdirSync(path.join(dir, 'logs'), { recursive: true })
    fs.writeFileSync(path.join(dir, 'logs', 'm1.log'), 'llama_model_loader: loaded\nCUDA error: out of memory\nfailed to allocate KV cache\n')
    const diagnosed = await diagnose.execute({ modelId: 'm1', logBytes: 4096 }, {})
    assert.equal(diagnosed.ok, true)
    assert.equal(diagnosed.data.log.oomSuspected, true)
    assert.ok(diagnosed.data.signals.some((line) => line.includes('日志中发现疑似 OOM')))
    assert.ok(diagnosed.data.signals.some((line) => line.includes('日志末尾有')))
    const diagText = diagnose.output.render({}, diagnosed)[0].text
    assert.match(diagText, /本地模型诊断/)
    assert.match(diagText, /诊断信号/)
    assert.match(diagText, /CUDA error: out of memory/)

    const logsResult = await logs.execute({ modelId: 'm1', logGrep: 'error|oom' }, {})
    assert.equal(logsResult.ok, true)
    assert.equal(logsResult.data.oomSuspected, true)
    assert.match(logsResult.data.text, /CUDA error: out of memory/)
    assert.doesNotMatch(logsResult.data.text, /llama_model_loader/)

    const historyResult = await history.execute({ modelId: 'm1' }, {})
    assert.equal(historyResult.ok, true)
    assert.deepEqual(historyResult.data.runs, [])
    assert.match(history.output.render({}, historyResult)[0].text, /暂无运行记录/)

    // 自定义 params（非预设）：Agent 根据日志自主调参，preview 后直接 apply
    const customPreview = await tune.execute({
      modelId: 'm1',
      dryRun: true,
      params: { contextWindow: 16384, maxTokens: 2048, kvType: 'q8_0', flashAttention: 'on', parallel: 1, ngl: 60 },
    }, {})
    assert.equal(customPreview.ok, true)
    assert.equal(customPreview.data.dryRun, true)
    assert.equal(customPreview.data.preset, 'custom')
    assert.equal(customPreview.data.params.ngl, 60)
    assert.equal(customPreview.data.feasible, true)
    const customApplied = await tune.execute({
      modelId: 'm1',
      params: { contextWindow: 16384, maxTokens: 2048, ngl: 60 },
    }, {})
    assert.equal(customApplied.ok, true)
    assert.equal(customApplied.data.preset, 'custom')
    assert.equal(cfg.models[0].contextWindow, 16384)
    assert.equal(cfg.models[0].maxTokens, 2048)
    assert.equal(cfg.models[0].ngl, 60)
    const customText = tune.output.render({}, customApplied)[0].text
    assert.match(customText, /已应用自定义参数到模型 m1/)
    assert.match(customText, /ngl 60/)
  } finally {
    if (previous === undefined) delete process.env.DSH_LOCAL_MODELS_STATE_DIR
    else process.env.DSH_LOCAL_MODELS_STATE_DIR = previous
    fs.rmSync(dir, { recursive: true, force: true })
  }
})