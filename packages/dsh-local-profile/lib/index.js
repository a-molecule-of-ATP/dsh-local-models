import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { fileURLToPath } from 'node:url'

export const name = 'dsh-local-profile'
export const inject = ['tools', 'systemPrompt', 'agents']

const PRESET_DIR = fileURLToPath(new URL('../presets/prompts/', import.meta.url))
const LOG_MAX_BYTES = 2 * 1024 * 1024

const DEFAULT_PROFILES = [
  {
    id: 'vision-fast',
    match: { provider: 'local-native', model: 'qwen3.5-4b' },
    promptFile: 'vision-fast.md',
    tools: { allow: ['read_image', 'web_search'], guard: ['cua_run_code', 'cua'] },
    skillCatalog: { mode: 'hide' },
    contexts: { keep: ['subagent:delegation'] },
    subagentSuffix: true,
    complete: true,
  },
  {
    id: 'daily-text',
    match: { provider: 'local-native', model: 'qwen3.5-9b' },
    promptFile: 'daily-text.md',
    tools: { allow: ['web_search'], guard: ['cua_run_code', 'cua'] },
    skillCatalog: { mode: 'hide' },
    contexts: { keep: ['subagent:delegation'] },
    subagentSuffix: true,
    complete: true,
  },
  {
    id: 'math-reason',
    match: { provider: 'local-native', model: 'deepseek-r1-8b*' },
    promptFile: 'math-reason.md',
    tools: { allow: [], guard: ['cua_run_code', 'cua'] },
    skillCatalog: { mode: 'hide' },
    contexts: { keep: ['subagent:delegation'] },
    subagentSuffix: true,
    complete: true,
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

  const dir = expandHome(config.profilesDir || '~/.dsh/local-llm/profiles')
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

  // First run: copy prompt templates without overwriting user edits.
  try {
    fs.mkdirSync(dir, { recursive: true })
    for (const file of fs.readdirSync(PRESET_DIR)) {
      if (!file.endsWith('.md')) continue
      const target = path.join(dir, file)
      if (!fs.existsSync(target)) fs.copyFileSync(path.join(PRESET_DIR, file), target)
    }
  } catch (error) {
    log(`seed prompts failed: ${error?.message ?? error}`)
  }

  const matchModel = (pattern, model) => {
    const p = String(pattern ?? '')
    const m = String(model ?? '')
    if (p === m) return true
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

  const cache = new Map()
  const readPrompt = (file) => {
    const full = path.join(dir, path.basename(String(file ?? '')))
    try {
      const stat = fs.statSync(full)
      const stamp = `${stat.mtimeMs}:${stat.size}`
      const hit = cache.get(full)
      if (hit?.stamp === stamp) return hit.text
      const text = fs.readFileSync(full, 'utf8').trim()
      cache.set(full, { stamp, text })
      return text
    } catch (error) {
      log(`prompt missing: ${file}`)
      return ''
    }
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

  const isSubagent = (agent) => {
    try {
      if (agent?.session?.header?.origin === 'subagent') return true
      const depth = agent?.session?.header?.delegationDepth ?? agent?.options?.subagentDepth ?? 0
      return Number(depth) > 0
    } catch {
      return false
    }
  }

  const renderPrompt = (profile, agent) => {
    let text = readPrompt(profile.promptFile)
    if (text.length === 0) return ''
    const model = modelOf(agent)
    const allow = Array.isArray(profile.tools?.allow) ? profile.tools.allow : []
    text = text
      .replaceAll('{{model}}', String(model?.model ?? ''))
      .replaceAll('{{profile}}', String(profile.id ?? ''))
      .replaceAll('{{tools}}', allow.join(', '))
    if (profile.subagentSuffix && isSubagent(agent)) {
      const suffix = readPrompt('subagent-suffix.md')
      if (suffix) text += `\n\n${suffix}`
    }
    return text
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

  const plan = (agent) => {
    if (stopped) return
    if (mutating) { planPending = true; return }
    const tools = agent?.ctx?.tools
    const model = modelOf(agent)
    const profile = model ? resolveProfile(model.provider, model.model) : undefined
    const current = records.get(agent)
    if (!profile) {
      if (current) { release(agent); log(`${agent?.id ?? 'agent'} → profile off`) }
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
      record.offRestrict = installRestrict(
        tools,
        Array.isArray(profile.tools?.allow) ? profile.tools.allow : [],
        Array.isArray(profile.tools?.deny) ? profile.tools.deny : [],
      )
      const guarded = new Set(Array.isArray(profile.tools?.guard) ? profile.tools.guard : [])
      if (guarded.size > 0 && typeof tools.guard === 'function') {
        record.offGuard = tools.guard((execution) => {
          if (!guarded.has(execution?.name)) return undefined
          return { reason: `工具 ${execution.name} 在当前本地模式下不可用，请直接回答。` }
        })
      }
      records.set(agent, record)
      log(`${agent?.id ?? 'agent'} @ ${model.provider}/${model.model} → ${profile.id}`)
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

  ctx.on('agent/pre-step', async (payload, next) => {
    const decision = await next()
    if (decision?.kind !== 'enter') return decision
    try {
      const selection = payload?.modelSelection
      const profile = resolveProfile(selection?.provider, selection?.model)
      if (!profile || (profile.skillCatalog?.mode ?? 'hide') === 'keep') return decision
      const keepContexts = Array.isArray(profile.contexts?.keep) ? profile.contexts.keep : []
      let changed = false
      const kept = []
      for (const message of decision.messages ?? []) {
        const kind = message?.source?.kind
        if (kind === 'skill-catalog') { changed = true; continue }
        if (kind === 'runtime-context') {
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

  ctx.on('system-prompt/assemble', async (assembly, context, next) => {
    const result = await next()
    try {
      const agent = context?.agent
      const selection = context?.modelSelection ?? (agent ? modelOf(agent) : undefined)
      if (!agent || !selection) return result
      const profile = resolveProfile(selection.provider, selection.model)
      if (!profile) return result
      if (Array.isArray(result?.sections) && result.sections.some((section) => section?.complete === true)) {
        log(`complete section present, skip ${profile.id}`)
        return result
      }
      const text = renderPrompt(profile, agent)
      if (!text) return result
      const keep = new Set(Array.isArray(profile.contexts?.keep) ? profile.contexts.keep : [])
      return {
        ...result,
        sections: [{
          name: 'local-profile:prompt',
          order: 0,
          text,
          interpolate: false,
          complete: profile.complete !== false,
        }],
        contexts: (Array.isArray(result.contexts) ? result.contexts : []).filter((item) => keep.has(item.name)),
      }
    } catch (error) {
      log(`assemble: ${error?.message ?? error}`)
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
  log('local-profile applied')
}
