import { prepareImagesForVision, summarizePrepared } from './image-transcode.js'
import { isExternalModel } from './store.js'

export const PROVIDER_ID = 'local-native'
export const PROVIDER_NAME = '本地模型（llama.cpp）'

function textOf(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter((block) => block?.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('')
}

function errorFailure(code, message, status) {
  return { kind: 'error', failure: { message, code, ...(status === undefined ? {} : { status }) } }
}

function abortedFailure() {
  return { kind: 'aborted', failure: { message: 'aborted', code: 'ABORTED' } }
}

/**
 * Build the OpenAI-compatible request body for llama-server.
 * `extra.imageUrls` maps attachmentId -> data URL for images resolved by the caller.
 */
export function buildRequestBody(model, options, extra = {}) {
  const imageUrls = extra.imageUrls
  const systemTexts = []
  const rest = []
  const mapped = Array.isArray(options.messages) ? options.messages : []
  for (const message of mapped) {
    if (message === null || typeof message !== 'object') continue
    const role = String(message.role ?? 'user')
    const blocks = Array.isArray(message.content) ? message.content : []
    if (role === 'system' || role === 'developer') {
      const text = typeof message.content === 'string' ? message.content : textOf(blocks)
      if (text.length > 0) systemTexts.push(text)
      continue
    }
    if (role === 'assistant') {
      const textParts = []
      const toolCalls = []
      for (const block of blocks) {
        if (block?.type === 'text' && typeof block.text === 'string') {
          textParts.push(block.text)
        } else if (block?.type === 'tool-call') {
          toolCalls.push({
            id: String(block.id ?? ''),
            type: 'function',
            function: {
              name: String(block.name ?? ''),
              arguments: typeof block.arguments === 'string' ? block.arguments : JSON.stringify(block.arguments ?? {}),
            },
          })
        }
        // reasoning blocks are not replayed to llama-server
      }
      const text = textParts.join('')
      if (toolCalls.length === 0) {
        if (text.length > 0) rest.push({ role: 'assistant', content: text })
      } else {
        rest.push({ role: 'assistant', content: text.length > 0 ? text : null, tool_calls: toolCalls })
      }
      continue
    }
    if (role === 'tool') {
      const callId = String(message.toolCallId ?? message.source?.callId ?? '')
      const text = typeof message.content === 'string' ? message.content : textOf(blocks)
      const entry = { role: 'tool', tool_call_id: callId, content: text }
      if (message.isError === true) entry.content = text.length > 0 ? text : '工具调用失败'
      rest.push(entry)
      continue
    }
    // user (and anything unknown treated as user)
    const parts = []
    for (const block of blocks) {
      if (block?.type === 'text' && typeof block.text === 'string') {
        if (block.text.length > 0) parts.push({ type: 'text', text: block.text })
      } else if (block?.type === 'image' && model.vision) {
        const ref = block.attachment
        const raw = ref && imageUrls ? imageUrls.get(String(ref.attachmentId ?? '')) : undefined
        const urls = Array.isArray(raw) ? raw.filter((item) => typeof item === 'string' && item.length > 0) : (typeof raw === 'string' && raw.length > 0 ? [raw] : [])
        if (urls.length > 0) {
          for (const url of urls) parts.push({ type: 'image_url', image_url: { url } })
        } else {
          parts.push({ type: 'text', text: '[图片未附带：当前请求无法读取该图片]' })
        }
      }
    }
    if (parts.length === 0) {
      rest.push({ role: 'user', content: '' })
    } else if (parts.length === 1 && parts[0].type === 'text') {
      rest.push({ role: 'user', content: parts[0].text })
    } else {
      rest.push({ role: 'user', content: parts })
    }
  }
  if (typeof options.system === 'string' && options.system.length > 0) {
    systemTexts.unshift(options.system)
  }
  // llama.cpp's Jinja template requires every system message at the beginning.
  // DSH may emit system-prompt updates mid-history, so merge them into one leading system message.
  const messages = [
    ...(systemTexts.length > 0 ? [{ role: 'system', content: systemTexts.join('\n') }] : []),
    ...rest,
  ]

  const body = {
    model: isExternalModel(model) ? (model.remoteModel || model.id) : model.id,
    messages,
    stream: true,
    stream_options: { include_usage: true },
  }
  if (typeof options.temperature === 'number' && Number.isFinite(options.temperature)) {
    body.temperature = options.temperature
  }
  if (typeof options.maxTokens === 'number' && options.maxTokens > 0) {
    body.max_tokens = Math.trunc(options.maxTokens)
  } else if (model.maxTokens > 0) {
    body.max_tokens = model.maxTokens
  }
  if (Array.isArray(options.stop) && options.stop.length > 0) body.stop = options.stop
  if (Array.isArray(options.tools) && options.tools.length > 0) {
    body.tools = options.tools.map((tool) => ({
      type: 'function',
      function: {
        name: String(tool.name ?? ''),
        description: typeof tool.description === 'string' ? tool.description : '',
        parameters: tool.parameters && typeof tool.parameters === 'object' ? tool.parameters : { type: 'object', properties: {} },
      },
    }))
  }
  if (model.thinking === 'toggle') {
    if (options.reasoningEffort === 'off') {
      body.chat_template_kwargs = { enable_thinking: false }
    } else if (options.reasoningEffort === 'low') {
      body.reasoning_effort = 'low'
    }
  }
  return body
}

function parseUsage(raw) {
  const prompt = Number(raw?.prompt_tokens)
  const completion = Number(raw?.completion_tokens)
  const total = Number(raw?.total_tokens)
  const reasoning = Number(raw?.completion_tokens_details?.reasoning_tokens)
  return {
    inputTokens: Number.isFinite(prompt) ? prompt : 0,
    outputTokens: Number.isFinite(completion) ? completion : 0,
    totalTokens: Number.isFinite(total) ? total : (Number.isFinite(prompt) ? prompt : 0) + (Number.isFinite(completion) ? completion : 0),
    ...(Number.isFinite(reasoning) && reasoning > 0 ? { reasoningTokens: reasoning } : {}),
  }
}

/**
 * Translate a llama-server (OpenAI-compatible) SSE byte stream into DSH StreamChunks.
 * `byteStream` is an AsyncIterable of Uint8Array | string.
 */
export async function* translateSse(byteStream, options = {}) {
  const signal = options.signal
  let nextIndex = 0
  let textBlock = null
  let reasoningBlock = null
  const toolBlocks = new Map()
  let finishReason = null
  let usage = null
  let timings = null
  let streamError = null
  let buffer = ''
  let done = false

  const openText = function* () {
    if (textBlock !== null) return
    textBlock = { index: nextIndex++, text: '' }
    yield { type: 'block-start', index: textBlock.index, blockType: 'text' }
  }
  const openReasoning = function* () {
    if (reasoningBlock !== null) return
    reasoningBlock = { index: nextIndex++, text: '' }
    yield { type: 'block-start', index: reasoningBlock.index, blockType: 'reasoning' }
  }

  function handleEvent(raw) {
    const chunks = []
    const data = raw.trim()
    if (data.length === 0) return chunks
    if (data === '[DONE]') {
      done = true
      return chunks
    }
    let obj
    try {
      obj = JSON.parse(data)
    } catch {
      return chunks
    }
    if (obj?.error) {
      const message = typeof obj.error === 'string' ? obj.error : String(obj.error?.message ?? JSON.stringify(obj.error))
      streamError = { message, code: 'SERVER' }
      return chunks
    }
    if (obj?.usage && typeof obj.usage === 'object') usage = parseUsage(obj.usage)
    if (obj?.timings && typeof obj.timings === 'object') {
      const predictedPerSecond = Number(obj.timings.predicted_per_second)
      const promptPerSecond = Number(obj.timings.prompt_per_second)
      const predictedTokens = Number(obj.timings.predicted_n)
      const promptTokens = Number(obj.timings.prompt_n)
      const parsedTimings = {}
      if (Number.isFinite(predictedPerSecond) && predictedPerSecond > 0) parsedTimings.predictedPerSecond = predictedPerSecond
      if (Number.isFinite(promptPerSecond) && promptPerSecond > 0) parsedTimings.promptPerSecond = promptPerSecond
      if (Number.isFinite(predictedTokens) && predictedTokens > 0) parsedTimings.predictedTokens = predictedTokens
      if (Number.isFinite(promptTokens) && promptTokens > 0) parsedTimings.promptTokens = promptTokens
      if (Object.keys(parsedTimings).length > 0) timings = parsedTimings
    }
    const choice = Array.isArray(obj?.choices) ? obj.choices[0] : undefined
    if (!choice) return chunks
    const delta = choice.delta ?? {}

    const reasoningDelta = typeof delta.reasoning_content === 'string'
      ? delta.reasoning_content
      : (typeof delta.reasoning === 'string' ? delta.reasoning : '')
    if (reasoningDelta.length > 0) {
      chunks.push(...openReasoning())
      reasoningBlock.text += reasoningDelta
      chunks.push({ type: 'reasoning-delta', index: reasoningBlock.index, text: reasoningDelta })
    }
    const contentDelta = typeof delta.content === 'string' ? delta.content : ''
    if (contentDelta.length > 0) {
      chunks.push(...openText())
      textBlock.text += contentDelta
      chunks.push({ type: 'text-delta', index: textBlock.index, text: contentDelta })
    }
    if (Array.isArray(delta.tool_calls)) {
      for (let position = 0; position < delta.tool_calls.length; position++) {
        const tc = delta.tool_calls[position] ?? {}
        const key = Number.isInteger(tc.index) ? tc.index : position
        let state = toolBlocks.get(key)
        if (!state) {
          const blockIndex = nextIndex++
          state = {
            index: blockIndex,
            key,
            id: typeof tc.id === 'string' && tc.id.length > 0 ? tc.id : `call_${blockIndex}_${key}`,
            name: typeof tc.function?.name === 'string' ? tc.function.name : '',
            args: '',
            started: false,
          }
          toolBlocks.set(key, state)
        } else {
          if (typeof tc.id === 'string' && tc.id.length > 0) state.id = tc.id
          if (state.name.length === 0 && typeof tc.function?.name === 'string') state.name = tc.function.name
        }
        const argsDelta = typeof tc.function?.arguments === 'string' ? tc.function.arguments : ''
        if (!state.started) {
          state.started = true
          chunks.push({ type: 'block-start', index: state.index, blockType: 'tool-call' })
        }
        state.args += argsDelta
        chunks.push({
          type: 'tool-call-delta',
          index: state.index,
          id: state.id,
          ...(state.name.length > 0 ? { name: state.name } : {}),
          argumentsDelta: argsDelta,
        })
      }
    }
    if (typeof choice.finish_reason === 'string' && choice.finish_reason.length > 0) {
      finishReason = choice.finish_reason
    }
    return chunks
  }

  let streamThrow = null
  const decoder = new TextDecoder()
  try {
    outer: for await (const part of byteStream) {
      if (signal?.aborted) break
      buffer += typeof part === 'string' ? part : decoder.decode(part, { stream: true })
      let newline = buffer.indexOf('\n')
      while (newline >= 0) {
        const line = buffer.slice(0, newline).replace(/\r$/, '')
        buffer = buffer.slice(newline + 1)
        if (line.startsWith('data:')) {
          for (const chunk of handleEvent(line.slice(5))) yield chunk
          if (done) break outer
        }
        newline = buffer.indexOf('\n')
      }
    }
    if (!done) {
      buffer += typeof decoder.decode === 'function' ? decoder.decode() : ''
      if (buffer.trim().length > 0) {
        for (const line of buffer.split('\n')) {
          const clean = line.replace(/\r$/, '')
          if (clean.startsWith('data:')) {
            for (const chunk of handleEvent(clean.slice(5))) yield chunk
            if (done) break
          }
        }
      }
    }
  } catch (error) {
    if (!signal?.aborted) {
      streamThrow = error
    }
  }

  // Close open blocks in index order so block-start/block-end stay paired.
  const closers = []
  if (textBlock !== null) {
    closers.push({ index: textBlock.index, chunk: { type: 'block-end', index: textBlock.index, block: { type: 'text', text: textBlock.text } } })
  }
  if (reasoningBlock !== null) {
    closers.push({ index: reasoningBlock.index, chunk: { type: 'block-end', index: reasoningBlock.index, block: { type: 'reasoning', text: reasoningBlock.text } } })
  }
  for (const state of toolBlocks.values()) {
    closers.push({
      index: state.index,
      chunk: {
        type: 'block-end',
        index: state.index,
        block: { type: 'tool-call', id: state.id, name: state.name, arguments: state.args },
      },
    })
  }
  closers.sort((a, b) => a.index - b.index)
  for (const item of closers) yield item.chunk

  yield { type: 'usage', usage: usage ?? { inputTokens: 0, outputTokens: 0, totalTokens: 0 }, ...(timings ? { timings } : {}) }

  if (signal?.aborted) {
    yield { type: 'finish', reason: abortedFailure() }
    return
  }
  if (streamThrow !== null) {
    yield { type: 'finish', reason: errorFailure('TRANSPORT', `与 llama-server 的连接中断：${streamThrow?.message ?? streamThrow}`) }
    return
  }
  if (streamError !== null) {
    yield { type: 'finish', reason: errorFailure(streamError.code, streamError.message) }
    return
  }
  const opened = closers.length > 0
  if (!opened && (finishReason === null || finishReason === 'stop')) {
    yield { type: 'finish', reason: errorFailure('EMPTY_RESPONSE', 'llama-server 返回了空响应（没有任何内容块）') }
    return
  }
  const mapped = finishReason === 'length'
    ? { kind: 'max-tokens' }
    : finishReason === 'tool_calls'
      ? { kind: 'tool-calls' }
      : { kind: 'stop' }
  yield { type: 'finish', reason: mapped }
}

function classifyHttpError(status, bodyText) {
  const text = String(bodyText ?? '')
  if (status === 400 && /context|n_ctx|too many tokens|exceeds/i.test(text)) return 'CONTEXT_WINDOW_EXCEEDED'
  if (status === 401 || status === 403) return 'AUTH'
  if (status === 404) return 'MODEL_UNSUPPORTED'
  if (status === 408 || status === 504) return 'TIMEOUT'
  return 'SERVER'
}

export function createAdapter(deps) {
  const listModels = () => (typeof deps.listModels === 'function' ? deps.listModels() : [])
  const getModel = (id) => (typeof deps.getModel === 'function' ? deps.getModel(id) : listModels().find((m) => m.id === id))
  const ensureRunning = deps.ensureRunning

  function modalities(model) {
    return model.vision ? ['text', 'image'] : ['text']
  }

  return {
    providerInfo(provider) {
      return { id: provider, name: PROVIDER_NAME }
    },

    // LlmAdapter 基类的这些方法在鸭子类型适配器上不会自动继承，必须显式实现。
    providerRetryPolicy(_provider) {
      return undefined
    },

    imageRequestPricing(_provider, _model) {
      return undefined
    },

    imageRequestTarget(_provider, _model, image) {
      return {
        width: image.width,
        height: image.height,
        maxImageBytes: image.bytes,
        imageTargetBytes: image.bytes,
      }
    },

    async prepareCall(provider, model, signal) {
      return {
        model: await this.resolveModel(provider, model, signal),
        stream: (options) => this.stream(options),
      }
    },

    async listModels(provider) {
      return listModels().map((model) => ({
        provider,
        id: model.id,
        name: model.name,
        description: isExternalModel(model)
          ? `外部模型 · ${model.baseUrl} · 上下文 ${model.contextWindow}`
          : (model.vision ? `本地模型 · 视觉 · 上下文 ${model.contextWindow}` : `本地模型 · 上下文 ${model.contextWindow}`),
        inputModalities: modalities(model),
      }))
    },

    async resolveModel(provider, id) {
      const model = getModel(id)
      if (!model) {
        return { provider, id, name: id, inputModalities: ['text'], context: { contextWindow: 8192 }, defaultMaxTokens: 1024 }
      }
      const resolved = {
        provider,
        id: model.id,
        name: model.name,
        inputModalities: modalities(model),
        context: { contextWindow: model.contextWindow },
        defaultMaxTokens: model.maxTokens,
      }
      if (model.thinking === 'toggle') {
        resolved.reasoning = {
          efforts: [
            { id: 'off', name: '关闭思考' },
            { id: 'low', name: '轻度思考' },
          ],
          defaultEffort: 'off',
        }
      }
      return resolved
    },

    async *stream(options) {
      const model = getModel(options.model)
      if (!model) {
        yield { type: 'finish', reason: errorFailure('UNKNOWN_MODEL', `未知的本地模型：${options.model}`) }
        return
      }
      let target
      try {
        target = await ensureRunning(model.id)
      } catch (error) {
        yield { type: 'finish', reason: errorFailure('SERVER', String(error?.message ?? error)) }
        return
      }
      if (typeof deps.touch === 'function') deps.touch(model.id)

      const imageLog = typeof deps.log === 'function' ? deps.log : () => {}
      const imageUrls = new Map()
      let imageBlocks = 0
      for (const message of Array.isArray(options.messages) ? options.messages : []) {
        for (const block of Array.isArray(message?.content) ? message.content : []) {
          if (block?.type === 'image') imageBlocks += 1
        }
      }
      if (imageBlocks > 0 && !model.vision) {
        imageLog(`[vision] model=${model.id} 不支持图片输入，${imageBlocks} 个图片块被忽略`)
      } else if (imageBlocks > 0 && !(deps.attachments && typeof deps.attachments.readImage === 'function')) {
        imageLog(`[vision] model=${model.id} attachments 服务不可用，${imageBlocks} 个图片块无法读取`)
      }
      if (model.vision && deps.attachments && typeof deps.attachments.readImage === 'function') {
        for (const message of Array.isArray(options.messages) ? options.messages : []) {
          for (const block of Array.isArray(message?.content) ? message.content : []) {
            if (block?.type !== 'image' || !block.attachment) continue
            const key = String(block.attachment.attachmentId ?? '')
            if (key.length === 0 || imageUrls.has(key)) continue
            try {
              const read = await deps.attachments.readImage(block.attachment, options.signal)
              const mediaType = String(read?.mediaType ?? read?.ref?.mediaType ?? block.attachment.mediaType ?? 'image/png')
              const bytes = read?.data instanceof Uint8Array ? read.data : new Uint8Array(read?.data ?? [])
              const prepared = await prepareImagesForVision(bytes, mediaType)
              const urls = prepared.images.map((img) => `data:${img.mediaType};base64,${Buffer.from(img.data).toString('base64')}`)
              imageUrls.set(key, urls)
              imageLog(`[vision] model=${model.id} attachment=${key.slice(0, 20)} ${summarizePrepared(prepared)} dataUrls=${urls.length}`)
            } catch (error) {
              imageLog(`[vision] model=${model.id} attachment=${key.slice(0, 20)} 图片处理失败: ${error instanceof Error ? error.message : String(error)}`)
              /* leave missing; buildRequestBody emits a placeholder */
            }
          }
        }
      }

      const body = buildRequestBody(model, options, { imageUrls })
      const url = target.baseUrl
        ? `${String(target.baseUrl).replace(/\/+$/, '')}/chat/completions`
        : `http://127.0.0.1:${target.port}/v1/chat/completions`
      const reqStartedAt = Date.now()
      const recordRequest = (metrics) => {
        if (typeof deps.recordRequest !== 'function') return
        try {
          deps.recordRequest(model.id, {
            at: new Date(reqStartedAt).toISOString(),
            ...metrics,
          })
        } catch {
          /* 性能历史不能影响正常对话 */
        }
      }
      let response
      try {
        response = await fetch(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
          signal: options.signal,
        })
      } catch (error) {
        if (options.signal?.aborted) {
          const message = 'aborted'
          recordRequest({ durationMs: Date.now() - reqStartedAt, ttftMs: null, tokensPerSec: null, inputTokens: 0, outputTokens: 0, finishKind: 'aborted', error: message })
          yield { type: 'finish', reason: abortedFailure() }
        } else {
          const message = `无法连接 llama-server（${url}）：${error?.message ?? error}`
          recordRequest({ durationMs: Date.now() - reqStartedAt, ttftMs: null, tokensPerSec: null, inputTokens: 0, outputTokens: 0, finishKind: 'error', error: message })
          yield { type: 'finish', reason: errorFailure('TRANSPORT', message) }
        }
        return
      }
      if (!response.ok) {
        const text = await response.text().catch(() => '')
        const code = classifyHttpError(response.status, text)
        const message = `llama-server 返回 ${response.status}：${text.slice(0, 500)}`
        recordRequest({ durationMs: Date.now() - reqStartedAt, ttftMs: null, tokensPerSec: null, inputTokens: 0, outputTokens: 0, finishKind: 'error', error: message })
        yield { type: 'finish', reason: errorFailure(code, message, response.status) }
        return
      }
      if (!response.body) {
        const message = 'llama-server 响应没有可读的流'
        recordRequest({ durationMs: Date.now() - reqStartedAt, ttftMs: null, tokensPerSec: null, inputTokens: 0, outputTokens: 0, finishKind: 'error', error: message })
        yield { type: 'finish', reason: errorFailure('INVALID_RESPONSE', message) }
        return
      }
      let firstTokenAt = null
      let usageInfo = null
      let timingsInfo = null
      let finishKind = 'stop'
      let finishError = null
      for await (const chunk of translateSse(response.body, { signal: options.signal })) {
        if (
          firstTokenAt === null &&
          (chunk.type === 'text-delta' || chunk.type === 'reasoning-delta' || chunk.type === 'tool-call-delta')
        ) {
          firstTokenAt = Date.now()
        }
        if (chunk.type === 'usage') {
          usageInfo = chunk.usage ?? null
          timingsInfo = chunk.timings ?? null
        }
        if (chunk.type === 'finish') {
          finishKind = chunk.reason?.kind ?? 'stop'
          if (chunk.reason?.kind === 'error') finishError = chunk.reason?.failure?.message ?? 'llama-server 请求失败'
        }
        yield chunk
      }
      const endedAt = Date.now()
      const inputTokens = Number.isFinite(usageInfo?.inputTokens) ? usageInfo.inputTokens : 0
      const outputTokens = Number.isFinite(usageInfo?.outputTokens) ? usageInfo.outputTokens : 0
      const totalTokens = Number.isFinite(usageInfo?.totalTokens) ? usageInfo.totalTokens : inputTokens + outputTokens
      let tokensPerSec = null
      if (Number.isFinite(timingsInfo?.predictedPerSecond) && timingsInfo.predictedPerSecond > 0) {
        tokensPerSec = timingsInfo.predictedPerSecond
      } else if (outputTokens > 0 && firstTokenAt !== null && endedAt > firstTokenAt) {
        tokensPerSec = outputTokens / ((endedAt - firstTokenAt) / 1000)
      }
      recordRequest({
        durationMs: endedAt - reqStartedAt,
        ttftMs: firstTokenAt !== null ? firstTokenAt - reqStartedAt : null,
        tokensPerSec,
        inputTokens,
        outputTokens,
        totalTokens,
        finishKind,
        error: finishError,
      })
    },
  }
}

