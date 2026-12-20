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

function setup(t, agents = [], configExtra = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-local-profile-'))
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true })
  })
  const ctx = makeCtx(agents)
  const config = {
    enabled: true,
    logPath: path.join(dir, 'profile.log'),
    ...configExtra,
  }
  apply(ctx, config)
  return { ctx, dir, config }
}

const localSelection = (model) => ({ provider: 'local-native', model })

test('插件导出与初始化：name/inject 正确，事件齐全', (t) => {
  assert.equal(name, 'dsh-local-profile')
  assert.deepEqual([...inject], ['tools', 'systemPrompt', 'agents'])
  const { ctx } = setup(t)
  for (const event of ['agent/created', 'agent/disposed', 'session/event', 'tools/change', 'agent/pre-step', 'system-prompt/assemble']) {
    assert.ok(ctx.handlers.has(event), event)
  }
  ctx.dispose()
})

test('enabled:false 时完全不注册任何钩子', (t) => {
  const { ctx } = setup(t, [], { enabled: false })
  assert.equal(ctx.handlers.size, 0)
})

test('pre-step：屏蔽 skill-catalog，保留 runtime-context 与用户消息（三模型通配）', async (t) => {
  const models = ['qwen3.5-4b', 'qwen3.5-9b', 'deepseek-r1-8b']
  for (const model of models) {
    const ctx = makeCtx()
    apply(ctx, { enabled: true, logPath: path.join(os.tmpdir(), `dsh-lp-${model}.log`) })
    const messages = [
      { role: 'user', source: { kind: 'user' }, content: 'a' },
      { role: 'user', source: { kind: 'skill-catalog' } },
      { role: 'user', source: { kind: 'runtime-context', name: 'whatever' } },
      { role: 'user', source: { kind: 'user' }, content: 'b' },
    ]
    const decision = { kind: 'enter', messages, startsRequestSeries: true }
    const result = await ctx.handlers.get('agent/pre-step').fn(
      { modelSelection: localSelection(model) },
      async () => decision,
    )
    assert.equal(result.messages.length, 3, model)
    assert.deepEqual(result.messages.map((m) => m.source.kind), ['user', 'runtime-context', 'user'], model)
    assert.equal(result.startsRequestSeries, true)
    ctx.dispose()
  }
})

test('pre-step：非本地模型完全不处理', async (t) => {
  const ctx = makeCtx()
  apply(ctx, { enabled: true, logPath: path.join(os.tmpdir(), 'dsh-lp-cloud.log') })
  const messages = [
    { role: 'user', source: { kind: 'user' } },
    { role: 'user', source: { kind: 'skill-catalog' } },
  ]
  const decision = { kind: 'enter', messages }
  const result = await ctx.handlers.get('agent/pre-step').fn(
    { modelSelection: { provider: 'cloud', model: 'gpt-5' } },
    async () => decision,
  )
  assert.equal(result, decision)
  ctx.dispose()
})

test('pre-step：显式 contexts.keep 时按白名单裁剪 runtime-context', async (t) => {
  const ctx = makeCtx()
  apply(ctx, {
    enabled: true,
    logPath: path.join(os.tmpdir(), 'dsh-lp-keep.log'),
    profiles: [{ id: 'p', match: { provider: 'local-native', model: '*' }, contexts: { keep: ['wanted'] } }],
  })
  const messages = [
    { role: 'user', source: { kind: 'runtime-context', name: 'wanted' } },
    { role: 'user', source: { kind: 'runtime-context', name: 'drop' } },
    { role: 'user', source: { kind: 'skill-catalog' } },
  ]
  const result = await ctx.handlers.get('agent/pre-step').fn(
    { modelSelection: localSelection('qwen3.5-4b') },
    async () => ({ kind: 'enter', messages }),
  )
  assert.equal(result.messages.length, 1)
  assert.equal(result.messages[0].source.name, 'wanted')
  ctx.dispose()
})

test('agent/created：三个模型各按用途分配对口工具集', (t) => {
  const cases = [
    ['qwen3.5-4b', ['read_image', 'read', 'grep', 'glob', 'im_read', 'im_history']],
    ['deepseek-r1-8b', ['read', 'grep', 'glob', 'im_read', 'im_history', 'web_fetch', 'read_mcp_resource']],
    ['qwen3.5-9b', ['read', 'grep', 'glob', 'im_read', 'im_history', 'web_fetch', 'read_mcp_resource', 'skill']],
  ]
  for (const [model, allow] of cases) {
    const made = makeAgent('a1', 'local-native', model)
    const ctx = makeCtx([made.agent])
    apply(ctx, { enabled: true, logPath: path.join(os.tmpdir(), `dsh-lp-tools-${model}.log`) })
    ctx.handlers.get('agent/created').fn({ agent: made.agent })
    assert.equal(made.calls.restrict.length, 1, model)
    assert.deepEqual(made.calls.restrict[0].allow, allow, model)
    assert.equal(made.calls.guard.length, 0, `${model}: 默认不加 guard`)
    ctx.dispose()
  }
})

test('agent/created：非本地模型不裁剪工具', (t) => {
  const made = makeAgent('a1', 'cloud', 'gpt-5')
  const { ctx } = setup(t, [made.agent])
  ctx.handlers.get('agent/created').fn({ agent: made.agent })
  assert.equal(made.calls.restrict.length, 0)
  assert.equal(made.calls.guard.length, 0)
  ctx.dispose()
})

test('agent/created：显式 tools.guard 时拦截指定工具，disposed 释放', (t) => {
  const made = makeAgent('a1', 'local-native', 'qwen3.5-4b')
  const { ctx } = setup(t, [made.agent], {
    profiles: [{
      id: 'vision-fast',
      match: { provider: 'local-native', model: 'qwen3.5-4b' },
      tools: { allow: ['read_image', 'web_search'], guard: ['cua_run_code'] },
    }],
  })
  ctx.handlers.get('agent/created').fn({ agent: made.agent })
  assert.equal(made.calls.restrict.length, 1)
  assert.deepEqual(made.calls.restrict[0].allow, ['read_image', 'web_search'])
  assert.equal(made.calls.guard.length, 1)
  assert.match(made.calls.guard[0]({ name: 'cua_run_code' }).reason, /不可用/)
  ctx.handlers.get('agent/disposed').fn({ agent: made.agent })
  assert.equal(made.calls.restrictedDisposed, 1)
  assert.equal(made.calls.guardDisposed, 1)
  ctx.dispose()
})

test('assemble：不注入正文；非清单段原样放行', async (t) => {
  const made = makeAgent('a1', 'local-native', 'qwen3.5-4b')
  const { ctx } = setup(t, [made.agent])
  const original = { sections: [{ name: 'old', text: 'old' }], contexts: [] }
  const result = await ctx.handlers.get('system-prompt/assemble').fn(
    original,
    { agent: made.agent, modelSelection: localSelection('qwen3.5-4b') },
    async () => original,
  )
  assert.equal(result, original)
  ctx.dispose()
})

test('assemble：按默认清单删除 DSH 原生段与 context，不注入任何正文', async (t) => {
  const made = makeAgent('a1', 'local-native', 'qwen3.5-4b')
  const { ctx } = setup(t, [made.agent])
  const original = {
    sections: [
      { name: 'base', text: 'keep me' },
      { name: 'harness:identity', text: 'You are an AI agent.' },
      { name: 'deployment:persona-prefix', text: 'You are a coding agent.' },
      { name: 'tool:goal', text: 'x'.repeat(500) },
      { name: 'computer-use:dsh-cua', text: 'y'.repeat(300) },
      { name: 'soul:persona', text: 'z'.repeat(200) },
    ],
    contexts: [
      { name: 'mnemon:memory-view' },
      { name: 'keep-this' },
    ],
  }
  const result = await ctx.handlers.get('system-prompt/assemble').fn(
    original,
    { agent: made.agent, modelSelection: localSelection('qwen3.5-4b') },
    async () => original,
  )
  // 默认清单删身份段 / tool:goal / computer-use:dsh-cua / soul:persona，只留 base
  assert.deepEqual(result.sections.map((s) => s.name), ['base'])
  assert.deepEqual(result.contexts.map((c) => c.name), ['keep-this'])
  // 绝不新增任何注入段
  assert.equal(result.sections.some((s) => s.name === 'local-profile:prompt'), false)
  ctx.dispose()
})

test('assemble：complete 段不被删除（宿主会重建），且仍删其它段', async (t) => {
  const made = makeAgent('a1', 'local-native', 'qwen3.5-9b')
  const { ctx } = setup(t, [made.agent])
  const original = {
    sections: [
      { name: 'dsh-purge', text: 'complete body', complete: true },
      { name: 'tool:ralph', text: 'drop me' },
    ],
    contexts: [],
  }
  const result = await ctx.handlers.get('system-prompt/assemble').fn(
    original,
    { agent: made.agent, modelSelection: localSelection('qwen3.5-9b') },
    async () => original,
  )
  assert.deepEqual(result.sections.map((s) => s.name), ['dsh-purge'])
  assert.equal(result.sections[0].complete, true)
  ctx.dispose()
})

test('assemble：profile 显式 dropSections 覆盖默认清单', async (t) => {
  const made = makeAgent('a1', 'local-native', 'deepseek-r1-8b')
  const ctx = makeCtx([made.agent])
  apply(ctx, {
    enabled: true,
    logPath: path.join(os.tmpdir(), 'dsh-lp-drop.log'),
    profiles: [{
      id: 'custom',
      match: { provider: 'local-native', model: '*' },
      dropSections: ['custom-drop'],
      dropContexts: [],
    }],
  })
  const original = {
    sections: [{ name: 'custom-drop', text: 'x' }, { name: 'tool:goal', text: 'y' }],
    contexts: [{ name: 'mnemon:memory-view' }],
  }
  const result = await ctx.handlers.get('system-prompt/assemble').fn(
    original,
    { agent: made.agent, modelSelection: localSelection('deepseek-r1-8b') },
    async () => original,
  )
  assert.deepEqual(result.sections.map((s) => s.name), ['tool:goal'])
  assert.equal(result.contexts.length, 1)
  ctx.dispose()
})

test('assemble：子代理也不追加后缀（v2 默认）', async (t) => {
  const made = makeAgent('sub1', 'local-native', 'qwen3.5-4b', {
    session: { header: { origin: 'subagent', delegationDepth: 1 } },
  })
  const { ctx } = setup(t, [made.agent])
  const original = { sections: [], contexts: [] }
  const result = await ctx.handlers.get('system-prompt/assemble').fn(
    original,
    { agent: made.agent, modelSelection: localSelection('qwen3.5-4b') },
    async () => original,
  )
  assert.equal(result, original)
  ctx.dispose()
})
