import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { apply, inject, name } from '../lib/index.js'

function makeCtx(agents = []) {
  const handlers = new Map()
  let dispose
  return {
    handlers,
    on(event, fn, options) { handlers.set(event, { fn, options }) },
    effect(fn) { dispose = fn(); return dispose },
    agents: { list: () => agents },
    dispose() { try { dispose?.() } catch { /* ignore */ } },
  }
}

function makeAgent(agentId, provider, model, extra = {}) {
  const calls = { restrict: [], guard: [], restrictedDisposed: 0, guardDisposed: 0 }
  const tools = {
    restrict(spec) {
      calls.restrict.push(spec)
      return () => { calls.restrictedDisposed++ }
    },
    guard(fn) {
      calls.guard.push(fn)
      return () => { calls.guardDisposed++ }
    },
  }
  return {
    agent: {
      id: agentId,
      options: { provider, model },
      model: { current: () => ({ provider, model }) },
      ctx: { tools },
      session: { header: { origin: 'user', delegationDepth: 0 } },
      ...extra,
    },
    calls,
  }
}

function setup(t, agents = []) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-local-profile-'))
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true })
  })
  const ctx = makeCtx(agents)
  const config = {
    enabled: true,
    profilesDir: path.join(dir, 'profiles'),
    logPath: path.join(dir, 'profile.log'),
  }
  apply(ctx, config)
  return { ctx, dir, config }
}

test('插件导出与初始化：name/inject 正确，提示词模板已种子化', (t) => {
  assert.equal(name, 'dsh-local-profile')
  assert.deepEqual([...inject], ['tools', 'systemPrompt', 'agents'])
  const { ctx, config } = setup(t)
  for (const file of ['vision-fast.md', 'daily-text.md', 'math-reason.md', 'subagent-suffix.md']) {
    assert.equal(fs.existsSync(path.join(config.profilesDir, file)), true, file)
  }
  for (const event of ['agent/created', 'agent/disposed', 'session/event', 'tools/change', 'agent/pre-step', 'system-prompt/assemble']) {
    assert.ok(ctx.handlers.has(event), event)
  }
  ctx.dispose()
})

test('assemble：按 provider/model 命中 profile，返回 complete 段并替换变量', async (t) => {
  const made = makeAgent('a1', 'local-native', 'qwen3.5-4b')
  const { ctx } = setup(t, [made.agent])
  const handler = ctx.handlers.get('system-prompt/assemble')
  const result = await handler.fn(
    { sections: [{ name: 'old', text: 'old' }], contexts: [] },
    { agent: made.agent, modelSelection: { provider: 'local-native', model: 'qwen3.5-4b' } },
    async () => ({ sections: [{ name: 'old', text: 'old' }], contexts: [] }),
  )
  assert.equal(result.sections.length, 1)
  assert.equal(result.sections[0].name, 'local-profile:prompt')
  assert.equal(result.sections[0].complete, true)
  assert.equal(result.sections[0].interpolate, false)
  assert.match(result.sections[0].text, /本地视觉与快速问答助手/)
  ctx.dispose()
})

test('assemble：已有 complete 段时原样放行，不覆盖', async (t) => {
  const made = makeAgent('a1', 'local-native', 'qwen3.5-4b')
  const { ctx } = setup(t, [made.agent])
  const original = { sections: [{ name: 'other', text: 'kept', complete: true }], contexts: [] }
  const result = await ctx.handlers.get('system-prompt/assemble').fn(
    original,
    { agent: made.agent, modelSelection: { provider: 'local-native', model: 'qwen3.5-4b' } },
    async () => original,
  )
  assert.equal(result, original)
  ctx.dispose()
})

test('assemble：未命中模型时原样放行', async (t) => {
  const made = makeAgent('a1', 'cloud', 'gpt-5')
  const { ctx } = setup(t, [made.agent])
  const original = { sections: [{ name: 'cloud', text: 'cloud prompt' }], contexts: [] }
  const result = await ctx.handlers.get('system-prompt/assemble').fn(
    original,
    { agent: made.agent, modelSelection: { provider: 'cloud', model: 'gpt-5' } },
    async () => original,
  )
  assert.equal(result, original)
  ctx.dispose()
})

test('pre-step：过滤 skill-catalog 与 runtime-context，保留用户消息', async (t) => {
  const made = makeAgent('a1', 'local-native', 'qwen3.5-9b')
  const { ctx } = setup(t, [made.agent])
  const messages = [
    { role: 'user', source: { kind: 'user' } },
    { role: 'user', source: { kind: 'skill-catalog' } },
    { role: 'user', source: { kind: 'runtime-context' } },
    { role: 'user', source: { kind: 'user' }, content: 'hi' },
  ]
  const decision = { kind: 'enter', messages, startsRequestSeries: true }
  const result = await ctx.handlers.get('agent/pre-step').fn(
    { agent: made.agent, modelSelection: { provider: 'local-native', model: 'qwen3.5-9b' } },
    async () => decision,
  )
  assert.equal(result.kind, 'enter')
  assert.equal(result.startsRequestSeries, true)
  assert.equal(result.messages.length, 2)
  assert.equal(result.messages[0].source.kind, 'user')
  assert.equal(result.messages[1].source.kind, 'user')
  ctx.dispose()
})

test('agent/created：按 allow 收紧工具并 guard CUA，disposed 时释放', (t) => {
  const made = makeAgent('a1', 'local-native', 'qwen3.5-4b')
  const { ctx } = setup(t, [made.agent])
  ctx.handlers.get('agent/created').fn({ agent: made.agent })
  assert.equal(made.calls.restrict.length, 1)
  assert.deepEqual(made.calls.restrict[0].allow, ['read_image', 'web_search'])
  assert.equal(made.calls.guard.length, 1)
  const verdict = made.calls.guard[0]({ name: 'cua_run_code' })
  assert.match(verdict.reason, /不可用/)
  assert.equal(made.calls.guard[0]({ name: 'read_image' }), undefined)
  ctx.handlers.get('agent/disposed').fn({ agent: made.agent })
  assert.equal(made.calls.restrictedDisposed, 1)
  assert.equal(made.calls.guardDisposed, 1)
  ctx.dispose()
})

test('agent/created：R1 使用零继承工具，match.model 支持末尾通配', (t) => {
  const made = makeAgent('r1', 'local-native', 'deepseek-r1-8b')
  const { ctx } = setup(t, [made.agent])
  ctx.handlers.get('agent/created').fn({ agent: made.agent })
  assert.equal(made.calls.restrict.length, 1)
  assert.deepEqual(made.calls.restrict[0].allow, [])
  ctx.dispose()
})

test('assemble：子代理追加 subagent-suffix.md', async (t) => {
  const made = makeAgent('sub1', 'local-native', 'qwen3.5-4b', {
    session: { header: { origin: 'subagent', delegationDepth: 1 } },
  })
  const { ctx } = setup(t, [made.agent])
  const original = { sections: [], contexts: [] }
  const result = await ctx.handlers.get('system-prompt/assemble').fn(
    original,
    { agent: made.agent, modelSelection: { provider: 'local-native', model: 'qwen3.5-4b' } },
    async () => original,
  )
  assert.match(result.sections[0].text, /当前是子任务/)
  ctx.dispose()
})

test('提示词文件热重载：改文件后下一次 assemble 用新正文', async (t) => {
  const made = makeAgent('a1', 'local-native', 'qwen3.5-9b')
  const { ctx, config } = setup(t, [made.agent])
  const file = path.join(config.profilesDir, 'daily-text.md')
  fs.writeFileSync(file, '新提示词 {{profile}} / {{model}}\n', 'utf8')
  const original = { sections: [], contexts: [] }
  const result = await ctx.handlers.get('system-prompt/assemble').fn(
    original,
    { agent: made.agent, modelSelection: { provider: 'local-native', model: 'qwen3.5-9b' } },
    async () => original,
  )
  assert.equal(result.sections[0].text, '新提示词 daily-text / qwen3.5-9b')
  ctx.dispose()
})
