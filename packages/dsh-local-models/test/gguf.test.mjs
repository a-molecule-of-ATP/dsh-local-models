import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  budgetBasis,
  calibrationKey,
  computeOverheadMiB,
  estimateModelVram,
  inferGpuBackend,
  parseLlamaServerLog,
  parseLlamaServerRuntime,
  readGgufMetadata,
  wddmSafetyMiB,
} from '../lib/gguf.js'
import { gpuProcessMemoryMiB, mergeStaleGpu, parseGpuProcesses, parsePdhMiB } from '../lib/gpu.js'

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

function writeGguf(file, entries, truncateBytes) {
  const header = Buffer.concat([
    Buffer.from('GGUF', 'ascii'),
    u32(3),
    u64(0),
    u64(entries.length),
    ...entries,
  ])
  fs.writeFileSync(file, header)
  if (truncateBytes > header.length) fs.truncateSync(file, truncateBytes)
}

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-local-models-gguf-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

test('readGgufMetadata：解析 Qwen3.5 混合注意力元数据', (t) => {
  const dir = tempDir(t)
  const file = path.join(dir, 'qwen35.gguf')
  writeGguf(file, [
    metaString('general.architecture', 'qwen35'),
    metaU32('qwen35.block_count', 32),
    metaU32('qwen35.attention.head_count', 16),
    metaU32('qwen35.attention.head_count_kv', 4),
    metaU32('qwen35.attention.key_length', 256),
    metaU32('qwen35.attention.value_length', 256),
    metaU32('qwen35.embedding_length', 2560),
    metaU32('qwen35.context_length', 262144),
    metaU32('qwen35.full_attention_interval', 4),
  ], 64)
  const metadata = readGgufMetadata(file)
  assert.equal(metadata.architecture, 'qwen35')
  assert.equal(metadata.blockCount, 32)
  assert.equal(metadata.headCountKv, 4)
  assert.equal(metadata.keyLength, 256)
  assert.equal(metadata.contextLength, 262144)
  assert.equal(metadata.raw['qwen35.full_attention_interval'], 4)
})

test('estimateModelVram：Qwen3.5 只算全注意力层 KV，固定开销含驱动/计算/视觉/WDDM 余量', (t) => {
  const dir = tempDir(t)
  const gguf = path.join(dir, 'qwen35.gguf')
  const mmproj = path.join(dir, 'mmproj.gguf')
  writeGguf(gguf, [
    metaString('general.architecture', 'qwen35'),
    metaU32('qwen35.block_count', 32),
    metaU32('qwen35.attention.head_count_kv', 4),
    metaU32('qwen35.attention.key_length', 256),
    metaU32('qwen35.attention.value_length', 256),
    metaU32('qwen35.full_attention_interval', 4),
  ], 100 * MIB)
  fs.writeFileSync(mmproj, Buffer.alloc(10 * MIB))
  const gpu = { name: 'Fake GPU', totalMiB: 8150, freeMiB: 7043 }
  const model = { id: 'qwen35', gguf, mmproj, vision: true, contextWindow: 32768, kvType: 'q8_0' }
  const budget = estimateModelVram(model, gpu)
  assert.equal(budget.weightsMiB, 110)
  assert.equal(budget.kvMiB, 512)
  // 固定开销：驱动 224 + 计算 560 + 视觉额外 384 = 1168；WDDM 安全余量 round(8150*8%)=652
  assert.equal(budget.driverMiB, 224)
  assert.equal(budget.computeMiB, 560)
  assert.equal(budget.visionMiB, 384)
  assert.equal(budget.runtimeMiB, 1168)
  assert.equal(budget.safetyMiB, 652)
  assert.equal(budget.estimatedMiB, 2442)
  assert.equal(budget.fits, true)
  assert.equal(budget.headroomMiB, 7043 - 2442)
  assert.equal(budget.confidence, 'high')
  assert.equal(budget.calibrated, false)
  assert.equal(budget.fitContextWindow, 313344, '固定开销后再扣一档未校准容差反推 fit_max（1024 对齐）')
  assert.match(budget.architectureNote, /8 层占用 KV/)
  assert.equal(budget.hardware.backend, 'unknown')
  assert.equal(budget.hardware.deviceCount, 1)

  const f16 = estimateModelVram({ ...model, kvType: 'f16' }, gpu)
  assert.equal(f16.kvMiB, 1024)
  assert.equal(f16.estimatedMiB, 110 + 1024 + 1168 + 652)

  // 视觉额外开销：未开启视觉且无 mmproj 时不计
  const plain = estimateModelVram({ ...model, vision: false, mmproj: null }, gpu)
  assert.equal(plain.visionMiB, 0)
  assert.equal(plain.runtimeMiB, 784)
})

test('estimateModelVram：非混合注意力模型使用全部层，超预算时给出 fit=0 与建议上下文', (t) => {
  const dir = tempDir(t)
  const gguf = path.join(dir, 'r1.gguf')
  writeGguf(gguf, [
    metaString('general.architecture', 'qwen3'),
    metaU32('qwen3.block_count', 36),
    metaU32('qwen3.attention.head_count_kv', 8),
    metaU32('qwen3.attention.key_length', 128),
    metaU32('qwen3.attention.value_length', 128),
  ], 100 * MIB)
  const gpu = { name: 'Fake GPU', totalMiB: 8150, freeMiB: 1500 }
  const budget = estimateModelVram({ id: 'r1', gguf, mmproj: null, vision: false, contextWindow: 24576, kvType: 'q8_0' }, gpu)
  assert.equal(budget.weightsMiB, 100)
  assert.equal(budget.kvMiB, 1728)
  assert.equal(budget.computeMiB, 560)
  assert.equal(budget.visionMiB, 0)
  assert.equal(budget.runtimeMiB, 784)
  assert.equal(budget.safetyMiB, 652)
  assert.equal(budget.estimatedMiB, 100 + 1728 + 784 + 652)
  assert.equal(budget.fits, false)
  assert.equal(budget.headroomMiB, 1500 - budget.estimatedMiB)
  assert.equal(budget.fitContextWindow, 0, '固定开销已超过空闲显存时 fit 为 0')
  assert.equal(budget.suggestedContextWindow, null, '连 4K 最小档都放不下时不给出会被前端钳成 4K 的 2048 假建议')
  assert.match(budget.note, /超出空闲显存/)
})

test('fit_max 反推：R1-8B + 8GB 未校准推荐留容差 fit≈17K，24K 超限不可直接启动', (t) => {
  const dir = tempDir(t)
  const gguf = path.join(dir, 'r1-8b.gguf')
  writeGguf(gguf, [
    metaString('general.architecture', 'qwen3'),
    metaU32('qwen3.block_count', 36),
    metaU32('qwen3.attention.head_count_kv', 8),
    metaU32('qwen3.attention.key_length', 128),
    metaU32('qwen3.attention.value_length', 128),
  ], 4984 * MIB)
  const gpu = { name: 'NVIDIA GeForce RTX 4060', totalMiB: 8192, freeMiB: 7900, backend: 'cuda' }
  const base = { id: 'r1-8b', gguf, mmproj: null, vision: false, kvType: 'q8_0', maxTokens: 4096 }
  const at20k = estimateModelVram({ ...base, contextWindow: 20480 }, gpu)
  assert.equal(at20k.weightsMiB, 4984)
  assert.equal(at20k.safetyMiB, 655, '8GB 总显存 8% = 655 MiB')
  assert.equal(at20k.runtimeMiB, 224 + 560)
  assert.equal(at20k.kvMiB, 1440)
  assert.equal(at20k.fits, true)
  assert.equal(at20k.fitContextWindow, 17408)
  const at24k = estimateModelVram({ ...base, contextWindow: 24576 }, gpu)
  assert.equal(at24k.kvMiB, 1728)
  assert.equal(at24k.fits, false, '24K 超出可用显存，应被启动拦截')
  assert.equal(at24k.toleranceMiB, 205, '8GB 卡未校准容差 = round(8192*2.5%)')
  assert.equal(at24k.strictFits, false)
  assert.equal(at24k.fitContextWindow, 17408)
  assert.equal(at24k.suggestedContextWindow, 17408)
  const at22k = estimateModelVram({ ...base, contextWindow: 22528 }, gpu)
  assert.equal(at22k.strictFits, false)
  assert.equal(at22k.fits, true, '未校准容差内允许启动，但标为接近上限')
  assert.match(at22k.note, /未校准估算接近上限/)
  // 采纳未校准推荐上下文后必须仍不超：反推已预留一档容差，空闲小幅波动也不会翻为超限
  const atFit = estimateModelVram({ ...base, contextWindow: at20k.fitContextWindow }, gpu)
  assert.equal(atFit.fits, true, '采纳推荐上下文后应仍判定可容纳')
  assert.ok(atFit.headroomMiB >= atFit.toleranceMiB, '推荐值至少预留一档未校准容差，避免采纳后立即超限')
})

test('计算缓冲随 -np / FA / batch / ubatch 变化，并限制在 500–1000', () => {
  const base = { parallel: 1, flashAttention: 'on', extraArgs: [] }
  assert.equal(computeOverheadMiB(base), 560)
  assert.equal(computeOverheadMiB({ ...base, parallel: 2 }), 688)
  assert.equal(computeOverheadMiB({ ...base, flashAttention: 'off' }), 688)
  assert.equal(computeOverheadMiB({ ...base, extraArgs: ['-b', '4096'] }), 688)
  assert.equal(computeOverheadMiB({ ...base, extraArgs: ['--ubatch-size=1024'] }), 624)
  assert.equal(computeOverheadMiB({ ...base, parallel: 8, flashAttention: 'off', extraArgs: ['-b', '8192'] }), 1000)
})

test('WDDM 安全余量与 GPU 后端推断（多硬件抽象）', () => {
  assert.equal(wddmSafetyMiB({ totalMiB: 4096 }), 500, '小显存下限 500')
  assert.equal(wddmSafetyMiB({ totalMiB: 8192 }), 655)
  assert.equal(wddmSafetyMiB({ totalMiB: 24576 }), 800, '大显存上限 800')
  assert.equal(wddmSafetyMiB(null), 640)
  assert.equal(inferGpuBackend({ name: 'NVIDIA GeForce RTX 4090' }), 'cuda')
  assert.equal(inferGpuBackend({ name: 'AMD Radeon RX 7900' }), 'rocm')
  assert.equal(inferGpuBackend({ name: 'Apple M3 Pro' }), 'metal')
  assert.equal(inferGpuBackend({ name: 'Fake GPU' }), 'unknown')
  assert.equal(inferGpuBackend({ backend: 'vulkan' }), 'vulkan')
})

test('parseLlamaServerLog：解析 model/KV/compute buffer，多卡求和且不重复计数', () => {
  const log = [
    'llama_model_load: model size = 4900.00 MiB',
    'load_tensors: model buffer size = 2450.00 MiB',
    'load_tensors: CUDA1 model buffer size = 2450.00 MiB',
    'llama_kv_cache: CUDA0 KV buffer size = 720.00 MiB',
    'llama_kv_cache: CUDA1 KV buffer size = 720.00 MiB',
    'llama_context: CUDA0 compute buffer size = 320.50 MiB',
    'llama_context: CUDA1 compute buffer size = 160.25 MiB',
  ].join('\n')
  const parsed = parseLlamaServerLog(log)
  assert.equal(parsed.weightsMiB, 4900, '优先 model buffer size，不叠加 model size')
  assert.equal(parsed.kvMiB, 1440)
  assert.equal(parsed.computeMiB, 480.75)
  assert.equal(parseLlamaServerLog('no buffer lines here'), null)
  assert.deepEqual(parseLlamaServerLog('llama_model_load: model size = 123.5 MiB'), { weightsMiB: 123.5 })
})

test('parseLlamaServerRuntime：解析实机 b13526 日志的 n_ctx_slot 与 fit 失败标记', () => {
  const log = [
    '0.00.450.073 W common_fit_params: failed to fit params to free device memory: n_gpu_layers already set by user to 99, abort',
    '0.06.757.153 I srv    load_model: initializing, n_slots = 1, n_ctx_slot = 20480, kv_unified = \'false\'',
    '0.06.770.000 I llama   offloaded 14/36 layers to GPU',
  ].join('\n')
  assert.deepEqual(parseLlamaServerRuntime(log), {
    nSlots: 1,
    nCtxSlot: 20480,
    fitFailed: true,
    offloadedLayers: 14,
    totalLayers: 36,
  })
  assert.equal(parseLlamaServerRuntime('no runtime markers'), null)
  assert.equal(parseLlamaServerLog(log), null, '无 buffer 行时仍不伪造显存分项')
})

test('parseGpuProcesses / gpuProcessMemoryMiB：按 PID 取进程实测显存', () => {
  const processes = parseGpuProcesses('6648, 2210.5\r\n1234, 512\r\n')
  assert.deepEqual(processes, [{ pid: 6648, usedMiB: 2210.5 }, { pid: 1234, usedMiB: 512 }])
  assert.equal(gpuProcessMemoryMiB(6648, processes), 2210.5)
  assert.equal(gpuProcessMemoryMiB(9999, processes), null)
  assert.equal(gpuProcessMemoryMiB(null, processes), null)
  assert.deepEqual(parseGpuProcesses('pid, used_gpu_memory\n'), [])
})

test('parsePdhMiB：解析 PDH 专用显存数值，-1/空/非数字取不到', () => {
  assert.equal(parsePdhMiB('4263.7'), 4263.7)
  assert.equal(parsePdhMiB('\r\n  128 \r\n'), 128)
  assert.equal(parsePdhMiB('-1'), null)
  assert.equal(parsePdhMiB('NO-VALUES'), null)
  assert.equal(parsePdhMiB(''), null)
  assert.equal(parsePdhMiB(null), null)
})

test('estimateModelVram：实测校准优先覆盖 weights/KV/compute，签名不匹配则不使用', (t) => {
  const dir = tempDir(t)
  const gguf = path.join(dir, 'cal.gguf')
  writeGguf(gguf, [
    metaString('general.architecture', 'qwen3'),
    metaU32('qwen3.block_count', 32),
    metaU32('qwen3.attention.head_count_kv', 8),
    metaU32('qwen3.attention.key_length', 128),
    metaU32('qwen3.attention.value_length', 128),
  ], 100 * MIB)
  const gpu = { name: 'NVIDIA RTX', totalMiB: 8192, freeMiB: 7900, backend: 'cuda' }
  const model = { id: 'cal', gguf, mmproj: null, vision: false, contextWindow: 32768, kvType: 'q8_0', parallel: 1, flashAttention: 'on', ngl: 99, fit: false }
  const calibration = {
    [calibrationKey(model)]: { contextWindow: 32768, weightsMiB: 1234, kvMiB: 800.4, computeMiB: 333.2 },
  }
  const calibrated = estimateModelVram(model, gpu, { calibration })
  assert.equal(calibrated.calibrated, true)
  assert.equal(calibrated.toleranceMiB, 0, '有实测校准后容差归零，严格按实测判定')
  assert.equal(calibrated.confidence, 'calibrated')
  assert.equal(calibrated.weightsMiB, 1234)
  assert.equal(calibrated.kvMiB, 801)
  assert.equal(calibrated.computeMiB, 333)
  assert.equal(calibrated.runtimeMiB, 224 + 333)
  assert.equal(calibrated.kvBytesPerToken, Math.round(((800.4 * MIB) / 32768) * 100) / 100)
  assert.equal(calibrated.estimatedMiB, 1234 + 801 + (224 + 333) + calibrated.safetyMiB)
  // 参数变化（-np 2 → 签名不同）后不命中校准
  const changed = estimateModelVram({ ...model, parallel: 2 }, gpu, { calibration })
  assert.equal(changed.calibrated, false)
  assert.equal(changed.toleranceMiB, 205)
  assert.equal(changed.weightsMiB, 100)
  // contextWindow 不同的校准条目也不复用 KV
  const otherCtx = estimateModelVram({ ...model, contextWindow: 16384 }, gpu, { calibration })
  assert.equal(otherCtx.calibrated, false)
})

test('estimateModelVram：进程实测总显存校准（部分 offload）对齐同签名预计值', (t) => {
  const dir = tempDir(t)
  const gguf = path.join(dir, 'r1.gguf')
  writeGguf(gguf, [
    metaString('general.architecture', 'qwen3'),
    metaU32('qwen3.block_count', 36),
    metaU32('qwen3.attention.head_count_kv', 8),
    metaU32('qwen3.attention.key_length', 128),
    metaU32('qwen3.attention.value_length', 128),
  ], 4900 * MIB)
  const gpu = { name: 'NVIDIA RTX 5060 Laptop', totalMiB: 8151, freeMiB: 7899, backend: 'cuda' }
  const model = { id: 'r1-8b', gguf, mmproj: null, vision: false, contextWindow: 20480, kvType: 'q8_0', parallel: 1, flashAttention: 'on', ngl: 99, fit: false }
  const staticBudget = estimateModelVram(model, gpu)
  assert.equal(staticBudget.kvMiB, 1440)
  assert.equal(staticBudget.calibrated, false)
  const measured = 2210
  const calibration = {
    [calibrationKey(model)]: { contextWindow: 20480, totalMiB: measured, fitFailed: true, source: 'gpu-process' },
  }
  const calibrated = estimateModelVram(model, gpu, { calibration })
  assert.equal(calibrated.calibrated, true)
  assert.equal(calibrated.calibrationSource, 'gpu-process')
  assert.equal(calibrated.measuredTotalMiB, measured)
  assert.equal(calibrated.toleranceMiB, 0, '校准后容差归零')
  assert.equal(calibrated.weightsMiB + calibrated.runtimeMiB + calibrated.kvMiB, measured, '同签名同上下文进程占用对齐实测')
  assert.equal(calibrated.estimatedMiB, measured + calibrated.safetyMiB, '启动预计仍叠加安全余量')
  assert.equal(calibrated.kvMiB, 1440, 'KV 仍按 GGUF 元数据计算')
  assert.ok(calibrated.weightsMiB < staticBudget.weightsMiB, '部分 offload 时权重按实测下调')
  // 签名变化（上下文不同）不复用进程实测
  const otherCtx = estimateModelVram({ ...model, contextWindow: 24576 }, gpu, { calibration })
  assert.equal(otherCtx.calibrated, false)
})

test('readGgufMetadata：非 GGUF 文件明确报错', (t) => {
  const dir = tempDir(t)
  const file = path.join(dir, 'bad.gguf')
  fs.writeFileSync(file, Buffer.from('not a gguf'))
  assert.throws(() => readGgufMetadata(file), /not a GGUF/)
})

test('budgetBasis：只取实时空闲，绝不把运行中模型估算占用再加回', () => {
  const gpu = { totalMiB: 8188, freeMiB: 5690 }
  const running = { id: 'r1', gguf: 'C:/fake/r1.gguf', contextWindow: 20480, kvType: 'q8_0' }
  const basis = budgetBasis(gpu, running)
  assert.equal(basis.liveFreeMiB, 5690)
  assert.equal(basis.basisFreeMiB, 5690, '运行中模型已在实时空闲里扣过，不得二次加回')
  assert.equal(basis.runningFootprintMiB, 0)
  assert.equal(basis.gpu, gpu, '直接返回原 gpu，不改写空闲值')
  assert.equal(gpu.freeMiB, 5690)
  assert.deepEqual(budgetBasis(null, running), { gpu: null, basisFreeMiB: null, liveFreeMiB: null, runningFootprintMiB: 0 })
})

test('mergeStaleGpu：探测成功用新值，瞬时失败沿用上次并标 stale，无历史才返回 null', () => {
  const lastGood = { name: 'RTX 5060 Laptop', totalMiB: 8151, freeMiB: 7899 }
  const fresh = { name: 'RTX 5060 Laptop', totalMiB: 8151, freeMiB: 6010 }
  assert.deepEqual(mergeStaleGpu(lastGood, fresh), { ...fresh, stale: false }, '探测成功直接采用新值')
  assert.deepEqual(mergeStaleGpu(lastGood, null), { ...lastGood, stale: true }, '失败沿用上次成功值，避免投毒成 null')
  assert.equal(mergeStaleGpu(null, null), null, '无任何历史才回落 null（真无卡机器）')
  assert.equal(mergeStaleGpu(lastGood, fresh).stale, false, '成功帧不应带 stale 标记')
})

test('estimateModelVram：空闲显存为 null/空串时视为未知，不 coercion 成 0 MiB 误报超限', (t) => {
  const dir = tempDir(t)
  const gguf = path.join(dir, 'qwen35.gguf')
  writeGguf(gguf, [
    metaString('general.architecture', 'qwen35'),
    metaU32('qwen35.block_count', 32),
    metaU32('qwen35.attention.head_count', 16),
    metaU32('qwen35.attention.head_count_kv', 4),
    metaU32('qwen35.attention.key_length', 256),
    metaU32('qwen35.attention.value_length', 256),
    metaU32('qwen35.embedding_length', 2560),
    metaU32('qwen35.context_length', 262144),
    metaU32('qwen35.full_attention_interval', 4),
  ], 64)
  const model = {
    id: 'qwen35', gguf, mmproj: null, contextWindow: 8192, maxTokens: 2048,
    kvType: 'q8_0', parallel: 1, flashAttention: 'on', fit: false, ngl: 99, extraArgs: [],
  }
  for (const gpu of [{ freeMiB: null, totalMiB: null }, { freeMiB: '', totalMiB: 8188 }]) {
    const est = estimateModelVram(model, gpu, {})
    assert.equal(est.freeMiB, null)
    assert.equal(est.fits, null, '空闲未知不能判为超限')
    assert.equal(est.strictFits, null)
    assert.equal(est.headroomMiB, null)
    assert.equal(est.note, undefined)
  }
  const zero = estimateModelVram(model, { freeMiB: 0, totalMiB: 8188 }, {})
  assert.equal(zero.freeMiB, 0, '真正为 0 的空闲仍按 0 正常判定')
  assert.equal(zero.fits, false)
})

test('estimateModelVram：语义化参数计入显存/主机内存（草稿模型、MoE 卸载、MoE 缓存、cache-ram/checkpoints）', (t) => {
  const dir = tempDir(t)
  const gguf = path.join(dir, 'moe.gguf')
  const draft = path.join(dir, 'draft.gguf')
  writeGguf(gguf, [
    metaString('general.architecture', 'qwen3moe'),
    metaU32('qwen3moe.block_count', 32),
    metaU32('qwen3moe.attention.head_count_kv', 4),
    metaU32('qwen3moe.attention.key_length', 128),
    metaU32('qwen3moe.attention.value_length', 128),
    metaU32('qwen3moe.expert_count', 8),
  ], 4000 * MIB)
  fs.writeFileSync(draft, Buffer.alloc(100 * MIB))
  const gpu = { totalMiB: 24576, freeMiB: 10000 }
  const base = { id: 'moe', gguf, mmproj: null, vision: false, contextWindow: 32768, kvType: 'q8_0', parallel: 1, flashAttention: 'on' }

  const withCpuMoe = estimateModelVram({ ...base, cpuMoe: true }, gpu)
  assert.equal(withCpuMoe.moeOffloadMiB, 3000, 'cpuMoe 保守按主权重 75% 省显存')
  assert.equal(withCpuMoe.weightsMiB, 1000)
  assert.match(withCpuMoe.semanticNote, /MoE 卸载 -3000 MiB/)

  const withPartial = estimateModelVram({ ...base, nCpuMoe: 8 }, gpu)
  assert.equal(withPartial.moeOffloadMiB, 750, 'nCpuMoe 按 block_count 比例卸载')
  assert.equal(withPartial.weightsMiB, 3250)

  const withSpec = estimateModelVram({
    ...base,
    specType: 'draft-dflash',
    specDraftModel: draft,
    moeCacheMiB: 1024,
    moeCacheCpuShare: 0.25,
    cacheRamMiB: 4096,
    ctxCheckpoints: 2,
  }, gpu)
  assert.equal(withSpec.specDraftMiB, 228, '草稿模型权重 100 + 128 MiB 保守缓冲')
  assert.equal(withSpec.weightsMiB, 4228)
  assert.equal(withSpec.moeCacheMiB, 768, 'MoE GPU 缓存按 (1 - cpuShare) 计')
  assert.equal(withSpec.runtimeMiB, 224 + 560 + 768)
  const kv = withSpec.kvMiB
  assert.equal(withSpec.hostMemoryMiB, 4096 + kv * 2, 'cache-ram + 每检查点一份 KV 快照')
  assert.match(withSpec.semanticNote, /草稿模型 \+228 MiB/)
  assert.match(withSpec.semanticNote, /主机内存/)
  assert.equal(withSpec.estimatedMiB, 4228 + kv + (224 + 560 + 768) + withSpec.safetyMiB)
})
