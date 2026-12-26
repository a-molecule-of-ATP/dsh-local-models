/**
 * 本地模型专用会话 preset 定义（运行时通过 agentPresets.register 注册）。
 *
 * 为什么需要它：DSH 的 compaction-basic 在 preset 内是隔离实例，用户 profile 根级的
 * `- id: compaction-basic` 不会被它读取；本地模型上下文窗口（20K/32K）远小于其默认
 * headroomTokens/maxTokens（65536），若不配置 modelPolicies，自动压缩永不触发、
 * 手动压缩也会因摘要被截断而失败。插件不能改用户 profile，也不能给别人的会话手写
 * 配置，因此自带一个 preset：插件集与内置 ptc 对齐，compaction-basic 按本地模型的
 * maxTokens 生成 modelPolicies。
 */

export const LOCAL_PRESET_ID = 'local-models'
export const LOCAL_PRESET_NAME = '本地模型'
export const LOCAL_PRESET_ORDER = 90
export const LOCAL_PRESET_PROVIDER = 'local-native'
export const LOCAL_PRESET_DESCRIPTION = '本地 llama.cpp 模型专用：按模型 maxTokens 自动配置长会话压缩策略。'

const PLAN_MODE_SECTION = [
  'You are in plan mode. Stay in plan mode until the user approves your plan through exit_plan_mode or switches the session mode. Imperative language to implement changes means plan the implementation, not execute it. A user\'s conversational agreement — including an answer confirming something you asked — approves nothing and does not end plan mode; fold the confirmed decision into the plan and submit it through exit_plan_mode.',
  '',
  'Explore first. Use non-mutating reads, searches, static analysis, and checks to ground the plan in the actual repository. Do not edit or write files, change configuration, run formatters or code generation that rewrites tracked files, commit, or otherwise carry out the plan. Prefer existing functions and patterns over new machinery.',
  '',
  'The tool catalog stays the same across modes for request-cache stability. These plan-mode rules override any later tool description or guidance that suggests using mutation tools; those tools remain listed to keep the tool catalog unchanged. Do not use todo_write to track this planning phase: it tracks implementation after an approved plan, while the plan itself belongs in exit_plan_mode.',
  '',
  'Resolve discoverable facts by inspection. Use ask_user_question only for user-owned choices or material ambiguity that inspection cannot answer. Do not ask the user where code lives or how current behavior works when you can find out.',
  '',
  'Make the plan decision-complete: state the goal and success criteria; group implementation changes by subsystem; identify public API, schema, and data-flow changes; cover edge cases, failure modes, tests, acceptance criteria, and explicit assumptions. Keep it concise enough to review but detailed enough that another engineer can implement it without making design decisions.',
  '',
  'When ready, call exit_plan_mode with the complete plan markdown, starting with a # title. Make exit_plan_mode the only and final tool call in that assistant response: it presents the plan for approval, and implementation begins only in a later step after approval. Do not paste the final plan as a plain reply or ask "should I proceed?" through prose or ask_user_question. If review rejects it, incorporate the feedback and present again. If the review channel is unavailable or aborted, stay in plan mode and ask the user to switch modes manually; do not proceed without approval.',
].join('\n')

const MAX_POLICY_TOKENS = 8192

/**
 * 单个本地模型的压缩策略：headroomTokens = maxTokens，取模型 maxTokens，
 * 且不超过窗口的 1/4（防止小窗口被 headroom 挤到没有 pressure 预算）。
 * 返回 null 表示该模型不适合生成策略（缺 id 或窗口非法）。
 */
export function compactionPolicyFor(model) {
  if (!model || typeof model !== 'object') return null
  const id = typeof model.id === 'string' ? model.id.trim() : ''
  if (id.length === 0) return null
  const contextWindow = Math.trunc(Number(model.contextWindow) || 0)
  if (!Number.isFinite(contextWindow) || contextWindow < 2048) return null
  const configured = Math.trunc(Number(model.maxTokens) || 0)
  const ceiling = Math.max(512, Math.min(MAX_POLICY_TOKENS, Math.floor(contextWindow / 4)))
  const maxTokens = Math.max(512, Math.min(configured > 0 ? configured : 4096, ceiling))
  return {
    provider: LOCAL_PRESET_PROVIDER,
    model: id,
    headroomTokens: maxTokens,
    maxTokens,
  }
}

/** 为当前模型清单生成 compaction-basic 的 modelPolicies（去重、保持配置顺序）。 */
export function buildCompactionPolicies(models = []) {
  const seen = new Set()
  const policies = []
  if (!Array.isArray(models)) return policies
  for (const model of models) {
    const policy = compactionPolicyFor(model)
    if (policy === null || seen.has(policy.model)) continue
    seen.add(policy.model)
    policies.push(policy)
  }
  return policies
}

/**
 * 内置 ptc preset 的插件清单（结构与 DSH web-app presets/ptc.patch.yml 对齐）。
 * 差异仅在：YAML 里的 `!!js` 表达式在运行时求值后写成静态值（依赖平台与 profileContext），
 * 以及 skill-filesystem 不再注入 dsh-agent-preset 包内的 skills 目录（本地模型用不到内置技能）。
 */
function buildPresetPlugins(policies) {
  const compactionBasic = policies.length > 0
    ? { id: 'compaction-basic', name: '@deepseek-ai/dsh-compaction-basic', config: { modelPolicies: policies.map((policy) => ({ ...policy })) } }
    : { id: 'compaction-basic', name: '@deepseek-ai/dsh-compaction-basic' }
  return [
    {
      id: 'persona',
      name: '@deepseek-ai/dsh-persona',
      config: { prefix: 'You are a coding agent powered by the {{model}} model.' },
    },
    { id: 'agent-instructions', name: '@deepseek-ai/dsh-agent-instructions', config: { maxBytes: 65536 } },
    { id: 'time-context', name: '@deepseek-ai/dsh-time-context' },
    { id: 'tool-bash', name: '@deepseek-ai/dsh-tool-bash', disabled: process.platform === 'win32' },
    { id: 'tool-pwsh', name: '@deepseek-ai/dsh-tool-pwsh', disabled: process.platform !== 'win32' },
    { id: 'tool-fs', name: '@deepseek-ai/dsh-tool-fs' },
    { id: 'tool-fs-search', name: '@deepseek-ai/dsh-tool-fs-search', config: { sampleOverCapGlobResults: false } },
    { id: 'tool-jobs', name: '@deepseek-ai/dsh-tool-jobs' },
    { id: 'tool-schedule', name: '@deepseek-ai/dsh-tool-schedule' },
    { id: 'skill-filesystem', name: '@deepseek-ai/dsh-skill-filesystem' },
    { id: 'tool-skill', name: '@deepseek-ai/dsh-tool-skill' },
    { id: 'command-goal', name: '@deepseek-ai/dsh-command-goal' },
    { id: 'tool-goal', name: '@deepseek-ai/dsh-tool-goal' },
    {
      id: 'planning',
      name: 'cordis:group',
      group: true,
      isolate: { planMode: true },
      config: [
        {
          id: 'plan-mode',
          name: '@deepseek-ai/dsh-plan-mode',
          config: { section: PLAN_MODE_SECTION },
        },
      ],
    },
    {
      id: 'compaction',
      name: 'cordis:group',
      group: true,
      isolate: { compaction: true, toolResultPruner: true },
      config: [
        compactionBasic,
        { id: 'command-compact', name: '@deepseek-ai/dsh-command-compact' },
        {
          id: 'tool-result-pruner',
          name: '@deepseek-ai/dsh-compaction-tool-result-pruner',
          config: { thresholdChars: 8192, headChars: 4096, tailChars: 1024 },
        },
      ],
    },
    {
      id: 'delegation',
      name: 'cordis:group',
      group: true,
      isolate: { workflowEngine: true },
      config: [
        { id: 'tool-subagent-control', name: '@deepseek-ai/dsh-tool-subagent-control', config: { interrupt: false } },
        {
          id: 'tool-subagent',
          name: '@deepseek-ai/dsh-tool-subagent',
          config: { provider: 'spawn', toolName: 'subagent', modelSelection: true, modelDiscovery: true },
        },
        { id: 'tool-subagent-fork', name: '@deepseek-ai/dsh-tool-subagent', config: { provider: 'fork', toolName: 'subagent_fork' } },
        { id: 'workflow-ptc', name: '@deepseek-ai/dsh-workflow-ptc', disabled: true, config: { provider: 'spawn' } },
        { id: 'tool-workflow', name: '@deepseek-ai/dsh-tool-workflow', disabled: true },
      ],
    },
    { id: 'tool-ask-user', name: '@deepseek-ai/dsh-tool-ask-user' },
    { id: 'tool-todo', name: '@deepseek-ai/dsh-tool-todo', config: { allowParallelInProgress: true } },
    { id: 'tool-web', name: '@deepseek-ai/dsh-tool-web', config: { fetch: true, searchTimeoutMs: 60000 } },
    { id: 'tool-registry-ptc', name: '@deepseek-ai/dsh-tool-registry-ptc' },
    { id: 'present', name: '@deepseek-ai/dsh-tool-present' },
    { id: 'tool-document', name: '@deepseek-ai/dsh-tool-document' },
    { id: 'tool-plugin-manager', name: '@deepseek-ai/dsh-plugin-manager/tools' },
    { id: 'tool-plugin-market', name: '@deepseek-ai/dsh-plugin-market/tools', disabled: true },
  ]
}

/**
 * 生成传给 agentPresets.register(definition) 的定义。
 * definition 结构与 @deepseek-ai/dsh-agent-preset 的 config 一致：{ id, name, description, order, plugins }。
 */
export function buildLocalPresetDefinition(models = []) {
  const policies = buildCompactionPolicies(models)
  return {
    id: LOCAL_PRESET_ID,
    name: LOCAL_PRESET_NAME,
    description: LOCAL_PRESET_DESCRIPTION,
    order: LOCAL_PRESET_ORDER,
    plugins: buildPresetPlugins(policies),
  }
}
