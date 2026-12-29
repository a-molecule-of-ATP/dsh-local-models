// 参数预设 / 一键调优：纯逻辑（tuner.js）与 manager 集成（tuneList / tunePreview / tuneApply）。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { loadLib, makeTempDir, removeDir } from './helpers.mjs'

const tuner = await loadLib('tuner.js')
const { createManager } = await loadLib('manager.js')
const { createRunHistory } = await loadLib('run-history.js')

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
  const failState = { failStart: false }
  const supervisor = {
    listRuntime: () => runtimes,
    snapshot: (id) => runtimes[id] ?? { state: 'stopped', pid: null, port: null, contextWindow: null },
    async start(model) {
      events.push(['start', model.id])
      if (failState.failStart) throw new Error('模拟启动失败：CUDA out of memory')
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
  const history = createRunHistory()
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
    runHistory: history,
  })
  return {
    dir,
    cfg,
    gguf,
    events,
    runtimes,
    gpu,
    history,
    failState,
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

    await assert.rejects(() => env.manager.tuneApply({ modelId: 'm1' }), /缺少调参参数/)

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

test('resolveTunePlan：自定义 params 补丁（非预设）、与 preset 叠加及范围校验', () => {
  const model = fakeModel()
  const evaluate = makeFakeEvaluate({ freeMiB: 8000, fixedMiB: 2000, kvMiBPer1K: 100 })
  const patch = {
    contextWindow: 16384,
    maxTokens: 1024,
    kvType: 'q8_0',
    flashAttention: 'on',
    parallel: 1,
    ngl: 60,
    fit: true,
    extraArgs: ['--flash-attn', 'on'],
  }
  const custom = tuner.resolveTunePlan({ model, patch, nativeContextLength: 262144, evaluate })
  assert.equal(custom.preset, 'custom')
  assert.equal(custom.presetName, '自定义参数')
  assert.equal(custom.feasible, true)
  assert.deepEqual(custom.params, {
    ...patch,
    cpuMoe: false,
    nCpuMoe: null,
    moeCacheMiB: null,
    moeCacheCpuShare: null,
    specType: null,
    specDraftModel: null,
    specDraftMax: null,
    specDraftMin: null,
    specDraftNgl: null,
    specDraftUbatch: null,
    specDraftCpuMoe: false,
    cacheRamMiB: null,
    ctxCheckpoints: null,
  })
  assert.equal(custom.recommendedContextWindow, 16384)
  assert.equal(custom.changes.ngl.from, 99)
  assert.equal(custom.changes.ngl.to, 60)
  assert.equal(custom.changes.fit.from, false)
  assert.equal(custom.changes.fit.to, true)
  assert.deepEqual(custom.changes.extraArgs.from, [])
  assert.deepEqual(custom.changes.extraArgs.to, ['--flash-attn', 'on'])

  // 只改 maxTokens：其余参数（包括 kvType=f16、parallel=4）原样保留
  const onlyMax = tuner.resolveTunePlan({ model, patch: { maxTokens: 2048 }, evaluate })
  assert.equal(onlyMax.params.contextWindow, 32768)
  assert.equal(onlyMax.params.maxTokens, 2048)
  assert.equal(onlyMax.params.kvType, 'f16')
  assert.equal(onlyMax.params.parallel, 4)
  assert.equal(onlyMax.changes.maxTokens.to, 2048)

  // preset + patch 叠加：patch 覆盖预设的上下文/输出及基础字段
  const combo = tuner.resolveTunePlan({
    model,
    presetId: 'low-vram',
    patch: { contextWindow: 12288, maxTokens: 1536, kvType: 'f16' },
    nativeContextLength: 262144,
    evaluate,
  })
  assert.equal(combo.preset, 'low-vram')
  assert.equal(combo.params.contextWindow, 12288)
  assert.equal(combo.params.maxTokens, 1536)
  assert.equal(combo.params.kvType, 'f16')
  assert.equal(combo.params.flashAttention, 'on')
  assert.equal(combo.params.parallel, 1)
  assert.equal(combo.feasible, true)

  assert.throws(() => tuner.resolveTunePlan({ model, evaluate }), /缺少调参参数/)
  assert.throws(() => tuner.resolveTunePlan({ model, patch: [], evaluate }), /params 必须是对象/)
  assert.throws(() => tuner.resolveTunePlan({ model, patch: { foo: 1 }, evaluate }), /不支持的自定义调参字段/)
  assert.throws(() => tuner.resolveTunePlan({ model, patch: { contextWindow: 1024 }, evaluate }), /contextWindow 需在 2048–1048576 之间/)
  assert.throws(() => tuner.resolveTunePlan({ model, patch: { maxTokens: 64 }, evaluate }), /maxTokens 需在 256–32768 之间/)
  assert.throws(() => tuner.resolveTunePlan({ model, patch: { kvType: 'q4' }, evaluate }), /kvType 只能是 q8_0 \/ f16/)
  assert.throws(() => tuner.resolveTunePlan({ model, patch: { flashAttention: 'yes' }, evaluate }), /flashAttention 只能是 on \/ off \/ auto/)
  assert.throws(() => tuner.resolveTunePlan({ model, patch: { parallel: 9 }, evaluate }), /parallel 需为 1–8 的整数/)
  assert.throws(() => tuner.resolveTunePlan({ model, patch: { ngl: -1 }, evaluate }), /ngl 需为 0–999 的整数/)
  assert.throws(() => tuner.resolveTunePlan({ model, patch: { fit: 'yes' }, evaluate }), /fit 必须是布尔值/)
  assert.throws(() => tuner.resolveTunePlan({ model, patch: { extraArgs: ['x'] }, evaluate }), /extraArgs 必须以 -- 参数开头/)
  assert.throws(() => tuner.resolveTunePlan({ model, patch: { extraArgs: 'x' }, evaluate }), /extraArgs 必须是字符串数组/)
  // 自定义参数超预算同样不可行
  const over = tuner.resolveTunePlan({ model, patch: { contextWindow: 131072 }, nativeContextLength: 262144, evaluate })
  assert.equal(over.feasible, false)
  assert.match(over.reason, /超出空闲显存/)
})

test('manager tunePreview/tuneApply 自定义 params 与 start 试启动（成功 / 失败返回日志）', async () => {
  const env = setupManager()
  try {
    const preview = await env.manager.tunePreview({
      modelId: 'm1',
      params: { contextWindow: 16384, maxTokens: 2048, kvType: 'q8_0', flashAttention: 'on', parallel: 1, ngl: 60 },
    })
    assert.equal(preview.presets.length, 1)
    assert.equal(preview.plan.preset, 'custom')
    assert.equal(preview.plan.presetName, '自定义参数')
    assert.equal(preview.plan.params.contextWindow, 16384)
    assert.equal(preview.plan.params.ngl, 60)
    assert.equal(preview.plan.changes.ngl.from, 99)
    assert.equal(preview.plan.changes.ngl.to, 60)
    assert.equal(preview.plan.feasible, true)

    const dry = await env.manager.tuneApply({ modelId: 'm1', params: { contextWindow: 16384, maxTokens: 2048 }, dryRun: true })
    assert.equal(dry.applied, false)
    assert.equal(dry.dryRun, true)
    assert.equal(dry.preset, 'custom')
    assert.equal(dry.params.contextWindow, 16384)
    assert.equal(env.cfg.models[0].contextWindow, 32768, 'dryRun 不改内存配置')

    const applied = await env.manager.tuneApply({
      modelId: 'm1',
      params: { contextWindow: 16384, maxTokens: 2048, ngl: 60, extraArgs: ['--flash-attn', 'on'] },
      start: true,
    })
    assert.equal(applied.applied, true)
    assert.equal(applied.preset, 'custom')
    assert.equal(applied.startRequested, true)
    assert.equal(applied.started, true)
    assert.equal(applied.startError, null)
    assert.equal(applied.runtime.state, 'running')
    assert.equal(applied.model.running, true)
    assert.deepEqual(env.cfg.models[0].extraArgs, ['--flash-attn', 'on'])
    assert.equal(env.cfg.models[0].contextWindow, 16384)
    assert.equal(env.cfg.models[0].maxTokens, 2048)
    assert.equal(env.cfg.models[0].ngl, 60)
    assert.ok(env.events.some((e) => e[0] === 'start' && e[1] === 'm1'))

    // 启动失败：配置仍保存，返回 startError 与 startupLog
    env.failState.failStart = true
    fs.mkdirSync(path.join(env.dir, 'logs'), { recursive: true })
    fs.writeFileSync(path.join(env.dir, 'logs', 'm1.log'), 'llama_model_loader: loaded\nCUDA error: out of memory during startup\n')
    const failed = await env.manager.tuneApply({
      modelId: 'm1',
      params: { contextWindow: 8192, maxTokens: 1024, ngl: 99 },
      start: true,
    })
    assert.equal(failed.applied, true)
    assert.equal(failed.started, false)
    assert.match(failed.startError, /模拟启动失败：CUDA out of memory/)
    assert.match(failed.startupLog, /CUDA error: out of memory during startup/)
    assert.equal(failed.model.running, false)
    assert.equal(env.cfg.models[0].contextWindow, 8192)
    assert.equal(env.cfg.models[0].ngl, 99)
    assert.equal(env.runtimes.m1.state, 'stopped')

    // preset + params 叠加
    const combo = await env.manager.tunePreview({ modelId: 'm1', preset: 'low-vram', params: { contextWindow: 12288, maxTokens: 1536 } })
    assert.equal(combo.plan.preset, 'low-vram')
    assert.equal(combo.plan.params.contextWindow, 12288)
    assert.equal(combo.plan.params.maxTokens, 1536)
    assert.equal(combo.plan.params.flashAttention, 'on')
    assert.equal(combo.plan.params.parallel, 1)

    await assert.rejects(() => env.manager.tunePreview({ modelId: 'm1', params: { foo: 1 } }), /不支持的自定义调参字段/)
    await assert.rejects(() => env.manager.tunePreview({ modelId: 'm1', params: { contextWindow: 1024 } }), /contextWindow 需在 2048–1048576 之间/)
    await assert.rejects(() => env.manager.tuneApply({ modelId: 'm1', params: { kvType: 'q4' } }), /kvType 只能是 q8_0 \/ f16/)
    await assert.rejects(() => env.manager.tuneApply({ modelId: 'm1', params: {} }), /缺少调参参数/)
  } finally {
    env.cleanup()
  }
})

test('manager tuneDiagnose / tuneLogs / tuneHistory：日志、运行历史与诊断信号', async () => {
  const env = setupManager()
  try {
    // 尚无任何历史与日志
    const empty = await env.manager.tuneDiagnose({ modelId: 'm1' })
    assert.equal(empty.model.id, 'm1')
    assert.equal(empty.gpu.name, 'Fake GPU')
    assert.equal(empty.log.empty, true)
    assert.equal(empty.recentRuns.length, 0)
    assert.ok(empty.signals.some((line) => line.includes('还没有运行历史')))
    assert.ok(empty.signals.some((line) => line.includes('当前 kvType=f16')))
    assert.ok(empty.signals.some((line) => line.includes('flashAttention=off')))
    assert.ok(empty.signals.some((line) => line.includes('parallel=4')))
    assert.equal(empty.tunables.contextWindow, '2048–1048576 的整数')

    // 写一条启动失败历史 + 一条成功运行历史（带请求指标与显存峰值）
    const failedId = env.history.recordStartFailure({
      modelId: 'm1',
      modelName: 'Model 1',
      origin: 'manual',
      error: 'CUDA out of memory while loading model',
      params: { contextWindow: 32768, maxTokens: 4096, kvType: 'f16', parallel: 4 },
    })
    assert.ok(failedId)
    const runId = env.history.startRun({
      modelId: 'm1',
      modelName: 'Model 1',
      origin: 'request',
      params: { contextWindow: 16384, maxTokens: 2048, kvType: 'q8_0', flashAttention: 'on', parallel: 1 },
    })
    env.history.addRequest(runId, {
      durationMs: 1200,
      ttftMs: 250,
      tokensPerSec: 42.5,
      inputTokens: 100,
      outputTokens: 50,
      finishKind: 'stop',
    })
    env.history.noteVram(runId, 5120)
    env.history.finishRun(runId, { status: 'stopped', stopReason: 'user' })

    // 写日志：包含 OOM / error 关键词
    fs.mkdirSync(path.join(env.dir, 'logs'), { recursive: true })
    fs.writeFileSync(path.join(env.dir, 'logs', 'm1.log'), [
      'llama_model_loader: loaded meta data',
      'CUDA error: out of memory',
      'failed to allocate KV cache',
      'ggml_backend_load_all: OK',
    ].join('\n'))

    const diag = await env.manager.tuneDiagnose({ modelId: 'm1', historyLimit: 5, logBytes: 4096 })
    assert.equal(diag.recentRuns.length, 2)
    assert.equal(diag.recentRuns[0].status, 'stopped', '最新在前')
    assert.equal(diag.recentRuns[0].avgTokensPerSec, 42.5)
    assert.equal(diag.recentRuns[0].peakVramMiB, 5120)
    assert.equal(diag.recentRuns[0].recentRequests.length, 1)
    assert.equal(diag.recentRuns[1].status, 'failed')
    assert.match(diag.recentRuns[1].error, /out of memory/)
    assert.equal(diag.log.empty, false)
    assert.equal(diag.log.oomSuspected, true)
    assert.ok(diag.log.errorLines.some((line) => line.includes('CUDA error: out of memory')))
    assert.ok(diag.log.text.includes('llama_model_loader'))
    assert.ok(diag.signals.some((line) => line.includes('最近运行性能')))
    assert.ok(diag.signals.some((line) => line.includes('日志中发现疑似 OOM')))
    assert.ok(diag.signals.some((line) => line.includes('日志末尾有')))
    assert.ok(diag.signals.some((line) => line.includes('最近一次启动失败')))

    const filtered = await env.manager.tuneLogs({ modelId: 'm1', grep: 'error|oom', maxLines: 10 })
    assert.equal(filtered.grep, 'error|oom')
    assert.equal(filtered.oomSuspected, true)
    assert.match(filtered.text, /CUDA error: out of memory/)
    assert.doesNotMatch(filtered.text, /loaded meta data/)
    assert.equal(filtered.returnedLines, 1)
    assert.equal(filtered.errorLines.length, 2)
    await assert.rejects(() => env.manager.tuneLogs({ modelId: 'm1', grep: '(' }), /grep 正则无效/)
    await assert.rejects(() => env.manager.tuneLogs({ modelId: 'missing' }), /没有这个模型/)
    const limited = await env.manager.tuneLogs({ modelId: 'm1', maxLines: 1 })
    assert.equal(limited.returnedLines, 1)
    assert.equal(limited.truncated, true)
    assert.match(limited.text, /ggml_backend_load_all: OK/)

    const history = env.manager.tuneHistory({ modelId: 'm1', limit: 5, requestLimit: 2 })
    assert.equal(history.modelId, 'm1')
    assert.equal(history.runs.length, 2)
    assert.equal(history.runs[0].requestCount, 1)
    assert.equal(history.runs[0].recentRequests.length, 1)
    assert.equal(history.runs[0].params.kvType, 'q8_0')
    assert.equal(history.runs[1].stopReason, 'start-failed')
    const noRequests = env.manager.tuneHistory({ modelId: 'm1', requestLimit: 0 })
    assert.equal(noRequests.runs[0].recentRequests.length, 0, 'requestLimit=0 不应携带请求明细')
    const defaultRequests = env.manager.tuneHistory({ modelId: 'm1' })
    assert.equal(defaultRequests.runs[0].recentRequests.length, 1, '不传 requestLimit 默认带 3 条')
    const all = env.manager.tuneHistory({ limit: 1 })
    assert.equal(all.modelId, null)
    assert.equal(all.runs.length, 1)
    assert.throws(() => env.manager.tuneHistory({ modelId: 'missing' }), /没有这个模型/)
  } finally {
    env.cleanup()
  }
})

test('resolveTunePlan：语义化高级参数（MoE / MTP-DFlash / cache-ram / checkpoints）可调、可清空并校验范围', () => {
  const model = fakeModel()
  const evaluate = makeFakeEvaluate({ freeMiB: 8000, fixedMiB: 2000, kvMiBPer1K: 100 })
  const patch = {
    nCpuMoe: 4,
    moeCacheMiB: 2048,
    moeCacheCpuShare: 0.25,
    specType: 'draft-dflash',
    specDraftModel: 'C:/models/dflash.gguf',
    specDraftMax: 7,
    specDraftMin: 1,
    specDraftNgl: 0,
    specDraftUbatch: 256,
    specDraftCpuMoe: true,
    cacheRamMiB: -1,
    ctxCheckpoints: 0,
  }
  const plan = tuner.resolveTunePlan({ model, patch, nativeContextLength: 262144, evaluate })
  assert.equal(plan.feasible, true)
  assert.equal(plan.params.nCpuMoe, 4)
  assert.equal(plan.params.moeCacheMiB, 2048)
  assert.equal(plan.params.moeCacheCpuShare, 0.25)
  assert.equal(plan.params.specType, 'draft-dflash')
  assert.equal(plan.params.specDraftModel, 'C:/models/dflash.gguf')
  assert.equal(plan.params.specDraftMax, 7)
  assert.equal(plan.params.specDraftMin, 1)
  assert.equal(plan.params.specDraftNgl, 0)
  assert.equal(plan.params.specDraftUbatch, 256)
  assert.equal(plan.params.specDraftCpuMoe, true)
  assert.equal(plan.params.cacheRamMiB, -1)
  assert.equal(plan.params.ctxCheckpoints, 0)
  assert.equal(plan.changes.nCpuMoe.from, null)
  assert.equal(plan.changes.nCpuMoe.to, 4)
  assert.equal(plan.changes.specType.to, 'draft-dflash')

  // 清空：0 / null / none 都归一为关闭
  const active = { ...model, nCpuMoe: 4, cpuMoe: false, specType: 'draft-mtp', specDraftMax: 3, cacheRamMiB: 4096, ctxCheckpoints: 8 }
  const cleared = tuner.resolveTunePlan({
    model: active,
    patch: { nCpuMoe: 0, specType: 'none', specDraftMax: null, cacheRamMiB: 0, ctxCheckpoints: null },
    evaluate,
  })
  assert.equal(cleared.params.nCpuMoe, 0)
  assert.equal(cleared.params.specType, null)
  assert.equal(cleared.params.specDraftMax, null)
  assert.equal(cleared.params.cacheRamMiB, 0)
  assert.equal(cleared.params.ctxCheckpoints, null)

  // 组合投机类型保留并去重；非法值拒绝
  const combo = tuner.resolveTunePlan({ model, patch: { specType: 'draft-mtp, ngram-mod' }, evaluate })
  assert.equal(combo.params.specType, 'draft-mtp,ngram-mod')
  assert.throws(() => tuner.resolveTunePlan({ model, patch: { nCpuMoe: 1000 }, evaluate }), /nCpuMoe 需为 0–999/)
  assert.throws(() => tuner.resolveTunePlan({ model, patch: { moeCacheCpuShare: 2 }, evaluate }), /0–1/)
  assert.throws(() => tuner.resolveTunePlan({ model, patch: { specType: 'bogus' }, evaluate }), /不支持的 specType/)
  assert.throws(() => tuner.resolveTunePlan({ model, patch: { specDraftUbatch: 16 }, evaluate }), /specDraftUbatch 需为 32–4096/)
  assert.throws(() => tuner.resolveTunePlan({ model, patch: { cpuMoe: 'yes' }, evaluate }), /cpuMoe 必须是布尔值/)
})