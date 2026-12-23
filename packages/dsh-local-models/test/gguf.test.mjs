import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { budgetBasis, estimateModelVram, idleFreeMiB, readGgufMetadata } from '../lib/gguf.js'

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

test('estimateModelVram：Qwen3.5 只计算全注意力层 KV，视觉模型含 512 MiB 缓冲', (t) => {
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
  const model = { gguf, mmproj, contextWindow: 32768, kvType: 'q8_0' }
  const budget = estimateModelVram(model, gpu)
  assert.equal(budget.weightsMiB, 110)
  assert.equal(budget.kvMiB, 512)
  assert.equal(budget.safetyMiB, 640)
  assert.equal(budget.estimatedMiB, 1262)
  assert.equal(budget.fits, true)
  assert.equal(budget.headroomMiB, 5781)
  assert.equal(budget.confidence, 'high')
  assert.match(budget.architectureNote, /8 层占用 KV/)

  const f16 = estimateModelVram({ ...model, kvType: 'f16' }, gpu)
  assert.equal(f16.kvMiB, 1024)
  assert.equal(f16.estimatedMiB, 1774)
})

test('estimateModelVram：非混合注意力模型使用全部层，并在超预算时建议更小上下文', (t) => {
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
  const budget = estimateModelVram({ gguf, mmproj: null, contextWindow: 24576, kvType: 'q8_0' }, gpu)
  assert.equal(budget.weightsMiB, 100)
  assert.equal(budget.kvMiB, 1728)
  assert.equal(budget.safetyMiB, 128)
  assert.equal(budget.estimatedMiB, 1956)
  assert.equal(budget.fits, false)
  assert.equal(budget.headroomMiB, -456)
  assert.ok(budget.suggestedContextWindow < 24576)
  assert.ok(budget.suggestedContextWindow >= 2048)
  assert.match(budget.note, /超出空闲显存/)
})

test('readGgufMetadata：非 GGUF 文件明确报错', (t) => {
  const dir = tempDir(t)
  const file = path.join(dir, 'bad.gguf')
  fs.writeFileSync(file, Buffer.from('not a gguf'))
  assert.throws(() => readGgufMetadata(file), /not a GGUF/)
})

test('idleFreeMiB：无运行模型用实时值；加回本插件占用并封顶；非法输入返回 null', () => {
  const gpu = { totalMiB: 8188, freeMiB: 1000 }
  assert.equal(idleFreeMiB(gpu, 0), 1000)
  assert.equal(idleFreeMiB(gpu, 3200), 4200)
  assert.equal(idleFreeMiB(gpu, 99999), 8188)
  assert.equal(idleFreeMiB({ totalMiB: 8188, freeMiB: -50 }, 0), 0)
  assert.equal(idleFreeMiB(null, 100), null)
  assert.equal(idleFreeMiB({ totalMiB: 0, freeMiB: 0 }, 100), null)
})

test('budgetBasis：运行中模型的估算占用加回空闲基线，不压低其它模型的建议', (t) => {
  const dir = tempDir(t)
  const gguf = path.join(dir, 'running.gguf')
  writeGguf(gguf, [
    metaString('general.architecture', 'qwen3'),
    metaU32('qwen3.block_count', 32),
    metaU32('qwen3.attention.head_count_kv', 4),
    metaU32('qwen3.attention.key_length', 128),
    metaU32('qwen3.attention.value_length', 128),
  ], 100 * MIB)
  const running = { gguf, mmproj: null, contextWindow: 8192, kvType: 'q8_0' }
  const gpu = { totalMiB: 8188, freeMiB: 500 }
  const footprint = estimateModelVram(running, { totalMiB: gpu.totalMiB, freeMiB: gpu.totalMiB }).estimatedMiB
  assert.ok(footprint > 100)
  const basis = budgetBasis(gpu, running)
  assert.equal(basis.runningFootprintMiB, footprint)
  assert.equal(basis.liveFreeMiB, 500)
  assert.equal(basis.basisFreeMiB, 500 + footprint)
  assert.equal(basis.gpu.freeMiB, 500 + footprint)
  // 原始 gpu 不被修改
  assert.equal(gpu.freeMiB, 500)
  // 另一个同规模模型：如果没有加回，500 MiB 必然放不下；加回后 fits 为 true
  const other = estimateModelVram(running, basis.gpu)
  assert.equal(other.freeMiB, 500 + footprint)
  assert.equal(other.fits, true)
  // 无运行模型时退化为实时值
  const plain = budgetBasis(gpu, null)
  assert.equal(plain.basisFreeMiB, 500)
  assert.equal(plain.runningFootprintMiB, 0)
  // GPU 缺失时全部为 null
  assert.deepEqual(budgetBasis(null, running), { gpu: null, basisFreeMiB: null, liveFreeMiB: null, runningFootprintMiB: 0 })
})
