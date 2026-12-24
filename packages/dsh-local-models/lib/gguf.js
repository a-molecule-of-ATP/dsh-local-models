import fs from 'node:fs'

const GGUF_MAGIC = 0x46554747
const MAX_HEADER_BYTES = 32 * 1024 * 1024

const TYPE_SIZE = {
  0: 1, // UINT8
  1: 1, // INT8
  2: 2, // UINT16
  3: 2, // INT16
  4: 4, // UINT32
  5: 4, // INT32
  6: 4, // FLOAT32
  7: 1, // BOOL
  10: 8, // UINT64
  11: 8, // INT64
  12: 8, // FLOAT64
}

const metadataCache = new Map()

class Cursor {
  constructor(buffer) {
    this.buffer = buffer
    this.offset = 0
  }

  need(count) {
    if (this.offset + count > this.buffer.length) throw new Error('GGUF header truncated')
  }

  u8() {
    this.need(1)
    return this.buffer.readUInt8(this.offset++)
  }

  u16() {
    this.need(2)
    const value = this.buffer.readUInt16LE(this.offset)
    this.offset += 2
    return value
  }

  u32() {
    this.need(4)
    const value = this.buffer.readUInt32LE(this.offset)
    this.offset += 4
    return value
  }

  u64() {
    this.need(8)
    const value = this.buffer.readBigUInt64LE(this.offset)
    this.offset += 8
    return Number(value)
  }

  string() {
    const length = this.u64()
    this.need(length)
    const value = this.buffer.toString('utf8', this.offset, this.offset + length)
    this.offset += length
    return value
  }

  skipBytes(count) {
    this.need(count)
    this.offset += count
  }

  skipValue(type, depth = 0) {
    if (depth > 4) throw new Error('GGUF metadata nesting too deep')
    if (type === 8) {
      this.skipBytes(this.u64())
      return
    }
    if (type === 9) {
      const elementType = this.u32()
      const count = this.u64()
      if (count > 10_000_000) throw new Error('GGUF metadata array too large')
      for (let i = 0; i < count; i++) this.skipValue(elementType, depth + 1)
      return
    }
    const size = TYPE_SIZE[type]
    if (size === undefined) throw new Error(`unknown GGUF metadata type ${type}`)
    this.skipBytes(size)
  }
}

function parseHeader(buffer) {
  const cursor = new Cursor(buffer)
  if (cursor.u32() !== GGUF_MAGIC) throw new Error('not a GGUF file')
  const version = cursor.u32()
  if (version < 2 || version > 3) throw new Error(`unsupported GGUF version ${version}`)
  cursor.u64() // tensor count
  const metadataCount = cursor.u64()
  if (metadataCount > 1_000_000) throw new Error('GGUF metadata count too large')
  const values = {}
  for (let i = 0; i < metadataCount; i++) {
    const key = cursor.string()
    const type = cursor.u32()
    if (type === 8) {
      values[key] = cursor.string()
    } else if (type === 7) {
      values[key] = cursor.u8() !== 0
    } else if (type === 0) {
      values[key] = cursor.u8()
    } else if (type === 1) {
      values[key] = cursor.buffer.readInt8(cursor.offset)
      cursor.offset += 1
    } else if (type === 2) {
      values[key] = cursor.u16()
    } else if (type === 3) {
      values[key] = cursor.buffer.readInt16LE(cursor.offset)
      cursor.offset += 2
    } else if (type === 4) {
      values[key] = cursor.u32()
    } else if (type === 5) {
      values[key] = cursor.buffer.readInt32LE(cursor.offset)
      cursor.offset += 4
    } else if (type === 6) {
      values[key] = cursor.buffer.readFloatLE(cursor.offset)
      cursor.offset += 4
    } else if (type === 10) {
      values[key] = cursor.u64()
    } else if (type === 11) {
      const big = cursor.buffer.readBigInt64LE(cursor.offset)
      cursor.offset += 8
      values[key] = Number(big)
    } else if (type === 12) {
      values[key] = cursor.buffer.readDoubleLE(cursor.offset)
      cursor.offset += 8
    } else {
      cursor.skipValue(type)
    }
  }
  return values
}

export function readGgufMetadata(file) {
  const stat = fs.statSync(file)
  const cacheKey = `${file}\n${stat.size}\n${stat.mtimeMs}`
  const cached = metadataCache.get(cacheKey)
  if (cached) return cached
  const fd = fs.openSync(file, 'r')
  try {
    const want = Math.min(stat.size, MAX_HEADER_BYTES)
    const buffer = Buffer.allocUnsafe(want)
    fs.readSync(fd, buffer, 0, want, 0)
    const raw = parseHeader(buffer)
    const architecture = String(raw['general.architecture'] ?? '')
    const pick = (...keys) => {
      for (const key of keys) {
        const value = raw[key]
        if (typeof value === 'number' && Number.isFinite(value)) return value
      }
      return undefined
    }
    const result = {
      file,
      bytes: stat.size,
      architecture,
      blockCount: pick(`${architecture}.block_count`, `${architecture}.block_count_kv`),
      headCount: pick(`${architecture}.attention.head_count`),
      headCountKv: pick(`${architecture}.attention.head_count_kv`),
      keyLength: pick(`${architecture}.attention.key_length`),
      valueLength: pick(`${architecture}.attention.value_length`),
      embeddingLength: pick(`${architecture}.embedding_length`),
      contextLength: pick(`${architecture}.context_length`),
      raw,
    }
    metadataCache.set(cacheKey, result)
    return result
  } finally {
    fs.closeSync(fd)
  }
}

/** 导入草稿的上下文窗口上下限（与 validateModel 的 2048–1048576 对齐；默认封顶 32768）。 */
export const IMPORT_MIN_CONTEXT = 2048
export const IMPORT_MAX_CONTEXT = 32768

/**
 * 从已解析的 GGUF 原始元数据推导能力：
 * - chatTemplate：是否存在非空 tokenizer.chat_template
 * - thinking：R1 名称/架构 → always；模板或元数据出现思考开关/推理内容线索 → toggle；否则 none
 * - reasoningContent：模板声明 reasoning_content 或模型为 R1
 * - toolCall：模板含 tool_call / tool_calls / function_call
 */
export function deriveGgufCapabilities(metadata) {
  const raw = metadata?.raw && typeof metadata.raw === 'object' ? metadata.raw : {}
  const architecture = String(metadata?.architecture ?? raw['general.architecture'] ?? '').trim()
  const name = String(raw['general.name'] ?? '').trim()
  const templateRaw = typeof raw['tokenizer.chat_template'] === 'string' ? raw['tokenizer.chat_template'] : ''
  const chatTemplate = templateRaw.trim().length > 0
  const hints = []
  for (const [key, value] of Object.entries(raw)) {
    hints.push(key)
    if (typeof value === 'string') hints.push(value.slice(0, 65536))
    else if (typeof value === 'boolean' || typeof value === 'number') hints.push(String(value))
  }
  const text = hints.join('\n').toLowerCase()
  const templateLower = templateRaw.slice(0, 65536).toLowerCase()
  const nameLower = name.toLowerCase()
  const isR1 = /deepseek[-_ ]?r1/.test(text) || /(^|[^a-z0-9])r1([^a-z0-9]|$)/.test(nameLower)
  const thinkHint = /enable_thinking|reasoning_content|reasoning_effort|thinking/.test(text)
  const thinking = isR1 ? 'always' : (thinkHint ? 'toggle' : 'none')
  const reasoningContent = isR1 || /reasoning_content/.test(templateLower)
  const toolCall = /tool_call|tool_calls|function_call/.test(templateLower)
  const contextLength = Number.isFinite(Number(metadata?.contextLength)) && Number(metadata.contextLength) > 0
    ? Math.trunc(Number(metadata.contextLength))
    : null
  return {
    architecture,
    name: name || null,
    chatTemplate,
    thinking,
    reasoning: thinking !== 'none',
    reasoningContent,
    toolCall,
    contextLength,
  }
}

/** 导入草稿上下文窗口：元数据有值则夹到 [2048, 32768]，缺失按 32768。 */
export function suggestImportContextWindow(contextLength, { min = IMPORT_MIN_CONTEXT, max = IMPORT_MAX_CONTEXT } = {}) {
  const value = Number(contextLength)
  if (!Number.isFinite(value) || value <= 0) return max
  return Math.max(min, Math.min(max, Math.trunc(value)))
}

export function ggufCacheStats() {
  return { entries: metadataCache.size }
}

const MIB = 1024 * 1024
const SAFETY_MIB = 128

function fileBytes(file) {
  try {
    return fs.statSync(file).size
  } catch {
    return 0
  }
}

/**
 * 空闲显存基线：切换本地模型时会先停掉当前模型，因此做预算/建议上下文时应把
 * 本插件自己正在运行的模型估算占用加回空闲值；其他程序占用仍照常扣除。
 * gpu 缺字段或非法时返回 null，由调用方降级。
 */
export function idleFreeMiB(gpu, runningFootprintMiB = 0) {
  const total = Number(gpu?.totalMiB)
  const free = Number(gpu?.freeMiB)
  if (!Number.isFinite(total) || !Number.isFinite(free) || total <= 0) return null
  const safeFree = Math.min(total, Math.max(0, free))
  const footprint = Number(runningFootprintMiB)
  const usedByLocal = Number.isFinite(footprint) && footprint > 0 ? footprint : 0
  return Math.round(Math.min(total, safeFree + usedByLocal))
}

/**
 * 计算预算基准：把 runningModel（本插件托管的运行中模型）的估算占用加回空闲显存。
 * 返回的 gpu 仅用于 estimateModelVram；界面引擎卡仍应展示实时 gpu。
 */
export function budgetBasis(gpu, runningModel = null) {
  const liveFreeMiB = gpu?.freeMiB ?? null
  if (!gpu) {
    return { gpu: null, basisFreeMiB: null, liveFreeMiB, runningFootprintMiB: 0 }
  }
  let runningFootprintMiB = 0
  if (runningModel) {
    const footprint = estimateModelVram(runningModel, { totalMiB: gpu.totalMiB, freeMiB: gpu.totalMiB })
    runningFootprintMiB = Number(footprint?.estimatedMiB) || 0
  }
  const basisFreeMiB = idleFreeMiB(gpu, runningFootprintMiB)
  return {
    gpu: basisFreeMiB === null ? gpu : { ...gpu, freeMiB: basisFreeMiB },
    basisFreeMiB,
    liveFreeMiB,
    runningFootprintMiB,
  }
}

/**
 * Estimate full-offload VRAM for a model. Qwen3.5 uses hybrid attention:
 * only every `full_attention_interval` layers own a KV cache.
 */
export function estimateModelVram(model, gpu = null) {
  const contextWindow = Math.max(2048, Number(model.contextWindow) || 32768)
  const kvType = model.kvType === 'f16' ? 'f16' : 'q8_0'
  const bytesPerElement = kvType === 'f16' ? 2 : 1
  let metadata
  try {
    metadata = readGgufMetadata(model.gguf)
  } catch (error) {
    return {
      estimatedMiB: null,
      weightsMiB: null,
      kvMiB: null,
      safetyMiB: SAFETY_MIB,
      freeMiB: gpu?.freeMiB ?? null,
      totalMiB: gpu?.totalMiB ?? null,
      fits: null,
      headroomMiB: null,
      suggestedContextWindow: null,
      confidence: 'unknown',
      note: `无法读取 GGUF 元数据：${error?.message ?? error}`,
    }
  }

  const weightsBytes = fileBytes(model.gguf) + (model.mmproj ? fileBytes(model.mmproj) : 0)
  const interval = Number(metadata.raw?.[`${metadata.architecture}.full_attention_interval`])
  const fullAttentionLayers = Number.isFinite(interval) && interval > 0
    ? Math.ceil((metadata.blockCount ?? 0) / interval)
    : (metadata.blockCount ?? 0)
  const headCountKv = metadata.headCountKv ?? 0
  const headDim = metadata.keyLength ?? metadata.valueLength ?? (
    metadata.headCount && metadata.embeddingLength ? metadata.embeddingLength / metadata.headCount : 0
  )
  const kvDim = headCountKv * headDim
  const kvBytesPerToken = 2 * fullAttentionLayers * kvDim * bytesPerElement
  const kvBytes = kvBytesPerToken * contextWindow
  const weightsMiB = Math.ceil(weightsBytes / MIB)
  const kvMiB = Math.ceil(kvBytes / MIB)
  const safetyMiB = SAFETY_MIB + (model.mmproj ? 512 : 0)
  const estimatedMiB = weightsMiB + kvMiB + safetyMiB
  const freeMiB = gpu?.freeMiB ?? null
  const fits = freeMiB === null ? null : estimatedMiB <= freeMiB
  const headroomMiB = freeMiB === null ? null : freeMiB - estimatedMiB

  let suggestedContextWindow = contextWindow
  if (fits === false && kvBytesPerToken > 0 && freeMiB !== null) {
    const availableForKv = freeMiB - weightsMiB - safetyMiB
    const maxTokens = Math.floor(availableForKv / kvBytesPerToken)
    const stepped = Math.floor(maxTokens / 1024) * 1024
    suggestedContextWindow = Math.max(2048, Math.min(contextWindow, stepped))
  }

  const architectureNote = metadata.architecture === 'qwen35' && Number.isFinite(interval) && interval > 0
    ? `Qwen3.5 混合注意力：${metadata.blockCount} 层中 ${fullAttentionLayers} 层占用 KV`
    : `${fullAttentionLayers} 层 KV`

  return {
    estimatedMiB,
    weightsMiB,
    kvMiB,
    safetyMiB: SAFETY_MIB + (model.mmproj ? 512 : 0),
    freeMiB,
    totalMiB: gpu?.totalMiB ?? null,
    fits,
    headroomMiB,
    suggestedContextWindow,
    confidence: metadata.blockCount && headCountKv && headDim ? 'high' : 'low',
    kvType,
    architectureNote,
    ...(fits === false ? { note: `预计超出空闲显存 ${Math.abs(headroomMiB)} MiB` } : {}),
  }
}
