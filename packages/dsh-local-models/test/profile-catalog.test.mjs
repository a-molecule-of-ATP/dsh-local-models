// Extra tests for runtime catalog publishing, empty keepMeta, and change-driven polling.
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { apply, buildCatalog, DEFAULT_PROFILES } from '../lib/profile/index.js'

const TEST_STATE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-local-profile-catalog-state-'))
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

function makeAgent(agentId, provider, model) {
  const calls = { restrict: [], guard: [] }
  const tools = {
    restrict(spec) {
      calls.restrict.push(spec)
      return () => {}
    },
    guard(fn) {
      calls.guard.push(fn)
      return () => {}
    },
  }
  return {
    agent: {
      id: agentId,
      options: { provider, model },
      model: { current: () => ({ provider, model }) },
      ctx: { tools },
    },
    calls,
  }
}

function withIsolatedState(t, prefix) {
  const prevDir = process.env.DSH_LOCAL_MODELS_STATE_DIR
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  process.env.DSH_LOCAL_MODELS_STATE_DIR = dir
  t.after(() => {
    if (prevDir === undefined) delete process.env.DSH_LOCAL_MODELS_STATE_DIR
    else process.env.DSH_LOCAL_MODELS_STATE_DIR = prevDir
    fs.rmSync(dir, { recursive: true, force: true })
  })
  return dir
}

const localSelection = (model) => ({ provider: 'local-native', model })

test('导出 DEFAULT_PROFILES 与 buildCatalog：默认三模型与清单结构稳定', () => {
  assert.deepEqual(DEFAULT_PROFILES.map((item) => item.id), ['vision-ocr', 'long-reason', 'text-code'])
  const catalog = buildCatalog({
    installed: ['read', 'grep', 'read', ''],
    visible: ['read', 'cua_run_code'],
    sections: [
      { name: 'tool:read', chars: 12 },
      { name: 'tool:read', chars: 99 },
      { name: 'context:file-reference', chars: 20, complete: false, text: '@ paths help' },
      { name: 'x', chars: 5, complete: true },
      { name: '', chars: 1 },
    ],
    updatedAt: '2026-12-23T12:00:00.000Z',
  })
  assert.deepEqual(catalog, {
    version: 1,
    updatedAt: '2026-12-23T12:00:00.000Z',
    tools: [
      { name: 'cua_run_code', installed: false, visible: true },
      { name: 'grep', installed: true, visible: false },
      { name: 'read', installed: true, visible: true },
    ],
    sections: [
      { name: 'tool:read', chars: 12, complete: false, text: '' },
      { name: 'context:file-reference', chars: 20, complete: false, text: '@ paths help' },
      { name: 'x', chars: 5, complete: true, text: '' },
    ],
  })
  // 原文按 20000 字截断保存
  const longText = 'y'.repeat(25000)
  const capped = buildCatalog({ sections: [{ name: 'long:section', chars: 25000, text: longText }] })
  assert.equal(capped.sections[0].text.length, 20000)
  assert.equal(capped.sections[0].chars, 25000)
})

test('catalog 采集：保存宿主工具的 description 供面板简述回退，不落盘无用的 guidanceSection', async (t) => {
  const dir = withIsolatedState(t, 'dsh-lp-catalog-meta-')
  const made = makeAgent('a1', 'local-native', 'deepseek-r1-8b')
  const ctx = makeCtx([made.agent])
  ctx.tools = {
    getAll: () => [
      { name: 'read', description: 'Read file' },
      { name: 'forum_post', description: 'Post to forum', guidance: { section: 'dsh-forum:post' } },
    ],
  }
  apply(ctx, { enabled: true, logPath: path.join(dir, 'profile.log') })
  await sleep(220)
  const data = JSON.parse(fs.readFileSync(path.join(dir, 'catalog.json'), 'utf8'))
  const byName = Object.fromEntries(data.tools.map((tool) => [tool.name, tool]))
  assert.equal(byName.read.description, 'Read file')
  assert.equal(byName.forum_post.description, 'Post to forum')
  assert.equal(byName.forum_post.guidanceSection, undefined, 'guidanceSection 仅在进程内用于说明段绑定，不写入 catalog.json')
  ctx.dispose()
})

test('面板覆盖：keepMeta: [] 表示撤回全部独立说明段（context:file-reference 也被置空）', async (t) => {
  const dir = withIsolatedState(t, 'dsh-lp-keep-empty-')
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({
    toolProfiles: { 'deepseek-r1-8b': { allow: ['read'], keepMeta: [] } },
  }), 'utf8')
  const made = makeAgent('a1', 'local-native', 'deepseek-r1-8b')
  const ctx = makeCtx([made.agent])
  apply(ctx, { enabled: true, logPath: path.join(dir, 'profile.log') })
  const original = {
    sections: [
      { name: 'tool:read', text: 'read guidance' },
      { name: 'context:file-reference', text: '@ paths' },
    ],
    contexts: [],
  }
  const result = await ctx.handlers.get('system-prompt/assemble').fn(
    original,
    { agent: made.agent, modelSelection: localSelection('deepseek-r1-8b') },
    async () => original,
  )
  assert.deepEqual(result.sections.map((s) => s.text), ['read guidance', ''])
  ctx.dispose()
})

test('catalog 重启保留：上次采集的说明段与可见工具在 apply 时恢复，不被启动首采冲空', async (t) => {
  const dir = withIsolatedState(t, 'dsh-lp-catalog-reseed-')
  const file = path.join(dir, 'catalog.json')
  fs.writeFileSync(file, JSON.stringify({
    version: 1,
    updatedAt: '2026-12-23T14:11:00.000Z',
    tools: [
      { name: 'cua_run_code', installed: false, visible: true },
      { name: 'read', installed: true, visible: true },
    ],
    sections: [
      { name: 'tool:read', chars: 18, complete: false },
      { name: 'context:file-reference', chars: 7, complete: false },
    ],
  }), 'utf8')
  const made = makeAgent('a1', 'local-native', 'deepseek-r1-8b')
  const ctx = makeCtx([made.agent])
  ctx.tools = { getAll: () => [{ name: 'read' }, { name: 'grep' }] }
  apply(ctx, { enabled: true, logPath: path.join(dir, 'profile.log') })
  await sleep(220)
  const next = JSON.parse(fs.readFileSync(file, 'utf8'))
  assert.deepEqual(next.sections.map((s) => s.name), ['tool:read', 'context:file-reference'])
  assert.equal(next.sections[0].chars, 18)
  assert.deepEqual(next.tools, [
    { name: 'cua_run_code', installed: false, visible: true },
    { name: 'grep', installed: true, visible: false },
    { name: 'read', installed: true, visible: true },
  ])
  ctx.dispose()
})

test('catalog 采集：apply 先写工具清单，assemble 后补可见工具与说明段原始字数（置空前）', async (t) => {
  const dir = withIsolatedState(t, 'dsh-lp-catalog-')
  const made = makeAgent('a1', 'local-native', 'deepseek-r1-8b')
  const ctx = makeCtx([made.agent])
  ctx.tools = {
    getAll: () => [{ name: 'read' }, { name: 'grep' }, { name: 'custom_shell' }],
  }
  apply(ctx, { enabled: true, logPath: path.join(dir, 'profile.log') })
  const file = path.join(dir, 'catalog.json')
  await sleep(220)
  const initial = JSON.parse(fs.readFileSync(file, 'utf8'))
  assert.equal(initial.updatedAt.length > 0, true)
  assert.deepEqual(initial.tools, [
    { name: 'custom_shell', installed: true, visible: false },
    { name: 'grep', installed: true, visible: false },
    { name: 'read', installed: true, visible: false },
  ])
  assert.deepEqual(initial.sections, [])

  const original = {
    sections: [
      { name: 'tool:read', text: 'read guidance body' },
      { name: 'context:file-reference', text: '@ paths' },
      { name: 'harness:identity', text: 'x'.repeat(400) },
      { name: 'complete:one', text: 'complete body', complete: true },
    ],
    contexts: [],
  }
  await ctx.handlers.get('system-prompt/assemble').fn(
    original,
    {
      agent: made.agent,
      modelSelection: localSelection('deepseek-r1-8b'),
      toolStep: { declarations: [{ name: 'read' }, { name: 'cua_run_code' }] },
    },
    async () => original,
  )
  await sleep(220)
  const next = JSON.parse(fs.readFileSync(file, 'utf8'))
  assert.deepEqual(next.tools, [
    { name: 'cua_run_code', installed: false, visible: true, locked: true },
    { name: 'custom_shell', installed: true, visible: false },
    { name: 'grep', installed: true, visible: false },
    { name: 'read', installed: true, visible: true },
  ])
  assert.deepEqual(next.sections.map((s) => s.name), ['tool:read', 'context:file-reference', 'harness:identity', 'complete:one'])
  assert.equal(next.sections[0].chars, 'read guidance body'.length, '置空前的原始字数')
  assert.equal(next.sections[0].text, 'read guidance body', '置空前的原文保存给面板预览')
  assert.equal(next.sections[1].text, '@ paths')
  assert.equal(next.sections[1].chars, '@ paths'.length)
  assert.equal(next.sections[2].chars, 400)
  assert.equal(next.sections[3].complete, true)

  // 内容未变化时不重复改写 updatedAt
  const before = next.updatedAt
  await sleep(200)
  const same = JSON.parse(fs.readFileSync(file, 'utf8'))
  assert.equal(same.updatedAt, before)

  // tools/change 刷新已安装工具
  ctx.tools.getAll = () => [{ name: 'read' }, { name: 'skill' }]
  ctx.handlers.get('tools/change').fn()
  await sleep(220)
  const changed = JSON.parse(fs.readFileSync(file, 'utf8'))
  // 已安装工具按最新 root 清单刷新；之前采集到的 visible 工具保留到下一次 assembly 更新
  assert.deepEqual(changed.tools.map((tool) => tool.name), ['cua_run_code', 'read', 'skill'])
  ctx.dispose()
})

test('轮询只在 toolProfiles 变化时触发重算（不再每 2 秒无条件 planAll）', async (t) => {
  const dir = withIsolatedState(t, 'dsh-lp-poll-')
  const configFile = path.join(dir, 'config.json')
  fs.writeFileSync(configFile, JSON.stringify({ toolProfiles: {} }), 'utf8')
  const made = makeAgent('a1', 'local-native', 'deepseek-r1-8b')

  const originalSetInterval = globalThis.setInterval
  let pollFn = null
  globalThis.setInterval = (fn) => {
    pollFn = fn
    return { unref() {} }
  }
  try {
    const ctx = makeCtx([made.agent])
    apply(ctx, { enabled: true, logPath: path.join(dir, 'profile.log') })
    assert.equal(typeof pollFn, 'function')
    // 初始已有默认 restrict
    made.calls.restrict.length = 0

    pollFn()
    pollFn()
    assert.equal(made.calls.restrict.length, 0, '配置未变化不重算')

    fs.writeFileSync(configFile, JSON.stringify({
      toolProfiles: { 'deepseek-r1-8b': { allow: ['read'] } },
    }), 'utf8')
    pollFn()
    assert.equal(made.calls.restrict.length, 1)
    assert.deepEqual(made.calls.restrict[0].allow, ['read'])

    pollFn()
    assert.equal(made.calls.restrict.length, 1, '再次轮询无变化仍不重算')
    ctx.dispose()
  } finally {
    globalThis.setInterval = originalSetInterval
  }
})
