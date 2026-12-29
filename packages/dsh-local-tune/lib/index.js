/**
 * dsh-local-tune：把本地模型的「状态 / 诊断 / 日志 / 历史 / 调参」按用途拆成 5 个专注的 Agent 工具：
 * - local_model_status   查看已配置模型、当前参数与显存预算
 * - local_model_diagnose 诊断指定模型（信号 / 最近运行 / 日志尾部 / 实测曲线）
 * - local_model_logs     读取和过滤模型日志尾部
 * - local_model_history  查看运行性能历史
 * - local_model_tune     预览预算或应用 preset / 自定义 params（可试启动）
 *
 * 本包不直接读写模型配置，也不重复实现显存预算：
 * - 注入 dsh-local-models 提供的 Cordis 服务 localModelsTuner
 *   （list / diagnose / logs / history / preview / apply）；
 * - 只负责工具 schema、调用转发、结果格式化。
 *
 * 依赖方向：dsh-local-tune → localModelsTuner 服务（dsh-local-models）。本地模型插件被停用或未安装时，
 * 本插件因 inject 不满足而不会注册工具，不会出现调用时报「服务不存在」的悬空工具。
 */

export const name = 'local-tune'
export const inject = ['tools', 'localModelsTuner']

export const PRESET_IDS = ['low-vram', 'balanced', 'long-context']
export const TUNABLE_FIELDS = [
  'contextWindow', 'maxTokens', 'kvType', 'flashAttention', 'parallel', 'ngl', 'fit', 'extraArgs',
  'cpuMoe', 'nCpuMoe', 'moeCacheMiB', 'moeCacheCpuShare',
  'specType', 'specDraftModel', 'specDraftMax', 'specDraftMin', 'specDraftNgl', 'specDraftUbatch', 'specDraftCpuMoe',
  'cacheRamMiB', 'ctxCheckpoints',
]
export const TOOL_NAMES = [
  'local_model_status',
  'local_model_diagnose',
  'local_model_logs',
  'local_model_history',
  'local_model_tune',
]

export const DISCOVERY_TOOL_NAMES = [
  'local_model_search',
  'local_model_download',
  'local_model_download_status',
  'local_model_download_cancel',
]

const TUNE_PARAM_PROPERTIES = {
  contextWindow: {
    type: 'integer',
    minimum: 2048,
    maximum: 1048576,
    description: '可选：自定义上下文窗口（2048–1048576），覆盖预设推荐值或修改当前值。',
  },
  maxTokens: {
    type: 'integer',
    minimum: 256,
    maximum: 32768,
    description: '可选：自定义最大输出 tokens（256–32768）。',
  },
  kvType: {
    type: 'string',
    enum: ['q8_0', 'f16'],
    description: '可选：KV cache 精度；q8_0 约省一半 KV 显存，f16 精度略高但更耗显存。',
  },
  flashAttention: {
    type: 'string',
    enum: ['on', 'off', 'auto'],
    description: '可选：Flash Attention 开关；通常 on 更省显存更快。',
  },
  parallel: {
    type: 'integer',
    minimum: 1,
    maximum: 8,
    description: '可选：并行槽位数；单对话 1 最省显存。',
  },
  ngl: {
    type: 'integer',
    minimum: 0,
    maximum: 999,
    description: '可选：GPU offload 层数（0–999，99 通常表示尽量全部 offload）。',
  },
  fit: {
    type: 'boolean',
    description: '可选：是否让 llama.cpp 自动 fit 到显存（--fit）。',
  },
  extraArgs: {
    type: 'array',
    items: { type: 'string' },
    description: '可选：额外启动参数数组，首项以 -- 开头，最多 32 项；会整体替换原有 extraArgs。语义化字段已覆盖的 MoE/MTP/DFlash/cache-ram/ctx-checkpoints 优先用对应字段。',
  },
  cpuMoe: {
    type: 'boolean',
    description: '可选：--cpu-moe，全部 MoE 专家权重放 CPU（适合显存放不下 MoE 专家时；与 nCpuMoe>0 互斥）。',
  },
  nCpuMoe: {
    type: 'integer',
    minimum: 0,
    maximum: 999,
    description: '可选：--n-cpu-moe N，前 N 层 MoE 专家权重放 CPU（0 关闭；与 cpuMoe 互斥）。',
  },
  moeCacheMiB: {
    type: 'integer',
    minimum: 0,
    maximum: 1048576,
    description: '可选：--moe-cache-mib N，为留在 CPU 的 MoE 专家设 GPU 缓存大小（MiB，0 关闭）。',
  },
  moeCacheCpuShare: {
    type: 'number',
    minimum: 0,
    maximum: 1,
    description: '可选：--moe-cache-cpu-share F（0–1），GPU 缓存满后未命中专家改由 CPU 计算的比例；需 moeCacheMiB>0。',
  },
  specType: {
    type: 'string',
    description: '可选：--spec-type，投机解码类型（可逗号组合）：draft-mtp / draft-dflash / draft-dspark / draft-simple / draft-eagle3 / draft-dflash2 / draft-lilicorr / ngram-simple / ngram-map-k / ngram-map-k4v / ngram-mod / ngram-cache；none 或 null 关闭。',
  },
  specDraftModel: {
    type: 'string',
    description: '可选：草稿模型 GGUF 路径（-md）。draft-simple/eagle3/dflash/dspark/dflash2/lilicorr 必填；draft-mtp 可空（用主模型内置 MTP 头）。',
  },
  specDraftMax: {
    type: 'integer',
    minimum: 1,
    maximum: 64,
    description: '可选：--spec-draft-n-max N，每轮最多起草 token 数（常用 2–8，DFlash 可 7–15）。',
  },
  specDraftMin: {
    type: 'integer',
    minimum: 0,
    maximum: 64,
    description: '可选：--spec-draft-n-min N，触发投机验证的最少草稿 token 数。',
  },
  specDraftNgl: {
    type: 'integer',
    minimum: 0,
    maximum: 999,
    description: '可选：--spec-draft-ngl N，草稿模型 GPU offload 层数（显存紧时调小或 0 放 CPU）。',
  },
  specDraftUbatch: {
    type: 'integer',
    minimum: 32,
    maximum: 4096,
    description: '可选：--spec-draft-n-ubatch N，草稿模型物理批大小；调小省显存。',
  },
  specDraftCpuMoe: {
    type: 'boolean',
    description: '可选：--spec-draft-cpu-moe，草稿模型是 MoE 时把专家权重放 CPU。',
  },
  cacheRamMiB: {
    type: 'integer',
    minimum: -1,
    maximum: 1048576,
    description: '可选：--cache-ram N，主机内存提示词缓存上限 MiB（-1 不限 / 0 关闭）；主机内存紧张时调小。',
  },
  ctxCheckpoints: {
    type: 'integer',
    minimum: 0,
    maximum: 1024,
    description: '可选：--ctx-checkpoints N，每路保留的上下文检查点数量（0 关闭）；调大占更多主机内存、前缀恢复命中更高。',
  },
}

const STATUS_PARAMETERS = {
  type: 'object',
  additionalProperties: false,
  properties: {
    modelId: {
      type: 'string',
      description: '可选：只查看某个本地模型 id；不填返回全部已配置模型。',
    },
  },
}

const DIAGNOSE_PARAMETERS = {
  type: 'object',
  additionalProperties: false,
  properties: {
    modelId: {
      type: 'string',
      description: '本地模型 id（必填）。可先用 local_model_status 获取。',
    },
    historyLimit: {
      type: 'integer',
      minimum: 1,
      maximum: 50,
      description: '返回最近多少条运行记录（默认 10，最多 50）。',
    },
    logBytes: {
      type: 'integer',
      minimum: 256,
      maximum: 65536,
      description: '读取日志尾部的字节数（默认 8192，最大 65536）。',
    },
  },
  required: ['modelId'],
}

const LOGS_PARAMETERS = {
  type: 'object',
  additionalProperties: false,
  properties: {
    modelId: {
      type: 'string',
      description: '本地模型 id（必填）。',
    },
    logBytes: {
      type: 'integer',
      minimum: 256,
      maximum: 65536,
      description: '读取日志尾部的字节数（默认 8192，最大 65536）。',
    },
    logGrep: {
      type: 'string',
      description: '按不区分大小写的正则过滤日志行，如 "error|oom|cuda|failed"。',
    },
    logLines: {
      type: 'integer',
      minimum: 1,
      maximum: 200,
      description: '最多返回多少行（取过滤后最后 N 行，默认 80）。',
    },
  },
  required: ['modelId'],
}

const HISTORY_PARAMETERS = {
  type: 'object',
  additionalProperties: false,
  properties: {
    modelId: {
      type: 'string',
      description: '可选：只查看某个模型的历史；不填返回全部模型。',
    },
    historyLimit: {
      type: 'integer',
      minimum: 1,
      maximum: 100,
      description: '返回最近多少条运行记录（默认 20，最多 100）。',
    },
    requestLimit: {
      type: 'integer',
      minimum: 0,
      maximum: 20,
      description: '每条运行附带最近多少条请求明细（默认 3，0 表示不带）。',
    },
  },
}

const TUNE_PARAMETERS = {
  type: 'object',
  additionalProperties: false,
  properties: {
    modelId: {
      type: 'string',
      description: '本地模型 id（必填）。可先用 local_model_status 获取。',
    },
    preset: {
      type: 'string',
      enum: PRESET_IDS,
      description: '预设起点：low-vram（省显存）/ balanced（均衡）/ long-context（长上下文优先）。',
    },
    params: {
      type: 'object',
      additionalProperties: false,
      properties: TUNE_PARAM_PROPERTIES,
      description: '自定义参数补丁（与 preset 可叠加，params 覆盖 preset）：只修改给出的字段，其余保留。',
    },
    contextWindow: {
      type: 'integer',
      minimum: 2048,
      maximum: 1048576,
      description: '快捷参数：等价于 params.contextWindow。',
    },
    maxTokens: {
      type: 'integer',
      minimum: 256,
      maximum: 32768,
      description: '快捷参数：等价于 params.maxTokens。',
    },
    dryRun: {
      type: 'boolean',
      description: 'true 时只计算并返回预览，不写配置、不停模型。',
    },
    start: {
      type: 'boolean',
      description: 'true 时保存后立即启动模型验证；失败会返回 startError 与启动日志尾部，配置仍保留。',
    },
  },
  required: ['modelId'],
}

const SEARCH_PARAMETERS = {
  type: 'object',
  additionalProperties: false,
  properties: {
    query: {
      type: 'string',
      description: '搜索关键词，例如 "Qwen3 4B GGUF" 或仓库名。',
    },
    source: {
      type: 'string',
      enum: ['all', 'modelscope', 'huggingface'],
      description: '搜索来源：all（默认，ModelScope 优先 + HuggingFace）/ modelscope / huggingface。',
    },
    limit: {
      type: 'integer',
      minimum: 1,
      maximum: 10,
      description: '最多返回多少个候选仓库（默认 5，最多 10）。',
    },
  },
  required: ['query'],
}

const DOWNLOAD_PARAMETERS = {
  type: 'object',
  additionalProperties: false,
  properties: {
    source: {
      type: 'string',
      enum: ['modelscope', 'huggingface'],
      description: '下载来源，来自 local_model_search 的候选 source。',
    },
    repo: {
      type: 'string',
      description: '模型仓库，例如 "Qwen/Qwen3-4B-GGUF"。',
    },
    files: {
      type: 'array',
      items: { type: 'string' },
      description: '要下载的主模型文件路径列表（分片要把所有分片路径都传入）；通常直接取 local_model_search 候选 options[].files。',
    },
    mmproj: {
      type: 'string',
      description: '可选：mmproj 文件路径（来自候选 mmprojFiles），会存为 mmproj.gguf。',
    },
    modelId: {
      type: 'string',
      description: '可选：模型 id / 默认子目录名；不填按仓库名生成。',
    },
    dest: {
      type: 'string',
      description: '可选：下载目标目录绝对路径；用户未指定时留空，使用 destination.directory（模型库 models/<id>/）。',
    },
    confirmed: {
      type: 'boolean',
      description: '必须由用户通过 ask 工具确认后才传 true；未确认（false/省略）会拒绝下载。',
    },
  },
  required: ['source', 'repo', 'files', 'confirmed'],
}

const DOWNLOAD_STATUS_PARAMETERS = {
  type: 'object',
  additionalProperties: false,
  properties: {
    jobId: {
      type: 'string',
      description: '可选：下载任务 id；不填返回最近任务与全部任务列表。',
    },
  },
}

const DOWNLOAD_CANCEL_PARAMETERS = {
  type: 'object',
  additionalProperties: false,
  properties: {
    jobId: {
      type: 'string',
      description: '可选：要取消的下载任务 id；不填取消最近进行中的任务。',
    },
  },
}

export const TOOL_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    ok: { type: 'boolean' },
    tool: { type: 'string' },
    data: {},
  },
  required: ['ok', 'tool', 'data'],
}

export const TOOL_DESCRIPTIONS = {
  status: '查看本地 GGUF 模型列表与状态：每个模型的当前参数（contextWindow / maxTokens / kvType / flashAttention / parallel / ngl / fit / extraArgs，以及 MoE 专家放置/缓存、MTP/DFlash 投机解码、cache-ram/ctx-checkpoints 等语义化高级参数）、运行状态、原生上下文上限、实时显存与预算，以及可用预设起点。只读，不修改配置。后续用 local_model_diagnose 看诊断，用 local_model_tune 调参。',
  diagnose: '诊断指定的本地模型：汇总当前参数、显存预算、实测曲线、中文诊断信号（OOM/显存分配失败日志、最近启动失败或崩溃、低速度/高 TTFT、预算超限、FA 关闭、kv=f16、parallel>1 等）、最近运行性能与请求错误、日志尾部与错误关键词行，以及可调 params 字段说明。只读；据此用 local_model_tune 选择 preset 或自定义 params，再用 local_model_logs / local_model_history 细看。',
  logs: '读取并过滤指定本地模型的 llama-server 日志尾部：支持字节数、正则过滤与最近 N 行，返回错误/警告关键词行与 OOM/显存分配失败探测结果。只读，适合排查启动失败、CUDA 错误、显存不足。',
  history: '查看本地模型的运行性能历史（可按 modelId 过滤）：每次运行的状态、停止/退出原因与错误、启动参数快照、用时、TTFT、生成速度 tokens/s、显存峰值、输入/输出 tokens 与最近请求错误，用于对比不同参数的效果。只读。',
  tune: '按显存预算预览或应用本地模型参数：不传 preset/params 时对比三个预设；传 preset 和/或 params 且 dryRun:true 时只预览预算、改动与可行性；不设 dryRun（或 false）时保存配置并按需试启动（start:true）。params 可自定义 contextWindow（2048–1048576）、maxTokens（256–32768）、kvType（q8_0/f16）、flashAttention（on/off/auto）、parallel（1–8）、ngl（0–999）、fit（布尔）、extraArgs（字符串数组，首项 -- 开头，最多 32 项），以及语义化高级参数：MoE 专家放置/缓存（cpuMoe / nCpuMoe / moeCacheMiB / moeCacheCpuShare）、投机解码 MTP/DFlash/DSpark/ngram（specType / specDraftModel / specDraftMax / specDraftMin / specDraftNgl / specDraftUbatch / specDraftCpuMoe）、主机提示缓存（cacheRamMiB / ctxCheckpoints）；preset 只是起点，可被 params 覆盖。apply 会写入 ~/.dsh/local-models/config.json 并在需要时先停止运行中的模型；仅在用户要求调参或你正在按诊断结果自主调优时调用；feasible=false 会拒绝写入。',
  search: '搜索在线 GGUF 模型仓库（ModelScope 优先、HuggingFace 兼容），返回候选仓库与可选量化档位、文件路径、大小和默认下载目录。只读搜索，不会自动下载。重要：返回结果会附带 preDownloadCheck 与 ask 选项；你必须先检查当前可用工具/插件里是否已有下载器类能力：有则按该下载器规范调用并把文件放入 destination.directory；没有则必须先调用 ask 工具让用户确认要下载的仓库、量化档位、是否含 mmproj 以及存放目录，用户未确认前不得下载。',
  download: '调用本地下载器开始后台下载模型文件，支持 .part 断点续传、取消和进度查询。调用前必须已完成：1）用 local_model_search 选候选；2）确认当前有可用的下载器工具/插件（本工具即本地下载器）；3）通过 ask 工具让用户确认仓库、文件、是否含 mmproj 和目录；4）作为工具参数传 confirmed:true。默认写入 <stateDir>/models/<modelId>/，主模型存 model.gguf、分片保留原名、mmproj 存 mmproj.gguf；用户指定其他目录时传 dest 绝对路径。',
  downloadStatus: '查询本地模型下载任务的状态与进度（可按 jobId 查询，或不传返回最近任务和列表）。下载是后台任务；下载完成后可继续导入/校验模型或启动试运行。',
  downloadCancel: '取消进行中的本地模型下载任务（可按 jobId，不传取消最近进行中的任务）。已下载的 .part 文件会保留以支持断点续传。',
}

export const TOOL_PARAMETERS = {
  status: STATUS_PARAMETERS,
  diagnose: DIAGNOSE_PARAMETERS,
  logs: LOGS_PARAMETERS,
  history: HISTORY_PARAMETERS,
  tune: TUNE_PARAMETERS,
  search: SEARCH_PARAMETERS,
  download: DOWNLOAD_PARAMETERS,
  downloadStatus: DOWNLOAD_STATUS_PARAMETERS,
  downloadCancel: DOWNLOAD_CANCEL_PARAMETERS,
}

function isFiniteNumber(value) {
  return value !== null && value !== undefined && value !== '' && Number.isFinite(Number(value))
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

function valueText(value) {
  if (Array.isArray(value)) return value.length === 0 ? '[]' : value.join(' ')
  if (value === null || value === undefined) return '未知'
  return String(value)
}

function paramsText(params) {
  if (!params || typeof params !== 'object') return '未知'
  let text = `ctx ${contextText(params.contextWindow)} / maxTokens ${params.maxTokens ?? '未知'} / kv ${params.kvType ?? '未知'} / FA ${params.flashAttention ?? '未知'} / parallel ${params.parallel ?? '未知'}`
  if (params.ngl !== undefined && params.ngl !== null) text += ` / ngl ${params.ngl}`
  if (params.fit !== undefined && params.fit !== null) text += ` / fit ${params.fit ? 'on' : 'off'}`
  if (Array.isArray(params.extraArgs) && params.extraArgs.length > 0) text += ` / extraArgs ${params.extraArgs.join(' ')}`
  if (params.cpuMoe === true) text += ' / cpuMoe on'
  if (Number.isInteger(params.nCpuMoe) && params.nCpuMoe > 0) text += ` / nCpuMoe ${params.nCpuMoe}`
  if (Number.isInteger(params.moeCacheMiB) && params.moeCacheMiB > 0) {
    text += ` / moeCache ${params.moeCacheMiB} MiB`
    if (Number.isFinite(Number(params.moeCacheCpuShare)) && Number(params.moeCacheCpuShare) > 0) text += `(cpuShare ${params.moeCacheCpuShare})`
  }
  if (params.specType) {
    text += ` / spec ${params.specType}`
    if (params.specDraftModel) text += `(${params.specDraftModel})`
    if (Number.isInteger(params.specDraftMax)) text += ` nMax ${params.specDraftMax}`
    if (Number.isInteger(params.specDraftMin) && params.specDraftMin > 0) text += ` nMin ${params.specDraftMin}`
    if (Number.isInteger(params.specDraftNgl)) text += ` draftNgl ${params.specDraftNgl}`
    if (Number.isInteger(params.specDraftUbatch)) text += ` draftUbatch ${params.specDraftUbatch}`
    if (params.specDraftCpuMoe === true) text += ' draftCpuMoe on'
  }
  if (Number.isInteger(params.cacheRamMiB)) text += ` / cacheRam ${params.cacheRamMiB} MiB`
  if (Number.isInteger(params.ctxCheckpoints)) text += ` / checkpoints ${params.ctxCheckpoints}`
  return text
}

function changesText(changes) {
  if (!changes || typeof changes !== 'object') return '无'
  const entries = Object.entries(changes)
  if (entries.length === 0) return '无（当前已是该参数）'
  return entries.map(([key, item]) => {
    const from = key === 'contextWindow' ? contextText(item?.from) : valueText(item?.from)
    const to = key === 'contextWindow' ? contextText(item?.to) : valueText(item?.to)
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
  const lines = ['本地模型状态（dsh-local-tune）']
  lines.push(`显存：${gpuText(data?.gpu)}`)
  const presets = Array.isArray(data?.presets) ? data.presets : []
  if (presets.length > 0) {
    lines.push('可选预设（只是起点，可用 params 覆盖任意字段）：')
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
  lines.push('下一步：用 local_model_diagnose 看诊断信号/日志/历史；需要细看日志用 local_model_logs，对比历史用 local_model_history；最后用 local_model_tune 预览并应用 preset 或自定义 params（可 start:true 试启动）。')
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
  lines.push(`方案对比（${presets.length}）：`)
  presets.forEach((plan, i) => lines.push(renderPlan(plan, presets.length > 1 ? i : null)))
  lines.push('确认方案后：调用 local_model_tune + modelId + preset/params 正式应用（可加 start:true 试启动）。')
  return lines.join('\n')
}

function renderApply(data) {
  const dryRun = data?.dryRun === true
  const label = data?.preset === 'custom' ? '自定义参数' : `预设 ${data?.preset}（${data?.presetName}）`
  const lines = [dryRun
    ? `本地模型调优（dryRun 预览：未写配置、未停止模型）— ${label}`
    : `已应用${label}到模型 ${data?.model?.id}`]
  if (!dryRun && data?.wasRunning) lines.push('注意：该模型原本在运行，已先停止。')
  lines.push(`参数：${paramsText(data?.params)}`)
  lines.push(`参数改动：${changesText(data?.changes)}`)
  lines.push(`显存预算：${budgetText(data?.budget)}`)
  if (!dryRun && data?.startRequested === true) {
    if (data?.started === true) {
      lines.push(`试启动成功：状态 ${data?.runtime?.state ?? 'running'}，PID ${data?.runtime?.pid ?? '未知'}，端口 ${data?.runtime?.port ?? '未知'}。`)
      lines.push('建议继续用 local_model_diagnose 确认启动日志无 OOM/错误，并观察实际运行性能；也可让用户发一条消息实测 TTFT/速度后再 tune。')
    } else {
      lines.push(`试启动失败：${data?.startError || '未知错误'}`)
      if (data?.startupLog) lines.push(`启动日志尾部：\n${data.startupLog}`)
      lines.push('配置已保存但未成功启动：请结合 startupLog 与 local_model_diagnose 调整 params 后重新 tune（例如降低 contextWindow / kv q8_0 / parallel 1 / 调低 ngl），或改回原参数。')
    }
  }
  if (dryRun) lines.push('确认无误后去掉 dryRun 再次调用 local_model_tune 即可保存。')
  return lines.join('\n')
}

function renderRunLine(run, index) {
  const head = `${index !== null && index !== undefined ? `${index + 1}. ` : ''}${run.status || '未知状态'}`
  const reason = run.stopReason ? ` / ${run.stopReason}` : ''
  const err = run.error ? `：${String(run.error).replace(/\s+/g, ' ').slice(0, 300)}` : ''
  const lines = [`${head}${reason}${err}`]
  const when = run.startedAt ? new Date(run.startedAt).toLocaleString('zh-CN', { hour12: false }) : '时间未知'
  const duration = run.durationMs !== null && run.durationMs !== undefined ? `${(run.durationMs / 1000).toFixed(1)}s` : '未知'
  lines.push(`   参数：${paramsText(run.params)}`)
  const metrics = []
  metrics.push(`用时 ${duration}`)
  metrics.push(`请求 ${run.requestCount ?? 0}`)
  metrics.push(`速度 ${numText(run.avgTokensPerSec ?? run.tokensPerSec)} tokens/s`)
  metrics.push(`TTFT ${numText(run.avgTtftMs ?? run.ttftMs, 0)} ms`)
  metrics.push(`显存峰值 ${mibText(run.peakVramMiB)}`)
  metrics.push(`tokens 输入/输出 ${run.inputTokens ?? 0}/${run.outputTokens ?? 0}`)
  lines.push(`   ${when}｜${metrics.join('｜')}`)
  const badRequests = Array.isArray(run.recentRequests) ? run.recentRequests.filter((item) => item?.error) : []
  if (badRequests.length > 0) {
    lines.push(`   最近请求错误：${badRequests.map((item) => item.error).join('；').slice(0, 400)}`)
  }
  return lines.join('\n')
}

function renderDiagnose(data) {
  const lines = ['本地模型诊断（dsh-local-tune）']
  const model = data?.model || {}
  lines.push(`模型：${model.id}（${model.name || model.id}，${model.running ? '运行中' : '已停止'}）`)
  lines.push(`当前参数：${paramsText(model.params)}${model.nativeContextLength !== null && model.nativeContextLength !== undefined ? `；原生上下文上限 ${contextText(model.nativeContextLength)}` : ''}`)
  lines.push(`显存：${gpuText(data?.gpu)}`)
  lines.push(`预算：${budgetText(data?.budget)}`)
  if (data?.probeCurve) {
    const curve = data.probeCurve
    lines.push(`实测曲线：最大可行 ${contextText(curve.maxFeasibleContext)}，${curve.pointCount ?? 0} 个实测点${curve.r2 !== null && curve.r2 !== undefined ? `，R²=${numText(curve.r2, 3)}` : ''}${curve.updatedAt ? `，更新于 ${curve.updatedAt}` : ''}`)
  }
  const signals = Array.isArray(data?.signals) ? data.signals : []
  lines.push(`诊断信号（${signals.length}）：`)
  if (signals.length === 0) lines.push('- 暂无异常信号')
  signals.forEach((signal, i) => lines.push(`${i + 1}. ${signal}`))
  const runs = Array.isArray(data?.recentRuns) ? data.recentRuns : []
  lines.push(`最近运行（${runs.length}）：`)
  if (runs.length === 0) lines.push('- （暂无运行历史）')
  runs.forEach((run, i) => lines.push(renderRunLine(run, i)))
  const log = data?.log || {}
  lines.push(`日志尾部（共 ${log.lineCount ?? 0} 行，${log.oomSuspected ? '疑似 OOM/显存分配失败' : '未发现 OOM 关键词'}）：`)
  if (Array.isArray(log.errorLines) && log.errorLines.length > 0) {
    lines.push('错误/警告关键词行：')
    for (const line of log.errorLines) lines.push(`  ${line}`)
  }
  if (log.text) lines.push(String(log.text).length > 6000 ? `…（前文省略）\n${String(log.text).slice(-6000)}` : String(log.text))
  else lines.push('（日志为空或尚未启动过）')
  lines.push(`可调 params 字段：${TUNABLE_FIELDS.join(' / ')}（范围见 local_model_tune 工具说明）`)
  lines.push('下一步：按日志/信号选择 params → local_model_tune（dryRun:true）预览预算 → local_model_tune 正式应用（可 start:true）→ 再 local_model_diagnose 复查；细看日志用 local_model_logs，对比历史用 local_model_history。')
  return lines.join('\n')
}

function renderLogs(data) {
  const lines = [`模型 ${data?.modelId} 日志（读取 ${data?.bytes ?? 0} 字节，共 ${data?.lineCount ?? 0} 行）`]
  if (data?.grep) lines.push(`过滤正则：${data.grep}（返回 ${data.returnedLines ?? 0} 行${data.truncated ? '，已截断到最近 N 行' : ''}）`)
  lines.push(`OOM/显存分配失败关键词：${data?.oomSuspected ? '发现' : '未发现'}`)
  if (Array.isArray(data?.errorLines) && data.errorLines.length > 0) {
    lines.push('错误/警告关键词行：')
    for (const line of data.errorLines) lines.push(`  ${line}`)
  }
  lines.push('日志内容：')
  lines.push(data?.text ? String(data.text) : '（空）')
  return lines.join('\n')
}

function renderHistory(data) {
  const lines = [`运行性能历史（模型 ${data?.modelId || '全部'}，返回 ${Array.isArray(data?.runs) ? data.runs.length : 0} 条，最多 ${data?.limit ?? '?'} 条）`]
  const runs = Array.isArray(data?.runs) ? data.runs : []
  if (runs.length === 0) lines.push('（暂无运行记录；local_model_tune 时可带 start:true 试启动，或让用户发消息后继续调优）')
  runs.forEach((run, i) => lines.push(renderRunLine(run, i)))
  lines.push('对比这些运行的参数与速度/TTFT/显存峰值，结合 local_model_diagnose 的日志与信号决定下一轮 params。')
  return lines.join('\n')
}

function renderSearch(data) {
  const lines = [`在线 GGUF 模型搜索：${data?.query || ''}（来源 ${Array.isArray(data?.sources) ? data.sources.join(' / ') : '未知'}，候选 ${data?.count ?? 0}）`]
  lines.push(`必须先检查当前可用工具/插件是否有下载器类能力：有则按该下载器规范调用；没有则必须先调用 ask 询问用户，不能直接下载。`)
  lines.push(`默认下载目录：${data?.destination?.directory || '未知'}（${data?.destination?.hint || '主模型 model.gguf / mmproj.gguf'}）`)
  const candidates = Array.isArray(data?.candidates) ? data.candidates : []
  if (candidates.length === 0) lines.push('（没有找到候选；可调整 query 或 source 后重试）')
  candidates.forEach((candidate, i) => {
    lines.push(`${i + 1}. [${candidate.source}] ${candidate.repo} — 下载 ${candidate.downloads ?? 0} / 赞 ${candidate.likes ?? 0}`)
    const options = Array.isArray(candidate.options) ? candidate.options : []
    if (options.length === 0) lines.push('   （未找到 .gguf 文件列表或仓库文件接口失败）')
    for (const option of options) {
      lines.push(`   - ${option.quant}${option.sharded ? '（分片）' : ''}：${option.sizeMiB !== null ? option.sizeMiB + ' MiB' : '大小未知'}；files=${JSON.stringify(option.files)}`)
    }
    if (Array.isArray(candidate.mmprojFiles) && candidate.mmprojFiles.length > 0) {
      lines.push(`   mmproj：${candidate.mmprojFiles.join(', ')}`)
    }
  })
  if (Array.isArray(data?.ask?.options) && data.ask.options.length > 0) {
    lines.push('调用 ask 时可使用的选项：')
    for (const option of data.ask.options) lines.push(`- ${option.label}`)
  }
  if (Array.isArray(data?.warnings) && data.warnings.length > 0) lines.push(`警告：${data.warnings.join('；')}`)
  lines.push('下一步：按 preDownloadCheck 检查下载器；用 ask 确认后调用 local_model_download（传 confirmed:true），再用 local_model_download_status 查看进度。')
  return lines.join('\n')
}

function renderDownload(data) {
  const job = data?.job || data?.data?.job || {}
  const lines = [`本地模型下载任务 ${job.id || ''}：${job.state || '未知状态'}`]
  lines.push(`来源/仓库：${job.source || '?'} / ${job.repo || '?'}`)
  lines.push(`目录：${job.dest || data?.destination?.directory || '?'}`)
  if (job.percent !== null && job.percent !== undefined) lines.push(`进度：${job.percent}%（${job.received ?? 0} / ${job.total ?? '?'} 字节）`)
  for (const file of Array.isArray(job.files) ? job.files : []) {
    lines.push(`- ${file.fileName || file.path}：${file.state}${file.error ? ' — ' + file.error : ''}`)
  }
  if (job.error) lines.push(`错误：${job.error}`)
  lines.push('下一步：用 local_model_download_status 查询进度；完成后可导入/校验 GGUF 并启动。')
  return lines.join('\n')
}

function renderDownloadStatus(data) {
  const job = data?.job
  if (!job) return `本地模型下载任务：暂无任务（共 ${Array.isArray(data?.jobs) ? data.jobs.length : 0} 条）`
  return renderDownload({ job })
}

function hasCustomParams(args) {
  return args?.params !== undefined || args?.contextWindow !== undefined || args?.maxTokens !== undefined
}

function presentCallTitle(toolKey, args) {
  const model = args?.modelId ? ` ${args.modelId}` : ''
  const preset = args?.preset ? ` / ${args.preset}` : ''
  const titles = {
    status: '本地模型状态',
    diagnose: '本地模型诊断',
    logs: '本地模型日志',
    history: '运行性能历史',
    tune: args?.dryRun === true || (!args?.preset && !hasCustomParams(args || {})) ? '本地模型调优预览' : '本地模型调优',
    search: '在线模型搜索',
    download: '下载本地模型',
    downloadStatus: '模型下载进度',
    downloadCancel: '取消模型下载',
  }
  return `${titles[toolKey]}${model}${toolKey === 'tune' ? preset : ''}`
}

function makeOutput(renderFn) {
  return {
    schema: TOOL_OUTPUT_SCHEMA,
    render: (_args, value) => [{ type: 'text', text: renderFn(value?.data) }],
  }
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
  const requiredMethods = ['list', 'diagnose', 'logs', 'history', 'preview', 'apply']
  if (!tuner || requiredMethods.some((method) => typeof tuner[method] !== 'function')) {
    throw new Error(`localModelsTuner 服务不可用或版本过旧（需要 ${requiredMethods.join(' / ')}）：请确认 dsh-local-models 已启用并更新`)
  }

  const register = (toolKey, toolName, parameters, execute, renderFn) => {
    ctx.tools.register({
      name: toolName,
      description: TOOL_DESCRIPTIONS[toolKey],
      parameters,
      output: makeOutput(renderFn),
      presentCall: (args) => ({
        card: 'generic',
        kind: 'other',
        title: presentCallTitle(toolKey, args || {}),
        rawInput: args,
      }),
      async execute(args = {}) {
        const data = await execute(args || {})
        return { ok: true, tool: toolName, data }
      },
    })
  }

  register('status', 'local_model_status', STATUS_PARAMETERS, async (args) => {
    return tuner.list({ modelId: args.modelId })
  }, renderList)

  register('diagnose', 'local_model_diagnose', DIAGNOSE_PARAMETERS, async (args) => {
    const modelId = String(args?.modelId ?? '').trim()
    if (!modelId) throw new Error('local_model_diagnose 需要 modelId；可先调用 local_model_status 获取已配置模型')
    return tuner.diagnose({
      modelId,
      historyLimit: args?.historyLimit,
      logBytes: args?.logBytes,
    })
  }, renderDiagnose)

  register('logs', 'local_model_logs', LOGS_PARAMETERS, async (args) => {
    const modelId = String(args?.modelId ?? '').trim()
    if (!modelId) throw new Error('local_model_logs 需要 modelId；可先调用 local_model_status 获取已配置模型')
    return tuner.logs({
      modelId,
      bytes: args?.logBytes,
      grep: args?.logGrep,
      maxLines: args?.logLines,
    })
  }, renderLogs)

  register('history', 'local_model_history', HISTORY_PARAMETERS, async (args) => {
    return tuner.history({
      modelId: args?.modelId,
      limit: args?.historyLimit,
      requestLimit: args?.requestLimit,
    })
  }, renderHistory)

  register('tune', 'local_model_tune', TUNE_PARAMETERS, async (args) => {
    const modelId = String(args?.modelId ?? '').trim()
    if (!modelId) throw new Error('local_model_tune 需要 modelId；可先调用 local_model_status 获取已配置模型')
    const hasPreset = args?.preset !== undefined && args?.preset !== null && String(args.preset).trim() !== ''
    const custom = hasCustomParams(args)
    if (!hasPreset && !custom) {
      if (args?.dryRun === true) {
        throw new Error(`local_model_tune 预览指定方案需要 preset（${PRESET_IDS.join(' / ')}）或 params 自定义调参字段（至少一个）；两者都不传则直接对比全部预设`)
      }
      return tuner.preview({ modelId })
    }
    return tuner.apply({
      modelId,
      preset: args?.preset,
      params: args?.params,
      contextWindow: args?.contextWindow,
      maxTokens: args?.maxTokens,
      dryRun: args?.dryRun === true,
      start: args?.start === true,
    })
  }, (data) => {
    if (data?.applied === true || data?.dryRun === true) return renderApply(data)
    if (Array.isArray(data?.presets)) return renderPreview(data)
    return renderApply(data)
  })

  // 在线模型搜索/下载：向后兼容旧版 localModelsTuner（缺少这些方法时不注册新工具）。
  const hasDiscovery = typeof tuner.search === 'function' && typeof tuner.download === 'function'
  if (!hasDiscovery) return

  register('search', 'local_model_search', SEARCH_PARAMETERS, async (args) => {
    const result = await tuner.search({ query: args?.query, source: args?.source, limit: args?.limit })
    const candidates = Array.isArray(result?.candidates) ? result.candidates : []
    const askOptions = []
    for (const candidate of candidates) {
      const options = Array.isArray(candidate.options) ? candidate.options : []
      for (const option of options) {
        askOptions.push({
          label: `${candidate.repo} · ${option.quant}${option.sharded ? '（分片）' : ''} · ${option.sizeMiB !== null ? option.sizeMiB + ' MiB' : '大小未知'}`,
          source: candidate.source,
          repo: candidate.repo,
          files: option.files,
          mmproj: Array.isArray(candidate.mmprojFiles) && candidate.mmprojFiles.length > 0 ? candidate.mmprojFiles[0] : null,
          sizeMiB: option.sizeMiB,
        })
      }
    }
    const rootDir = typeof tuner.defaultModelsDir === 'function' ? tuner.defaultModelsDir() : tuner.defaultModelsDir
    const firstRepo = candidates[0]?.repo || ''
    const suggestedId = (String(firstRepo).split('/').pop() || 'model').toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^[^a-z0-9]+/, '') || 'model'
    return {
      ...result,
      requiresUserChoice: true,
      instruction: '先检查当前可用工具/插件里是否已有下载器类能力：有则按该下载器规范调用并把文件放入 destination.directory；如果没有，必须先用 ask 工具向用户确认要下载的仓库、量化档位、是否包含 mmproj 以及存放目录，用户确认前不得下载。',
      preDownloadCheck: {
        checkFor: ['下载器', 'model download', 'http download', 'aria2', 'curl/wget shell tool', 'local_model_download'],
        ifAvailable: '按该下载器工具的参数规范调用，并把文件放到 destination.directory。',
        ifMissing: '必须先调用 ask 工具询问用户如何处理（使用内置下载器 / 手动提供文件 / 取消）。',
      },
      ask: {
        question: askOptions.length > 0 ? '要下载哪个模型和量化档位？是否包含 mmproj、使用默认目录还是其他目录？' : '没有找到可下载的 GGUF 选项；要调整搜索词/来源，还是手动提供本地文件？',
        options: askOptions.slice(0, 12),
        extraQuestions: [
          '是否同时下载视觉投影文件 mmproj？',
          '确认下载到默认目录，还是指定其他绝对路径？',
        ],
      },
      destination: {
        directory: rootDir ? `${rootDir}/${suggestedId}/` : '<stateDir>/models/<model-id>/',
        defaultModelId: suggestedId || 'model',
        hint: '主模型放 model.gguf，分片保留原名，mmproj 放 mmproj.gguf；用户指定其他目录时使用其绝对路径。',
      },
    }
  }, renderSearch)

  register('download', 'local_model_download', DOWNLOAD_PARAMETERS, async (args) => {
    if (args?.confirmed !== true) {
      throw new Error('下载前必须先用 ask 工具向用户确认仓库、文件、mmproj 与保存目录，确认后传 confirmed:true 再调用 local_model_download')
    }
    return tuner.download({
      source: args?.source,
      repo: args?.repo,
      files: args?.files,
      mmproj: args?.mmproj,
      modelId: args?.modelId,
      dest: args?.dest,
      confirmed: true,
    })
  }, renderDownload)

  if (typeof tuner.downloadStatus === 'function') {
    register('downloadStatus', 'local_model_download_status', DOWNLOAD_STATUS_PARAMETERS, async (args) => {
      return tuner.downloadStatus({ jobId: args?.jobId })
    }, renderDownloadStatus)
  }
  if (typeof tuner.downloadCancel === 'function') {
    register('downloadCancel', 'local_model_download_cancel', DOWNLOAD_CANCEL_PARAMETERS, async (args) => {
      return tuner.downloadCancel({ jobId: args?.jobId })
    }, renderDownload)
  }
}