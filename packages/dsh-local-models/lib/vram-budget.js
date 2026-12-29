// 显存预算：权重/KV/计算缓冲/驱动/视觉/WDDM 余量估算、实测校准键与启动预算判定。
// GGUF 头解析在 ./gguf-parse.js，日志解析在 ./server-log.js。
import fs from 'node:fs'
import { readGgufMetadata } from './gguf-parse.js'

const MIB = 1024 * 1024
const CONTEXT_MAX = 1048576
// 面板上下文滑轨/自定义输入的下限（client-src 00-prelude.js CONTEXT_MIN）；建议值低于它时前端会被钳到 4K，不建议给出。
const CONTEXT_MIN = 4096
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

/** WDDM / 系统占用安全余量：独立显存取 8% 限制 500–800 MiB；统一内存（Apple Silicon 等）与系统共享，余量更高（12%，2048–8192 MiB）。 */
export function wddmSafetyMiB(gpu) {
  const total = finitePositive(gpu?.totalMiB)
  const unified = gpu?.unified === true || gpu?.unifiedMemory === true
  if (total === null) return unified ? 2048 : WDDM_FALLBACK_MIB
  if (unified) return Math.round(clamp(total * 0.12, 2048, 8192))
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
 * 预算基准一律取实时空闲显存：运行中 llama-server 的占用已经反映在 nvidia-smi 的 free 里，
 * 绝不再把运行中模型的估算占用加回（否则会出现「计算两份」并虚增空闲）。
 * 显存允许时多个托管模型可同时驻留；启动新模型时按此刻实时空闲显存校验，放不下才拒绝并保留旧模型。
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
  const specTypes = String(model?.specType ?? '')
    .split(',')
    .map((item) => item.trim().toLowerCase())
    .filter((item) => item.length > 0 && item !== 'none')
  const usesDraftModel = specTypes.some((item) =>
    ['draft-simple', 'draft-eagle3', 'draft-dflash', 'draft-dspark', 'draft-dflash2', 'draft-lilicorr'].includes(item),
  ) || (specTypes.includes('draft-mtp') && typeof model?.specDraftModel === 'string' && model.specDraftModel.trim().length > 0)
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
  const metadataArch = String(metadata.architecture ?? '')
  const rawMeta = metadata.raw && typeof metadata.raw === 'object' ? metadata.raw : {}
  const pickRawNumber = (...keys) => {
    for (const key of keys) {
      const value = rawMeta[key]
      if (typeof value === 'number' && Number.isFinite(value)) return value
    }
    return null
  }
  const expertCount = pickRawNumber(
    `${metadataArch}.expert_count`,
    `${metadataArch}.expert_used_count`,
    `${metadataArch}.num_experts`,
    `${metadataArch}.n_experts`,
  )
  const draftBytes = usesDraftModel && typeof model?.specDraftModel === 'string' && model.specDraftModel.trim().length > 0
    ? fileBytes(model.specDraftModel)
    : 0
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

  // 语义化高级参数的显存/主机内存修正（gpu-process 实测总占用已包含这些开销时不再重复加减）。
  const measuredByProcess = calibrationSource === 'gpu-process'
  let moeOffloadMiB = 0
  let specDraftMiB = 0
  let moeCacheGpuMiB = 0
  let hostMemoryMiB = 0
  if (!measuredByProcess) {
    const cpuMoe = model?.cpuMoe === true
    const nCpuMoe = Number(model?.nCpuMoe) || 0
    if (expertCount !== null && expertCount > 1 && (cpuMoe || nCpuMoe > 0)) {
      // MoE 模型假定专家权重约占 75%（保守），cpuMoe 全卸载，nCpuMoe 按层数比例卸载；
      // 最多只扣 85% 权重，避免估算过于乐观。
      const blockCountForMoe = Number(metadata.blockCount) > 0 ? Number(metadata.blockCount) : 1
      const fraction = cpuMoe ? 1 : clamp(nCpuMoe / blockCountForMoe, 0, 1)
      const saved = Math.min(Math.round(weightsMiB * 0.75 * fraction), Math.round(weightsMiB * 0.85))
      moeOffloadMiB = Math.max(0, saved)
      weightsMiB = Math.max(0, weightsMiB - moeOffloadMiB)
    }
    if (usesDraftModel && draftBytes > 0) {
      // 草稿模型权重 + 128 MiB 草稿计算/缓冲保守开销；草稿 KV 未单独计。
      specDraftMiB = Math.ceil(draftBytes / MIB) + 128
      weightsMiB += specDraftMiB
    }
    const moeCacheMiB = finitePositive(model?.moeCacheMiB)
    if (moeCacheMiB !== null) {
      const shareRaw = Number(model?.moeCacheCpuShare)
      const share = Number.isFinite(shareRaw) ? clamp(shareRaw, 0, 1) : 0
      moeCacheGpuMiB = Math.round(moeCacheMiB * (1 - share))
    }
  }
  const runtimeMiB = overhead.driverMiB + computeMiB + overhead.visionMiB + moeCacheGpuMiB
  const cacheRamMiB = Number(model?.cacheRamMiB)
  if (Number.isFinite(cacheRamMiB) && cacheRamMiB > 0) hostMemoryMiB += Math.trunc(cacheRamMiB)
  const ctxCheckpoints = Number(model?.ctxCheckpoints)
  if (Number.isFinite(ctxCheckpoints) && ctxCheckpoints > 0) {
    // 每个上下文检查点近似一份 KV 快照。
    hostMemoryMiB += Math.round(Math.trunc(ctxCheckpoints) * kvMiB)
  }
  const semanticParts = []
  if (specDraftMiB > 0) semanticParts.push(`草稿模型 +${specDraftMiB} MiB`)
  if (usesDraftModel && draftBytes <= 0) semanticParts.push('草稿模型文件缺失/未计显存')
  if (moeOffloadMiB > 0) semanticParts.push(`MoE 卸载 -${moeOffloadMiB} MiB`)
  if ((model?.cpuMoe === true || (Number(model?.nCpuMoe) || 0) > 0) && (expertCount === null || expertCount <= 1)) {
    semanticParts.push('MoE 卸载未计入：GGUF 未声明 expert_count')
  }
  if (moeCacheGpuMiB > 0) semanticParts.push(`MoE GPU 缓存 +${moeCacheGpuMiB} MiB`)
  if (hostMemoryMiB > 0) semanticParts.push(`主机内存 ${hostMemoryMiB} MiB（不计入显存）`)
  if (cacheRamMiB === -1) semanticParts.push('cacheRamMiB=-1 不限制未计入主机内存')
  if (measuredByProcess && (specDraftMiB > 0 || moeOffloadMiB > 0 || moeCacheGpuMiB > 0)) {
    semanticParts.push('进程实测已包含语义参数开销')
  }
  const semanticNote = semanticParts.length > 0 ? semanticParts.join(' · ') : null
  const safetyMiB = overhead.safetyMiB
  const fixedMiB = weightsMiB + runtimeMiB + safetyMiB
  const estimatedMiB = fixedMiB + kvMiB
  const rawFree = gpu?.freeMiB
  const freeNum = rawFree === null || rawFree === undefined || rawFree === '' ? NaN : Number(rawFree)
  const freeMiB = Number.isFinite(freeNum) ? freeNum : null
  const tolerance = toleranceMiB(gpu, calibrated)
  const strictFits = freeMiB === null ? null : estimatedMiB <= freeMiB
  const fits = freeMiB === null ? null : estimatedMiB <= freeMiB + tolerance
  const headroomMiB = freeMiB === null ? null : freeMiB - estimatedMiB

  // 按当前 KV 单 token 成本反推可容纳上下文（向下对齐 1024；极小值退化为 256 对齐）。
  // 未校准时扣掉一档估算容差：推荐值必须留出误差带，保证「用了推荐就一定不超」；
  // 已校准 tolerance=0，按实测精度反推不回退。
  let fitContextWindow = null
  if (freeMiB !== null && effectiveKvBytesPerToken > 0) {
    const availableBytes = Math.max(0, freeMiB - tolerance - fixedMiB) * MIB
    const rawTokens = Math.floor(availableBytes / effectiveKvBytesPerToken)
    const aligned = rawTokens >= FIT_ALIGN_TOKENS
      ? Math.floor(rawTokens / FIT_ALIGN_TOKENS) * FIT_ALIGN_TOKENS
      : Math.floor(rawTokens / 256) * 256
    fitContextWindow = Math.min(CONTEXT_MAX, aligned)
  }

  let suggestedContextWindow = contextWindow
  if (fits === false) {
    // 只有能容下至少最小档（4K）时才给建议；低于 4K 说明连最低档都放不下，建议值留 null，
    // 由面板提示换更小模型/释放显存，而不是给一个前端会被钳成 4K、点了也没用的 2048。
    const candidate = fitContextWindow !== null ? fitContextWindow : null
    const alignedSuggestion = candidate !== null
      ? Math.floor(candidate / 1024) * 1024
      : null
    suggestedContextWindow = alignedSuggestion !== null && alignedSuggestion >= CONTEXT_MIN
      ? Math.min(contextWindow, alignedSuggestion)
      : null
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
    specDraftMiB,
    moeOffloadMiB,
    moeCacheMiB: moeCacheGpuMiB,
    hostMemoryMiB,
    ...(semanticNote ? { semanticNote } : {}),
    ...(note ? { note } : {}),
  }
}
