import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { fileURLToPath } from 'node:url'

export const name = 'dsh-local-profile'
export const inject = ['tools', 'systemPrompt', 'agents']

const LOG_MAX_BYTES = 2 * 1024 * 1024

// 精简层 v3：按用途给每个本地模型分配对口工具集；不注入提示词、删掉 DSH 原生无用段落、
// 屏蔽 skill 目录。注意区分：不注入 = 我们不加正文；删段 = 移除 DSH 原生段落。
// 工具集按 2026-12-20 定义：4B=视觉 OCR / R1=长文压缩推理 / 9B=中文与代码初筛。
// 只有 profile 显式声明了对应字段才启用该能力，缺省即用下面的默认清单。

// 从 dsh-local-trim 的默认清单照搬（已在生产环境验证，删错段会让宿主重建或报错）。
export const DEFAULT_DROP_SECTIONS = [
  // 身份段：DSH 原生把本地模型当 coding agent，会把"汇报工具集"这类问句误判成构建任务。
  // 只删掉身份暗示，不注入任何替代正文。
  'harness:identity',
  'deployment:persona-prefix',
  'ui:deliverable-file-references',
  'app:web-surface',
  'tool:goal',
  'tool:ralph',
  'tool:session-query',
  'tool:pty',
  'harness:source',
  'tool:mindmap',
  'free-search:engines',
  'dshpg-capabilities',
  'mnemon:routing',
  'plugin:dsh-imagegen',
  'dsh-excel-chat:interaction',
  'dsh-ops:repository-tooling:mode-standard',
  'dsh-ops:repository-tooling:mode-ptc',
  'dsh-ops:repository-tooling:mode-cordis',
  'timeline:planning',
  'computer-use:dsh-cua',
  'soul:memory',
  'soul:persona',
  'soul:recall',
]

export const DEFAULT_DROP_CONTEXTS = ['mnemon:memory-view', 'mnemon:runtime-memory', 'soul:recall']

const DEFAULT_PROFILES = [
  {
    id: 'vision-ocr',
    match: { provider: 'local-native', model: 'qwen3.5-4b' },
    // 用途：图片 OCR、截图识别、带图消息读取、图片元数据定位。只读，不写文件、不发送消息。
    tools: { allow: ['read_image', 'read', 'grep', 'glob', 'im_read', 'im_history'] },
    skillCatalog: { mode: 'hide' },
  },
  {
    id: 'long-reason',
    match: { provider: 'local-native', model: 'deepseek-r1-8b*' },
    // 用途：长文/长日志压缩、健康指标结构化、群聊摘要。只出压缩要点，不下结论。
    tools: { allow: ['read', 'grep', 'glob', 'im_read', 'im_history', 'web_fetch', 'read_mcp_resource'] },
    skillCatalog: { mode: 'hide' },
  },
  {
    id: 'text-code',
    match: { provider: 'local-native', model: 'qwen3.5-9b' },
    // 用途：插件报错归类、代码片段定位、中文解释、素材整理、页面文本提取。
    // skill 仅用于专用只读提取模板（可选）；skill 目录不注入，模型仅在用户显式调用时可用。
    tools: { allow: ['read', 'grep', 'glob', 'im_read', 'im_history', 'web_fetch', 'read_mcp_resource', 'skill'] },
    skillCatalog: { mode: 'hide' },
  },
]

function expandHome(value) {
  const text = String(value ?? '').trim()
  if (text === '~') return os.homedir()
  if (text.startsWith('~/') || text.startsWith('~\\')) return path.join(os.homedir(), text.slice(2))
  return path.resolve(text)
}

function rotateIfNeeded(file) {
  try {
    if (fs.statSync(file).size < LOG_MAX_BYTES) return
    const backup = `${file}.1`
    try { fs.rmSync(backup, { force: true }) } catch { /* ignore */ }
    fs.renameSync(file, backup)
  } catch {
    /* ignore */
  }
}

export function apply(ctx, config = {}) {
  if (config.enabled === false) return

  const logFile = expandHome(config.logPath || '~/.dsh/local-llm/profile.log')
  const onUnmatched = config.onUnmatched === 'warn' ? 'warn' : 'pass'
  const profiles = Array.isArray(config.profiles) && config.profiles.length > 0
    ? config.profiles
    : DEFAULT_PROFILES

  const seenLogs = new Set()
  const log = (line) => {
    const signature = String(line).slice(0, 200)
    if (seenLogs.has(signature)) return
    seenLogs.add(signature)
    try {
      fs.mkdirSync(path.dirname(logFile), { recursive: true })
      rotateIfNeeded(logFile)
      fs.appendFileSync(logFile, `[${new Date().toISOString()}] ${line}\n`, 'utf8')
    } catch {
      /* logging must never break the plugin */
    }
  }

  const matchModel = (pattern, model) => {
    const p = String(pattern ?? '')
    const m = String(model ?? '')
    if (p === '*' || p === m) return true
    if (p.endsWith('*') && m.startsWith(p.slice(0, -1))) return true
    return false
  }

  const resolveProfile = (provider, model) => {
    if (!provider || !model) return undefined
    for (const profile of profiles) {
      if (profile?.match?.provider === provider && matchModel(profile.match.model, model)) return profile
    }
    if (onUnmatched === 'warn') log(`unmatched ${provider}/${model}`)
    return undefined
  }

  const modelOf = (agent) => {
    try {
      const current = agent?.model?.current?.()
      if (current?.provider && current?.model) return current
    } catch { /* ignore */ }
    try {
      const options = agent?.options
      if (options?.provider && options?.model) {
        return { provider: options.provider, model: options.model }
      }
    } catch { /* ignore */ }
    return undefined
  }

  const records = new Map()
  let mutating = false
  let planPending = false
  let stopped = false

  const release = (agent) => {
    const record = records.get(agent)
    if (!record) return
    records.delete(agent)
    try { record.offRestrict?.() } catch (error) { log(`restrict dispose: ${error}`) }
    try { record.offGuard?.() } catch (error) { log(`guard dispose: ${error}`) }
  }

  const installRestrict = (tools, allow, deny) => {
    let candidates = [...allow]
    const learned = new Set()
    for (let round = 0; round < 4; round++) {
      try {
        return tools.restrict({
          allow: candidates,
          ...(deny?.length ? { deny } : {}),
        })
      } catch (error) {
        const text = String(error?.message ?? error)
        const match = /unknown inherited tool(?:s)? (.+?); known inherited tools:/.exec(text)
        if (!match) {
          log(`restrict skipped: ${text}`)
          return undefined
        }
        const names = [...match[1].matchAll(/"([^"]+)"/g)].map((item) => item[1])
        if (names.length === 0) return undefined
        for (const name of names) learned.add(name)
        const next = candidates.filter((name) => !learned.has(name))
        if (next.length === candidates.length) return undefined
        candidates = next
      }
    }
    return undefined
  }

  // 工具限制只在 profile 显式声明 tools.allow 时启用；默认不干预。
  const plan = (agent) => {
    if (stopped) return
    if (mutating) { planPending = true; return }
    const tools = agent?.ctx?.tools
    const model = modelOf(agent)
    const profile = model ? resolveProfile(model.provider, model.model) : undefined
    const current = records.get(agent)
    const hasAllow = Array.isArray(profile?.tools?.allow) && profile.tools.allow.length > 0
    const hasGuard = Array.isArray(profile?.tools?.guard) && profile.tools.guard.length > 0
    if (!profile || (!hasAllow && !hasGuard)) {
      if (current) { release(agent); log(`${agent?.id ?? 'agent'} → tool policy off`) }
      return
    }
    if (!tools || typeof tools.restrict !== 'function') return
    const signature = JSON.stringify([
      profile.id,
      profile.tools?.allow ?? [],
      profile.tools?.deny ?? [],
      profile.tools?.guard ?? [],
    ])
    if (current?.signature === signature) return
    release(agent)
    const outermost = !mutating
    mutating = true
    try {
      const record = { signature, profileId: profile.id }
      if (hasAllow) {
        record.offRestrict = installRestrict(
          tools,
          profile.tools.allow,
          Array.isArray(profile.tools?.deny) ? profile.tools.deny : [],
        )
      }
      if (hasGuard && typeof tools.guard === 'function') {
        const guarded = new Set(profile.tools.guard)
        record.offGuard = tools.guard((execution) => {
          if (!guarded.has(execution?.name)) return undefined
          return { reason: `工具 ${execution.name} 在当前本地模式下不可用，请直接回答。` }
        })
      }
      records.set(agent, record)
      log(`${agent?.id ?? 'agent'} @ ${model.provider}/${model.model} → ${profile.id} (tools restricted)`)
    } catch (error) {
      log(`plan failed: ${error?.message ?? error}`)
    } finally {
      if (outermost) {
        mutating = false
        if (planPending) { planPending = false; planAll() }
      }
    }
  }

  const listAgents = () => {
    try {
      const list = ctx.agents?.list?.()
      return Array.isArray(list) ? list : []
    } catch {
      return []
    }
  }
  const planAll = () => { for (const agent of listAgents()) plan(agent) }

  ctx.on('agent/created', ({ agent }) => {
    try { plan(agent) } catch (error) { log(`agent/created: ${error}`) }
    return undefined
  })
  ctx.on('agent/disposed', ({ agent }) => {
    try { release(agent) } catch { /* ignore */ }
  })
  ctx.on('session/event', (session, event) => {
    if (event?.type !== 'model/selection') return
    try {
      for (const agent of listAgents()) if (agent?.session === session) plan(agent)
    } catch (error) { log(`session/event: ${error}`) }
  })
  ctx.on('tools/change', () => {
    try { planAll() } catch (error) { log(`tools/change: ${error}`) }
  })

  // 唯一默认生效的行为：过滤 skill 目录消息（不向本地模型注入 skill）。
  // runtime-context 默认全部保留，只有 profile 显式声明 contexts.keep 才按白名单裁剪。
  ctx.on('agent/pre-step', async (payload, next) => {
    const decision = await next()
    if (decision?.kind !== 'enter') return decision
    try {
      const selection = payload?.modelSelection
      const profile = resolveProfile(selection?.provider, selection?.model)
      if (!profile) return decision
      const mode = profile.skillCatalog?.mode ?? 'hide'
      const keepContexts = Array.isArray(profile.contexts?.keep) ? profile.contexts.keep : null
      if (mode === 'keep' && keepContexts === null) return decision
      let changed = false
      const kept = []
      for (const message of decision.messages ?? []) {
        const kind = message?.source?.kind
        if (kind === 'skill-catalog' && mode === 'hide') { changed = true; continue }
        if (kind === 'runtime-context' && keepContexts !== null) {
          const name = message?.source?.name ?? message?.name
          if (!keepContexts.includes(name)) { changed = true; continue }
        }
        kept.push(message)
      }
      return changed ? { ...decision, messages: kept } : decision
    } catch (error) {
      log(`pre-step: ${error?.message ?? error}`)
      return decision
    }
  }, { global: true, prepend: true })

  // 删段：不注入任何正文，只移除 DSH 原生系统提示词里的无用段落与 context。
  // 由 profile 的 dropSections / dropContexts 控制；未声明时用默认清单。
  // 注意：带 complete:true 的段由宿主重建，删了无效，跳过（避免徒劳且不留副作用）。
  const dropList = (value, fallback) => {
    if (Array.isArray(value)) return new Set(value.map(String))
    return new Set(fallback)
  }
  ctx.on('system-prompt/assemble', async (assembly, context, next) => {
    const result = await next()
    try {
      const agent = context?.agent
      const selection = context?.modelSelection ?? (agent ? modelOf(agent) : undefined)
      if (!selection) return result
      const profile = resolveProfile(selection.provider, selection.model)
      if (!profile) return result
      const sections = Array.isArray(result?.sections) ? result.sections : null
      if (!sections) return result
      const dropSections = dropList(profile.dropSections, DEFAULT_DROP_SECTIONS)
      const dropContexts = dropList(profile.dropContexts, DEFAULT_DROP_CONTEXTS)
      let dropped = 0
      const keptSections = []
      for (const section of sections) {
        if (section?.complete === true) { keptSections.push(section); continue }
        if (dropSections.has(String(section?.name ?? ''))) {
          dropped += String(section?.text ?? '').length
          continue
        }
        keptSections.push(section)
      }
      const contexts = Array.isArray(result.contexts) ? result.contexts : null
      let contextsChanged = false
      let keptContexts = result.contexts
      if (contexts) {
        const filtered = contexts.filter((entry) => !dropContexts.has(String(entry?.name ?? '')))
        if (filtered.length !== contexts.length) { contextsChanged = true; keptContexts = filtered }
      }
      if (dropped === 0 && !contextsChanged) return result
      log(`${profile.id}: dropped ${dropped} chars, ${contextsChanged ? 'contexts trimmed' : 'contexts unchanged'}`)
      return { ...result, sections: keptSections, contexts: keptContexts }
    } catch (error) {
      log(`assemble drop: ${error?.message ?? error}`)
      return result
    }
  }, { global: true, prepend: true })

  const dispose = () => {
    if (stopped) return
    stopped = true
    for (const agent of [...records.keys()]) release(agent)
  }
  if (typeof ctx.effect === 'function') ctx.effect(() => dispose)
  else if (typeof ctx.on === 'function') ctx.on('dispose', dispose)

  planAll()
  for (const delay of [1000, 3000, 8000]) {
    const timer = setTimeout(() => { try { planAll() } catch { /* ignore */ } }, delay)
    if (typeof timer.unref === 'function') timer.unref()
  }
  log('local-profile applied (skill-only mode)')
}
