// 参数预设 / 一键调优：预设定义 + 预算重算 + 推荐上下文选择（纯逻辑，不直接读写配置文件）。
// 显存估算由调用方通过 evaluate(candidate) 注入（manager 复用 estimateModelVram + 实测校准 + 实测曲线），
// 因此本模块可以在测试里用任意假 GPU/预算做确定性验证。
//
// 三个预设的差异只在「上下文/最大输出」与 KV/并行/Flash Attention 的保守程度：
// - low-vram：省显存优先，固定 q8_0 + Flash Attention + parallel 1，上下文最多 8K，maxTokens 最多 2048；
// - balanced：均衡，同样 q8_0 + Flash Attention + parallel 1，上下文最多 32K，maxTokens 最多 4096；
// - long-context：长上下文优先，同样 q8_0 + Flash Attention + parallel 1，吃掉当前空闲显存能容纳的最大上下文。
// 预设不改 ngl / fit / extraArgs / thinking / vision 等其它字段，避免覆盖用户的特殊配置。

export const TUNE_BASE_PARAMS = Object.freeze({
  kvType: 'q8_0',
  flashAttention: 'on',
  parallel: 1,
})

export const TUNE_PRESETS = Object.freeze([
  Object.freeze({
    id: 'low-vram',
    name: '省显存',
    description: 'q8_0 KV + Flash Attention + parallel 1，上下文最多 8K、最大输出最多 2048，尽量给其它程序留显存。',
    targetContextCap: 8192,
    maxTokens: 2048,
  }),
  Object.freeze({
    id: 'balanced',
    name: '均衡',
    description: 'q8_0 KV + Flash Attention + parallel 1，上下文最多 32K、最大输出最多 4096，日常对话与代码的折中档。',
    targetContextCap: 32768,
    maxTokens: 4096,
  }),
  Object.freeze({
    id: 'long-context',
    name: '长上下文优先',
    description: 'q8_0 KV + Flash Attention + parallel 1，按当前空闲显存能容纳的最大上下文设置，最大输出 4096，适合长文档。',
    targetContextCap: null,
    maxTokens: 4096,
  }),
])

export const TUNE_PRESET_IDS = Object.freeze(TUNE_PRESETS.map((item) => item.id))

const MIN_CONTEXT = 4096
const MIN_CONTEXT_FLOOR = 2048
const MAX_CONTEXT = 1048576
const MIN_MAX_TOKENS = 256
const MAX_MAX_TOKENS = 32768
const FALLBACK_LONG_CONTEXT = 32768
const LONG_CONTEXT_MAX_NO_NATIVE = 262144

export function getTunePreset(id) {
  const key = String(id ?? '').trim()
  const preset = TUNE_PRESETS.find((item) => item.id === key)
  if (!preset) throw new Error(`未知预设：${key || '(空)'}（可用：${TUNE_PRESET_IDS.join(' / ')}）`)
  return preset
}

export function tunePresetCatalog() {
  return TUNE_PRESETS.map((preset) => ({
    id: preset.id,
    name: preset.name,
    description: preset.description,
    params: {
      ...TUNE_BASE_PARAMS,
      contextWindow: preset.targetContextCap === null ? '当前空闲显存能容纳的最大档' : `不超过 ${preset.targetContextCap}`,
      maxTokens: `不超过 ${preset.maxTokens}`,
    },
  }))
}

export function pickTuneParams(model) {
  return {
    contextWindow: Number.isFinite(Number(model?.contextWindow)) ? Math.trunc(Number(model.contextWindow)) : null,
    maxTokens: Number.isFinite(Number(model?.maxTokens)) ? Math.trunc(Number(model.maxTokens)) : null,
    kvType: model?.kvType === 'f16' ? 'f16' : 'q8_0',
    flashAttention: ['on', 'off', 'auto'].includes(model?.flashAttention) ? model.flashAttention : 'on',
    parallel: Math.max(1, Math.trunc(Number(model?.parallel) || 1)),
    ngl: Math.trunc(Number(model?.ngl ?? 99)),
    fit: model?.fit === true,
  }
}

function diffParams(before, after) {
  const changes = {}
  for (const key of Object.keys(after)) {
    if (before[key] !== after[key]) changes[key] = { from: before[key], to: after[key] }
  }
  return changes
}

function finiteNumber(value) {
  if (value === null || value === undefined || value === '') return null
  const num = Number(value)
  return Number.isFinite(num) ? num : null
}

function alignDown1024(value) {
  return Math.floor(value / 1024) * 1024
}

function normalizeContextOverride(value) {
  if (value === undefined || value === null || value === '') return null
  const num = Number(value)
  if (!Number.isInteger(num)) throw new Error('contextWindow 必须是整数（2048–1048576）')
  if (num < MIN_CONTEXT_FLOOR || num > MAX_CONTEXT) throw new Error('contextWindow 需在 2048–1048576 之间')
  return num
}

function normalizeMaxTokensOverride(value) {
  if (value === undefined || value === null || value === '') return null
  const num = Number(value)
  if (!Number.isInteger(num)) throw new Error('maxTokens 必须是整数（256–32768）')
  if (num < MIN_MAX_TOKENS || num > MAX_MAX_TOKENS) throw new Error('maxTokens 需在 256–32768 之间')
  return num
}

function normalizeBudget(budget, nativeCap) {
  if (!budget || typeof budget !== 'object') return null
  const rawFit = finiteNumber(budget.fitContextWindow)
  let fitContextWindow = rawFit !== null && rawFit > 0 ? Math.trunc(rawFit) : null
  if (fitContextWindow !== null && nativeCap !== null) fitContextWindow = Math.min(fitContextWindow, nativeCap)
  const suggested = finiteNumber(budget.suggestedContextWindow)
  return {
    estimatedMiB: finiteNumber(budget.estimatedMiB),
    freeMiB: finiteNumber(budget.freeMiB),
    totalMiB: finiteNumber(budget.totalMiB),
    fits: budget.fits === null || budget.fits === undefined ? null : Boolean(budget.fits),
    headroomMiB: finiteNumber(budget.headroomMiB),
    weightsMiB: finiteNumber(budget.weightsMiB),
    kvMiB: finiteNumber(budget.kvMiB),
    runtimeMiB: finiteNumber(budget.runtimeMiB),
    safetyMiB: finiteNumber(budget.safetyMiB),
    fitContextWindow,
    suggestedContextWindow: suggested !== null ? Math.trunc(suggested) : null,
    predictedMaxContext: finiteNumber(budget.predictedMaxContext) !== null ? Math.trunc(finiteNumber(budget.predictedMaxContext)) : null,
    measuredByCurve: budget.measuredByCurve === true,
    calibrated: budget.calibrated === true,
    confidence: budget.confidence ?? null,
    note: budget.note ?? null,
  }
}

/**
 * 计算某个预设/自定义参数应用到模型后的推荐上下文、参数差异与预算。
 *
 * @param {object} input
 * @param {object} input.model 当前模型配置（validateModel 归一化后的对象）
 * @param {string} input.presetId low-vram / balanced / long-context
 * @param {number} [input.contextWindow] 显式覆盖上下文（绕过预设推荐）
 * @param {number} [input.maxTokens] 显式覆盖最大输出
 * @param {number|null} [input.nativeContextLength] GGUF 原生上下文上限（只用于封顶推荐值）
 * @param {(candidate: object) => object} input.evaluate 预算评估函数（同步，返回 budget 对象）
 */
export function resolveTunePlan(input) {
  const { model, evaluate } = input ?? {}
  if (!model || typeof model !== 'object') throw new Error('缺少模型配置')
  if (typeof evaluate !== 'function') throw new Error('缺少预算评估函数')
  const preset = getTunePreset(input.presetId)
  const nativeCap = (() => {
    const raw = finiteNumber(input.nativeContextLength)
    return raw !== null && raw > 0 ? Math.trunc(raw) : null
  })()
  const contextOverride = normalizeContextOverride(input.contextWindow)
  const maxTokensOverride = normalizeMaxTokensOverride(input.maxTokens)

  // 先按预设的基础显存参数评估一次，拿到「这套 KV/并行/Flash Attention」下当前空闲显存能容纳的最大上下文。
  const skeleton = {
    ...model,
    ...TUNE_BASE_PARAMS,
  }
  const skeletonBudget = evaluate(skeleton)
  const rawFit = finiteNumber(skeletonBudget?.fitContextWindow)
  let maxFitContextWindow = rawFit !== null && rawFit > 0 ? Math.trunc(rawFit) : null
  if (maxFitContextWindow !== null && nativeCap !== null) {
    maxFitContextWindow = Math.min(maxFitContextWindow, nativeCap)
  }
  if (maxFitContextWindow !== null) maxFitContextWindow = Math.max(0, Math.trunc(maxFitContextWindow))

  const floorContext = nativeCap !== null ? Math.min(MIN_CONTEXT, nativeCap) : MIN_CONTEXT
  let feasible = true
  let reason = null
  let contextWindow

  if (contextOverride !== null) {
    contextWindow = contextOverride
  } else if (maxFitContextWindow === null) {
    // 取不到显存/GGUF 预算：给保守目标，明确标注无法验证显存。
    const cap = preset.targetContextCap === null
      ? Math.min(nativeCap ?? FALLBACK_LONG_CONTEXT, FALLBACK_LONG_CONTEXT)
      : preset.targetContextCap
    const raw = Math.max(floorContext, Math.min(cap, nativeCap ?? cap))
    contextWindow = Math.max(MIN_CONTEXT_FLOOR, alignDown1024(raw))
    feasible = false
    reason = '无法获取显存预算（GPU 探测或 GGUF 元数据不可用），推荐值仅为保守目标；apply 前请先确认设备显存。'
  } else if (maxFitContextWindow < floorContext) {
    contextWindow = Math.max(MIN_CONTEXT_FLOOR, maxFitContextWindow > 0 ? alignDown1024(maxFitContextWindow) : NaN) || MIN_CONTEXT
    if (!Number.isFinite(contextWindow) || contextWindow < MIN_CONTEXT_FLOOR) contextWindow = MIN_CONTEXT
    feasible = false
    reason = `当前空闲显存最多只能容纳约 ${maxFitContextWindow} tokens（低于最低档 ${floorContext}），连「${preset.name}」也放不下；请先释放显存或换更小的模型。`
  } else {
    const capped = preset.targetContextCap === null
      ? (nativeCap !== null ? maxFitContextWindow : Math.min(maxFitContextWindow, LONG_CONTEXT_MAX_NO_NATIVE))
      : Math.min(maxFitContextWindow, preset.targetContextCap)
    contextWindow = Math.max(floorContext, alignDown1024(capped))
    if (nativeCap !== null) contextWindow = Math.min(contextWindow, nativeCap)
    contextWindow = Math.max(MIN_CONTEXT_FLOOR, contextWindow)
  }

  const maxTokens = maxTokensOverride !== null
    ? maxTokensOverride
    : Math.max(MIN_MAX_TOKENS, Math.min(preset.maxTokens, Math.max(MIN_MAX_TOKENS, Math.floor(contextWindow / 4))))

  const candidate = {
    ...model,
    ...TUNE_BASE_PARAMS,
    contextWindow,
    maxTokens,
  }
  const finalBudgetRaw = evaluate(candidate)
  const finalBudget = normalizeBudget(finalBudgetRaw, nativeCap)

  if (!finalBudget || finalBudget.fits === null) {
    feasible = false
    reason = reason || '无法获取显存预算（GPU 探测或 GGUF 元数据不可用），无法确认该参数能否安全启动；请先修复显存探测后再应用。'
  } else if (finalBudget.fits === false) {
    feasible = false
    reason = reason || `按预算评估超出空闲显存：${finalBudget.note || `预计需要 ${finalBudget.estimatedMiB} MiB，空闲 ${finalBudget.freeMiB} MiB`}`
  }

  const before = pickTuneParams(model)
  const after = pickTuneParams(candidate)
  return {
    preset: preset.id,
    presetName: preset.name,
    description: preset.description,
    feasible,
    reason,
    nativeContextLength: nativeCap,
    maxFitContextWindow,
    recommendedContextWindow: feasible ? contextWindow : null,
    contextWindow,
    params: {
      contextWindow: after.contextWindow,
      maxTokens: after.maxTokens,
      kvType: after.kvType,
      flashAttention: after.flashAttention,
      parallel: after.parallel,
    },
    currentParams: before,
    changes: diffParams(before, after),
    budget: finalBudget,
    probeCurve: finalBudgetRaw?.probeCurve
      ? {
          kind: finalBudgetRaw.probeCurve.kind ?? null,
          pointCount: finalBudgetRaw.probeCurve.pointCount ?? 0,
          r2: finalBudgetRaw.probeCurve.r2 ?? null,
          maxFeasibleContext: finalBudgetRaw.probeCurve.maxFeasibleContext ?? null,
          updatedAt: finalBudgetRaw.probeCurve.updatedAt ?? null,
        }
      : null,
  }
}