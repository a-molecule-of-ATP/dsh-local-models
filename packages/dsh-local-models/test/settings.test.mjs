import test from 'node:test'
import assert from 'node:assert/strict'
import { validateModel } from '../lib/store.js'
import { buildLaunchArgs } from '../lib/supervisor.js'

function model(overrides = {}) {
  return {
    id: 'qwen3.5-4b',
    name: 'Qwen3.5 4B',
    gguf: 'C:/models/qwen3.5-4b.gguf',
    mmproj: 'C:/models/qwen3.5-4b-mmproj.gguf',
    contextWindow: 32768,
    maxTokens: 4096,
    vision: true,
    thinking: 'toggle',
    ...overrides,
  }
}

test('validateModel：新设置字段默认值', () => {
  const value = validateModel(model())
  assert.equal(value.ngl, 99)
  assert.equal(value.fit, false)
  assert.equal(value.flashAttention, 'on')
  assert.equal(value.kvType, 'q8_0')
  assert.equal(value.parallel, 1)
  assert.equal(value.imageMinTokens, null)
  assert.equal(value.imageMaxTokens, null)
})

test('validateModel：拒绝非法高级参数', () => {
  assert.throws(() => validateModel(model({ ngl: -1 })), /ngl/)
  assert.throws(() => validateModel(model({ ngl: 1000 })), /ngl/)
  assert.throws(() => validateModel(model({ flashAttention: 'yes' })), /flashAttention/)
  assert.throws(() => validateModel(model({ kvType: 'int8' })), /kvType/)
  assert.throws(() => validateModel(model({ parallel: 0 })), /parallel/)
  assert.throws(() => validateModel(model({ parallel: 9 })), /parallel/)
  assert.throws(() => validateModel(model({ imageMinTokens: 2048, imageMaxTokens: 1024 })), /imageMinTokens/)
  assert.throws(() => validateModel(model({ mmproj: null })), /mmproj/)
  assert.throws(() => validateModel(model({ extraArgs: ['temp', '0.5'] })), /--/)
})

test('validateModel：接受合法高级参数并归一化', () => {
  const value = validateModel(model({
    ngl: 40,
    fit: true,
    flashAttention: 'off',
    kvType: 'f16',
    parallel: 2,
    imageMinTokens: 1024,
    imageMaxTokens: 4096,
    extraArgs: ['--temp', '0.2'],
  }))
  assert.equal(value.ngl, 40)
  assert.equal(value.fit, true)
  assert.equal(value.flashAttention, 'off')
  assert.equal(value.kvType, 'f16')
  assert.equal(value.parallel, 2)
  assert.equal(value.imageMinTokens, 1024)
  assert.equal(value.imageMaxTokens, 4096)
  assert.deepEqual(value.extraArgs, ['--temp', '0.2'])
})

test('buildLaunchArgs：默认参数', () => {
  const args = buildLaunchArgs(validateModel(model()), 18080)
  assert.ok(args.includes('-ngl'))
  assert.equal(args[args.indexOf('-ngl') + 1], '99')
  assert.equal(args[args.indexOf('-fa') + 1], 'on')
  assert.equal(args[args.indexOf('-ctk') + 1], 'q8_0')
  assert.equal(args[args.indexOf('-ctv') + 1], 'q8_0')
  assert.equal(args[args.indexOf('-np') + 1], '1')
  assert.equal(args[args.indexOf('--port') + 1], '18080')
})

test('buildLaunchArgs：自定义 GPU/KV/并行/图片参数', () => {
  const args = buildLaunchArgs(validateModel(model({
    ngl: 40,
    flashAttention: 'off',
    kvType: 'f16',
    parallel: 2,
    imageMinTokens: 1024,
    imageMaxTokens: 4096,
    extraArgs: ['--temp', '0.2'],
  })), 18081)
  assert.equal(args[args.indexOf('-ngl') + 1], '40')
  assert.equal(args[args.indexOf('-fa') + 1], 'off')
  assert.equal(args[args.indexOf('-ctk') + 1], 'f16')
  assert.equal(args[args.indexOf('-ctv') + 1], 'f16')
  assert.equal(args[args.indexOf('-np') + 1], '2')
  assert.equal(args[args.indexOf('--image-min-tokens') + 1], '1024')
  assert.equal(args[args.indexOf('--image-max-tokens') + 1], '4096')
  assert.ok(args.includes('--temp'))
  assert.ok(args.includes('0.2'))
})

test('buildLaunchArgs：--fit 开启时省略 -ngl；auto FA 时不传 -fa', () => {
  const args = buildLaunchArgs(validateModel(model({ fit: true, flashAttention: 'auto' })), 18082)
  assert.ok(args.includes('--fit'))
  assert.equal(args[args.indexOf('--fit') + 1], 'on')
  assert.ok(!args.includes('-ngl'))
  assert.ok(!args.includes('-fa'))
})

test('buildLaunchArgs：一等语义化高级参数转成 llama-server 参数（MoE / MTP-DFlash / cache-ram / checkpoints）', () => {
  const moe = buildLaunchArgs(validateModel(model({ nCpuMoe: 4, moeCacheMiB: 2048, moeCacheCpuShare: 0.25 })), 18083)
  assert.equal(moe[moe.indexOf('--n-cpu-moe') + 1], '4')
  assert.equal(moe[moe.indexOf('--moe-cache-mib') + 1], '2048')
  assert.equal(moe[moe.indexOf('--moe-cache-cpu-share') + 1], '0.25')
  assert.ok(!moe.includes('--cpu-moe'))

  const allCpu = buildLaunchArgs(validateModel(model({ cpuMoe: true })), 18084)
  assert.ok(allCpu.includes('--cpu-moe'))
  assert.ok(!allCpu.includes('--n-cpu-moe'))

  const dflash = buildLaunchArgs(validateModel(model({
    specType: 'draft-dflash',
    specDraftModel: 'C:/models/dflash.gguf',
    specDraftMax: 7,
    specDraftMin: 1,
    specDraftNgl: 0,
    specDraftUbatch: 256,
    specDraftCpuMoe: true,
    cacheRamMiB: 4096,
    ctxCheckpoints: 16,
  })), 18085)
  assert.equal(dflash[dflash.indexOf('--spec-type') + 1], 'draft-dflash')
  assert.deepEqual(dflash.slice(dflash.indexOf('-md'), dflash.indexOf('-md') + 2), ['-md', 'C:/models/dflash.gguf'])
  assert.equal(dflash[dflash.indexOf('--spec-draft-n-max') + 1], '7')
  assert.equal(dflash[dflash.indexOf('--spec-draft-n-min') + 1], '1')
  assert.equal(dflash[dflash.indexOf('--spec-draft-ngl') + 1], '0')
  assert.equal(dflash[dflash.indexOf('--spec-draft-n-ubatch') + 1], '256')
  assert.ok(dflash.includes('--spec-draft-cpu-moe'))
  assert.equal(dflash[dflash.indexOf('--cache-ram') + 1], '4096')
  assert.equal(dflash[dflash.indexOf('--ctx-checkpoints') + 1], '16')

  // MTP 可以不带外部草稿模型；显式 0/-1 关闭/不限也要传
  const mtp = buildLaunchArgs(validateModel(model({ specType: 'draft-mtp', specDraftMax: 2, cacheRamMiB: 0, ctxCheckpoints: 0 })), 18086)
  assert.equal(mtp[mtp.indexOf('--spec-type') + 1], 'draft-mtp')
  assert.ok(!mtp.includes('-md'))
  assert.equal(mtp[mtp.indexOf('--cache-ram') + 1], '0')
  assert.equal(mtp[mtp.indexOf('--ctx-checkpoints') + 1], '0')
})
