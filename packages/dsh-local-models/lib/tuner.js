// 参数预设 / 一键调优：预设定义 + 自定义参数补丁校验 + 预算重算 + 推荐上下文选择（纯逻辑，不直接读写配置文件）。
// 显存估算由调用方通过 evaluate(candidate) 注入（manager 复用 estimateModelVram + 实测校准 + 实测曲线），
// 因此本模块可以在测试里用任意假 GPU/预算做确定性验证。
//
// 两种用法：
// 1) 预设（presetId=low-vram / balanced / long-context）：统一 KV/FA/parallel 基础参数后，按当前空闲显存自动选推荐上下文；
// 2) 自定义补丁（patch）：Agent 读取诊断/日志/运行历史后，自主指定任意可调字段；也可与 preset 叠加（patch 覆盖预设）。
// 预设只是起点，不限制 Agent 指定任意 contextWindow / maxTokens / kvType / flashAttention / parallel / ngl / fit / extraArgs。

export const TUNE_BASE_PARAMS = Object.freeze({
  kvType: 'q8_0',
  flashAttention: 'on',
  parallel: 1,
})

export const TUNE_PRESET_PARAMS = TUNE_BASE_PARAMS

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

// 允许通过 params 自定义调整的字段（与 validateModel 的取值约束保持一致；改不到模型文件/视觉/思考模式等结构字段）。
export const TUNE_PATCH_KEYS = Object.freeze([
  'contextWindow',
  'maxTokens',
  'kvType',
  'flashAttention',
  'parallel',
  'ngl',
  'fit',
  'extraArgs',
  // 一等语义化高级参数：MoE 专家放置/缓存、MTP/DFlash 投机解码、主机缓存/检查点
  'cpuMoe',
  'nCpuMoe',
  'moeCacheMiB',
  'moeCacheCpuShare',
  'specType',
  'specDraftModel',
  'specDraftMax',
  'specDraftMin',
  'specDraftNgl',
  'specDraftUbatch',
  'specDraftCpuMoe',
  'cacheRamMiB',
  'ctxCheckpoints',
])

export const TUNE_SPEC_TYPES = Object.freeze([
  'none',
  'draft-simple',
  'draft-eagle3',
  'draft-mtp',
  'draft-dflash',
  'draft-dspark',
  'draft-dflash2',
  'draft-lilicorr',
  'ngram-simple',
  'ngram-map-k',
  'ngram-map-k4v',
  'ngram-mod',
  'ngram-cache',
])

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
    extraArgs: Array.isArray(model?.extraArgs) ? [...model.extraArgs] : [],
    cpuMoe: model?.cpuMoe === true,
    nCpuMoe: Number.isInteger(model?.nCpuMoe) ? model.nCpuMoe : null,
    moeCacheMiB: Number.isInteger(model?.moeCacheMiB) ? model.moeCacheMiB : null,
    moeCacheCpuShare: Number.isFinite(Number(model?.moeCacheCpuShare)) ? Number(model.moeCacheCpuShare) : null,
    specType: typeof model?.specType === 'string' && model.specType ? model.specType : null,
    specDraftModel: typeof model?.specDraftModel === 'string' && model.specDraftModel ? model.specDraftModel : null,
    specDraftMax: Number.isInteger(model?.specDraftMax) ? model.specDraftMax : null,
    specDraftMin: Number.isInteger(model?.specDraftMin) ? model.specDraftMin : null,
    specDraftNgl: Number.isInteger(model?.specDraftNgl) ? model.specDraftNgl : null,
    specDraftUbatch: Number.isInteger(model?.specDraftUbatch) ? model.specDraftUbatch : null,
    specDraftCpuMoe: model?.specDraftCpuMoe === true,
    cacheRamMiB: Number.isInteger(model?.cacheRamMiB) ? model.cacheRamMiB : null,
    ctxCheckpoints: Number.isInteger(model?.ctxCheckpoints) ? model.ctxCheckpoints : null,
  }
}

function sameValue(a, b) {
  if (Array.isArray(a) || Array.isArray(b)) return JSON.stringify(a ?? []) === JSON.stringify(b ?? [])
  return a === b
}

function diffParams(before, after) {
  const changes = {}
  for (const key of Object.keys(after)) {
    if (!sameValue(before[key], after[key])) changes[key] = { from: before[key], to: after[key] }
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

export function normalizeTunePatch(raw) {
  if (raw === undefined || raw === null) return {}
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new Error('params 必须是对象')
  const allowed = new Set(TUNE_PATCH_KEYS)
  const unknown = Object.keys(raw).filter((key) => !allowed.has(key))
  if (unknown.length > 0) {
    throw new Error(`不支持的自定义调参字段：${unknown.join(', ')}（可调字段：${TUNE_PATCH_KEYS.join(' / ')}）`)
  }
  const patch = {}
  if (raw.contextWindow !== undefined) {
    const value = normalizeContextOverride(raw.contextWindow)
    if (value !== null) patch.contextWindow = value
  }
  if (raw.maxTokens !== undefined) {
    const value = normalizeMaxTokensOverride(raw.maxTokens)
    if (value !== null) patch.maxTokens = value
  }
  if (raw.kvType !== undefined) {
    const value = String(raw.kvType)
    if (!['q8_0', 'f16'].includes(value)) throw new Error('kvType 只能是 q8_0 / f16')
    patch.kvType = value
  }
  if (raw.flashAttention !== undefined) {
    const value = String(raw.flashAttention)
    if (!['on', 'off', 'auto'].includes(value)) throw new Error('flashAttention 只能是 on / off / auto')
    patch.flashAttention = value
  }
  if (raw.parallel !== undefined) {
    const num = Number(raw.parallel)
    if (!Number.isInteger(num) || num < 1 || num > 8) throw new Error('parallel 需为 1–8 的整数')
    patch.parallel = num
  }
  if (raw.ngl !== undefined) {
    const num = Number(raw.ngl)
    if (!Number.isInteger(num) || num < 0 || num > 999) throw new Error('ngl 需为 0–999 的整数')
    patch.ngl = num
  }
  if (raw.fit !== undefined) {
    if (typeof raw.fit !== 'boolean') throw new Error('fit 必须是布尔值 true / false')
    patch.fit = raw.fit
  }
  if (raw.extraArgs !== undefined) {
    if (!Array.isArray(raw.extraArgs)) throw new Error('extraArgs 必须是字符串数组')
    const list = []
    for (const item of raw.extraArgs) {
      const text = String(item ?? '').trim()
      if (text.length === 0) continue
      if (list.length === 0 && !text.startsWith('--')) throw new Error(`extraArgs 必须以 -- 参数开头：${text}`)
      list.push(text)
    }
    if (list.length > 32) throw new Error('extraArgs 最多 32 项')
    patch.extraArgs = list
  }
  const optionalIntPatch = (key, min, max, label, { allowNull = true } = {}) => {
    if (raw[key] === undefined) return
    if (raw[key] === null || raw[key] === '') {
      if (!allowNull) throw new Error(`${label} 不能为空`)
      patch[key] = null
      return
    }
    const num = Number(raw[key])
    if (!Number.isInteger(num) || num < min || num > max) throw new Error(`${label} 需为 ${min}–${max} 的整数`)
    patch[key] = num
  }
  if (raw.cpuMoe !== undefined) {
    if (typeof raw.cpuMoe !== 'boolean') throw new Error('cpuMoe 必须是布尔值 true / false')
    patch.cpuMoe = raw.cpuMoe
  }
  optionalIntPatch('nCpuMoe', 0, 999, 'nCpuMoe')
  optionalIntPatch('moeCacheMiB', 0, 1048576, 'moeCacheMiB')
  if (raw.moeCacheCpuShare !== undefined) {
    if (raw.moeCacheCpuShare === null || raw.moeCacheCpuShare === '') patch.moeCacheCpuShare = null
    else {
      const num = Number(raw.moeCacheCpuShare)
      if (!Number.isFinite(num) || num < 0 || num > 1) throw new Error('moeCacheCpuShare 需为 0–1 的数字')
      patch.moeCacheCpuShare = num
    }
  }
  if (raw.specType !== undefined) {
    if (raw.specType === null || String(raw.specType).trim() === '') patch.specType = null
    else {
      const parts = String(raw.specType).split(',').map((item) => item.trim()).filter(Boolean)
      if (parts.length === 0) patch.specType = null
      else if (parts.includes('none')) {
        if (parts.length > 1) throw new Error('specType 为 none 时不能再与其它投机解码类型组合')
        patch.specType = null
      } else {
        for (const part of parts) {
          if (!TUNE_SPEC_TYPES.includes(part)) {
            throw new Error(`不支持的 specType：${part}（可用：${TUNE_SPEC_TYPES.join(' / ')}）`)
          }
        }
        patch.specType = [...new Set(parts)].join(',')
      }
    }
  }
  if (raw.specDraftModel !== undefined) {
    const text = raw.specDraftModel === null ? '' : String(raw.specDraftModel).trim()
    patch.specDraftModel = text.length > 0 ? text : null
  }
  optionalIntPatch('specDraftMax', 1, 64, 'specDraftMax')
  optionalIntPatch('specDraftMin', 0, 64, 'specDraftMin')
  optionalIntPatch('specDraftNgl', 0, 999, 'specDraftNgl')
  optionalIntPatch('specDraftUbatch', 32, 4096, 'specDraftUbatch')
  if (raw.specDraftCpuMoe !== undefined) {
    if (typeof raw.specDraftCpuMoe !== 'boolean') throw new Error('specDraftCpuMoe 必须是布尔值 true / false')
    patch.specDraftCpuMoe = raw.specDraftCpuMoe
  }
  optionalIntPatch('cacheRamMiB', -1, 1048576, 'cacheRamMiB')
  optionalIntPatch('ctxCheckpoints', 0, 1024, 'ctxCheckpoints')
  return patch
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
 * 计算「预设和/或自定义参数补丁」应用到模型后的推荐上下文、参数差异与预算。
 *
 * @param {object} input
 * @param {object} input.model 当前模型配置（validateModel 归一化后的对象）
 * @param {string} [input.presetId] low-vram / balanced / long-context；与 patch 同时给出时 patch 覆盖预设
 * @param {object} [input.patch] 自定义参数补丁（见 TUNE_PATCH_KEYS）
 * @param {number} [input.contextWindow] 兼容旧调用的顶层覆盖（等价于 patch.contextWindow）
 * @param {number} [input.maxTokens] 兼容旧调用的顶层覆盖（等价于 patch.maxTokens）
 * @param {number|null} [input.nativeContextLength] GGUF 原生上下文上限（只用于封顶推荐值）
 * @param {(candidate: object) => object} input.evaluate 预算评估函数（同步，返回 budget 对象）
 */
export function resolveTunePlan(input) {
  const { model, evaluate } = input ?? {}
  if (!model || typeof model !== 'object') throw new Error('缺少模型配置')
  if (typeof evaluate !== 'function') throw new Error('缺少预算评估函数')
  const hasPreset = input.presetId !== undefined && input.presetId !== null && String(input.presetId).trim() !== ''
  const preset = hasPreset ? getTunePreset(input.presetId) : null
  const compatibilityPatch = {}
  if (input.contextWindow !== undefined) compatibilityPatch.contextWindow = input.contextWindow
  if (input.maxTokens !== undefined) compatibilityPatch.maxTokens = input.maxTokens
  let patchInput = {}
  if (input.patch !== undefined && input.patch !== null) {
    if (typeof input.patch !== 'object' || Array.isArray(input.patch)) throw new Error('params 必须是对象')
    patchInput = input.patch
  }
  const rawPatch = { ...patchInput, ...compatibilityPatch }
  if (!hasPreset && Object.keys(rawPatch).length === 0) {
    throw new Error('缺少调参参数：请提供 preset 或 params（至少一个可调字段）')
  }
  const patch = normalizeTunePatch(rawPatch)

  const nativeCap = (() => {
    const raw = finiteNumber(input.nativeContextLength)
    return raw !== null && raw > 0 ? Math.trunc(raw) : null
  })()
  const contextOverride = patch.contextWindow !== undefined ? patch.contextWindow : null
  const maxTokensOverride = patch.maxTokens !== undefined ? patch.maxTokens : null
  const { contextWindow: _ctx, maxTokens: _max, ...basePatch } = patch
  const before = pickTuneParams(model)

  let chosenContext
  let chosenMaxTokens
  let maxFitContextWindow = null
  let feasible = true
  let reason = null
  let candidate
  let finalBudgetRaw

  if (preset) {
    // 预设：先按「预设基础参数 + 补丁里的显存相关字段」评估一次，拿到这套 KV/并行/FA 下可容纳的最大上下文。
    const baseOverrides = { ...TUNE_BASE_PARAMS, ...basePatch }
    const skeleton = { ...model, ...baseOverrides }
    const skeletonBudget = evaluate(skeleton)
    const rawFit = finiteNumber(skeletonBudget?.fitContextWindow)
    maxFitContextWindow = rawFit !== null && rawFit > 0 ? Math.trunc(rawFit) : null
    if (maxFitContextWindow !== null && nativeCap !== null) {
      maxFitContextWindow = Math.min(maxFitContextWindow, nativeCap)
    }
    if (maxFitContextWindow !== null) maxFitContextWindow = Math.max(0, Math.trunc(maxFitContextWindow))

    const floorContext = nativeCap !== null ? Math.min(MIN_CONTEXT, nativeCap) : MIN_CONTEXT
    if (contextOverride !== null) {
      chosenContext = contextOverride
    } else if (maxFitContextWindow === null) {
      // 取不到显存/GGUF 预算：给保守目标，明确标注无法验证显存。
      const cap = preset.targetContextCap === null
        ? Math.min(nativeCap ?? FALLBACK_LONG_CONTEXT, FALLBACK_LONG_CONTEXT)
        : preset.targetContextCap
      const raw = Math.max(floorContext, Math.min(cap, nativeCap ?? cap))
      chosenContext = Math.max(MIN_CONTEXT_FLOOR, alignDown1024(raw))
      feasible = false
      reason = '无法获取显存预算（GPU 探测或 GGUF 元数据不可用），推荐值仅为保守目标；请先确认设备显存。'
    } else if (maxFitContextWindow < floorContext) {
      const aligned = maxFitContextWindow > 0 ? alignDown1024(maxFitContextWindow) : 0
      chosenContext = Math.max(MIN_CONTEXT_FLOOR, aligned)
      feasible = false
      reason = `当前空闲显存最多只能容纳约 ${maxFitContextWindow} tokens（低于最低档 ${floorContext}），连「${preset.name}」也放不下；请先释放显存或换更小的模型。`
    } else {
      const capped = preset.targetContextCap === null
        ? (nativeCap !== null ? maxFitContextWindow : Math.min(maxFitContextWindow, LONG_CONTEXT_MAX_NO_NATIVE))
        : Math.min(maxFitContextWindow, preset.targetContextCap)
      chosenContext = Math.max(floorContext, alignDown1024(capped))
      if (nativeCap !== null) chosenContext = Math.min(chosenContext, nativeCap)
      chosenContext = Math.max(MIN_CONTEXT_FLOOR, chosenContext)
    }

    chosenMaxTokens = maxTokensOverride !== null
      ? maxTokensOverride
      : Math.max(MIN_MAX_TOKENS, Math.min(preset.maxTokens, Math.max(MIN_MAX_TOKENS, Math.floor(chosenContext / 4))))

    candidate = {
      ...model,
      ...baseOverrides,
      contextWindow: chosenContext,
      maxTokens: chosenMaxTokens,
    }
    finalBudgetRaw = evaluate(candidate)
  } else {
    // 纯自定义补丁：在模型当前配置上只改 patch 给出的字段，保留其它字段不动。
    candidate = {
      ...model,
      ...patch,
    }
    chosenContext = candidate.contextWindow
    chosenMaxTokens = candidate.maxTokens
    finalBudgetRaw = evaluate(candidate)
    const rawFit = finiteNumber(finalBudgetRaw?.fitContextWindow)
    maxFitContextWindow = rawFit !== null && rawFit > 0 ? Math.trunc(rawFit) : null
    if (maxFitContextWindow !== null && nativeCap !== null) {
      maxFitContextWindow = Math.min(maxFitContextWindow, nativeCap)
    }
  }

  const finalBudget = normalizeBudget(finalBudgetRaw, nativeCap)
  if (!finalBudget || finalBudget.fits === null) {
    feasible = false
    reason = reason || '无法获取显存预算（GPU 探测或 GGUF 元数据不可用），无法确认该参数能否安全启动；请先修复显存探测后再应用。'
  } else if (finalBudget.fits === false) {
    feasible = false
    reason = reason || `按预算评估超出空闲显存：${finalBudget.note || `预计需要 ${finalBudget.estimatedMiB} MiB，空闲 ${finalBudget.freeMiB} MiB`}`
  }

  const after = pickTuneParams(candidate)
  const presetId = preset ? preset.id : 'custom'
  const presetName = preset ? preset.name : '自定义参数'
  return {
    preset: presetId,
    presetName,
    description: preset ? preset.description : '按 params 自定义修改模型参数（保留未指定的字段）。',
    feasible,
    reason,
    nativeContextLength: nativeCap,
    maxFitContextWindow,
    recommendedContextWindow: feasible ? chosenContext : null,
    contextWindow: chosenContext,
    params: after,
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