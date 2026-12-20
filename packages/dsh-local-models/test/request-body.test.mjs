// Unit tests for lib/adapter.js#buildRequestBody: DSH GenerateOptions -> llama-server body.
import test from 'node:test'
import assert from 'node:assert/strict'
import { loadLib } from './helpers.mjs'

const { buildRequestBody } = await loadLib('adapter.js')

const visionModel = {
  id: 'qwen3.5-4b',
  name: 'Qwen3.5 4B 视觉',
  gguf: 'C:/models/qwen3.5-4b.gguf',
  mmproj: 'C:/models/qwen3.5-4b-mmproj.gguf',
  contextWindow: 32768,
  maxTokens: 4096,
  vision: true,
  thinking: 'toggle',
  extraArgs: [],
}

const textModel = {
  id: 'text-7b',
  name: 'Text 7B',
  gguf: 'C:/models/text-7b.gguf',
  mmproj: null,
  contextWindow: 8192,
  maxTokens: 2048,
  vision: false,
  thinking: 'always',
  extraArgs: [],
}

function message(role, content, extra = {}) {
  return { id: `msg-${role}`, role, content, source: { kind: role }, ...extra }
}

function baseOptions(overrides = {}) {
  return {
    provider: 'local-native',
    model: visionModel.id,
    messages: [message('user', [{ type: 'text', text: '你好' }])],
    ...overrides,
  }
}

test('基础字段：model/stream/stream_options，显式 maxTokens/temperature/stop 透传', () => {
  const options = baseOptions({ maxTokens: 512, temperature: 0.3, stop: ['END', 'STOP'] })
  const body = buildRequestBody(visionModel, options)
  assert.equal(body.model, 'qwen3.5-4b')
  assert.equal(body.stream, true)
  assert.deepEqual(body.stream_options, { include_usage: true })
  assert.equal(body.max_tokens, 512)
  assert.equal(body.temperature, 0.3)
  assert.deepEqual(body.stop, ['END', 'STOP'])
  assert.equal(body.tools, undefined, '未提供 tools 时不应带 tools 字段')
  assert.equal(body.reasoning_effort, undefined)
  assert.equal(body.chat_template_kwargs, undefined)
})

test('未指定 maxTokens 时回落到模型的 maxTokens；未指定 temperature/stop 时不带对应字段', () => {
  const body = buildRequestBody(textModel, baseOptions())
  assert.equal(body.max_tokens, 2048)
  assert.equal(body.temperature, undefined)
  assert.equal(body.stop, undefined)
  assert.equal(Object.hasOwn(body, 'temperature'), false)
  assert.equal(Object.hasOwn(body, 'stop'), false)
})

test('消息转换：system/developer→system、user 文本、assistant 文本+tool_calls（忽略 reasoning）、tool→tool_call_id', () => {
  const options = baseOptions({
    messages: [
      message('system', [{ type: 'text', text: '你是本地助手。' }]),
      message('developer', [{ type: 'text', text: '开发者补充说明。' }]),
      message('user', [{ type: 'text', text: '帮我查天气' }]),
      message('assistant', [
        { type: 'reasoning', text: '这段内部思考绝不能被回放' },
        { type: 'text', text: '我来查一下。' },
        { type: 'tool-call', id: 'call_1', name: 'get_weather', arguments: '{"city":"Paris"}' },
      ]),
      message('tool', [{ type: 'text', text: '{"temp":21}' }], { toolCallId: 'call_1', source: { kind: 'tool', callId: 'call_1' } }),
      message('user', [{ type: 'text', text: '谢谢' }]),
    ],
  })
  const before = structuredClone(options.messages)
  const body = buildRequestBody(visionModel, options)

  assert.deepEqual(body.messages.map((m) => m.role), ['system', 'user', 'assistant', 'tool', 'user'])
  assert.deepEqual(body.messages[0], { role: 'system', content: '你是本地助手。\n开发者补充说明。' })
  assert.deepEqual(body.messages[1], { role: 'user', content: '帮我查天气' })

  const assistant = body.messages[2]
  assert.equal(assistant.role, 'assistant')
  assert.equal(assistant.content, '我来查一下。')
  assert.deepEqual(assistant.tool_calls, [
    {
      id: 'call_1',
      type: 'function',
      function: { name: 'get_weather', arguments: '{"city":"Paris"}' },
    },
  ])

  assert.deepEqual(body.messages[3], { role: 'tool', tool_call_id: 'call_1', content: '{"temp":21}' })
  assert.deepEqual(body.messages[4], { role: 'user', content: '谢谢' })

  const serialized = JSON.stringify(body)
  assert.equal(serialized.includes('这段内部思考绝不能被回放'), false, 'reasoning 块不得出现在请求体中')
  assert.deepEqual(options.messages, before, 'buildRequestBody 不得修改调用方传入的 options.messages')
})

test('assistant 仅工具调用（无文本）时 content 为 null/空且 tool_calls 保留', () => {
  const options = baseOptions({
    messages: [
      message('user', [{ type: 'text', text: '调用工具' }]),
      message('assistant', [{ type: 'tool-call', id: 'call_x', name: 'ping', arguments: '{}' }]),
      message('tool', [{ type: 'text', text: 'pong' }], { toolCallId: 'call_x' }),
    ],
  })
  const body = buildRequestBody(visionModel, options)
  const assistant = body.messages[1]
  assert.equal(assistant.role, 'assistant')
  assert.ok(assistant.content === null || assistant.content === '', '无文本时 content 应为 null 或空串')
  assert.equal(assistant.tool_calls.length, 1)
  assert.deepEqual(assistant.tool_calls[0], { id: 'call_x', type: 'function', function: { name: 'ping', arguments: '{}' } })
  assert.deepEqual(body.messages[2], { role: 'tool', tool_call_id: 'call_x', content: 'pong' })
})

test('视觉模型：user 文本+图片 → content 数组含 image_url data URL', () => {
  const options = baseOptions({
    messages: [
      message('user', [
        { type: 'text', text: '图里是什么？' },
        {
          type: 'image',
          attachment: { attachmentId: 'att_1', mediaType: 'image/png', bytes: 3, width: 1, height: 1 },
        },
      ]),
    ],
  })
  const imageUrls = new Map([['att_1', 'data:image/png;base64,AQID']])
  const body = buildRequestBody(visionModel, options, { imageUrls })
  assert.equal(body.messages.length, 1)
  assert.equal(body.messages[0].role, 'user')
  assert.ok(Array.isArray(body.messages[0].content), '含图片时 user content 应为 parts 数组')
  assert.deepEqual(body.messages[0].content[0], { type: 'text', text: '图里是什么？' })
  assert.deepEqual(body.messages[0].content[1], { type: 'image_url', image_url: { url: 'data:image/png;base64,AQID' } })
})

test('非视觉模型：图片不进入请求体（不产生 image_url）', () => {
  const options = baseOptions({
    messages: [
      message('user', [
        { type: 'text', text: '看图' },
        { type: 'image', attachment: { attachmentId: 'att_1', mediaType: 'image/png', bytes: 3, width: 1, height: 1 } },
      ]),
    ],
  })
  const imageUrls = new Map([['att_1', 'data:image/png;base64,AQID']])
  const body = buildRequestBody(textModel, options, { imageUrls })
  const user = body.messages[0]
  assert.equal(user.role, 'user')
  const serialized = JSON.stringify(user)
  assert.equal(serialized.includes('image_url'), false, '非视觉模型不得携带 image_url')
  assert.equal(serialized.includes('base64'), false, '非视觉模型不得携带图片数据')
  if (Array.isArray(user.content)) {
    assert.equal(user.content.some((part) => part.type === 'image_url'), false)
  } else {
    assert.ok(String(user.content).includes('看图'))
  }
})

test('视觉模型但图片未解析（extra.imageUrls 缺失）时不产生无数据的 image_url', () => {
  const options = baseOptions({
    messages: [
      message('user', [
        { type: 'text', text: '看图' },
        { type: 'image', attachment: { attachmentId: 'att_missing', mediaType: 'image/png', bytes: 3, width: 1, height: 1 } },
      ]),
    ],
  })
  const body = buildRequestBody(visionModel, options, { imageUrls: new Map() })
  assert.equal(JSON.stringify(body).includes('image_url'), false)
})

test('工具请求转换：options.tools → [{type:function, function:{name,description,parameters}}]', () => {
  const parameters = {
    type: 'object',
    properties: { path: { type: 'string', description: '文件路径' } },
    required: ['path'],
    additionalProperties: false,
  }
  const options = baseOptions({
    tools: [
      { name: 'read_file', description: '读取文件内容', parameters },
      { name: 'noop', description: '', parameters: { type: 'object', properties: {} } },
    ],
  })
  const body = buildRequestBody(visionModel, options)
  assert.deepEqual(body.tools, [
    { type: 'function', function: { name: 'read_file', description: '读取文件内容', parameters } },
    { type: 'function', function: { name: 'noop', description: '', parameters: { type: 'object', properties: {} } } },
  ])
  assert.equal(body.tools[0].function.parameters, parameters, 'parameters 应原样透传')
})

test('思考档位（thinking=toggle）：off → chat_template_kwargs.enable_thinking=false；low → reasoning_effort=low；未指定则都不加', () => {
  const off = buildRequestBody(visionModel, baseOptions({ reasoningEffort: 'off' }))
  assert.deepEqual(off.chat_template_kwargs, { enable_thinking: false })
  assert.equal(off.reasoning_effort, undefined)

  const low = buildRequestBody(visionModel, baseOptions({ reasoningEffort: 'low' }))
  assert.equal(low.reasoning_effort, 'low')
  assert.equal(low.chat_template_kwargs, undefined)

  const none = buildRequestBody(visionModel, baseOptions())
  assert.equal(none.reasoning_effort, undefined)
  assert.equal(none.chat_template_kwargs, undefined)
})

test('思考档位（thinking=always/none）：不接受 off/low 的开关字段', () => {
  for (const model of [
    { ...textModel, thinking: 'always' },
    { ...textModel, thinking: 'none' },
  ]) {
    for (const reasoningEffort of ['off', 'low', undefined]) {
      const body = buildRequestBody(model, baseOptions({ reasoningEffort }))
      assert.equal(body.chat_template_kwargs, undefined, `${model.thinking}/${reasoningEffort} 不应带 chat_template_kwargs`)
      assert.equal(body.reasoning_effort, undefined, `${model.thinking}/${reasoningEffort} 不应带 reasoning_effort`)
    }
  }
})

test('options.system 与历史 system 合并为一条首条 system 消息', () => {
  const noSystem = buildRequestBody(visionModel, baseOptions({ system: '顶层系统提示' }))
  assert.deepEqual(noSystem.messages[0], { role: 'system', content: '顶层系统提示' })
  assert.deepEqual(noSystem.messages[1], { role: 'user', content: '你好' })

  const withSystem = buildRequestBody(
    visionModel,
    baseOptions({
      system: '顶层系统提示',
      messages: [
        message('system', [{ type: 'text', text: '历史 system 提示' }]),
        message('user', [{ type: 'text', text: '你好' }]),
      ],
    }),
  )
  assert.deepEqual(withSystem.messages.map((m) => m.role), ['system', 'user'])
  assert.equal(withSystem.messages[0].content, '顶层系统提示\n历史 system 提示')
})

test('中途出现的 system 消息会被移到请求开头（满足 llama.cpp Jinja 约束）', () => {
  const options = baseOptions({
    messages: [
      message('user', [{ type: 'text', text: '第一句' }]),
      message('system', [{ type: 'text', text: '系统提示词更新' }]),
      message('user', [{ type: 'text', text: '第二句' }]),
    ],
  })
  const body = buildRequestBody(visionModel, options)
  assert.deepEqual(body.messages.map((m) => m.role), ['system', 'user', 'user'])
  assert.equal(body.messages[0].content, '系统提示词更新')
  assert.equal(body.messages[1].content, '第一句')
  assert.equal(body.messages[2].content, '第二句')
})
