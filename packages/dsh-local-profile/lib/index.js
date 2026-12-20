import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { fileURLToPath } from 'node:url'

export const name = 'dsh-local-profile'
export const inject = ['tools', 'systemPrompt', 'agents']

const LOG_MAX_BYTES = 2 * 1024 * 1024

// 精简层 v2：默认只做一件事——不向本地模型注入 skill 目录。
// 提示词、工具集、上下文、子代理后缀全部交给 DSH 原生流程，不干预。
// 只有 profile 显式声明了对应字段，才启用该能力（向后兼容 v1 配置）。
const DEFAULT_PROFILES = [
  {
    id: 'local-native',
    match: { provider: 'local-native', model: '*' },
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

  // 提示词完全不注入：原样放行。保留 pass-through 钩子以维持 assemble 链顺序稳定。
  ctx.on('system-prompt/assemble', async (assembly, context, next) => {
    const result = await next()
    return result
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
