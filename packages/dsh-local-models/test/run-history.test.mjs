// 运行性能历史：持久化、聚合、峰值、截断、损坏容错与清空。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { loadLib, makeTempDir, removeDir } from './helpers.mjs'

const { createRunHistory, runParamsOf, RUN_HISTORY_LIMIT } = await loadLib('run-history.js')

function setup(t, options = {}) {
  const dir = makeTempDir('dsh-lm-history-')
  t.after(() => removeDir(dir))
  let clock = Date.parse('2026-12-29T10:00:00.000Z')
  const filePath = options.filePath === null ? null : path.join(dir, 'run-history.json')
  const history = createRunHistory({ filePath, now: () => clock, ...(options.limit ? { limit: options.limit } : {}) })
  return {
    dir,
    filePath,
    history,
    advance(ms) { clock += ms },
    now: () => clock,
  }
}

test('createRunHistory：startRun → addRequest 聚合 → noteVram 峰值 → finishRun，并落盘可重载', (t) => {
  const env = setup(t)
  const id = env.history.startRun({
    modelId: 'qwen',
    modelName: 'Qwen 4B',
    origin: 'manual',
    startedAt: '2026-12-29T10:00:00.000Z',
    params: runParamsOf({ contextWindow: 32768, maxTokens: 4096, kvType: 'q8_0', parallel: 1, flashAttention: 'on', fit: true, ngl: 99, vision: false, extraArgs: ['--no-mmap'] }),
    peakVramMiB: 5100,
  })
  assert.ok(id)
  env.advance(2000)
  assert.equal(env.history.addRequest(id, {
    at: '2026-12-29T10:00:02.000Z', durationMs: 800, ttftMs: 120, tokensPerSec: 50.24,
    inputTokens: 100, outputTokens: 20, totalTokens: 120, finishKind: 'stop',
  }), true)
  env.advance(1000)
  assert.equal(env.history.addRequest(id, {
    at: '2026-12-29T10:00:03.000Z', durationMs: 1000, ttftMs: 180, tokensPerSec: 40.06,
    inputTokens: 200, outputTokens: 30, totalTokens: 230, finishKind: 'length',
  }), true)
  // 峰值取最大，不覆盖降低
  assert.equal(env.history.noteVram(id, 6200.44), true)
  assert.equal(env.history.noteVram(id, 5900), true)
  let running = env.history.list({ limit: 5 })[0]
  assert.equal(running.status, 'running')
  assert.equal(running.requestCount, 2)
  assert.equal(running.inputTokens, 300)
  assert.equal(running.outputTokens, 50)
  assert.equal(running.totalTokens, 350)
  assert.equal(running.ttftMs, 180, 'ttftMs 记录最近一次')
  assert.equal(running.avgTtftMs, 150, '平均 TTFT = (120+180)/2')
  assert.equal(running.tokensPerSec, 40.1, 'tokensPerSec 记录最近一次（一位小数）')
  assert.equal(running.avgTokensPerSec, 45.2, '平均速度 = (50.2+40.1)/2=45.15→45.2')
  assert.equal(running.peakVramMiB, 6200.4)
  assert.equal(running.requests.length, 2)

  env.advance(5000)
  assert.equal(env.history.finishRun(id, { status: 'stopped', stopReason: 'user' }), true)
  const stopped = env.history.list({ limit: 5 })[0]
  assert.equal(stopped.status, 'stopped')
  assert.equal(stopped.stopReason, 'user')
  assert.equal(stopped.endedAt, '2026-12-29T10:00:08.000Z')
  assert.equal(stopped.durationMs, 8000)
  assert.equal(stopped.params.contextWindow, 32768)
  assert.equal(stopped.params.fit, true)
  assert.deepEqual(stopped.params.extraArgs, ['--no-mmap'])

  // 重新从磁盘加载仍一致
  const reloaded = createRunHistory({ filePath: env.filePath })
  const again = reloaded.list({ limit: 5 })[0]
  assert.equal(again.id, id)
  assert.equal(again.status, 'stopped')
  assert.equal(again.peakVramMiB, 6200.4)
  assert.equal(again.avgTokensPerSec, 45.2)
})

test('createRunHistory：list 最新在前、按 modelId 过滤与 limit；同模型新 start 会收尾旧 running', (t) => {
  const env = setup(t)
  const a1 = env.history.startRun({ modelId: 'a', modelName: 'A', params: {} })
  env.advance(1000)
  const b1 = env.history.startRun({ modelId: 'b', modelName: 'B', params: {} })
  env.advance(1000)
  const a2 = env.history.startRun({ modelId: 'a', modelName: 'A', params: {} })
  assert.notEqual(a1, a2)
  const all = env.history.list({ limit: 10 })
  assert.deepEqual(all.map((item) => item.id), [a2, b1, a1])
  const oldA = all[2]
  assert.equal(oldA.status, 'stopped', '旧 running 应收尾')
  assert.equal(oldA.stopReason, 'unknown')
  const onlyA = env.history.list({ modelId: 'a', limit: 10 })
  assert.deepEqual(onlyA.map((item) => item.id), [a2, a1])
  assert.equal(env.history.list({ limit: 1 }).length, 1)
  assert.equal(env.history.list({ limit: 1 })[0].id, a2)
  assert.equal(env.history.activeForModel('a').id, a2)
  assert.equal(env.history.activeForModel('b').id, b1)
})

test('createRunHistory：recordStartFailure 记录 failed/start-failed 与错误信息；finishForModel 批量收尾', (t) => {
  const env = setup(t)
  const failedId = env.history.recordStartFailure({
    modelId: 'bad', modelName: 'Bad', origin: 'manual', params: { contextWindow: 8192 }, error: '显存不足：需要 9000 MiB',
  })
  assert.ok(failedId)
  let record = env.history.list({ limit: 1 })[0]
  assert.equal(record.status, 'failed')
  assert.equal(record.stopReason, 'start-failed')
  assert.equal(record.error, '显存不足：需要 9000 MiB')
  assert.equal(record.requestCount, 0)

  const runId = env.history.startRun({ modelId: 'good', params: {} })
  assert.equal(env.history.finishForModel('good', { status: 'stopped', stopReason: 'delete' }), true)
  record = env.history.list({ modelId: 'good', limit: 1 })[0]
  assert.equal(record.id, runId)
  assert.equal(record.stopReason, 'delete')
  assert.equal(env.history.finishForModel('good', { status: 'stopped' }), false, '无 running 时返回 false')
})

test('createRunHistory：requests 每个运行最多保留 30 条，但累计 tokens 与请求数不被截断', (t) => {
  const env = setup(t)
  const id = env.history.startRun({ modelId: 'a', params: {} })
  for (let i = 0; i < 35; i += 1) {
    assert.equal(env.history.addRequest(id, {
      at: `2026-12-29T10:00:${String(i).padStart(2, '0')}.000Z`, durationMs: 100, ttftMs: 10 + i, tokensPerSec: 10 + i,
      inputTokens: 1, outputTokens: 2, finishKind: 'stop',
    }), true)
  }
  const record = env.history.list({ modelId: 'a', limit: 1 })[0]
  assert.equal(record.requestCount, 35)
  assert.equal(record.inputTokens, 35)
  assert.equal(record.outputTokens, 70)
  assert.equal(record.totalTokens, 105)
  assert.equal(record.requests.length, 30)
  assert.equal(record.requests[0].ttftMs, 15, '保留最近 30 条：第 6 条开始')
  assert.equal(record.requests[29].ttftMs, 44)
  assert.equal(record.avgTtftMs, 27, '平均 TTFT 基于全部 35 次累计（10..44 均值），不因明细截断漂移')
  assert.equal(record.avgTokensPerSec, 27, '平均速度同样基于全部 35 次累计')
  assert.equal('stats' in record, false, '对外记录不暴露内部累计字段')
})

test('createRunHistory：limit 截断最新保留、clear(modelId/all) 生效、损坏文件容错', (t) => {
  const env = setup(t, { limit: 3 })
  for (let i = 0; i < 5; i += 1) {
    env.history.startRun({ modelId: 'm' + (i % 2), params: {} })
    env.advance(100)
  }
  const all = env.history.list({ limit: 10 })
  assert.equal(all.length, 3)
  assert.equal(env.history.limit, 3)

  assert.equal(typeof env.history.clear('m0'), 'number')
  assert.ok(env.history.list({ limit: 10 }).every((item) => item.modelId !== 'm0'))
  const before = env.history.list({ limit: 10 }).length
  assert.equal(env.history.clear(), before)
  assert.equal(env.history.list({ limit: 10 }).length, 0)

  // 损坏 JSON 容错为 []
  fs.writeFileSync(env.filePath, '{broken json', 'utf8')
  assert.deepEqual(env.history.list({ limit: 10 }), [])
  assert.equal(env.history.startRun({ modelId: 'after-corrupt', params: {} }) !== null, true)
  assert.equal(env.history.list({ limit: 10 })[0].modelId, 'after-corrupt')

  // 非数组/对象包裹结构容错
  fs.writeFileSync(env.filePath, JSON.stringify({ runs: 'bad' }), 'utf8')
  assert.deepEqual(env.history.list({ limit: 10 }), [])
})

test('createRunHistory：无文件路径时纯内存工作；非法参数安全返回', (t) => {
  const env = setup(t, { filePath: null })
  const id = env.history.startRun({ modelId: 'mem', params: {} })
  assert.ok(id)
  assert.equal(env.history.addRequest(id, { ttftMs: 50, tokensPerSec: null, inputTokens: 1, outputTokens: 0, finishKind: 'stop' }), true)
  assert.equal(env.history.addRequest('missing', { ttftMs: 1 }), false)
  assert.equal(env.history.finishRun('missing', { status: 'stopped' }), false)
  assert.equal(env.history.noteVram(id, null), false)
  assert.equal(env.history.noteVram(id, 'abc'), false)
  assert.equal(env.history.startRun({}), null)
  const rec = env.history.list({ limit: 1 })[0]
  assert.equal(rec.avgTtftMs, 50)
  assert.equal(rec.tokensPerSec, null)
  assert.equal(RUN_HISTORY_LIMIT, 1000)
})

test('runParamsOf：抽取启动参数快照并补默认值；无效输入返回默认快照', () => {
  const snapshot = runParamsOf({
    contextWindow: 16384.9, maxTokens: 4096, kvType: 'f16', parallel: 2, flashAttention: 'off', fit: true, ngl: 48, vision: true, extraArgs: ['--a', 1],
  })
  assert.deepEqual(snapshot, {
    contextWindow: 16384,
    maxTokens: 4096,
    kvType: 'f16',
    parallel: 2,
    flashAttention: 'off',
    fit: true,
    ngl: 48,
    vision: true,
    extraArgs: ['--a', '1'],
    cpuMoe: false,
    nCpuMoe: null,
    moeCacheMiB: null,
    moeCacheCpuShare: null,
    specType: '',
    specDraftModel: '',
    specDraftMax: null,
    specDraftMin: null,
    specDraftNgl: null,
    specDraftUbatch: null,
    specDraftCpuMoe: false,
    cacheRamMiB: null,
    ctxCheckpoints: null,
  })
  const fallback = runParamsOf(null)
  assert.equal(fallback.kvType, 'q8_0')
  assert.equal(fallback.parallel, 1)
  assert.equal(fallback.ngl, 99)
  assert.deepEqual(fallback.extraArgs, [])

  const advanced = runParamsOf({
    contextWindow: 32768,
    cpuMoe: true,
    moeCacheMiB: 2048,
    moeCacheCpuShare: 0.25,
    specType: 'draft-dflash',
    specDraftModel: 'C:/m/dflash.gguf',
    specDraftMax: 3.9,
    specDraftCpuMoe: true,
    cacheRamMiB: -1,
    ctxCheckpoints: 8,
  })
  assert.equal(advanced.cpuMoe, true)
  assert.equal(advanced.moeCacheMiB, 2048)
  assert.equal(advanced.moeCacheCpuShare, 0.25)
  assert.equal(advanced.specType, 'draft-dflash')
  assert.equal(advanced.specDraftModel, 'C:/m/dflash.gguf')
  assert.equal(advanced.specDraftMax, 3)
  assert.equal(advanced.specDraftCpuMoe, true)
  assert.equal(advanced.cacheRamMiB, -1)
  assert.equal(advanced.ctxCheckpoints, 8)
})