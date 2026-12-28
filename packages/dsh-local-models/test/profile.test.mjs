import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { apply, buildCatalog, DEFAULT_PROFILES, inject, name } from '../lib/profile/index.js'

// 隔离 stateDir（config.json / catalog.json），避免测试读写用户的 ~/.dsh/local-models。
const TEST_STATE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-local-profile-state-'))
const PREVIOUS_STATE_DIR = process.env.DSH_LOCAL_MODELS_STATE_DIR
process.env.DSH_LOCAL_MODELS_STATE_DIR = TEST_STATE_DIR
after(() => {
  if (PREVIOUS_STATE_DIR === undefined) delete process.env.DSH_LOCAL_MODELS_STATE_DIR
  else process.env.DSH_LOCAL_MODELS_STATE_DIR = PREVIOUS_STATE_DIR
  fs.rmSync(TEST_STATE_DIR, { recursive: true, force: true })
})

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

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
  assert.equal(name, 'local-profile')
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
      { role: 'user', source: { kind: 'agent-instructions', form: 'instructions', baseline: true } },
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

test('pre-step：agent-instructions 默认屏蔽，profile 显式 keep 时保留；用户消息不受影响', async (t) => {
  const makeMessages = () => [
    { role: 'user', source: { kind: 'user' }, content: 'hello' },
    { role: 'user', source: { kind: 'agent-instructions', form: 'instructions', baseline: true } },
  ]
  // 默认（hide）：去掉 agent-instructions，保留用户消息
  const hideCtx = makeCtx()
  apply(hideCtx, { enabled: true, logPath: path.join(os.tmpdir(), 'dsh-lp-instr-hide.log') })
  const hidden = await hideCtx.handlers.get('agent/pre-step').fn(
    { modelSelection: localSelection('qwen3.5-9b') },
    async () => ({ kind: 'enter', messages: makeMessages() }),
  )
  assert.deepEqual(hidden.messages.map((m) => m.source.kind), ['user'])
  hideCtx.dispose()
  // 显式 keep：原样保留
  const keepCtx = makeCtx()
  apply(keepCtx, {
    enabled: true,
    logPath: path.join(os.tmpdir(), 'dsh-lp-instr-keep.log'),
    profiles: [{ id: 'p', match: { provider: 'local-native', model: 'qwen3.5-9b' }, agentInstructions: { mode: 'keep' } }],
  })
  const kept = await keepCtx.handlers.get('agent/pre-step').fn(
    { modelSelection: localSelection('qwen3.5-9b') },
    async () => ({ kind: 'enter', messages: makeMessages() }),
  )
  assert.deepEqual(kept.messages.map((m) => m.source.kind), ['user', 'agent-instructions'])
  keepCtx.dispose()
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

test('pre-step：面板 toolProfiles 的 agentInstructions 覆盖 profile 基础值', async (t) => {
  const prevDir = process.env.DSH_LOCAL_MODELS_STATE_DIR
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-local-profile-instr-override-'))
  process.env.DSH_LOCAL_MODELS_STATE_DIR = dir
  t.after(() => {
    if (prevDir === undefined) delete process.env.DSH_LOCAL_MODELS_STATE_DIR
    else process.env.DSH_LOCAL_MODELS_STATE_DIR = prevDir
    fs.rmSync(dir, { recursive: true, force: true })
  })
  const ctx = makeCtx()
  apply(ctx, {
    enabled: true,
    logPath: path.join(dir, 'profile.log'),
    profiles: [{ id: 'p', match: { provider: 'local-native', model: 'qwen3.5-4b' }, agentInstructions: { mode: 'keep' } }],
  })
  const messages = () => [
    { role: 'user', source: { kind: 'user' }, content: 'hi' },
    { role: 'user', source: { kind: 'agent-instructions', form: 'instructions', baseline: true } },
  ]
  // 基础 profile 为 keep：未覆盖时保留
  const keepDecision = await ctx.handlers.get('agent/pre-step').fn(
    { modelSelection: localSelection('qwen3.5-4b') },
    async () => ({ kind: 'enter', messages: messages() }),
  )
  assert.deepEqual(keepDecision.messages.map((m) => m.source.kind), ['user', 'agent-instructions'])
  // 面板保存 hide 覆盖：按 mtime 缓存，写入后下一次调用生效
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({
    toolProfiles: { 'qwen3.5-4b': { allow: ['read'], keepMeta: ['context:file-reference'], agentInstructions: 'hide' } },
  }), 'utf8')
  const hideDecision = await ctx.handlers.get('agent/pre-step').fn(
    { modelSelection: localSelection('qwen3.5-4b') },
    async () => ({ kind: 'enter', messages: messages() }),
  )
  assert.deepEqual(hideDecision.messages.map((m) => m.source.kind), ['user'])
  ctx.dispose()
})

test('agent/created：三个模型各按用途分配对口工具集', (t) => {
  const cases = [
    ['qwen3.5-4b', ['read_image', 'read', 'grep', 'glob']],
    ['deepseek-r1-8b', ['read', 'grep', 'glob', 'web_fetch']],
    ['qwen3.5-9b', ['read', 'grep', 'glob', 'web_fetch']],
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

test('assemble：严格白名单——只保留 allow 工具 guidance 与元信息，其余置空撤回', async (t) => {
  const made = makeAgent('a1', 'local-native', 'qwen3.5-4b')
  const { ctx } = setup(t, [made.agent])
  const original = {
    sections: [
      { name: 'tool:read', text: 'read guidance' },
      { name: 'tool:read_image', text: 'image guidance' },
      { name: 'context:file-reference', text: '@ paths' },
      { name: 'tool:dsh-builtin-browser', text: 'browser guidance' },
      { name: 'tool:pty-panel', text: 'terminal guidance' },
      { name: 'tool:web_fetch', text: 'web_fetch guidance' },
      { name: 'harness:identity', text: 'coding agent' },
    ],
    contexts: [],
  }
  const result = await ctx.handlers.get('system-prompt/assemble').fn(
    original,
    { agent: made.agent, modelSelection: localSelection('qwen3.5-4b') },
    async () => original,
  )
  assert.deepEqual(result.sections.map((s) => s.name), original.sections.map((s) => s.name))
  assert.equal(result.sections[0].text, 'read guidance')
  assert.equal(result.sections[1].text, 'image guidance')
  assert.equal(result.sections[2].text, '@ paths')
  for (const i of [3, 4, 5, 6]) assert.equal(result.sections[i].text, '', original.sections[i].name)
  assert.equal(result.sections.some((s) => s.name === 'local-profile:prompt'), false)
  ctx.dispose()
})

test('assemble：R1 保留 web_fetch guidance，撤回浏览器/终端/作业/工作流说明', async (t) => {
  const made = makeAgent('a1', 'local-native', 'deepseek-r1-8b')
  const { ctx } = setup(t, [made.agent])
  const names = ['tool:read', 'tool:grep', 'tool:glob', 'tool:web_fetch',
    'tool:dsh-builtin-browser', 'tool:dsh-browser-reference-presentation',
    'tool:pty-panel', 'tool:jobs', 'tool:pwsh', 'tool:pwsh-runtime',
    'tool:web_search', 'tool:workflow', 'tools:sdk', 'tools:ptc-only']
  const original = { sections: names.map((name) => ({ name, text: `${name} body` })), contexts: [] }
  const result = await ctx.handlers.get('system-prompt/assemble').fn(
    original,
    { agent: made.agent, modelSelection: localSelection('deepseek-r1-8b') },
    async () => original,
  )
  const active = result.sections.filter((s) => s.text.length > 0).map((s) => s.name)
  assert.deepEqual(active, ['tool:read', 'tool:grep', 'tool:glob', 'tool:web_fetch'])
  ctx.dispose()
})

test('assemble：置空撤回已提交段时保留上下文裁剪，不注入正文', async (t) => {
  const made = makeAgent('a1', 'local-native', 'qwen3.5-4b')
  const { ctx } = setup(t, [made.agent])
  const original = {
    sections: [
      { name: 'tool:read', text: 'keep me' },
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
  assert.equal(result.sections.length, original.sections.length)
  assert.equal(result.sections[0].text, 'keep me')
  assert.deepEqual(result.sections.slice(1).map((s) => s.text), ['', '', ''])
  assert.deepEqual(result.contexts.map((c) => c.name), ['keep-this'])
  ctx.dispose()
})

test('assemble：complete 段不被置空（宿主会重建），且仍撤回其它段', async (t) => {
  const made = makeAgent('a1', 'local-native', 'qwen3.5-9b')
  const { ctx } = setup(t, [made.agent])
  const original = {
    sections: [
      { name: 'dsh-purge', text: 'complete body', complete: true },
      { name: 'tool:ralph', text: 'drop me' },
      { name: 'tool:skill', text: 'skill guidance' },
    ],
    contexts: [],
  }
  const result = await ctx.handlers.get('system-prompt/assemble').fn(
    original,
    { agent: made.agent, modelSelection: localSelection('qwen3.5-9b') },
    async () => original,
  )
  assert.equal(result.sections[0].complete, true)
  assert.equal(result.sections[0].text, 'complete body')
  assert.equal(result.sections[1].text, '')
  assert.equal(result.sections[2].text, '', 'skill 不在当前环境/默认白名单中，其说明段也撤回')
  ctx.dispose()
})

test('assemble：动态层按 toolStep 收紧——白名单工具未实际声明时其说明也撤回', async (t) => {
  const made = makeAgent('a1', 'local-native', 'deepseek-r1-8b')
  const { ctx, dir } = setup(t, [made.agent])
  const original = {
    sections: [
      { name: 'tool:read', text: 'read guidance' },
      { name: 'tool:web_fetch', text: 'web_fetch guidance' },
      { name: 'context:file-reference', text: '@ paths' },
    ],
    contexts: [],
  }
  const toolStep = { declarations: [{ name: 'read' }, { name: 'grep' }, { name: 'glob' }] }
  const result = await ctx.handlers.get('system-prompt/assemble').fn(
    original,
    { agent: made.agent, modelSelection: localSelection('deepseek-r1-8b'), toolStep },
    async () => original,
  )
  assert.equal(result.sections[0].text, 'read guidance')
  assert.equal(result.sections[1].text, '')
  assert.equal(result.sections[2].text, '@ paths')
  const log = fs.readFileSync(path.join(dir, 'profile.log'), 'utf8')
  assert.match(log, /visible=\[glob,grep,read\]/)
  assert.match(log, /missing=\[web_fetch\]/)
  ctx.dispose()
})

test('assemble：动态层只收紧不放宽——toolStep 多出的工具不放行任何段', async (t) => {
  const made = makeAgent('a1', 'local-native', 'deepseek-r1-8b')
  const { ctx, dir } = setup(t, [made.agent])
  const original = {
    sections: [
      { name: 'tool:read', text: 'read guidance' },
      { name: 'tool:cua_run_code', text: 'cua guidance' },
      { name: 'tool:dsh-builtin-browser', text: 'browser guidance' },
      { name: 'context:file-reference', text: '@ paths' },
    ],
    contexts: [],
  }
  const toolStep = {
    declarations: [{ name: 'read' }, { name: 'grep' }, { name: 'glob' }, { name: 'cua_run_code' }],
  }
  const result = await ctx.handlers.get('system-prompt/assemble').fn(
    original,
    { agent: made.agent, modelSelection: localSelection('deepseek-r1-8b'), toolStep },
    async () => original,
  )
  assert.equal(result.sections[0].text, 'read guidance')
  assert.equal(result.sections[1].text, '')
  assert.equal(result.sections[2].text, '')
  assert.equal(result.sections[3].text, '@ paths')
  const log = fs.readFileSync(path.join(dir, 'profile.log'), 'utf8')
  assert.match(log, /extra=\[cua_run_code\]/)
  ctx.dispose()
})

test('assemble：toolStep 缺失时降级为纯静态白名单', async (t) => {
  const made = makeAgent('a1', 'local-native', 'deepseek-r1-8b')
  const { ctx, dir } = setup(t, [made.agent])
  const original = {
    sections: [{ name: 'tool:web_fetch', text: 'web_fetch guidance' }, { name: 'tool:jobs', text: 'jobs' }],
    contexts: [],
  }
  const result = await ctx.handlers.get('system-prompt/assemble').fn(
    original,
    { agent: made.agent, modelSelection: localSelection('deepseek-r1-8b') },
    async () => original,
  )
  assert.equal(result.sections[0].text, 'web_fetch guidance')
  assert.equal(result.sections[1].text, '')
  const log = fs.readFileSync(path.join(dir, 'profile.log'), 'utf8')
  assert.equal(log.includes('visible='), false)
  ctx.dispose()
})

test('assemble：非本地模型完全不处理', async (t) => {
  const made = makeAgent('a1', 'cloud', 'gpt-5')
  const { ctx } = setup(t, [made.agent])
  const original = { sections: [{ name: 'tool:goal', text: 'y' }], contexts: [] }
  const result = await ctx.handlers.get('system-prompt/assemble').fn(
    original,
    { agent: made.agent, modelSelection: { provider: 'cloud', model: 'gpt-5' } },
    async () => original,
  )
  assert.equal(result, original)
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

test('面板覆盖：从 config.json 读取 toolProfiles，覆盖 allow 与 keepMeta，并随 tools/change 热更新', async (t) => {
  const prevDir = process.env.DSH_LOCAL_MODELS_STATE_DIR
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-lp-panel-'))
  process.env.DSH_LOCAL_MODELS_STATE_DIR = dir
  t.after(() => {
    if (prevDir === undefined) delete process.env.DSH_LOCAL_MODELS_STATE_DIR
    else process.env.DSH_LOCAL_MODELS_STATE_DIR = prevDir
    fs.rmSync(dir, { recursive: true, force: true })
  })
  const configFile = path.join(dir, 'config.json')
  fs.writeFileSync(configFile, JSON.stringify({
    toolProfiles: {
      'deepseek-r1-8b': { allow: ['read', 'grep'], keepMeta: ['context:file-reference', 'example:response-style'] },
    },
  }), 'utf8')

  const made = makeAgent('a1', 'local-native', 'deepseek-r1-8b')
  const ctx = makeCtx([made.agent])
  apply(ctx, { enabled: true, logPath: path.join(dir, 'profile.log') })
  ctx.handlers.get('agent/created').fn({ agent: made.agent })
  assert.deepEqual(made.calls.restrict[0].allow, ['read', 'grep'])

  const original = {
    sections: [
      { name: 'tool:read', text: 'read' },
      { name: 'tool:web_fetch', text: 'web' },
      { name: 'context:file-reference', text: '@' },
      { name: 'example:response-style', text: 'style' },
      { name: 'tool:dsh-builtin-browser', text: 'browser' },
    ],
    contexts: [],
  }
  const result = await ctx.handlers.get('system-prompt/assemble').fn(
    original,
    { agent: made.agent, modelSelection: localSelection('deepseek-r1-8b') },
    async () => original,
  )
  assert.deepEqual(result.sections.map((s) => s.text), ['read', '', '@', 'style', ''])

  // 面板保存后覆盖变化，tools/change 触发重算，restrict 以新 allow 重装
  made.calls.restrict.length = 0
  fs.writeFileSync(configFile, JSON.stringify({
    toolProfiles: { 'deepseek-r1-8b': { allow: ['glob'] } },
  }), 'utf8')
  ctx.handlers.get('tools/change').fn()
  assert.equal(made.calls.restrict.length, 1)
  assert.deepEqual(made.calls.restrict[0].allow, ['glob'])
  assert.equal(made.calls.restrictedDisposed, 1)
  ctx.dispose()
})

test('自定义模型：按 config.json 的 profileId 解析用途，并应用其独立 toolProfiles 覆盖', async (t) => {
  const prevDir = process.env.DSH_LOCAL_MODELS_STATE_DIR
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-lp-custom-'))
  process.env.DSH_LOCAL_MODELS_STATE_DIR = dir
  t.after(() => {
    if (prevDir === undefined) delete process.env.DSH_LOCAL_MODELS_STATE_DIR
    else process.env.DSH_LOCAL_MODELS_STATE_DIR = prevDir
    fs.rmSync(dir, { recursive: true, force: true })
  })
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({
    models: [
      { id: 'custom-coder', name: '自定义 9B', vision: false, thinking: 'toggle', profileId: 'text-code' },
      { id: 'qwen3.5-4b', name: '4B', vision: true, profileId: 'vision-ocr' },
    ],
    toolProfiles: {
      'custom-coder': { allow: ['read', 'grep'], keepMeta: ['context:file-reference', 'example:style'] },
    },
  }), 'utf8')
  const made = makeAgent('a1', 'local-native', 'custom-coder')
  const ctx = makeCtx([made.agent])
  apply(ctx, { enabled: true, logPath: path.join(dir, 'profile.log') })
  ctx.handlers.get('agent/created').fn({ agent: made.agent })
  assert.deepEqual(made.calls.restrict[0].allow, ['read', 'grep'])

  const original = {
    sections: [
      { name: 'tool:read', text: 'read' },
      { name: 'tool:grep', text: 'grep' },
      { name: 'tool:web_fetch', text: 'web' },
      { name: 'tool:skill', text: 'skill' },
      { name: 'context:file-reference', text: '@' },
      { name: 'example:style', text: 'style' },
    ],
    contexts: [],
  }
  const result = await ctx.handlers.get('system-prompt/assemble').fn(
    original,
    { agent: made.agent, modelSelection: localSelection('custom-coder') },
    async () => original,
  )
  assert.deepEqual(result.sections.map((s) => s.text), ['read', 'grep', '', '', '@', 'style'])
  ctx.dispose()
})

test('自定义模型：无 profileId 时按 vision / thinking 启发式回退，未知配置最终 text-code', async (t) => {
  const prevDir = process.env.DSH_LOCAL_MODELS_STATE_DIR
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-lp-heuristic-'))
  process.env.DSH_LOCAL_MODELS_STATE_DIR = dir
  t.after(() => {
    if (prevDir === undefined) delete process.env.DSH_LOCAL_MODELS_STATE_DIR
    else process.env.DSH_LOCAL_MODELS_STATE_DIR = prevDir
    fs.rmSync(dir, { recursive: true, force: true })
  })
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({
    models: [
      { id: 'my-vision', vision: true, thinking: 'toggle' },
      { id: 'my-reason', vision: false, thinking: 'always' },
      { id: 'my-plain', vision: false, thinking: 'none' },
    ],
  }), 'utf8')
  const cases = [
    ['my-vision', ['read_image', 'read', 'grep', 'glob']],
    ['my-reason', ['read', 'grep', 'glob', 'web_fetch']],
    ['my-plain', ['read', 'grep', 'glob', 'web_fetch']],
  ]
  for (const [model, allow] of cases) {
    const made = makeAgent('a1', 'local-native', model)
    const ctx = makeCtx([made.agent])
    apply(ctx, { enabled: true, logPath: path.join(dir, `profile-${model}.log`) })
    ctx.handlers.get('agent/created').fn({ agent: made.agent })
    assert.deepEqual(made.calls.restrict[0].allow, allow, model)
    const original = {
      sections: [{ name: 'tool:read', text: 'read' }, { name: 'tool:web_fetch', text: 'web' }, { name: 'tool:skill', text: 'skill' }],
      contexts: [],
    }
    const result = await ctx.handlers.get('system-prompt/assemble').fn(
      original,
      { agent: made.agent, modelSelection: localSelection(model) },
      async () => original,
    )
    assert.equal(result.sections[0].text, 'read', model)
    assert.equal(result.sections[1].text, model === 'my-vision' ? '' : 'web', model)
    assert.equal(result.sections[2].text, '', model + ': skill 不再默认放行，其工具说明段也不保留')
  }
})

test('mapToolSections：按真实工具定义与段名/正文动态绑定共享工具说明段，不写死工具名', async () => {
  const { mapToolSections } = await import('../lib/profile/index.js')
  const defs = [
    { name: 'read', guidance: { section: 'tool:read' } },
    { name: 'web_fetch' },
    { name: 'terminal_open' },
    { name: 'terminal_list' },
    { name: 'get_goal' },
    { name: 'create_goal' },
    { name: 'job_output' },
    { name: 'schedule_create' },
    { name: 'dsh_browser_open' },
    { name: 'user_terminal_list' },
  ]
  const sections = [
    { name: 'tool:read', text: 'read' },
    { name: 'tool:web_fetch', text: 'fetch' },
    { name: 'tool:pty', text: 'Use a terminal session only when work needs persistent terminal state; prefer shell/read/write/edit for bounded operations.' },
    { name: 'tool:pty-panel', text: 'Terminals you open with terminal_open appear in the user side panel; terminal_list shows control.' },
    { name: 'tool:goal', text: 'create_goal may infer goal intent; use update_goal when resuming.' },
    { name: 'tool:jobs', text: 'collect job_output and job_kill jobs.' },
    { name: 'tool:schedule', text: '' },
    { name: 'tool:dsh-builtin-browser', text: 'use dsh_browser_* for live pages.' },
    { name: 'tool:orphan-policy', text: 'no installed tool owns this section' },
    { name: 'context:file-reference', text: 'paths' },
  ]
  const map = mapToolSections(defs, sections)
  assert.deepEqual([...map.get('tool:read')], ['read'])
  assert.deepEqual([...map.get('tool:web_fetch')], ['web_fetch'])
  // tool:pty 正文出现 terminal → 只绑定没有独立 tool:<name> 段的 terminal_*，不会误绑 read
  assert.deepEqual([...map.get('tool:pty')].sort(), ['terminal_list', 'terminal_open'])
  assert.equal([...map.get('tool:pty')].includes('read'), false)
  // tool:pty-panel 正文点名 terminal_open / terminal_list；user_terminal_list 不绑定（首段不是 terminal）
  assert.deepEqual([...map.get('tool:pty-panel')].sort(), ['terminal_list', 'terminal_open'])
  assert.deepEqual([...map.get('tool:goal')].sort(), ['create_goal', 'get_goal'])
  assert.deepEqual([...map.get('tool:jobs')], ['job_output'])
  assert.deepEqual([...map.get('tool:schedule')], ['schedule_create'])
  assert.equal(map.get('tool:dsh-builtin-browser').has('dsh_browser_open'), true)
  // 无法归属到任何已安装工具的孤儿 tool:* 段不绑定
  assert.equal(map.has('tool:orphan-policy'), false)
  assert.equal(map.has('context:file-reference'), false)
})

test('assemble：共享工具说明段随工具白名单保留 / 撤回，且旧 keepMeta 里的 tool:* 不生效', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-lp-shared-guidance-'))
  const prevDir = process.env.DSH_LOCAL_MODELS_STATE_DIR
  process.env.DSH_LOCAL_MODELS_STATE_DIR = dir
  t.after(() => {
    if (prevDir === undefined) delete process.env.DSH_LOCAL_MODELS_STATE_DIR
    else process.env.DSH_LOCAL_MODELS_STATE_DIR = prevDir
    fs.rmSync(dir, { recursive: true, force: true })
  })
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({
    toolProfiles: {
      'deepseek-r1-8b': {
        allow: ['read', 'terminal_open'],
        // 旧配置里手工保留的 tool:* 仍不能独立生效
        keepMeta: ['context:file-reference', 'tool:jobs'],
      },
    },
  }), 'utf8')
  const made = makeAgent('a1', 'local-native', 'deepseek-r1-8b')
  const ctx = makeCtx([made.agent])
  ctx.tools = {
    getAll: () => [
      { name: 'read', guidance: { section: 'tool:read' } },
      { name: 'terminal_open' },
      { name: 'terminal_list' },
      { name: 'job_output' },
    ],
  }
  apply(ctx, { enabled: true, logPath: path.join(dir, 'profile.log') })
  const original = {
    sections: [
      { name: 'tool:read', text: 'read guidance' },
      { name: 'tool:pty', text: 'Use a terminal session only when work needs persistent terminal state.' },
      { name: 'tool:jobs', text: 'collect job_output jobs.' },
      { name: 'context:file-reference', text: '@ paths' },
    ],
    contexts: [],
  }
  // 无 toolStep：静态白名单已按工具归属保留 tool:pty，撤回 tool:jobs
  const staticResult = await ctx.handlers.get('system-prompt/assemble').fn(
    original,
    { agent: made.agent, modelSelection: localSelection('deepseek-r1-8b') },
    async () => original,
  )
  assert.deepEqual(staticResult.sections.map((s) => s.text), ['read guidance', 'Use a terminal session only when work needs persistent terminal state.', '', '@ paths'])

  // toolStep 只声明了 read（terminal_open 未实际可见）：tool:pty 也要跟着撤回
  const toolStep = { declarations: [{ name: 'read' }] }
  const dynamicResult = await ctx.handlers.get('system-prompt/assemble').fn(
    original,
    { agent: made.agent, modelSelection: localSelection('deepseek-r1-8b'), toolStep },
    async () => original,
  )
  assert.deepEqual(dynamicResult.sections.map((s) => s.text), ['read guidance', '', '', '@ paths'])
  ctx.dispose()
})

test('工具清单在延迟刷新时补齐：apply 早于工具注册也能采集完整工具清单', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-lp-late-tools-'))
  const prevDir = process.env.DSH_LOCAL_MODELS_STATE_DIR
  process.env.DSH_LOCAL_MODELS_STATE_DIR = dir
  t.after(() => {
    if (prevDir === undefined) delete process.env.DSH_LOCAL_MODELS_STATE_DIR
    else process.env.DSH_LOCAL_MODELS_STATE_DIR = prevDir
    fs.rmSync(dir, { recursive: true, force: true })
  })
  const made = makeAgent('a1', 'local-native', 'deepseek-r1-8b')
  const ctx = makeCtx([made.agent])
  let registered = []
  ctx.tools = { getAll: () => registered }
  apply(ctx, { enabled: true, logPath: path.join(dir, 'profile.log') })
  const file = path.join(dir, 'catalog.json')
  await sleep(220)
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).tools, [])
  // 模拟晚注册工具（启动时 getAll 还看不到）
  registered = [{ name: 'read' }, { name: 'get_goal' }, { name: 'terminal_open' }]
  await sleep(1100)
  const later = JSON.parse(fs.readFileSync(file, 'utf8'))
  assert.deepEqual(later.tools.map((tool) => tool.name), ['get_goal', 'read', 'terminal_open'])
  ctx.dispose()
})

test('catalog：本轮可见但不在 root 全局注册表的工具标 locked，即使它在白名单 allow 里', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-lp-locked-'))
  const prevDir = process.env.DSH_LOCAL_MODELS_STATE_DIR
  process.env.DSH_LOCAL_MODELS_STATE_DIR = dir
  t.after(() => {
    if (prevDir === undefined) delete process.env.DSH_LOCAL_MODELS_STATE_DIR
    else process.env.DSH_LOCAL_MODELS_STATE_DIR = prevDir
    fs.rmSync(dir, { recursive: true, force: true })
  })
  const made = makeAgent('a1', 'local-native', 'qwen3.5-4b')
  const ctx = makeCtx([made.agent])
  ctx.tools = { getAll: () => [{ name: 'web_fetch' }, { name: 'write' }] }
  apply(ctx, { enabled: true, logPath: path.join(dir, 'profile.log') })
  const original = { sections: [{ name: 'tool:read', text: 'read guidance' }], contexts: [] }
  const toolStep = {
    declarations: [{ name: 'read' }, { name: 'grep' }, { name: 'web_fetch' }, { name: 'cua_run_code' }],
  }
  await ctx.handlers.get('system-prompt/assemble').fn(
    original,
    { agent: made.agent, modelSelection: localSelection('qwen3.5-4b'), toolStep },
    async () => original,
  )
  await sleep(300)
  const catalog = JSON.parse(fs.readFileSync(path.join(dir, 'catalog.json'), 'utf8'))
  const by = Object.fromEntries(catalog.tools.map((tool) => [tool.name, tool]))
  assert.equal(by.read.locked, true) // 4B 白名单里有 read，但宿主自注册仍锁定
  assert.equal(by.grep.locked, true)
  assert.equal(by.cua_run_code.locked, true)
  assert.equal(by.web_fetch.locked, undefined) // root 全局注册、可被 restrict 移除，不锁
  ctx.dispose()
})


test('压力：超长 sections + 多步 toolStep 下 assemble 不崩溃且收紧正确', async (t) => {
  const made = makeAgent('a1', 'local-native', 'qwen3.5-4b')
  const { ctx } = setup(t, [made.agent])
  const filler = 'x'.repeat(4096)
  const original = {
    sections: [
      { name: 'tool:read', text: 'read guidance ' + filler },
      { name: 'tool:web_fetch', text: 'web_fetch guidance ' + filler },
      { name: 'context:file-reference', text: '@ paths ' + filler },
      ...Array.from({ length: 240 }, (_, i) => ({ name: `context:extra-${i}`, text: filler })),
    ],
    contexts: [],
  }
  const steps = [
    { declarations: [{ name: 'read' }, { name: 'grep' }] },
    { declarations: [{ name: 'read' }, { name: 'web_fetch' }, { name: 'glob' }] },
    { declarations: [{ name: 'web_fetch' }, { name: 'cua_run_code' }] },
  ]
  const started = Date.now()
  for (let round = 0; round < 6; round++) {
    const toolStep = steps[round % steps.length]
    const result = await ctx.handlers.get('system-prompt/assemble').fn(
      original,
      { agent: made.agent, modelSelection: localSelection('qwen3.5-4b'), toolStep },
      async () => original,
    )
    assert.equal(result.sections.length, original.sections.length)
    assert.equal(result.sections[0].text.startsWith('read guidance'), toolStep.declarations.some((d) => d.name === 'read'))
    assert.equal(result.sections[2].text.startsWith('@ paths'), true)
    assert.equal(result.sections[1].text, '', '4B 静态白名单不含 web_fetch，动态层只收紧不放宽')
  }
  assert.ok(Date.now() - started < 5000, '6 轮 ~1MB assemble 应在 5s 内完成')
  ctx.dispose()
})
