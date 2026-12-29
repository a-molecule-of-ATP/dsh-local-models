/**
 * dsh-local-tune：把「本地模型参数预设 / 一键调优」包装成面向 Agent 的工具 local_model_tune。
 *
 * 本包不直接读写模型配置，也不重复实现显存预算：
 * - 注入 dsh-local-models 提供的 Cordis 服务 localModelsTuner（list / preview / apply）；
 * - 只负责工具 schema、调用转发、结果格式化，方便模型在对话里自主完成「看模型 → 比预算 → 应用预设」。
 *
 * 依赖方向：dsh-local-tune → localModelsTuner 服务（dsh-local-models）。本地模型插件被停用或未安装时，
 * 本插件因 inject 不满足而不会注册工具，不会出现调用时报「服务不存在」的悬空工具。
 */

export const name = 'local-tune'
export const inject = ['tools', 'localModelsTuner']

export const TOOL_NAME = 'local_model_tune'
export const PRESET_IDS = ['low-vram', 'balanced', 'long-context']

export const TOOL_DESCRIPTION = [
  '本地 GGUF 模型参数预设 / 一键调优工具（数据来自 dsh-local-models）。',
  '按当前空闲显存预算，为已配置的本地模型计算三个预设的推荐上下文、预估显存占用和是否可容纳，并可一键写入模型高级设置。',
  '预设：low-vram（省显存：kv q8_0 + Flash Attention on + parallel 1，上下文≤8K、输出≤2048）；',
  'balanced（均衡：同样 q8_0 + FA on + np 1，上下文≤32K、输出≤4096）；',
  'long-context（长上下文优先：同样 q8_0 + FA on + np 1，上下文取当前空闲显存能容纳的最大档，输出≤4096）。',
  '用法：action:"list" 查看已配置模型、当前参数、显存空闲/总量与预设；',
  'action:"preview"（必填 modelId，可选 preset：不传则对比全部三个预设；可选 contextWindow / maxTokens）只计算不修改配置；',
  'action:"apply"（必填 modelId + preset；可带 contextWindow / maxTokens 覆盖，或 dryRun:true 仅预览）应用并保存配置。',
  '注意：apply 会写入 ~/.dsh/local-models/config.json，并且若目标模型正在运行会先停止它（下次请求或手动启动时按新参数运行）；',
  '仅在用户明确要求调整该模型参数 / 应用预设时调用 apply，不确定时先 list 或 preview 给出建议。',
  '预设只修改 kvType、flashAttention、parallel、contextWindow、maxTokens，保留 ngl、fit、extraArgs、thinking、vision、mmproj。',
  '若结果 feasible=false，说明当前空闲显存放不下该预设，应换更省显存的预设或先释放显存；',
  '显存预算来自实时 GPU 探测、GGUF 静态估算、实测校准与实测曲线（若有），最终运行占用仍以 llama-server 实测为准。',
].join('')

export const TOOL_PARAMETERS = {
  type: 'object',
  additionalProperties: false,
  properties: {
    action: {
      type: 'string',
      enum: ['list', 'preview', 'apply'],
      description: 'list：列出模型与预设；preview：预算对比预览（不改配置）；apply：应用预设并保存配置。',
    },
    modelId: {
      type: 'string',
      description: '本地模型 id（preview / apply 必填；list 可选，仅查看该模型）。可先用 action:"list" 获取。',
    },
    preset: {
      type: 'string',
      enum: PRESET_IDS,
      description: '预设 id：low-vram（省显存）/ balanced（均衡）/ long-context（长上下文优先）。preview 不填则对比全部；apply 必填。',
    },
    contextWindow: {
      type: 'integer',
      minimum: 2048,
      maximum: 1048576,
      description: '可选：自定义上下文窗口（2048–1048576），会覆盖该预设的推荐上下文。',
    },
    maxTokens: {
      type: 'integer',
      minimum: 256,
      maximum: 32768,
      description: '可选：自定义最大输出 tokens（256–32768），会覆盖该预设的默认输出上限。',
    },
    dryRun: {
      type: 'boolean',
      description: '仅 action:"apply" 有效：true 时按 apply 口径计算但只返回预览，不写配置、不停模型。',
    },
  },
  required: ['action'],
}

export const TOOL_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    ok: { type: 'boolean' },
    action: { type: 'string' },
    data: {},
  },
  required: ['ok', 'action', 'data'],
}

function numText(value, digits = 1) {
  const num = Number(value)
  if (value === null || value === undefined || value === '' || !Number.isFinite(num)) return '未知'
  return String(Math.round(num * 10 ** digits) / 10 ** digits)
}

function mibText(value) {
  const num = Number(value)
  if (value === null || value === undefined || value === '' || !Number.isFinite(num)) return '未知'
  return `${Math.round(num * 10) / 10} MiB`
}

function contextText(value) {
  const num = Number(value)
  if (value === null || value === undefined || value === '' || !Number.isFinite(num)) return '未知'
  if (num >= 1024 && num % 1024 === 0) return `${num / 1024}K`
  return String(Math.trunc(num))
}

function paramsText(params) {
  if (!params || typeof params !== 'object') return '未知'
  return `ctx ${contextText(params.contextWindow)} / maxTokens ${params.maxTokens ?? '未知'} / kv ${params.kvType ?? '未知'} / FA ${params.flashAttention ?? '未知'} / parallel ${params.parallel ?? '未知'}`
}

function changesText(changes) {
  if (!changes || typeof changes !== 'object') return '无'
  const entries = Object.entries(changes)
  if (entries.length === 0) return '无（当前已是该预设参数）'
  return entries.map(([key, item]) => {
    const from = key === 'contextWindow' ? contextText(item?.from) : String(item?.from)
    const to = key === 'contextWindow' ? contextText(item?.to) : String(item?.to)
    return `${key}: ${from} → ${to}`
  }).join('；')
}

function gpuText(gpu) {
  if (!gpu || (gpu.totalMiB === null && gpu.freeMiB === null)) return '显存信息不可用（未探测到 GPU 或驱动不支持）'
  return `${gpu.name || 'GPU'}：总 ${mibText(gpu.totalMiB)}，空闲 ${mibText(gpu.freeMiB)}${gpu.backend ? `（${gpu.backend}）` : ''}`
}

function budgetText(budget) {
  if (!budget || typeof budget !== 'object') return '预算不可用'
  const parts = []
  if (budget.estimatedMiB !== null) parts.push(`预估占用 ${mibText(budget.estimatedMiB)}`)
  if (budget.freeMiB !== null) parts.push(`空闲 ${mibText(budget.freeMiB)}`)
  if (budget.fits === true) parts.push('可容纳')
  else if (budget.fits === false) parts.push('超出空闲显存')
  else parts.push('能否容纳未知')
  if (budget.headroomMiB !== null) parts.push(`余量 ${mibText(budget.headroomMiB)}`)
  if (budget.fitContextWindow !== null) parts.push(`推荐最大 ${contextText(budget.fitContextWindow)}`)
  if (budget.calibrated) parts.push('已按实测校准')
  if (budget.measuredByCurve) parts.push('按实测曲线')
  let text = parts.join('，')
  if (budget.note) text += `（${budget.note}）`
  return text
}

function renderList(data) {
  const lines = ['本地模型调优（dsh-local-tune）']
  lines.push(`显存：${gpuText(data?.gpu)}`)
  const presets = Array.isArray(data?.presets) ? data.presets : []
  if (presets.length > 0) {
    lines.push('可选预设：')
    for (const preset of presets) {
      lines.push(`- ${preset.id}（${preset.name}）：${preset.description}`)
    }
  }
  const models = Array.isArray(data?.models) ? data.models : []
  lines.push(`已配置模型（${models.length}）：`)
  if (models.length === 0) lines.push('- （无已配置的本地模型）')
  for (const model of models) {
    const state = model.running ? '运行中' : '已停止'
    const native = model.nativeContextLength !== null && model.nativeContextLength !== undefined ? `原生上限 ${contextText(model.nativeContextLength)}` : ''
    lines.push(`- ${model.id}（${model.name || model.id}，${state}）`)
    lines.push(`  当前参数：${paramsText(model.params)}${native ? `；${native}` : ''}`)
    lines.push(`  当前预算：${budgetText(model.budget)}`)
  }
  lines.push('下一步：action:"preview" + modelId 查看各预设对比；action:"apply" + modelId + preset 应用。')
  return lines.join('\n')
}

function renderPlan(plan, index) {
  const lines = []
  const prefix = index === 0 || index ? `${index + 1}. ` : ''
  const status = plan.feasible ? '可行' : `不可行${plan.reason ? `：${plan.reason}` : ''}`
  lines.push(`${prefix}${plan.preset}（${plan.presetName}）— ${status}`)
  lines.push(`   推荐参数：${paramsText(plan.params)}${plan.recommendedContextWindow !== null ? `；推荐上下文 ${contextText(plan.recommendedContextWindow)}` : ''}`)
  lines.push(`   参数改动：${changesText(plan.changes)}`)
  lines.push(`   显存预算：${budgetText(plan.budget)}`)
  return lines.join('\n')
}

function renderPreview(data) {
  const lines = ['本地模型调优预览（未修改配置）']
  const model = data?.model || {}
  lines.push(`模型：${model.id}（${model.name || model.id}，${model.running ? '运行中' : '已停止'}）`)
  lines.push(`当前参数：${paramsText(model.params)}${model.nativeContextLength !== null && model.nativeContextLength !== undefined ? `；原生上下文上限 ${contextText(model.nativeContextLength)}` : ''}`)
  lines.push(`显存：${gpuText(data?.gpu)}`)
  const presets = Array.isArray(data?.presets) ? data.presets : (data?.plan ? [data.plan] : [])
  lines.push(`预设对比（${presets.length}）：`)
  presets.forEach((plan, i) => lines.push(renderPlan(plan, presets.length > 1 ? i : null)))
  return lines.join('\n')
}

function renderApply(data) {
  const dryRun = data?.dryRun === true
  const lines = [dryRun
    ? '本地模型调优（dryRun 预览：未写配置、未停止模型）'
    : `已应用预设 ${data?.preset}（${data?.presetName}）到模型 ${data?.model?.id}`]
  if (!dryRun && data?.wasRunning) lines.push('注意：该模型原本在运行，已先停止；下次对话请求或手动启动时会按新参数运行。')
  lines.push(`参数：${paramsText(data?.params)}`)
  lines.push(`参数改动：${changesText(data?.changes)}`)
  lines.push(`显存预算：${budgetText(data?.budget)}`)
  lines.push('如模型对速度或长度有新的要求，可再调用 preview 对比其它预设。')
  return lines.join('\n')
}

function renderResult(value) {
  const action = value?.action
  const data = value?.data
  if (action === 'list') return renderList(data)
  if (action === 'preview') return renderPreview(data)
  if (action === 'apply') return renderApply(data)
  return JSON.stringify(value ?? null)
}

export function apply(ctx, config = {}) {
  if (config && config.enabled === false) return
  const tuner = (() => {
    try {
      if (ctx.localModelsTuner) return ctx.localModelsTuner
    } catch { /* ignore getter errors */ }
    try {
      return typeof ctx.get === 'function' ? ctx.get('localModelsTuner') : undefined
    } catch {
      return undefined
    }
  })()
  if (!tuner || typeof tuner.list !== 'function' || typeof tuner.preview !== 'function' || typeof tuner.apply !== 'function') {
    throw new Error('localModelsTuner 服务不可用：请确认 dsh-local-models 已启用')
  }

  ctx.tools.register({
    name: TOOL_NAME,
    description: TOOL_DESCRIPTION,
    parameters: TOOL_PARAMETERS,
    output: {
      schema: TOOL_OUTPUT_SCHEMA,
      render: (_args, value) => [{ type: 'text', text: renderResult(value) }],
    },
    presentCall: (args) => ({
      card: 'generic',
      kind: 'other',
      title: `本地模型调优：${args?.action || '?'}${args?.modelId ? ` ${args.modelId}` : ''}${args?.preset ? ` / ${args.preset}` : ''}`,
      rawInput: args,
    }),
    async execute(args) {
      const action = String(args?.action ?? '').trim()
      if (action === 'list') {
        const data = await tuner.list({ modelId: args?.modelId })
        return { ok: true, action: 'list', data }
      }
      if (action === 'preview') {
        const modelId = String(args?.modelId ?? '').trim()
        if (!modelId) throw new Error('action:"preview" 需要 modelId；可先执行 action:"list" 获取已配置模型')
        const data = await tuner.preview({
          modelId,
          preset: args?.preset,
          contextWindow: args?.contextWindow,
          maxTokens: args?.maxTokens,
        })
        return { ok: true, action: 'preview', data }
      }
      if (action === 'apply') {
        const modelId = String(args?.modelId ?? '').trim()
        if (!modelId) throw new Error('action:"apply" 需要 modelId；可先执行 action:"list" 获取已配置模型')
        if (!args?.preset) throw new Error(`action:"apply" 需要 preset（可用：${PRESET_IDS.join(' / ')}）`)
        const data = await tuner.apply({
          modelId,
          preset: args?.preset,
          contextWindow: args?.contextWindow,
          maxTokens: args?.maxTokens,
          dryRun: args?.dryRun === true,
        })
        return { ok: true, action: 'apply', data }
      }
      throw new Error(`未知 action：${action || '(空)'}（可用：list / preview / apply）`)
    },
  })
}