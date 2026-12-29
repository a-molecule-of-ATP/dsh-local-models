// 适配器性能埋点：timings 透传、TTFT / tokens-per-sec 计量与失败路径记录。
import test from 'node:test'
import assert from 'node:assert/strict'
import { loadLib, startFakeServer, closedPort, sseChunk, sseText, collect, only, finishOf, delay } from './helpers.mjs'

const { createAdapter } = await loadLib('adapter.js')

const model = {
  id: 'm1',
  name: 'Model 1',
  gguf: 'C:/fake/m1.gguf',
  mmproj: null,
  contextWindow: 8192,
  maxTokens: 2048,
  vision: false,
  thinking: 'none',
  extraArgs: [],
}

function makeAdapter(port, options = {}) {
  const recorded = []
  const calls = []
  const adapter = createAdapter({
    listModels: () => [model],
    getModel: (id) => (id === model.id ? model : undefined),
    ensureRunning: async (arg) => {
      calls.push(['ensureRunning', arg])
      if (options.ensureError) throw options.ensureError
      return { port, contextWindow: model.contextWindow }
    },
    recordRequest: (modelId, metrics) => { recorded.push({ modelId, metrics }) },
  })
  return { adapter, recorded, calls }
}

const request = () => ({
  provider: 'local-native',
  model: model.id,
  messages: [{ id: 'msg-u', role: 'user', content: 'hi' }],
})

test('stream：解析 llama-server timings 并写入 usage 与请求性能记录', async (t) => {
  const server = await startFakeServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.write(sseText([
      sseChunk({ role: 'assistant', content: '你好' }),
      { ...sseChunk({}, 'stop'), usage: { prompt_tokens: 12, completion_tokens: 7, total_tokens: 19 }, timings: { predicted_per_second: 42.54, prompt_per_second: 1024.2, predicted_n: 7, prompt_n: 12 } },
      '[DONE]',
    ]))
    res.end()
  })
  t.after(() => server.close())

  const { adapter, recorded } = makeAdapter(server.port)
  const chunks = await collect(adapter.stream(request()))
  const usage = only(chunks, 'usage')[0]
  assert.deepEqual(usage.usage, { inputTokens: 12, outputTokens: 7, totalTokens: 19 })
  assert.deepEqual(usage.timings, { predictedPerSecond: 42.54, promptPerSecond: 1024.2, predictedTokens: 7, promptTokens: 12 })
  assert.equal(finishOf(chunks).reason.kind, 'stop')

  assert.equal(recorded.length, 1)
  assert.equal(recorded[0].modelId, 'm1')
  const m = recorded[0].metrics
  assert.equal(typeof m.at, 'string')
  assert.equal(Number.isNaN(Date.parse(m.at)), false)
  assert.equal(m.tokensPerSec, 42.54)
  assert.equal(m.inputTokens, 12)
  assert.equal(m.outputTokens, 7)
  assert.equal(m.totalTokens, 19)
  assert.equal(m.finishKind, 'stop')
  assert.equal(m.error, null)
  assert.equal(typeof m.ttftMs, 'number')
  assert.ok(m.ttftMs >= 0)
  assert.ok(m.durationMs >= m.ttftMs)
})

test('stream：消息中无 timings 时按输出 token / 首字后耗时估算 tokens/s', async (t) => {
  const server = await startFakeServer(async (req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.write(sseText([sseChunk({ role: 'assistant', content: 'a' })]))
    await delay(40)
    res.write(sseText([
      sseChunk({ content: 'b' }, 'stop', { usage: { prompt_tokens: 3, completion_tokens: 5, total_tokens: 8 } }),
      '[DONE]',
    ]))
    res.end()
  })
  t.after(() => server.close())

  const { adapter, recorded } = makeAdapter(server.port)
  const chunks = await collect(adapter.stream(request()))
  const usage = only(chunks, 'usage')[0]
  assert.equal('timings' in usage, false, '无 timings 时不应凭空添加字段')
  assert.equal(recorded.length, 1)
  const m = recorded[0].metrics
  assert.equal(m.inputTokens, 3)
  assert.equal(m.outputTokens, 5)
  assert.equal(typeof m.ttftMs, 'number')
  assert.ok(m.ttftMs >= 0)
  assert.ok(m.tokensPerSec > 0 && m.tokensPerSec < 1000, `估算速度应合理，实际 ${m.tokensPerSec}`)
  assert.equal(m.finishKind, 'stop')
})

test('stream：HTTP 500、连接失败与 ensureRunning 失败分别记录失败指标 / 不记录请求', async (t) => {
  const server = await startFakeServer((req, res) => {
    res.writeHead(500, { 'content-type': 'text/plain' })
    res.end('boom internal')
  })
  t.after(() => server.close())

  const http = makeAdapter(server.port)
  const httpChunks = await collect(http.adapter.stream(request()))
  assert.equal(finishOf(httpChunks).reason.kind, 'error')
  assert.equal(http.recorded.length, 1)
  assert.equal(http.recorded[0].metrics.finishKind, 'error')
  assert.equal(http.recorded[0].metrics.ttftMs, null)
  assert.equal(http.recorded[0].metrics.outputTokens, 0)
  assert.match(http.recorded[0].metrics.error, /500/)

  const port = await closedPort()
  const net = makeAdapter(port)
  const netChunks = await collect(net.adapter.stream(request()))
  assert.equal(finishOf(netChunks).reason.kind, 'error')
  assert.equal(net.recorded.length, 1)
  assert.equal(net.recorded[0].metrics.finishKind, 'error')
  assert.equal(net.recorded[0].metrics.ttftMs, null)
  assert.match(net.recorded[0].metrics.error, /无法连接/)

  const startup = makeAdapter(port, { ensureError: new Error('模型未启动') })
  const startupChunks = await collect(startup.adapter.stream(request()))
  assert.equal(finishOf(startupChunks).reason.kind, 'error')
  assert.equal(startup.recorded.length, 0, '未能发出请求时不记录请求级指标')
})

test('stream：finish_reason=length 被归一为 finishKind=max-tokens；recordRequest 抛错不影响流', async (t) => {
  const server = await startFakeServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.write(sseText([
      sseChunk({ role: 'assistant', content: 'x' }),
      sseChunk({}, 'length', { usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 } }),
      '[DONE]',
    ]))
    res.end()
  })
  t.after(() => server.close())

  const recorded = []
  const adapter = createAdapter({
    listModels: () => [model],
    getModel: () => model,
    ensureRunning: async () => ({ port: server.port, contextWindow: 8192 }),
    recordRequest: (id, metrics) => {
      recorded.push(metrics)
      throw new Error('boom recorder')
    },
  })
  const chunks = await collect(adapter.stream(request()))
  assert.equal(finishOf(chunks).reason.kind, 'max-tokens')
  assert.equal(recorded.length, 1)
  assert.equal(recorded[0].finishKind, 'max-tokens')
})