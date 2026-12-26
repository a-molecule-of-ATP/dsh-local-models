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
 * - nativeToolTemplate：模板自带 `{% if tools %}` 声明块；缺失时 llama.cpp 会退化并无法发起真实工具调用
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
  const nativeToolTemplate = /\{%-?\s*if\s+tools\b/i.test(templateRaw)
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
    nativeToolTemplate,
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
const CONTEXT_MAX = 1048576
const FIT_ALIGN_TOKENS = 1024
const WDDM_MIN_MIB = 500
const WDDM_MAX_MIB = 800
const WDDM_RATIO = 0.08
const WDDM_FALLBACK_MIB = 640
// 未实测校准时，静态估算的驱动/计算缓冲与瞬时显存波动存在误差；启动判定放宽约 2.5% 总显存（128–384 MiB）。
// 一旦有 llama-server 日志实测校准，容差归零，严格按实测值拦截。
const UNCALIBRATED_TOLERANCE_RATIO = 0.025
const UNCALIBRATED_TOLERANCE_MIN_MIB = 128
const UNCALIBRATED_TOLERANCE_MAX_MIB = 384
// 不同后端的基础驱动/运行时开销（多硬件预留：不写死 NVIDIA/CUDA，未知后端走保守值）。
const DRIVER_PROFILES_MIB = { cuda: 224, rocm: 300, vulkan: 220, metal: 180, cpu: 0, unknown: 224 }
const COMPUTE_MIN_MIB = 500
const COMPUTE_MAX_MIB = 1000
const COMPUTE_BASE_MIB = 560
const COMPUTE_PER_PARALLEL_MIB = 128
const COMPUTE_FA_OFF_MIB = 128
const COMPUTE_BATCH_BASE = 2048
const COMPUTE_BATCH_STEP = 2048
const COMPUTE_BATCH_STEP_MIB = 128
const COMPUTE_UBATCH_BASE = 512
const COMPUTE_UBATCH_STEP = 512
const COMPUTE_UBATCH_STEP_MIB = 64
const VISION_EXTRA_MIB = 384

function finitePositive(value) {
  const num = Number(value)
  return Number.isFinite(num) && num > 0 ? num : null
}

function clamp(num, min, max) {
  return Math.min(max, Math.max(min, num))
}

/** 推断 GPU 后端（用于选择驱动开销档位；gpu 可来自 nvidia-smi 或未来其它探测器）。 */
export function inferGpuBackend(gpu) {
  if (typeof gpu?.backend === 'string' && gpu.backend.trim().length > 0) return gpu.backend.trim().toLowerCase()
  const name = String(gpu?.name ?? '').toLowerCase()
  if (/nvidia|geforce|rtx|gtx|quadro|tesla/.test(name)) return 'cuda'
  if (/amd|radeon|instinct/.test(name)) return 'rocm'
  if (/intel|arc/.test(name)) return 'vulkan'
  if (/apple|\bm[1-4]\b/.test(name)) return 'metal'
  return 'unknown'
}

/** WDDM / 系统占用安全余量：约 8% 总显存，限制在 500–800 MiB（无显存信息时取 640）。 */
export function wddmSafetyMiB(gpu) {
  const total = finitePositive(gpu?.totalMiB)
  if (total === null) return WDDM_FALLBACK_MIB
  return Math.round(clamp(total * WDDM_RATIO, WDDM_MIN_MIB, WDDM_MAX_MIB))
}

/** 未校准时的启动判定容差；校准后为 0。 */
export function toleranceMiB(gpu, calibrated = false) {
  if (calibrated) return 0
  const total = finitePositive(gpu?.totalMiB)
  if (total === null) return UNCALIBRATED_TOLERANCE_MIN_MIB
  return Math.round(clamp(total * UNCALIBRATED_TOLERANCE_RATIO, UNCALIBRATED_TOLERANCE_MIN_MIB, UNCALIBRATED_TOLERANCE_MAX_MIB))
}

/** 从 extraArgs 读取 `-b 4096` / `--batch-size=4096` 这类数值参数。 */
export function extraArgNumber(extraArgs, names) {
  if (!Array.isArray(extraArgs)) return null
  const tokens = extraArgs.map((item) => String(item ?? '').trim())
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index]
    for (const name of names) {
      if (token === name) {
        const next = finitePositive(tokens[index + 1])
        if (next !== null) return next
      } else if (token.startsWith(name + '=')) {
        const next = finitePositive(token.slice(name.length + 1))
        if (next !== null) return next
      }
    }
  }
  return null
}

/** 计算缓冲：基线 640 MiB，随 -np、Flash Attention 关闭、batch/ubatch 增大而上升，封顶 1000。 */
export function computeOverheadMiB(model) {
  const parallel = clamp(Math.trunc(Number(model?.parallel) || 1), 1, 8)
  const batch = extraArgNumber(model?.extraArgs, ['-b', '--batch-size']) ?? COMPUTE_BATCH_BASE
  const ubatch = extraArgNumber(model?.extraArgs, ['-ub', '--ubatch-size']) ?? COMPUTE_UBATCH_BASE
  let value = COMPUTE_BASE_MIB + (parallel - 1) * COMPUTE_PER_PARALLEL_MIB
  if (model?.flashAttention === 'off') value += COMPUTE_FA_OFF_MIB
  if (batch > COMPUTE_BATCH_BASE) value += Math.ceil((batch - COMPUTE_BATCH_BASE) / COMPUTE_BATCH_STEP) * COMPUTE_BATCH_STEP_MIB
  if (ubatch > COMPUTE_UBATCH_BASE) value += Math.ceil((ubatch - COMPUTE_UBATCH_BASE) / COMPUTE_UBATCH_STEP) * COMPUTE_UBATCH_STEP_MIB
  return Math.round(clamp(value, COMPUTE_MIN_MIB, COMPUTE_MAX_MIB))
}

/** 视觉额外开销：开启视觉（或绑定 mmproj）时包含图像编码与投影计算缓冲。 */
export function visionOverheadMiB(model) {
  const hasProjector = typeof model?.mmproj === 'string' && model.mmproj.trim().length > 0
  return model?.vision === true || hasProjector ? VISION_EXTRA_MIB : 0
}

/** 固定开销（不含 KV）：驱动基础 + 计算缓冲 + 视觉额外 + 安全余量。 */
export function fixedOverhead(model, gpu) {
  const backend = inferGpuBackend(gpu)
  const driverMiB = DRIVER_PROFILES_MIB[backend] ?? DRIVER_PROFILES_MIB.unknown
  const computeMiB = computeOverheadMiB(model)
  const visionMiB = visionOverheadMiB(model)
  const runtimeMiB = driverMiB + computeMiB + visionMiB
  const safetyMiB = wddmSafetyMiB(gpu)
  return { backend, driverMiB, computeMiB, visionMiB, runtimeMiB, safetyMiB }
}

function hardwareSummary(gpu, backend) {
  return {
    backend,
    vendor: String(gpu?.vendor ?? (backend === 'cuda' ? 'nvidia' : backend)),
    name: gpu?.name ?? null,
    totalMiB: gpu?.totalMiB ?? null,
    freeMiB: gpu?.freeMiB ?? null,
    unifiedMemory: gpu?.unified === true || gpu?.unifiedMemory === true,
    deviceCount: finitePositive(gpu?.deviceCount) ?? (gpu ? 1 : 0),
    multiDevice: gpu?.multiDevice === true,
  }
}

/** 校准签名：只有这些参数变化时才复用实测日志值。 */
export function calibrationSignature(model) {
  const contextWindow = Math.trunc(Number(model?.contextWindow) || 0)
  const kvType = model?.kvType === 'f16' ? 'f16' : 'q8_0'
  const parallel = Math.trunc(Number(model?.parallel) || 1)
  const flash = String(model?.flashAttention ?? 'on')
  const hasProjector = typeof model?.mmproj === 'string' && model.mmproj.trim().length > 0
  const vision = model?.vision === true || hasProjector ? 1 : 0
  const fit = model?.fit === true ? 1 : 0
  const ngl = Math.trunc(Number(model?.ngl ?? 99))
  const batch = extraArgNumber(model?.extraArgs, ['-b', '--batch-size']) ?? COMPUTE_BATCH_BASE
  const ubatch = extraArgNumber(model?.extraArgs, ['-ub', '--ubatch-size']) ?? COMPUTE_UBATCH_BASE
  return `ctx${contextWindow}|kv${kvType}|np${parallel}|fa${flash}|vis${vision}|fit${fit}|ngl${ngl}|b${batch}|ub${ubatch}`
}

export function calibrationKey(model) {
  const id = model?.id ?? model?.gguf ?? 'model'
  return `${id}@${calibrationSignature(model)}`
}

/**
 * 解析 llama-server 启动日志里的实测显存分配：
 *   model buffer size = 4096.00 MiB / model size = ...
 *   KV buffer size = 512.00 MiB / KV cache size = ...
 *   compute buffer size = 300.00 MiB
 * 多卡时同类行按设备出现多次，求和；同一类优先取更精确的 buffer 行，避免重复计数。
 */
export function parseLlamaServerLog(text) {
  const source = String(text ?? '')
  if (source.length === 0) return null
  const collect = (regex) => {
    let sum = 0
    let count = 0
    for (const match of source.matchAll(regex)) {
      const value = Number(match[1])
      if (Number.isFinite(value) && value > 0 && value < 1024 * 1024) {
        sum += value
        count += 1
      }
    }
    return count > 0 ? Math.round(sum * 100) / 100 : null
  }
  const weights = collect(/model buffer size\s*[=:]\s*([\d.]+)\s*(?:MiB|MB)/gi) ??
    collect(/model size\s*[=:]\s*([\d.]+)\s*(?:MiB|MB)/gi)
  const kv = collect(/(?:KV buffer size|KV cache buffer size)\s*[=:]\s*([\d.]+)\s*(?:MiB|MB)/gi) ??
    collect(/KV cache size\s*[=:]\s*([\d.]+)\s*(?:MiB|MB)/gi)
  const compute = collect(/compute buffer size\s*[=:]\s*([\d.]+)\s*(?:MiB|MB)/gi)
  const out = {}
  if (weights !== null) out.weightsMiB = weights
  if (kv !== null) out.kvMiB = kv
  if (compute !== null) out.computeMiB = compute
  return Object.keys(out).length > 0 ? out : null
}

/**
 * 解析 llama-server 运行态标记（b13526 等新构建默认不打印 model/KV/compute buffer 行）：
 *   srv load_model: initializing, n_slots = 1, n_ctx_slot = 20480, kv_unified = 'false'
 *   common_fit_params: failed to fit params to free device memory: n_gpu_layers already set by user to 99, abort
 *   offloaded 12/36 layers to GPU
 * 用于识别实际上下文、是否部分 offload，配合 nvidia-smi 进程显存做实测校准。
 */
export function parseLlamaServerRuntime(text) {
  const source = String(text ?? '')
  if (source.length === 0) return null
  const out = {}
  const slots = source.match(/n_slots\s*=\s*(\d+)/i)
  const ctxSlot = source.match(/n_ctx_slot\s*=\s*(\d+)/i)
  if (slots) out.nSlots = Number(slots[1])
  if (ctxSlot) out.nCtxSlot = Number(ctxSlot[1])
  if (/failed to fit params to free device memory/i.test(source)) out.fitFailed = true
  const offloaded = source.match(/offloaded\s+(\d+)\s*\/\s*(\d+)\s+layers\s+to\s+GPU/i)
  if (offloaded) {
    out.offloadedLayers = Number(offloaded[1])
    out.totalLayers = Number(offloaded[2])
  }
  return Object.keys(out).length > 0 ? out : null
}

/**
 * 预算基准一律取实时空闲显存：运行中 llama-server 的占用已经反映在 nvidia-smi 的 free 里，
 * 绝不再把运行中模型的估算占用加回（否则会出现「计算两份」并虚增空闲）。
 * 切换模型时先停旧模型，停完后再强制重探测实时空闲并校验，保证面板与启动同口径。
 */
export function budgetBasis(gpu) {
  const liveFreeMiB = gpu?.freeMiB ?? null
  return { gpu, basisFreeMiB: liveFreeMiB, liveFreeMiB, runningFootprintMiB: 0 }
}

function fileBytes(file) {
  try {
    return fs.statSync(file).size
  } catch {
    return 0
  }
}

/**
 * Estimate full-offload VRAM for a model.
 * Qwen3.5 uses hybrid attention: only every `full_attention_interval` layers own a KV cache.
 * 固定开销 = 权重 + 驱动基础 + 计算缓冲（受 -np / FA / batch / ubatch 影响）+ 视觉额外 + WDDM 安全余量。
 * 有实测校准（llama-server 日志解析）时优先用实测的 weights / kv / compute。
 */
export function estimateModelVram(model, gpu = null, options = {}) {
  const contextWindow = Math.max(2048, Number(model.contextWindow) || 32768)
  const kvType = model.kvType === 'f16' ? 'f16' : 'q8_0'
  const bytesPerElement = kvType === 'f16' ? 2 : 1
  const overhead = fixedOverhead(model, gpu)
  let metadata
  try {
    metadata = readGgufMetadata(model.gguf)
  } catch (error) {
    return {
      estimatedMiB: null,
      weightsMiB: null,
      kvMiB: null,
      runtimeMiB: overhead.runtimeMiB,
      computeMiB: overhead.computeMiB,
      driverMiB: overhead.driverMiB,
      visionMiB: overhead.visionMiB,
      safetyMiB: overhead.safetyMiB,
      wddmMiB: overhead.safetyMiB,
      freeMiB: gpu?.freeMiB ?? null,
      totalMiB: gpu?.totalMiB ?? null,
      fits: null,
      strictFits: null,
      toleranceMiB: toleranceMiB(gpu, false),
      headroomMiB: null,
      fitContextWindow: null,
      suggestedContextWindow: null,
      kvBytesPerToken: null,
      calibrated: false,
      confidence: 'unknown',
      hardware: hardwareSummary(gpu, overhead.backend),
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
  const rawKvBytesPerToken = 2 * fullAttentionLayers * kvDim * bytesPerElement
  let weightsMiB = Math.ceil(weightsBytes / MIB)
  let kvMiB = Math.ceil((rawKvBytesPerToken * contextWindow) / MIB)
  let computeMiB = overhead.computeMiB
  let effectiveKvBytesPerToken = rawKvBytesPerToken
  let calibrated = false
  let measuredTotalMiB = null
  let calibrationSource = null

  // 实测校准：同模型同参数签名下优先使用日志 model/KV/compute buffer 或 nvidia-smi 进程实测总显存。
  const calibration = options && typeof options === 'object' ? options.calibration : null
  const cal = calibration && typeof calibration === 'object' ? calibration[calibrationKey(model)] : null
  if (cal && Number(cal.contextWindow) === contextWindow) {
    const calWeights = finitePositive(cal.weightsMiB)
    const calKv = finitePositive(cal.kvMiB)
    const calCompute = finitePositive(cal.computeMiB)
    if (calWeights !== null) weightsMiB = Math.round(calWeights)
    if (calKv !== null) {
      kvMiB = Math.ceil(calKv)
      effectiveKvBytesPerToken = (calKv * MIB) / contextWindow
    }
    if (calCompute !== null) computeMiB = Math.round(calCompute)
    calibrated = calWeights !== null || calKv !== null || calCompute !== null
    if (calibrated) calibrationSource = cal.source ?? 'log'
    // 进程实测总显存（nvidia-smi used_gpu_memory，不含系统 WDDM 预留）：
    // 按静态每 token KV 成本扣除 KV 后，按比例缩放权重与计算缓冲，
    // 使「权重 + 计算与运行 + KV」对齐实测进程占用；estimatedMiB 仍叠加安全余量用于启动判定。
    const calTotal = finitePositive(cal.totalMiB)
    if (calTotal !== null) {
      const fixedTarget = Math.max(0, calTotal - kvMiB)
      const keepFixed = overhead.driverMiB + overhead.visionMiB
      const splitPool = Math.max(0, fixedTarget - keepFixed)
      const staticPool = weightsMiB + computeMiB
      if (staticPool > 0) {
        const scale = splitPool / staticPool
        weightsMiB = Math.round(weightsMiB * scale)
        computeMiB = Math.round(computeMiB * scale)
      }
      measuredTotalMiB = calTotal
      calibrated = true
      calibrationSource = cal.source ?? 'gpu-process'
    }
  }

  const runtimeMiB = overhead.driverMiB + computeMiB + overhead.visionMiB
  const safetyMiB = overhead.safetyMiB
  const fixedMiB = weightsMiB + runtimeMiB + safetyMiB
  const estimatedMiB = fixedMiB + kvMiB
  const freeMiB = Number.isFinite(Number(gpu?.freeMiB)) ? Number(gpu.freeMiB) : null
  const tolerance = toleranceMiB(gpu, calibrated)
  const strictFits = freeMiB === null ? null : estimatedMiB <= freeMiB
  const fits = freeMiB === null ? null : estimatedMiB <= freeMiB + tolerance
  const headroomMiB = freeMiB === null ? null : freeMiB - estimatedMiB

  // 按当前 KV 单 token 成本反推可容纳上下文（向下对齐 1024；极小值退化为 256 对齐）。
  let fitContextWindow = null
  if (freeMiB !== null && effectiveKvBytesPerToken > 0) {
    const availableBytes = Math.max(0, freeMiB - fixedMiB) * MIB
    const rawTokens = Math.floor(availableBytes / effectiveKvBytesPerToken)
    const aligned = rawTokens >= FIT_ALIGN_TOKENS
      ? Math.floor(rawTokens / FIT_ALIGN_TOKENS) * FIT_ALIGN_TOKENS
      : Math.floor(rawTokens / 256) * 256
    fitContextWindow = Math.min(CONTEXT_MAX, aligned)
  }

  let suggestedContextWindow = contextWindow
  if (fits === false) {
    const candidate = fitContextWindow !== null ? fitContextWindow : 2048
    suggestedContextWindow = Math.max(2048, Math.min(contextWindow, candidate))
  }

  const architectureNote = metadata.architecture === 'qwen35' && Number.isFinite(interval) && interval > 0
    ? `Qwen3.5 混合注意力：${metadata.blockCount} 层中 ${fullAttentionLayers} 层占用 KV`
    : `${fullAttentionLayers} 层 KV`

  const note = fits === false
    ? `预计超出空闲显存 ${Math.abs(headroomMiB)} MiB` + (tolerance > 0 ? `（含未校准容差 ${tolerance} MiB）` : '')
    : strictFits === false
      ? `未校准估算接近上限（预计超出 ${Math.abs(headroomMiB)} MiB，容差 ${tolerance} MiB）；首次启动后按日志实测校准。`
      : undefined

  return {
    estimatedMiB,
    weightsMiB,
    kvMiB,
    runtimeMiB,
    computeMiB,
    driverMiB: overhead.driverMiB,
    visionMiB: overhead.visionMiB,
    safetyMiB,
    wddmMiB: safetyMiB,
    fixedOverheadMiB: fixedMiB,
    freeMiB,
    totalMiB: gpu?.totalMiB ?? null,
    fits,
    strictFits,
    toleranceMiB: tolerance,
    headroomMiB,
    fitContextWindow,
    suggestedContextWindow,
    kvBytesPerToken: Math.round(effectiveKvBytesPerToken * 100) / 100,
    kvType,
    calibrated,
    calibrationSource,
    measuredTotalMiB,
    confidence: calibrated ? 'calibrated' : metadata.blockCount && headCountKv && headDim ? 'high' : 'low',
    hardware: hardwareSummary(gpu, overhead.backend),
    architectureNote,
    ...(note ? { note } : {}),
  }
}
