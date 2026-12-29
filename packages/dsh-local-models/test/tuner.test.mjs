// 参数预设 / 一键调优：纯逻辑（tuner.js）与 manager 集成（tuneList / tunePreview / tuneApply）。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { loadLib, makeTempDir, removeDir } from './helpers.mjs'

const tuner = await loadLib('tuner.js')
const { createManager } = await loadLib('manager.js')

const MIB = 1024 * 1024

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
  const header = Buffer.concat([
    Buffer.from('GGUF', 'ascii'),
    u32(3),
    u64(0),
    u64(entries.length),
    ...entries,
  ])
  fs.writeFileSync(file, header)
}

function fakeModel(overrides = {}) {
  return {
    id: 'm1',
    name: 'Model 1',
    gguf: 'C:/fake/m1.gguf',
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
    ...overrides,
  }
}

// 假预算：固定开销 2000 MiB，每 token KV 0.1 MiB；按 freeMiB 反推 fitContextWindow。
function makeFakeEvaluate({ freeMiB = 8000, fixedMiB = 2000, kvMiBPer1K = 100 } = {}) {
  return (candidate) => {
    const context = Number(candidate.contextWindow)
    const kvMiB = Math.ceil((context / 1024) * kvMiBPer1K)
    const estimatedMiB = fixedMiB + kvMiB
    const fitRaw = freeMiB > fixedMiB ? Math.floor(((freeMiB - fixedMiB) / kvMiBPer1K) * 1024 / 1024) * 1024 : 0
    const fitContextWindow = Math.min(1048576, fitRaw)
    return {
      estimatedMiB,
      weightsMiB: fixedMiB - 500,
      kvMiB,
      runtimeMiB: 500,
      safetyMiB: 0,
      freeMiB,
      totalMiB: 16384,
      fits: estimatedMiB <= freeMiB,
      strictFits: estimatedMiB <= freeMiB,
      headroomMiB: freeMiB - estimatedMiB,
      fitContextWindow,
      suggestedContextWindow: null,
      calibrated: false,
      confidence: 'high',
    }
  }
}

test('resolveTunePlan：三个预设选择不同上下文并统一 q8_0 + FA on + parallel 1', () => {
  const model = fakeModel()
  const evaluate = makeFakeEvaluate({ freeMiB: 8000, fixedMiB: 2000, kvMiBPer1K: 100 })
  // free 8000 - fixed 2000 = 6000 MiB → 6000 / 100 * 1024 = 61440 tokens 可容纳
  const low = tuner.resolveTunePlan({ model, presetId: 'low-vram', nativeContextLength: 262144, evaluate })
  assert.equal(low.feasible, true)
  assert.equal(low.recommendedContextWindow, 8192)
  assert.equal(low.params.kvType, 'q8_0')
  assert.equal(low.params.flashAttention, 'on')
  assert.equal(low.params.parallel, 1)
  assert.equal(low.params.maxTokens, 2048)
  assert.equal(low.changes.kvType.from, 'f16')
  assert.equal(low.changes.kvType.to, 'q8_0')
  assert.equal(low.changes.parallel.from, 4)
  assert.equal(low.changes.parallel.to, 1)
  assert.equal(low.changes.contextWindow.from, 32768)
  assert.equal(low.changes.contextWindow.to, 8192)
  assert.equal(low.budget.fits, true)

  const balanced = tuner.resolveTunePlan({ model, presetId: 'balanced', nativeContextLength: 262144, evaluate })
  assert.equal(balanced.feasible, true)
  assert.equal(balanced.recommendedContextWindow, 32768)
  assert.equal(balanced.params.maxTokens, 4096)

  const long = tuner.resolveTunePlan({ model, presetId: 'long-context', nativeContextLength: 262144, evaluate })
  assert.equal(long.feasible, true)
  assert.equal(long.recommendedContextWindow, 61440)
  assert.equal(long.params.maxTokens, 4096)
  assert.equal(long.maxFitContextWindow, 61440)
})

test('resolveTunePlan：原生上下文上限会封顶长上下文推荐；空闲不足时标记不可行', () => {
  const model = fakeModel()
  const evaluate = makeFakeEvaluate({ freeMiB: 8000, fixedMiB: 2000, kvMiBPer1K: 100 })
  const long = tuner.resolveTunePlan({ model, presetId: 'long-context', nativeContextLength: 32768, evaluate })
  assert.equal(long.recommendedContextWindow, 32768)
  assert.equal(long.maxFitContextWindow, 32768)

  // 原生上下文未知（GGUF 没给 context_length）时，长上下文最多保守封顶 262144
  const huge = makeFakeEvaluate({ freeMiB: 400000, fixedMiB: 2000, kvMiBPer1K: 100 })
  const longUnknownNative = tuner.resolveTunePlan({ model, presetId: 'long-context', nativeContextLength: null, evaluate: huge })
  assert.equal(longUnknownNative.recommendedContextWindow, 262144)
  assert.equal(longUnknownNative.maxFitContextWindow, 1048576)

  // 空闲只够 4096 token（5000 MiB - 4500 MiB = 500 MiB → 5120 tokens? 用更小 free 测不可行）
  const tight = makeFakeEvaluate({ freeMiB: 4600, fixedMiB: 4500, kvMiBPer1K: 100 })
  // free - fixed = 100 MiB → 1024 tokens < 4096
  const low = tuner.resolveTunePlan({ model, presetId: 'low-vram', nativeContextLength: 65536, evaluate: tight })
  assert.equal(low.feasible, false)
  assert.equal(low.recommendedContextWindow, null)
  assert.match(low.reason, /最多只能容纳约 1024/)

  // 显存未知：给出保守目标但标记不可行（apply 会拒绝）
  const unknown = tuner.resolveTunePlan({ model, presetId: 'balanced', nativeContextLength: null, evaluate: () => ({ fitContextWindow: null, fits: null }) })
  assert.equal(unknown.feasible, false)
  assert.equal(unknown.recommendedContextWindow, null)
  assert.equal(unknown.contextWindow, 32768)
  assert.match(unknown.reason, /无法获取显存预算/)

  // 显存未知时即使显式指定 contextWindow，也不能当作可行（apply 拒绝写入）
  const unknownOverride = tuner.resolveTunePlan({ model, presetId: 'balanced', contextWindow: 16384, evaluate: () => ({ fitContextWindow: null, fits: null }) })
  assert.equal(unknownOverride.feasible, false)
  assert.equal(unknownOverride.recommendedContextWindow, null)
  assert.match(unknownOverride.reason, /无法获取显存预算/)
})

test('resolveTunePlan：自定义 contextWindow/maxTokens 覆盖与边界校验', () => {
  const model = fakeModel()
  const evaluate = makeFakeEvaluate({ freeMiB: 8000, fixedMiB: 2000, kvMiBPer1K: 100 })
  const custom = tuner.resolveTunePlan({ model, presetId: 'balanced', contextWindow: 16384, maxTokens: 1024, nativeContextLength: 262144, evaluate })
  assert.equal(custom.feasible, true)
  assert.equal(custom.params.contextWindow, 16384)
  assert.equal(custom.params.maxTokens, 1024)
  assert.equal(custom.recommendedContextWindow, 16384)

  // 覆盖到超预算档：fits=false → 不可行
  const over = tuner.resolveTunePlan({ model, presetId: 'balanced', contextWindow: 131072, maxTokens: 4096, nativeContextLength: 262144, evaluate })
  assert.equal(over.feasible, false)
  assert.equal(over.budget.fits, false)
  assert.match(over.reason, /超出空闲显存/)

  assert.throws(() => tuner.resolveTunePlan({ model, presetId: 'balanced', contextWindow: 1024, evaluate }), /contextWindow 需在 2048–1048576 之间/)
  assert.throws(() => tuner.resolveTunePlan({ model, presetId: 'balanced', contextWindow: 8192.5, evaluate }), /contextWindow 必须是整数/)
  assert.throws(() => tuner.resolveTunePlan({ model, presetId: 'balanced', maxTokens: 64, evaluate }), /maxTokens 需在 256–32768 之间/)
  assert.throws(() => tuner.resolveTunePlan({ model, presetId: 'unknown', evaluate }), /未知预设/)
  assert.throws(() => tuner.resolveTunePlan({ model, presetId: 'balanced' }), /缺少预算评估函数/)
  assert.equal(tuner.tunePresetCatalog().length, 3)
})

function setupManager() {
  const dir = makeTempDir('dsh-local-models-tuner-')
  process.env.DSH_LOCAL_MODELS_STATE_DIR = dir
  const gguf = path.join(dir, 'm1.gguf')
  writeGguf(gguf, 65536)
  const cfg = {
    enginePath: '',
    idleMinutes: 10,
    autoStartOnRequest: true,
    models: [fakeModel({ gguf })],
  }
  const events = []
  const runtimes = {}
  const supervisor = {
    listRuntime: () => runtimes,
    snapshot: (id) => runtimes[id] ?? { state: 'stopped', pid: null, port: null, contextWindow: null },
    async start(model) {
      events.push(['start', model.id])
      runtimes[model.id] = { state: 'running', pid: 1234, port: 18080, contextWindow: model.contextWindow }
      return runtimes[model.id]
    },
    async stop(id) {
      events.push(['stop', id])
      runtimes[id] = { state: 'stopped', pid: null, port: null, contextWindow: null }
    },
    async stopAll() {
      for (const id of Object.keys(runtimes)) await this.stop(id)
    },
  }
  const engineManager = {
    managed: () => [],
    snapshot: () => null,
    start() {},
    cancel() {},
    dispose() {},
  }
  const gpu = { name: 'Fake GPU', backend: 'cuda', totalMiB: 16384, freeMiB: 14000, processes: [] }
  const manager = createManager({
    ctx: { emit(name, payload) { events.push(['emit', name, payload]) } },
    getConfig: () => cfg,
    log() {},
    supervisor,
    engineManager,
    presetView: () => ({ id: 'local-models', name: '本地模型', registered: true, error: null }),
    refreshPreset: () => {},
    notifyModelsUpdated: () => {},
    readCalibration: () => ({}),
    readProbeResults: () => ({}),
    detectGpu: async () => gpu,
    processMemory: async () => 2048,
  })
  return {
    dir,
    cfg,
    gguf,
    events,
    runtimes,
    gpu,
    manager,
    cleanup() {
      if (process.env.DSH_LOCAL_MODELS_STATE_DIR === dir) delete process.env.DSH_LOCAL_MODELS_STATE_DIR
      removeDir(dir)
    },
  }
}

test('manager tuneList / tunePreview：注入 GPU 预算、推荐上下文与运行中按停后空闲估算', async () => {
  const env = setupManager()
  try {
    const listed = await env.manager.tuneList({})
    assert.equal(listed.gpu.name, 'Fake GPU')
    assert.equal(listed.gpu.freeMiB, 14000)
    assert.equal(listed.presets.length, 3)
    assert.equal(listed.models.length, 1)
    assert.equal(listed.models[0].id, 'm1')
    assert.equal(listed.models[0].params.kvType, 'f16')
    assert.equal(listed.models[0].params.parallel, 4)
    assert.equal(listed.models[0].nativeContextLength, 65536)
    assert.equal(typeof listed.models[0].budget.fitContextWindow, 'number')

    await assert.rejects(() => env.manager.tuneList({ modelId: 'missing' }), /没有这个模型/)
    await assert.rejects(() => env.manager.tunePreview({}), /缺少 modelId/)
    await assert.rejects(() => env.manager.tunePreview({ modelId: 'missing' }), /没有这个模型/)

    const preview = await env.manager.tunePreview({ modelId: 'm1' })
    assert.equal(preview.presets.length, 3)
    const low = preview.presets.find((p) => p.preset === 'low-vram')
    const balanced = preview.presets.find((p) => p.preset === 'balanced')
    const long = preview.presets.find((p) => p.preset === 'long-context')
    assert.equal(low.recommendedContextWindow, 8192)
    assert.equal(balanced.recommendedContextWindow, 32768)
    assert.equal(long.recommendedContextWindow, 65536, '长上下文被原生上限 65536 封顶')
    assert.equal(low.params.flashAttention, 'on')
    assert.equal(low.budget.fits, true)

    // 运行中的模型：推荐预算把自身占用加回空闲（14000 + 2048）
    env.runtimes.m1 = { state: 'running', pid: 4242, port: 18080, contextWindow: 32768 }
    const runningPreview = await env.manager.tunePreview({ modelId: 'm1', preset: 'low-vram' })
    assert.equal(runningPreview.model.running, true)
    assert.equal(runningPreview.plan.budget.freeMiB, 16048)
    assert.equal(runningPreview.plan.preset, 'low-vram')
  } finally {
    env.cleanup()
  }
})

test('manager tuneApply：dryRun 不写配置；apply 会停运行中模型并保存预设参数', async () => {
  const env = setupManager()
  try {
    env.runtimes.m1 = { state: 'running', pid: 4242, port: 18080, contextWindow: 32768 }
    const dry = await env.manager.tuneApply({ modelId: 'm1', preset: 'low-vram', dryRun: true })
    assert.equal(dry.applied, false)
    assert.equal(dry.dryRun, true)
    assert.equal(dry.wasRunning, true)
    assert.equal(env.cfg.models[0].kvType, 'f16', 'dryRun 不改内存配置')
    assert.equal(env.events.some((e) => e[0] === 'stop'), false)

    await assert.rejects(() => env.manager.tuneApply({ modelId: 'm1' }), /缺少 preset/)

    const applied = await env.manager.tuneApply({ modelId: 'm1', preset: 'balanced' })
    assert.equal(applied.applied, true)
    assert.equal(applied.dryRun, false)
    assert.equal(applied.wasRunning, true)
    assert.equal(applied.preset, 'balanced')
    assert.equal(applied.params.contextWindow, 32768)
    assert.equal(applied.params.kvType, 'q8_0')
    assert.equal(applied.params.flashAttention, 'on')
    assert.equal(applied.params.parallel, 1)
    assert.equal(applied.params.maxTokens, 4096)
    assert.ok(env.events.some((e) => e[0] === 'stop' && e[1] === 'm1'), '运行中的模型被先停止')
    assert.equal(env.runtimes.m1.state, 'stopped')
    assert.equal(env.cfg.models[0].kvType, 'q8_0')
    assert.equal(env.cfg.models[0].flashAttention, 'on')
    assert.equal(env.cfg.models[0].parallel, 1)
    assert.equal(env.cfg.models[0].contextWindow, 32768)
    assert.equal(env.cfg.models[0].maxTokens, 4096)
    assert.deepEqual(env.cfg.models[0].extraArgs, [], 'extraArgs 等其余字段保留')
    const onDisk = JSON.parse(fs.readFileSync(path.join(env.dir, 'config.json'), 'utf8'))
    assert.equal(onDisk.models[0].kvType, 'q8_0')
    assert.equal(onDisk.models[0].contextWindow, 32768)
  } finally {
    env.cleanup()
  }
})

test('manager tuneApply：不可行（显存不足）时拒绝且不改配置', async () => {
  const env = setupManager()
  try {
    env.gpu.freeMiB = 1
    await assert.rejects(
      () => env.manager.tuneApply({ modelId: 'm1', preset: 'low-vram' }),
      /无法应用预设「省显存」/,
    )
    assert.equal(env.cfg.models[0].kvType, 'f16', '未写入配置')
    assert.equal(env.events.some((e) => e[0] === 'stop'), false)
  } finally {
    env.cleanup()
  }
})