// Integration tests for lib/adapter.js#createAdapter against a fake llama-server
// bound to 127.0.0.1:0 (node:http). No real engine, no model files, no DSH ports.
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  loadLib,
  startFakeServer,
  closedPort,
  sseChunk,
  sseText,
  collect,
  only,
  one,
  finishOf,
  typesOf,
  assertChunkInvariants,
  delay,
} from './helpers.mjs'

const { createAdapter } = await loadLib('adapter.js')

const visionModel = {
  id: 'qwen3.5-4b',
  name: 'Qwen3.5 4B 视觉',
  gguf: 'C:/fake/qwen3.5-4b.gguf',
  mmproj: 'C:/fake/qwen3.5-4b-mmproj.gguf',
  contextWindow: 32768,
  maxTokens: 4096,
  vision: true,
  thinking: 'toggle',
  extraArgs: [],
}

const textModel = {
  id: 'text-7b',
  name: 'Text 7B',
  gguf: 'C:/fake/text-7b.gguf',
  mmproj: null,
  contextWindow: 8192,
  maxTokens: 2048,
  vision: false,
  thinking: 'always',
  extraArgs: [],
}

const noneThinkingModel = {
  ...textModel,
  id: 'plain-3b',
  name: 'Plain 3B',
  thinking: 'none',
}

function message(role, content, extra = {}) {
  return { id: `msg-${role}`, role, content, ...extra }
}

/** Adapter wired to a fake target; records ensureRunning/readImage calls. */
function makeAdapter(models, { port, contextWindow = 8192, ensureRunningError, attachments, touch, log } = {}) {
  const calls = { ensureRunning: [], readImage: [], touch: [] }
  const adapter = createAdapter({
    listModels: () => models,
    getModel: (id) => models.find((model) => model.id === id),
    ensureRunning: async (arg) => {
      calls.ensureRunning.push(arg)
      if (ensureRunningError) throw ensureRunningError
      return { port, contextWindow }
    },
    attachments: attachments
      ? {
          readImage: async (ref, signal) => {
            calls.readImage.push({ ref, signal })
            return attachments(ref, signal)
          },
        }
      : undefined,
    touch: touch
      ? (id) => {
          calls.touch.push(id)
        }
      : undefined,
    ...(typeof log === 'function' ? { log } : {}),
  })
  return { adapter, calls }
}

test('providerInfo / listModels / resolveModel：视觉与非视觉的 inputModalities 与 reasoning 字段', async () => {
  const models = [visionModel, textModel, noneThinkingModel]
  const { adapter } = makeAdapter(models, { port: 1 })

  assert.deepEqual(adapter.providerInfo('local-native'), { id: 'local-native', name: '本地模型（llama.cpp）' })

  const listed = await adapter.listModels('local-native')
  assert.equal(listed.length, 3)
  for (const item of listed) assert.equal(item.provider, 'local-native')
  const listedVision = listed.find((item) => item.id === visionModel.id)
  assert.equal(listedVision.name, visionModel.name)
  assert.deepEqual([...listedVision.inputModalities], ['text', 'image'])
  const listedText = listed.find((item) => item.id === textModel.id)
  assert.equal(listedText.name, textModel.name)
  assert.deepEqual([...listedText.inputModalities], ['text'])

  // toggle → 提供 reasoning（off/low，默认 off）
  const resolvedToggle = await adapter.resolveModel('local-native', visionModel.id)
  assert.equal(resolvedToggle.provider, 'local-native')
  assert.equal(resolvedToggle.id, visionModel.id)
  assert.equal(resolvedToggle.name, visionModel.name)
  assert.deepEqual([...resolvedToggle.inputModalities], ['text', 'image'])
  assert.deepEqual(resolvedToggle.context, { contextWindow: visionModel.contextWindow })
  assert.equal(resolvedToggle.defaultMaxTokens, visionModel.maxTokens)
  assert.deepEqual(resolvedToggle.reasoning, {
    efforts: [
      { id: 'off', name: '关闭思考' },
      { id: 'low', name: '轻度思考' },
    ],
    defaultEffort: 'off',
  })

  // always / none → 不提供 reasoning
  for (const model of [textModel, noneThinkingModel]) {
    const resolved = await adapter.resolveModel('local-native', model.id)
    assert.equal(resolved.provider, 'local-native')
    assert.equal(resolved.id, model.id)
    assert.equal(resolved.name, model.name)
    assert.deepEqual([...resolved.inputModalities], ['text'])
    assert.deepEqual(resolved.context, { contextWindow: model.contextWindow })
    assert.equal(resolved.defaultMaxTokens, model.maxTokens)
    assert.equal(resolved.reasoning, undefined, `${model.thinking} 不应提供 reasoning`)
  }
})

test('鸭子类型适配器显式实现 LlmAdapter 可选方法（防止 providerRetryPolicy 激活失败）', async () => {
  const { adapter } = makeAdapter([visionModel], { port: 1 })
  assert.equal(typeof adapter.providerRetryPolicy, 'function')
  assert.equal(adapter.providerRetryPolicy('local-native'), undefined)
  assert.equal(typeof adapter.imageRequestPricing, 'function')
  assert.equal(adapter.imageRequestPricing('local-native', visionModel.id), undefined)
  assert.equal(typeof adapter.imageRequestTarget, 'function')
  assert.deepEqual(
    adapter.imageRequestTarget('local-native', visionModel.id, { width: 640, height: 480, bytes: 12345 }),
    { width: 640, height: 480, maxImageBytes: 12345, imageTargetBytes: 12345 },
  )
  assert.equal(typeof adapter.prepareCall, 'function')
  const prepared = await adapter.prepareCall('local-native', visionModel.id)
  assert.equal(prepared.model.id, visionModel.id)
  assert.equal(typeof prepared.stream, 'function')
})

test('stream 联调假 llama-server：真实 SSE 响应、请求体正确、chunk 顺序完整', async (t) => {
  const server = await startFakeServer(async (req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache' })
    const events = [
      sseChunk({ role: 'assistant' }),
      sseChunk({ reasoning_content: '先思考' }),
      sseChunk({ content: '你好' }),
      sseChunk({ content: '，本地模型' }),
      sseChunk({}, 'stop'),
      { choices: [], usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 } },
      '[DONE]',
    ]
    const wire = sseText(events)
    // 故意在 SSE 行中间切开发送，模拟真实网络分片
    const cuts = [0, 17, 45, Math.floor(wire.length / 2), wire.length - 9, wire.length]
    for (let i = 1; i < cuts.length; i++) {
      if (cuts[i] > cuts[i - 1]) res.write(wire.slice(cuts[i - 1], cuts[i]))
      await delay(1)
    }
    res.end()
  })
  t.after(() => server.close())

  const models = [visionModel]
  const { adapter, calls } = makeAdapter(models, { port: server.port, contextWindow: visionModel.contextWindow })
  const options = {
    provider: 'local-native',
    model: visionModel.id,
    messages: [
      message('system', [{ type: 'text', text: '你是助手' }], { source: { kind: 'system-prompt' } }),
      message('user', [{ type: 'text', text: '打个招呼' }], { source: { kind: 'user' } }),
    ],
    tools: [{ name: 'echo', description: '回显', parameters: { type: 'object', properties: { text: { type: 'string' } } } }],
    reasoningEffort: 'low',
    maxTokens: 256,
    temperature: 0.2,
  }
  const chunks = await collect(adapter.stream(options))

  // 请求侧
  assert.equal(server.requests.length, 1)
  const req = server.requests[0]
  assert.equal(req.method, 'POST')
  assert.equal(req.url, '/v1/chat/completions')
  assert.match(String(req.headers['content-type']), /application\/json/)
  assert.ok(req.body, '请求体必须是合法 JSON')
  assert.equal(req.body.model, visionModel.id)
  assert.equal(req.body.stream, true)
  assert.deepEqual(req.body.stream_options, { include_usage: true })
  assert.equal(req.body.max_tokens, 256)
  assert.equal(req.body.temperature, 0.2)
  assert.equal(req.body.reasoning_effort, 'low')
  assert.deepEqual(req.body.messages, [
    { role: 'system', content: '你是助手' },
    { role: 'user', content: '打个招呼' },
  ])
  assert.deepEqual(req.body.tools, [
    { type: 'function', function: { name: 'echo', description: '回显', parameters: { type: 'object', properties: { text: { type: 'string' } } } } },
  ])
  assert.equal(calls.ensureRunning.length, 1, 'ensureRunning 应被调用一次')
  const arg = calls.ensureRunning[0]
  assert.ok(arg === visionModel.id || arg?.id === visionModel.id, 'ensureRunning 应收到模型或其 id')

  // 响应侧
  assertChunkInvariants(assert, chunks)
  assert.deepEqual(typesOf(chunks), [
    'block-start',
    'reasoning-delta',
    'block-start',
    'text-delta',
    'text-delta',
    'block-end',
    'block-end',
    'usage',
    'finish',
  ])
  const starts = only(chunks, 'block-start')
  assert.deepEqual(starts, [
    { type: 'block-start', index: 0, blockType: 'reasoning' },
    { type: 'block-start', index: 1, blockType: 'text' },
  ])
  assert.deepEqual(only(chunks, 'reasoning-delta').map((c) => c.text).join(''), '先思考')
  assert.deepEqual(only(chunks, 'text-delta').map((c) => c.text).join(''), '你好，本地模型')
  const ends = new Map(only(chunks, 'block-end').map((c) => [c.index, c.block]))
  assert.deepEqual(ends.get(0), { type: 'reasoning', text: '先思考' })
  assert.deepEqual(ends.get(1), { type: 'text', text: '你好，本地模型' })
  assert.deepEqual(one(chunks, 'usage').usage, { inputTokens: 10, outputTokens: 4, totalTokens: 14 })
  assert.deepEqual(finishOf(chunks).reason, { kind: 'stop' })
})

test('HTTP 400 上下文超限 → CONTEXT_WINDOW_EXCEEDED（含 status=400）', async (t) => {
  const server = await startFakeServer((req, res) => {
    res.writeHead(400, { 'content-type': 'application/json' })
    res.end(
      JSON.stringify({
        error: {
          code: 400,
          message: 'the request exceeds the available context size. try increasing the context size (n_ctx) or reducing the prompt length',
          type: 'exceed_context_size_error',
        },
      }),
    )
  })
  t.after(() => server.close())

  const { adapter } = makeAdapter([textModel], { port: server.port })
  const chunks = await collect(
    adapter.stream({
      provider: 'local-native',
      model: textModel.id,
      messages: [message('user', [{ type: 'text', text: '太长的提示' }])],
      signal: new AbortController().signal,
    }),
  )
  assert.equal(only(chunks, 'block-start').length, 0)
  const finish = finishOf(chunks)
  assert.equal(finish.reason.kind, 'error')
  assert.equal(finish.reason.failure.code, 'CONTEXT_WINDOW_EXCEEDED')
  assert.equal(finish.reason.failure.status, 400)
  assert.equal(typeof finish.reason.failure.message, 'string')
  assert.ok(finish.reason.failure.message.length > 0)
})

test('HTTP 400 非上下文错误 → SERVER；HTTP 500 → SERVER', async (t) => {
  let status = 400
  let body = JSON.stringify({ error: { message: 'invalid value for temperature', type: 'invalid_request_error' } })
  const server = await startFakeServer((req, res) => {
    res.writeHead(status, { 'content-type': 'application/json' })
    res.end(body)
  })
  t.after(() => server.close())

  const { adapter } = makeAdapter([textModel], { port: server.port })
  const options = {
    provider: 'local-native',
    model: textModel.id,
    messages: [message('user', [{ type: 'text', text: 'hi' }])],
  }

  const first = await collect(adapter.stream(options))
  assert.equal(finishOf(first).reason.kind, 'error')
  assert.equal(finishOf(first).reason.failure.code, 'SERVER')
  assert.equal(finishOf(first).reason.failure.status, 400)

  status = 500
  body = JSON.stringify({ error: { message: 'internal server error', type: 'server_error' } })
  const second = await collect(adapter.stream(options))
  assert.equal(finishOf(second).reason.kind, 'error')
  assert.equal(finishOf(second).reason.failure.code, 'SERVER')
  assert.equal(finishOf(second).reason.failure.status, 500)
  assert.equal(only(second, 'block-start').length, 0)
})

test('外部模型：请求发往 baseUrl/v1/chat/completions，model 用 remoteModel/id，不经过本地端口', async (t) => {
  const server = await startFakeServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.end(sseText([
      sseChunk({ role: 'assistant', content: '外部' }),
      sseChunk({}, 'stop'),
      '[DONE]',
    ]))
  })
  t.after(() => server.close())
  const externalModel = {
    id: 'ext',
    name: 'External',
    gguf: '',
    baseUrl: `http://127.0.0.1:${server.port}/v1`,
    remoteModel: 'remote-qwen',
    contextWindow: 16384,
    maxTokens: 2048,
    vision: false,
    thinking: 'none',
    extraArgs: [],
  }
  const seen = []
  const adapter = createAdapter({
    listModels: () => [externalModel],
    getModel: (id) => (id === externalModel.id ? externalModel : undefined),
    ensureRunning: async (id) => {
      seen.push(id)
      return { baseUrl: `http://127.0.0.1:${server.port}/v1`, contextWindow: 16384 }
    },
  })
  const listed = await adapter.listModels('local-native')
  assert.match(listed[0].description, /外部模型/)
  const chunks = await collect(adapter.stream({
    provider: 'local-native',
    model: externalModel.id,
    messages: [message('user', [{ type: 'text', text: 'hi' }])],
    signal: new AbortController().signal,
  }))
  assert.deepEqual(seen, ['ext'])
  assert.equal(only(chunks, 'text-delta').map((c) => c.text).join(''), '外部')
  assert.equal(server.requests.length, 1)
  assert.equal(server.requests[0].method, 'POST')
  assert.equal(server.requests[0].url, '/v1/chat/completions')
  assert.equal(server.requests[0].body.model, 'remote-qwen')

  // 未配置 remoteModel 时回退模型 id
  const externalNoRemote = { ...externalModel, remoteModel: undefined }
  const adapter2 = createAdapter({
    listModels: () => [externalNoRemote],
    getModel: () => externalNoRemote,
    ensureRunning: async () => ({ baseUrl: `http://127.0.0.1:${server.port}/v1`, contextWindow: 16384 }),
  })
  await collect(adapter2.stream({
    provider: 'local-native',
    model: externalNoRemote.id,
    messages: [message('user', [{ type: 'text', text: 'hi' }])],
  }))
  assert.equal(server.requests[1].body.model, 'ext')
})

test('端口无监听（引擎未启动/连接失败）→ TRANSPORT，不向外抛异常', async () => {
  const port = await closedPort()
  const { adapter } = makeAdapter([textModel], { port })
  const chunks = await collect(
    adapter.stream({
      provider: 'local-native',
      model: textModel.id,
      messages: [message('user', [{ type: 'text', text: 'hi' }])],
    }),
  )
  assertChunkInvariants(assert, chunks)
  assert.equal(only(chunks, 'block-start').length, 0)
  const finish = finishOf(chunks)
  assert.equal(finish.reason.kind, 'error')
  assert.equal(finish.reason.failure.code, 'TRANSPORT')
  assert.equal(typeof finish.reason.failure.message, 'string')
  assert.ok(finish.reason.failure.message.length > 0)
})

test('ensureRunning 失败 → error finish（不抛异常）', async () => {
  const { adapter } = makeAdapter([textModel], { port: 1, ensureRunningError: new Error('引擎启动失败：缺少 gguf') })
  const chunks = await collect(
    adapter.stream({
      provider: 'local-native',
      model: textModel.id,
      messages: [message('user', [{ type: 'text', text: 'hi' }])],
    }),
  )
  assertChunkInvariants(assert, chunks)
  const finish = finishOf(chunks)
  assert.equal(finish.reason.kind, 'error')
  assert.equal(typeof finish.reason.failure.code, 'string')
  assert.ok(finish.reason.failure.message.includes('引擎启动失败'))
})

test('预先 abort 的 signal → aborted finish（code ABORTED）', async (t) => {
  const server = await startFakeServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.end(sseText([sseChunk({ content: '不应到达' }), sseChunk({}, 'stop'), '[DONE]']))
  })
  t.after(() => server.close())

  const controller = new AbortController()
  controller.abort()
  const { adapter } = makeAdapter([textModel], { port: server.port })
  const chunks = await collect(
    adapter.stream({
      provider: 'local-native',
      model: textModel.id,
      messages: [message('user', [{ type: 'text', text: 'hi' }])],
      signal: controller.signal,
    }),
  )
  assertChunkInvariants(assert, chunks)
  const finish = finishOf(chunks)
  assert.equal(finish.reason.kind, 'aborted')
  assert.equal(finish.reason.failure.code, 'ABORTED')
  assert.equal(only(chunks, 'text-delta').length, 0)
})

test('流中途 abort → 已输出块被关闭 + aborted finish，不挂起', { timeout: 10000 }, async (t) => {
  const server = await startFakeServer(async (req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.write(sseText([sseChunk({ role: 'assistant' }), sseChunk({ content: '第一段' })]))
    // 保持连接不结束，等待客户端取消
  })
  t.after(() => server.close())

  const controller = new AbortController()
  const { adapter } = makeAdapter([textModel], { port: server.port })
  const iterator = adapter.stream({
    provider: 'local-native',
    model: textModel.id,
    messages: [message('user', [{ type: 'text', text: 'hi' }])],
    signal: controller.signal,
  })[Symbol.asyncIterator]()

  const chunks = []
  while (true) {
    const { value, done } = await iterator.next()
    if (done) break
    chunks.push(value)
    if (value.type === 'text-delta') controller.abort()
  }
  assertChunkInvariants(assert, chunks)
  assert.equal(only(chunks, 'text-delta').map((c) => c.text).join(''), '第一段')
  assert.deepEqual(one(chunks, 'block-end').block, { type: 'text', text: '第一段' })
  const finish = finishOf(chunks)
  assert.equal(finish.reason.kind, 'aborted')
  assert.equal(finish.reason.failure.code, 'ABORTED')
})

test('视觉模型图片经 deps.attachments.readImage 转成 image_url data URL 发给 llama-server', async (t) => {
  const server = await startFakeServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.end(sseText([sseChunk({ content: '这是一只猫' }), sseChunk({}, 'stop'), '[DONE]']))
  })
  t.after(() => server.close())

  const controller = new AbortController()
  const png1x1 = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAADElEQVQImWP4z8AAAAMBAQCc479ZAAAAAElFTkSuQmCC', 'base64')
  const ref = { attachmentId: 'att_1', mediaType: 'image/png', bytes: png1x1.length, width: 1, height: 1 }
  const { adapter, calls } = makeAdapter([visionModel], {
    port: server.port,
    attachments: async (receivedRef) => ({ ref: receivedRef, data: new Uint8Array(png1x1), mediaType: 'image/png' }),
  })
  const chunks = await collect(
    adapter.stream({
      provider: 'local-native',
      model: visionModel.id,
      messages: [
        message('user', [
          { type: 'text', text: '图里是什么？' },
          { type: 'image', attachment: ref },
        ]),
      ],
      signal: controller.signal,
    }),
  )

  assert.equal(calls.readImage.length, 1, '应调用 readImage 读取图片')
  assert.equal(calls.readImage[0].ref.attachmentId, 'att_1')
  assert.equal(calls.readImage[0].signal, controller.signal, 'readImage 应收到 options.signal')

  assert.equal(server.requests.length, 1)
  const sent = server.requests[0].body.messages[0]
  assert.equal(sent.role, 'user')
  assert.ok(Array.isArray(sent.content))
  assert.deepEqual(sent.content[0], { type: 'text', text: '图里是什么？' })
  assert.deepEqual(sent.content[1], { type: 'image_url', image_url: { url: `data:image/png;base64,${png1x1.toString('base64')}` } })

  assert.deepEqual(only(chunks, 'text-delta').map((c) => c.text).join(''), '这是一只猫')
  assert.deepEqual(finishOf(chunks).reason, { kind: 'stop' })
})

test('动图 GIF 经转码抽帧后以多个 RGB PNG image_url 发送，并写入视觉日志', async (t) => {
  const sharp = (await import('sharp')).default
  const frames = []
  for (const color of ['#ff0000', '#00ff00', '#0000ff']) {
    frames.push(await sharp({ create: { width: 16, height: 8, channels: 3, background: color } }).png().toBuffer())
  }
  const gif = await sharp(frames, { join: { animated: true } }).gif({ delay: [100, 100, 100] }).toBuffer()
  const server = await startFakeServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.end(sseText([sseChunk({ content: '动图里有三帧' }), sseChunk({}, 'stop'), '[DONE]']))
  })
  t.after(() => server.close())
  const logs = []
  const ref = { attachmentId: 'att_gif', mediaType: 'image/gif', bytes: gif.length, width: 16, height: 24 }
  const { adapter } = makeAdapter([visionModel], {
    port: server.port,
    attachments: async (receivedRef) => ({ ref: receivedRef, data: new Uint8Array(gif), mediaType: 'image/gif' }),
    log: (line) => logs.push(line),
  })
  const chunks = await collect(
    adapter.stream({
      provider: 'local-native',
      model: visionModel.id,
      messages: [message('user', [{ type: 'image', attachment: ref }, { type: 'text', text: '描述动图' }])],
    }),
  )
  const sent = server.requests[0].body.messages[0]
  const imageParts = sent.content.filter((part) => part.type === 'image_url')
  assert.equal(imageParts.length, 3, '三帧动图应下发三个 image_url')
  for (const part of imageParts) assert.ok(part.image_url.url.startsWith('data:image/png;base64,'))
  assert.ok(logs.some((line) => line.includes('[vision]') && line.includes('source=image/gif') && line.includes('animated-frames') && line.includes('dataUrls=3')), '日志应记录 GIF 抽帧成功')
  assert.equal(finishOf(chunks).reason.kind, 'stop')
})

test('非视觉模型收到图片：不调用 readImage、请求体无 image_url，仍能正常流式返回', async (t) => {
  const server = await startFakeServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.end(sseText([sseChunk({ content: '纯文本回答' }), sseChunk({}, 'stop'), '[DONE]']))
  })
  t.after(() => server.close())

  const { adapter, calls } = makeAdapter([textModel], {
    port: server.port,
    attachments: async (receivedRef) => ({ ref: receivedRef, data: new Uint8Array([1, 2, 3]), mediaType: 'image/png' }),
  })
  const chunks = await collect(
    adapter.stream({
      provider: 'local-native',
      model: textModel.id,
      messages: [
        message('user', [
          { type: 'text', text: '描述图片' },
          { type: 'image', attachment: { attachmentId: 'att_2', mediaType: 'image/png', bytes: 3, width: 1, height: 1 } },
        ]),
      ],
    }),
  )
  assert.equal(calls.readImage.length, 0, '非视觉模型不应读取图片')
  assert.equal(JSON.stringify(server.requests[0].body).includes('image_url'), false)
  assert.deepEqual(only(chunks, 'text-delta').map((c) => c.text).join(''), '纯文本回答')
  assert.deepEqual(finishOf(chunks).reason, { kind: 'stop' })
})

test('模型 thinking=always 时请求体不带思考开关字段', async (t) => {
  const server = await startFakeServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.end(sseText([sseChunk({ content: 'ok' }), sseChunk({}, 'stop'), '[DONE]']))
  })
  t.after(() => server.close())

  const { adapter } = makeAdapter([textModel], { port: server.port })
  await collect(
    adapter.stream({
      provider: 'local-native',
      model: textModel.id,
      messages: [message('user', [{ type: 'text', text: 'hi' }])],
      reasoningEffort: 'off',
    }),
  )
  const body = server.requests[0].body
  assert.equal(body.chat_template_kwargs, undefined)
  assert.equal(body.reasoning_effort, undefined)
})

test('模型 thinking=toggle 时 reasoningEffort=off 下发 enable_thinking:false', async (t) => {
  const server = await startFakeServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.end(sseText([sseChunk({ content: 'ok' }), sseChunk({}, 'stop'), '[DONE]']))
  })
  t.after(() => server.close())

  const { adapter } = makeAdapter([visionModel], { port: server.port })
  await collect(
    adapter.stream({
      provider: 'local-native',
      model: visionModel.id,
      messages: [message('user', [{ type: 'text', text: 'hi' }])],
      reasoningEffort: 'off',
    }),
  )
  const body = server.requests[0].body
  assert.deepEqual(body.chat_template_kwargs, { enable_thinking: false })
  assert.equal(body.reasoning_effort, undefined)
})

test('多轮工具调用流：假服务器返回 tool_calls 分片，adapter 产出可拼装的 tool-call 块', async (t) => {
  const server = await startFakeServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    const events = [
      sseChunk({ role: 'assistant', content: null }),
      sseChunk({ tool_calls: [{ index: 0, id: 'call_w1', type: 'function', function: { name: 'get_weather', arguments: '{"city":' } }] }),
      sseChunk({ tool_calls: [{ index: 0, function: { arguments: '"Tokyo"}' } }] }),
      sseChunk({}, 'tool_calls'),
      { choices: [], usage: { prompt_tokens: 15, completion_tokens: 6, total_tokens: 21 } },
      '[DONE]',
    ]
    res.end(sseText(events))
  })
  t.after(() => server.close())

  const { adapter } = makeAdapter([textModel], { port: server.port })
  const chunks = await collect(
    adapter.stream({
      provider: 'local-native',
      model: textModel.id,
      messages: [message('user', [{ type: 'text', text: '东京天气？' }])],
      tools: [{ name: 'get_weather', description: '查天气', parameters: { type: 'object', properties: { city: { type: 'string' } } } }],
    }),
  )
  assertChunkInvariants(assert, chunks)
  assert.equal(server.requests[0].body.tools[0].function.name, 'get_weather')

  const deltas = only(chunks, 'tool-call-delta')
  assert.equal(deltas.length, 2)
  assert.ok(deltas.every((d) => d.id === 'call_w1'))
  assert.equal(deltas[0].name, 'get_weather')
  assert.deepEqual(one(chunks, 'block-end').block, {
    type: 'tool-call',
    id: 'call_w1',
    name: 'get_weather',
    arguments: '{"city":"Tokyo"}',
  })
  assert.deepEqual(finishOf(chunks).reason, { kind: 'tool-calls' })
  assert.deepEqual(one(chunks, 'usage').usage, { inputTokens: 15, outputTokens: 6, totalTokens: 21 })
})
