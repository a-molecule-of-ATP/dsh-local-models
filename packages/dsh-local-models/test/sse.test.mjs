// SSE translation tests for lib/adapter.js#translateSse.
// Everything is fed through in-memory streams: no sockets, no models.
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  loadLib,
  sseChunk,
  sseText,
  iterate,
  splitUtf8,
  collect,
  typesOf,
  only,
  one,
  finishOf,
  assertChunkInvariants,
  delay,
} from './helpers.mjs'

const { translateSse } = await loadLib('adapter.js')

function streamOf(events) {
  return iterate([sseText(events)])
}

function assertTextDeltas(chunks, index, expected) {
  const deltas = only(chunks, 'text-delta').filter((chunk) => chunk.index === index)
  assert.equal(deltas.map((chunk) => chunk.text).join(''), expected)
  return deltas
}

test('文本流：block-start 一次、delta 拼接、block-end 完整文本、usage 在 finish 前', async () => {
  const events = [
    sseChunk({ role: 'assistant' }),
    sseChunk({ content: '你好' }),
    sseChunk({ content: '，世界' }),
    sseChunk({}, 'stop'),
    { choices: [], usage: { prompt_tokens: 12, completion_tokens: 7, total_tokens: 19 } },
    '[DONE]',
  ]
  const chunks = await collect(translateSse(streamOf(events)))
  assert.deepEqual(typesOf(chunks), ['block-start', 'text-delta', 'text-delta', 'block-end', 'usage', 'finish'])
  assertChunkInvariants(assert, chunks)

  assert.deepEqual(chunks[0], { type: 'block-start', index: 0, blockType: 'text' })
  assert.deepEqual(chunks[1], { type: 'text-delta', index: 0, text: '你好' })
  assert.deepEqual(chunks[2], { type: 'text-delta', index: 0, text: '，世界' })
  assert.deepEqual(chunks[3], { type: 'block-end', index: 0, block: { type: 'text', text: '你好，世界' } })

  const usage = one(chunks, 'usage')
  assert.equal(usage.usage.inputTokens, 12)
  assert.equal(usage.usage.outputTokens, 7)
  assert.equal(usage.usage.totalTokens, 19)
  assert.deepEqual(finishOf(chunks).reason, { kind: 'stop' })
  assert.equal(chunks.at(-1), finishOf(chunks), 'finish 必须是最后一个 chunk')
})

test('SSE 分片：按任意字节边界切开（含单行/多字节字符）也能正确解析', async () => {
  const events = [
    sseChunk({ role: 'assistant' }),
    sseChunk({ content: '第一段' }),
    sseChunk({ content: '第二段' }),
    sseChunk({}, 'stop'),
    '[DONE]',
  ]
  const wire = sseText(events)
  // 3 字节一块会切在 JSON / UTF-8 多字节字符中间
  const parts = splitUtf8(wire, 3)
  const chunks = await collect(translateSse(iterate(parts)))
  assertChunkInvariants(assert, chunks)
  assertTextDeltas(chunks, 0, '第一段第二段')
  assert.deepEqual(one(chunks, 'block-end').block, { type: 'text', text: '第一段第二段' })
  assert.deepEqual(finishOf(chunks).reason, { kind: 'stop' })
})

test('UTF-8 多字节字符跨网络 chunk 不被破坏', async () => {
  const events = [sseChunk({ content: '你好世界🌍' }), sseChunk({}, 'stop'), '[DONE]']
  const parts = splitUtf8(sseText(events), 2)
  const chunks = await collect(translateSse(iterate(parts)))
  assertTextDeltas(chunks, 0, '你好世界🌍')
  assert.deepEqual(one(chunks, 'block-end').block, { type: 'text', text: '你好世界🌍' })
})

test('reasoning_content → reasoning block；随后正文用独立 index，按首次出现连续编号', async () => {
  const events = [
    sseChunk({ role: 'assistant' }),
    sseChunk({ reasoning_content: '先想' }),
    sseChunk({ reasoning_content: '一下' }),
    sseChunk({ content: '答案' }),
    sseChunk({}, 'stop'),
    { choices: [], usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 } },
    '[DONE]',
  ]
  const chunks = await collect(translateSse(streamOf(events)))
  assertChunkInvariants(assert, chunks)

  const starts = only(chunks, 'block-start')
  assert.equal(starts.length, 2)
  assert.deepEqual(starts[0], { type: 'block-start', index: 0, blockType: 'reasoning' })
  assert.deepEqual(starts[1], { type: 'block-start', index: 1, blockType: 'text' })

  const reasoningDeltas = only(chunks, 'reasoning-delta')
  assert.deepEqual(reasoningDeltas.map((c) => c.text).join(''), '先想一下')
  assert.ok(reasoningDeltas.every((c) => c.index === 0), 'reasoning deltas 共用 index 0')

  const textDeltas = only(chunks, 'text-delta')
  assert.ok(textDeltas.every((c) => c.index === 1), 'text deltas 共用 index 1')
  assert.deepEqual(textDeltas.map((c) => c.text).join(''), '答案')

  const ends = only(chunks, 'block-end')
  assert.equal(ends.length, 2)
  assert.deepEqual(ends.find((c) => c.index === 0).block, { type: 'reasoning', text: '先想一下' })
  assert.deepEqual(ends.find((c) => c.index === 1).block, { type: 'text', text: '答案' })
  assert.deepEqual(finishOf(chunks).reason, { kind: 'stop' })
})

test('同一输出类型复用同一 index：文本-思考-文本 不新开文本块', async () => {
  const events = [
    sseChunk({ content: 'A' }),
    sseChunk({ reasoning_content: 'R' }),
    sseChunk({ content: 'B' }),
    sseChunk({}, 'stop'),
    '[DONE]',
  ]
  const chunks = await collect(translateSse(streamOf(events)))
  assertChunkInvariants(assert, chunks)
  assert.equal(only(chunks, 'block-start').length, 2, '只应有 1 个文本块和 1 个思考块')
  assert.deepEqual(only(chunks, 'block-start')[0], { type: 'block-start', index: 0, blockType: 'text' })
  assert.deepEqual(only(chunks, 'block-start')[1], { type: 'block-start', index: 1, blockType: 'reasoning' })
  assert.deepEqual(only(chunks, 'text-delta').map((c) => c.index), [0, 0])
  assertTextDeltas(chunks, 0, 'AB')
  assert.deepEqual(only(chunks, 'block-end').find((c) => c.index === 0).block, { type: 'text', text: 'AB' })
  assert.deepEqual(only(chunks, 'block-end').find((c) => c.index === 1).block, { type: 'reasoning', text: 'R' })
})

test('工具调用分片拼装：多 tool index 互不串、id/name/argumentsDelta/block-end 正确', async () => {
  const events = [
    sseChunk({ role: 'assistant', content: null }),
    sseChunk({ tool_calls: [{ index: 0, id: 'call_abc', type: 'function', function: { name: 'get_weather', arguments: '' } }] }),
    sseChunk({ tool_calls: [{ index: 1, id: 'call_def', type: 'function', function: { name: 'get_time', arguments: '{"tz":' } }] }),
    sseChunk({ tool_calls: [{ index: 0, function: { arguments: '{"city":' } }] }),
    sseChunk({ tool_calls: [{ index: 1, function: { arguments: '"UTC"}' } }] }),
    sseChunk({ tool_calls: [{ index: 0, function: { arguments: '"Paris"}' } }] }),
    sseChunk({}, 'tool_calls'),
    { choices: [], usage: { prompt_tokens: 20, completion_tokens: 9, total_tokens: 29 } },
    '[DONE]',
  ]
  const chunks = await collect(translateSse(streamOf(events)))
  assertChunkInvariants(assert, chunks)

  const starts = only(chunks, 'block-start')
  assert.deepEqual(starts, [
    { type: 'block-start', index: 0, blockType: 'tool-call' },
    { type: 'block-start', index: 1, blockType: 'tool-call' },
  ])

  const deltas = only(chunks, 'tool-call-delta')
  assert.equal(deltas.length, 5)
  // 第一个工具（OpenAI index 0）→ harness index 0；第二个 → 1
  assert.deepEqual(deltas.map((d) => d.index), [0, 1, 0, 1, 0])
  assert.deepEqual(deltas.map((d) => d.id), ['call_abc', 'call_def', 'call_abc', 'call_def', 'call_abc'])
  assert.equal(deltas[0].name, 'get_weather', '首个 delta 必须带上已知的 name')
  assert.equal(deltas[1].name, 'get_time')
  assert.equal(deltas[0].argumentsDelta, '')
  assert.deepEqual(deltas.map((d) => d.argumentsDelta), ['', '{"tz":', '{"city":', '"UTC"}', '"Paris"}'])
  for (const delta of deltas) {
    // name 只在已知时带上：要么没有该字段，要么是已知的非空字符串
    if (Object.hasOwn(delta, 'name')) {
      assert.equal(typeof delta.name, 'string')
      assert.ok(delta.name.length > 0, 'name 不能为空串')
      assert.ok(delta.name === 'get_weather' || delta.name === 'get_time')
    }
  }

  const ends = only(chunks, 'block-end')
  assert.equal(ends.length, 2)
  assert.deepEqual(ends.find((c) => c.index === 0), {
    type: 'block-end',
    index: 0,
    block: { type: 'tool-call', id: 'call_abc', name: 'get_weather', arguments: '{"city":"Paris"}' },
  })
  assert.deepEqual(ends.find((c) => c.index === 1), {
    type: 'block-end',
    index: 1,
    block: { type: 'tool-call', id: 'call_def', name: 'get_time', arguments: '{"tz":"UTC"}' },
  })

  assert.deepEqual(finishOf(chunks).reason, { kind: 'tool-calls' })
  const usage = one(chunks, 'usage')
  assert.equal(usage.usage.inputTokens, 20)
  assert.equal(usage.usage.outputTokens, 9)
  assert.equal(usage.usage.totalTokens, 29)
})

test('工具调用 id 缺失时生成 call_<blockIndex>_<toolIndex>', async () => {
  const events = [
    sseChunk({ reasoning_content: '思考占 index 0' }),
    sseChunk({ tool_calls: [{ index: 0, function: { name: 'ping', arguments: '{"a":1}' } }] }),
    sseChunk({ tool_calls: [{ index: 1, function: { name: 'pong', arguments: '{}' } }] }),
    sseChunk({}, 'tool_calls'),
    '[DONE]',
  ]
  const chunks = await collect(translateSse(streamOf(events)))
  assertChunkInvariants(assert, chunks)

  const starts = only(chunks, 'block-start')
  assert.deepEqual(starts.map((s) => [s.index, s.blockType]), [[0, 'reasoning'], [1, 'tool-call'], [2, 'tool-call']])

  const deltas = only(chunks, 'tool-call-delta')
  assert.equal(deltas.length, 2)
  assert.equal(deltas[0].index, 1)
  assert.equal(deltas[0].id, 'call_1_0')
  assert.equal(deltas[1].index, 2)
  assert.equal(deltas[1].id, 'call_2_1')

  const ends = only(chunks, 'block-end')
  assert.deepEqual(ends.find((c) => c.index === 1).block, { type: 'tool-call', id: 'call_1_0', name: 'ping', arguments: '{"a":1}' })
  assert.deepEqual(ends.find((c) => c.index === 2).block, { type: 'tool-call', id: 'call_2_1', name: 'pong', arguments: '{}' })
  assert.deepEqual(finishOf(chunks).reason, { kind: 'tool-calls' })
})

test('usage 与 finish_reason 同 chunk 时：usage 仍在 finish 之前', async () => {
  const events = [
    sseChunk({ content: 'ok' }),
    sseChunk({}, 'stop', { usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } }),
    '[DONE]',
  ]
  const chunks = await collect(translateSse(streamOf(events)))
  assertChunkInvariants(assert, chunks)
  const usage = one(chunks, 'usage')
  assert.deepEqual(usage.usage, { inputTokens: 3, outputTokens: 2, totalTokens: 5 })
  assert.ok(chunks.indexOf(usage) < chunks.indexOf(finishOf(chunks)))
})

test('finish_reason: length → max-tokens', async () => {
  const events = [sseChunk({ content: '写了一半' }, 'length'), '[DONE]']
  const chunks = await collect(translateSse(streamOf(events)))
  assertChunkInvariants(assert, chunks)
  assertTextDeltas(chunks, 0, '写了一半')
  assert.deepEqual(finishOf(chunks).reason, { kind: 'max-tokens' })
  assert.equal(typesOf(chunks).filter((t) => t === 'block-end').length, 1, '截断时也要关闭块')
})

test('无 finish_reason 的正常流按 stop 收尾', async () => {
  const events = [sseChunk({ content: 'done' }), '[DONE]']
  const chunks = await collect(translateSse(streamOf(events)))
  assertChunkInvariants(assert, chunks)
  assert.deepEqual(finishOf(chunks).reason, { kind: 'stop' })
})

test('空响应（仅 role/空 delta + stop）→ EMPTY_RESPONSE，不得开任何块', async () => {
  for (const events of [
    [sseChunk({ role: 'assistant' }), sseChunk({}, 'stop'), { choices: [], usage: { prompt_tokens: 4, completion_tokens: 0, total_tokens: 4 } }, '[DONE]'],
    [sseChunk({ role: 'assistant', content: '' }), sseChunk({ content: '' }, 'stop'), '[DONE]'],
  ]) {
    const chunks = await collect(translateSse(streamOf(events)))
    assertChunkInvariants(assert, chunks)
    assert.equal(only(chunks, 'block-start').length, 0, '空响应不应开块')
    const finish = finishOf(chunks)
    assert.equal(finish.reason.kind, 'error')
    assert.equal(finish.reason.failure.code, 'EMPTY_RESPONSE')
    assert.equal(typeof finish.reason.failure.message, 'string')
    assert.ok(finish.reason.failure.message.length > 0)
  }
})

test('空流（只有 [DONE] 或零字节）→ EMPTY_RESPONSE', async () => {
  for (const chunksIn of [iterate(['data: [DONE]\n\n']), iterate([])]) {
    const chunks = await collect(translateSse(chunksIn))
    assertChunkInvariants(assert, chunks)
    assert.equal(only(chunks, 'block-start').length, 0)
    const finish = finishOf(chunks)
    assert.equal(finish.reason.kind, 'error')
    assert.equal(finish.reason.failure.code, 'EMPTY_RESPONSE')
  }
})

test('[DONE] 之后到达的数据不再产出；finish 后没有任何 chunk', async () => {
  const events = [
    sseChunk({ content: '正常' }),
    sseChunk({}, 'stop'),
    '[DONE]',
    sseChunk({ content: '这是 DONE 之后的垃圾数据' }),
    sseChunk({}, 'length'),
  ]
  const chunks = await collect(translateSse(streamOf(events)))
  assert.equal(chunks.at(-1).type, 'finish')
  assert.equal(only(chunks, 'finish').length, 1)
  const allText = only(chunks, 'text-delta').map((c) => c.text).join('')
  assert.equal(allText, '正常')
  assert.equal(only(chunks, 'block-end').length, 1)
  assert.deepEqual(one(chunks, 'block-end').block, { type: 'text', text: '正常' })
  assert.deepEqual(finishOf(chunks).reason, { kind: 'stop' })
})

test('中途断流 → 关闭已开块 + TRANSPORT 错误 finish（不向外抛异常）', async () => {
  const prefix = [sseText([sseChunk({ role: 'assistant' }), sseChunk({ content: '部分输出' })])]
  async function* broken() {
    for (const part of prefix) yield part
    const error = new Error('socket hang up')
    error.code = 'ECONNRESET'
    throw error
  }
  const chunks = await collect(translateSse(broken()))
  assertChunkInvariants(assert, chunks)
  assertTextDeltas(chunks, 0, '部分输出')
  assert.deepEqual(one(chunks, 'block-end').block, { type: 'text', text: '部分输出' })
  const finish = finishOf(chunks)
  assert.equal(finish.reason.kind, 'error')
  assert.equal(finish.reason.failure.code, 'TRANSPORT')
  assert.equal(typeof finish.reason.failure.message, 'string')
  assert.ok(finish.reason.failure.message.length > 0)
  assert.equal(finish.reason.failure.status, undefined)
})

test('未收到任何数据即断流 → 仅 usage + TRANSPORT finish，无块', async () => {
  async function* broken() {
    throw new Error('read ECONNRESET')
  }
  const chunks = await collect(translateSse(broken()))
  assertChunkInvariants(assert, chunks)
  assert.equal(only(chunks, 'block-start').length, 0)
  assert.equal(finishOf(chunks).reason.kind, 'error')
  assert.equal(finishOf(chunks).reason.failure.code, 'TRANSPORT')
})

test('预先 abort 的 signal → aborted finish，不开块', async () => {
  const controller = new AbortController()
  controller.abort()
  const events = [sseChunk({ content: '不应出现' }), sseChunk({}, 'stop'), '[DONE]']
  const chunks = await collect(translateSse(streamOf(events), { signal: controller.signal }))
  assertChunkInvariants(assert, chunks)
  assert.equal(only(chunks, 'block-start').length, 0, '已取消后不应再产出内容')
  assert.equal(only(chunks, 'text-delta').length, 0)
  const finish = finishOf(chunks)
  assert.equal(finish.reason.kind, 'aborted')
  assert.equal(finish.reason.failure.code, 'ABORTED')
  assert.equal(typeof finish.reason.failure.message, 'string')
  assert.ok(finish.reason.failure.message.length > 0)
})

test('流中途 abort（底层抛 AbortError）→ 关闭已开块 + aborted finish（不是 TRANSPORT）', async () => {
  const controller = new AbortController()
  async function* aborting() {
    yield sseText([sseChunk({ role: 'assistant' }), sseChunk({ content: '开始' })])
    await new Promise((resolve) => {
      if (controller.signal.aborted) resolve()
      else controller.signal.addEventListener('abort', resolve, { once: true })
    })
    const error = new Error('The operation was aborted')
    error.name = 'AbortError'
    throw error
  }
  setTimeout(() => controller.abort(), 15)
  const chunks = await collect(translateSse(aborting(), { signal: controller.signal }))
  assertChunkInvariants(assert, chunks)
  assertTextDeltas(chunks, 0, '开始')
  assert.deepEqual(one(chunks, 'block-end').block, { type: 'text', text: '开始' })
  const finish = finishOf(chunks)
  assert.equal(finish.reason.kind, 'aborted')
  assert.equal(finish.reason.failure.code, 'ABORTED')
})

test('多块混合（思考+文本+两个工具）index 连续且互不串', async () => {
  const events = [
    sseChunk({ reasoning_content: 'r1' }),
    sseChunk({ reasoning_content: 'r2' }),
    sseChunk({ content: 't1' }),
    sseChunk({ tool_calls: [{ index: 0, id: 'call_a', type: 'function', function: { name: 'fn_a', arguments: '{"x":' } }] }),
    sseChunk({
      content: 't2',
      tool_calls: [{ index: 1, id: 'call_b', type: 'function', function: { name: 'fn_b', arguments: '{}' } }],
    }),
    sseChunk({ tool_calls: [{ index: 0, function: { arguments: '1}' } }] }),
    sseChunk({}, 'tool_calls'),
    { choices: [], usage: { prompt_tokens: 30, completion_tokens: 11, total_tokens: 41 } },
    '[DONE]',
  ]
  const chunks = await collect(translateSse(streamOf(events)))
  assertChunkInvariants(assert, chunks)

  const starts = only(chunks, 'block-start')
  assert.deepEqual(starts, [
    { type: 'block-start', index: 0, blockType: 'reasoning' },
    { type: 'block-start', index: 1, blockType: 'text' },
    { type: 'block-start', index: 2, blockType: 'tool-call' },
    { type: 'block-start', index: 3, blockType: 'tool-call' },
  ])

  assert.ok(only(chunks, 'reasoning-delta').every((c) => c.index === 0))
  assert.ok(only(chunks, 'text-delta').every((c) => c.index === 1))
  assert.deepEqual(only(chunks, 'tool-call-delta').map((c) => [c.index, c.id, c.argumentsDelta]), [
    [2, 'call_a', '{"x":'],
    [3, 'call_b', '{}'],
    [2, 'call_a', '1}'],
  ])

  assert.deepEqual(only(chunks, 'block-end').map((c) => [c.index, c.block.type]), [
    [0, 'reasoning'],
    [1, 'text'],
    [2, 'tool-call'],
    [3, 'tool-call'],
  ])
  const blocks = new Map(only(chunks, 'block-end').map((c) => [c.index, c.block]))
  assert.deepEqual(blocks.get(0), { type: 'reasoning', text: 'r1r2' })
  assert.deepEqual(blocks.get(1), { type: 'text', text: 't1t2' })
  assert.deepEqual(blocks.get(2), { type: 'tool-call', id: 'call_a', name: 'fn_a', arguments: '{"x":1}' })
  assert.deepEqual(blocks.get(3), { type: 'tool-call', id: 'call_b', name: 'fn_b', arguments: '{}' })

  const usage = one(chunks, 'usage')
  assert.equal(usage.usage.totalTokens, 41)
  assert.deepEqual(finishOf(chunks).reason, { kind: 'tool-calls' })
})

test('忽略注释/空行/非 data 行；字符串与 Uint8Array 混合输入均可', async () => {
  const wire = [
    ': keep-alive\n\n',
    'event: message\n',
    sseText([sseChunk({ content: 'ok' }), sseChunk({}, 'stop')]),
    'data: [DONE]\n\n',
  ]
  const pieces = [wire[0], new TextEncoder().encode(wire[1]), wire[2], new TextEncoder().encode(wire[3])]
  const chunks = await collect(translateSse(iterate(pieces)))
  assertChunkInvariants(assert, chunks)
  assertTextDeltas(chunks, 0, 'ok')
  assert.deepEqual(finishOf(chunks).reason, { kind: 'stop' })
})

test('SSE 里的 error 事件 → error finish，不抛异常', async () => {
  const events = [
    sseChunk({ content: '半截' }),
    { error: { message: 'model crashed', type: 'server_error' } },
    '[DONE]',
  ]
  const chunks = await collect(translateSse(streamOf(events)))
  assertChunkInvariants(assert, chunks)
  const finish = finishOf(chunks)
  assert.equal(finish.reason.kind, 'error')
  assert.equal(typeof finish.reason.failure.code, 'string')
  assert.ok(finish.reason.failure.message.includes('model crashed'))
})

test('translateSse 不读取全局状态：并发两个流互不影响', async () => {
  const streamA = iterate([sseText([sseChunk({ content: 'AAA' }), sseChunk({}, 'stop'), '[DONE]'])])
  const streamB = iterate([sseText([sseChunk({ content: 'BBB' }), sseChunk({}, 'length'), '[DONE]'])])
  await delay(1)
  const [a, b] = await Promise.all([collect(translateSse(streamA)), collect(translateSse(streamB))])
  assert.equal(only(a, 'text-delta').map((c) => c.text).join(''), 'AAA')
  assert.equal(only(b, 'text-delta').map((c) => c.text).join(''), 'BBB')
  assert.deepEqual(finishOf(a).reason, { kind: 'stop' })
  assert.deepEqual(finishOf(b).reason, { kind: 'max-tokens' })
  assert.equal(only(a, 'block-start')[0].index, 0)
  assert.equal(only(b, 'block-start')[0].index, 0)
})
