// Smoke tests for lib/index.js: exports and apply() wiring against a stub host.
// Uses a temp DSH_LOCAL_MODELS_STATE_DIR so the user's profile is never read or written.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { loadLib, makeTempDir, removeDir } from './helpers.mjs'

const plugin = await loadLib('index.js')

test('lib/index.js 导出 name / inject / Config / apply', () => {
  assert.equal(plugin.name, 'dsh-local-models')
  assert.ok(Array.isArray(plugin.inject), 'inject 应为数组')
  assert.ok(plugin.Config !== undefined && plugin.Config !== null, 'Config 应导出')
  assert.equal(typeof plugin.apply, 'function')
})

test('apply：在 stub host 上注册 local-native adapter 与 7 条 bridge 路由，并可清理', async () => {
  const previous = process.env.DSH_LOCAL_MODELS_STATE_DIR
  const tempDir = makeTempDir('dsh-local-models-plugin-')
  process.env.DSH_LOCAL_MODELS_STATE_DIR = tempDir
  const cleanups = []
  try {
    const registered = {}
    const routes = []
    const ctx = {
      llm: {
        registerAdapter(providers, adapter) {
          registered.providers = providers
          registered.adapter = adapter
          return () => {
            registered.disposed = true
          }
        },
      },
      inject(deps, callback) {
        callback({
          webServer: {
            register(route) {
              routes.push(route)
            },
          },
          effect(fn) {
            const dispose = fn()
            if (typeof dispose === 'function') cleanups.push(dispose)
          },
        })
      },
      effect(fn) {
        const dispose = fn()
        if (typeof dispose === 'function') cleanups.push(dispose)
      },
      get() {
        return undefined
      },
      emit() {},
    }

    const model = {
      id: 'smoke-model',
      name: 'Smoke Model',
      gguf: 'C:/fake/smoke.gguf',
      mmproj: null,
      contextWindow: 8192,
      maxTokens: 2048,
      vision: false,
      thinking: 'toggle',
      extraArgs: [],
    }
    plugin.apply(ctx, { enginePath: '', idleMinutes: 10, autoStartOnRequest: true, models: [model] })

    assert.deepEqual(registered.providers, ['local-native'], '应注册 provider local-native')
    const adapter = registered.adapter
    assert.equal(typeof adapter.providerInfo, 'function')
    assert.equal(typeof adapter.listModels, 'function')
    assert.equal(typeof adapter.resolveModel, 'function')
    assert.equal(typeof adapter.stream, 'function')
    assert.deepEqual(adapter.providerInfo('local-native'), { id: 'local-native', name: '本地模型（llama.cpp）' })

    const listed = await adapter.listModels('local-native')
    assert.equal(listed.length, 1)
    assert.equal(listed[0].provider, 'local-native')
    assert.equal(listed[0].id, 'smoke-model')
    assert.equal(listed[0].name, 'Smoke Model')
    assert.deepEqual([...listed[0].inputModalities], ['text'])

    const resolved = await adapter.resolveModel('local-native', 'smoke-model')
    assert.equal(resolved.id, 'smoke-model')
    assert.equal(resolved.defaultMaxTokens, 2048)
    assert.deepEqual(resolved.reasoning, {
      efforts: [
        { id: 'off', name: '关闭思考' },
        { id: 'low', name: '轻度思考' },
      ],
      defaultEffort: 'off',
    })

    assert.equal(routes.length, 13, '应注册 13 条 bridge 路由')
    for (const route of routes) {
      assert.equal(route.kind, 'exact')
      assert.equal(route.auth, 'anonymous')
      assert.ok(route.path.startsWith('/api/dsh-local-models/'), route.path)
    }
    assert.ok(routes.some((route) => route.path === '/api/dsh-local-models/state'))
    assert.ok(routes.some((route) => route.path === '/api/dsh-local-models/save-model'))
    assert.ok(routes.some((route) => route.path === '/api/dsh-local-models/engine-install'))
    assert.ok(routes.some((route) => route.path === '/api/dsh-local-models/engine-cancel'))
    assert.ok(routes.some((route) => route.path === '/api/dsh-local-models/models-scan-ollama'))
    assert.ok(routes.some((route) => route.path === '/api/dsh-local-models/models-inspect'))
    assert.ok(routes.some((route) => route.path === '/api/dsh-local-models/models-import'))
  } finally {
    for (const dispose of cleanups) {
      try {
        if (typeof dispose === 'function') dispose()
      } catch {
        /* best-effort teardown */
      }
    }
    if (previous === undefined) delete process.env.DSH_LOCAL_MODELS_STATE_DIR
    else process.env.DSH_LOCAL_MODELS_STATE_DIR = previous
    removeDir(tempDir)
  }
})

test('实测校准优先用于 /state 预算；save-model 拒绝失效 mmproj 文件', async () => {
  const previous = process.env.DSH_LOCAL_MODELS_STATE_DIR
  const tempDir = makeTempDir('dsh-local-models-calibration-')
  process.env.DSH_LOCAL_MODELS_STATE_DIR = tempDir
  const cleanups = []
  try {
    const { calibrationSignature } = await import('../lib/gguf.js')
    const { validateModel } = await import('../lib/store.js')
    const { ERROR_CODES } = await import('../lib/error-codes.js')
    const gguf = `${tempDir}/fake.gguf`
    const header = Buffer.alloc(24)
    header.write('GGUF', 0)
    header.writeUInt32LE(3, 4)
    header.writeBigUInt64LE(0n, 8)
    header.writeBigUInt64LE(0n, 16)
    fs.writeFileSync(gguf, header)
    const model = {
      id: 'cal-model',
      name: 'Cal Model',
      gguf,
      mmproj: null,
      contextWindow: 32768,
      maxTokens: 4096,
      vision: false,
      thinking: 'toggle',
      extraArgs: [],
    }
    const key = calibrationSignature(validateModel(model))
    fs.writeFileSync(`${tempDir}/calibration.json`, JSON.stringify({
      [`cal-model@${key}`]: { contextWindow: 32768, weightsMiB: 100, kvMiB: 500, computeMiB: 300 },
    }))
    const routes = []
    const ctx = {
      llm: { registerAdapter() { return () => {} } },
      inject(deps, callback) {
        callback({
          webServer: { register(route) { routes.push(route) } },
          effect(fn) { const d = fn(); if (typeof d === 'function') cleanups.push(d) },
        })
      },
      effect(fn) { const d = fn(); if (typeof d === 'function') cleanups.push(d) },
      get() { return undefined },
      emit() {},
    }
    plugin.apply(ctx, { models: [model] })
    const post = (name, payload) => new Promise((resolve) => {
      const route = routes.find((r) => r.path === `/api/dsh-local-models/${name}`)
      const req = {
        method: 'POST',
        socket: { remoteAddress: '127.0.0.1' },
        headers: { host: '127.0.0.1' },
        on(event, fn) {
          if (event === 'data') queueMicrotask(() => fn(Buffer.from(JSON.stringify(payload))))
          if (event === 'end') queueMicrotask(() => fn())
        },
      }
      const res = { statusCode: 0, setHeader() {}, end(text) { resolve(JSON.parse(text)) } }
      route.handler(req, res)
    })
    const state = await post('state', {})
    assert.equal(state.ok, true)
    const budget = state.state.models[0].budget
    assert.equal(budget.calibrated, true)
    assert.equal(budget.weightsMiB, 100)
    assert.equal(budget.kvMiB, 500)
    assert.equal(budget.computeMiB, 300)
    assert.equal(budget.runtimeMiB, 224 + 300)
    assert.equal(budget.fitContextWindow !== null, true)

    const bad = await post('save-model', { model: { ...model, vision: true, mmproj: `${tempDir}/deleted-mmproj.gguf` } })
    assert.equal(bad.ok, false)
    assert.equal(bad.code, ERROR_CODES.MMPROJ_MISSING, 'mmproj 被删/移动时保存拦截')
  } finally {
    for (const dispose of cleanups) { try { dispose() } catch { /* ignore */ } }
    if (previous === undefined) delete process.env.DSH_LOCAL_MODELS_STATE_DIR
    else process.env.DSH_LOCAL_MODELS_STATE_DIR = previous
    removeDir(tempDir)
  }
})

test('save-settings：toolProfiles 覆盖与恢复默认写回 config.json', async () => {
  const previous = process.env.DSH_LOCAL_MODELS_STATE_DIR
  const tempDir = makeTempDir('dsh-local-models-profiles-')
  process.env.DSH_LOCAL_MODELS_STATE_DIR = tempDir
  const cleanups = []
  try {
    const routes = []
    const ctx = {
      llm: { registerAdapter() { return () => {} } },
      inject(deps, callback) {
        callback({
          webServer: { register(route) { routes.push(route) } },
          effect(fn) { const d = fn(); if (typeof d === 'function') cleanups.push(d) },
        })
      },
      effect(fn) { const d = fn(); if (typeof d === 'function') cleanups.push(d) },
      get() { return undefined },
      emit() {},
    }
    plugin.apply(ctx, {})
    const route = routes.find((r) => r.path === '/api/dsh-local-models/save-settings')
    assert.ok(route)
    const post = (payload) => new Promise((resolve) => {
      const req = {
        method: 'POST',
        socket: { remoteAddress: '127.0.0.1' },
        headers: { host: '127.0.0.1' },
        on(event, fn) {
          if (event === 'data') queueMicrotask(() => fn(Buffer.from(JSON.stringify(payload))))
          if (event === 'end') queueMicrotask(() => fn())
        },
      }
      const res = {
        statusCode: 0,
        setHeader() {},
        end(text) { resolve(JSON.parse(text)) },
      }
      route.handler(req, res)
    })
    const saved = await post({ toolProfiles: { 'deepseek-r1-8b': { allow: ['read', 'grep', 'bash'], keepMeta: [] } } })
    assert.equal(saved.ok, true)
    assert.deepEqual(saved.state.toolProfiles, {
      'deepseek-r1-8b': { allow: ['read', 'grep', 'bash'], keepMeta: [] },
    })
    const disk = JSON.parse((await import('node:fs')).readFileSync(`${tempDir}/config.json`, 'utf8'))
    assert.deepEqual(disk.toolProfiles, {
      'deepseek-r1-8b': { allow: ['read', 'grep', 'bash'], keepMeta: [] },
    })
    assert.equal(Array.isArray(disk.toolPresets), true)
    assert.equal(Array.isArray(disk.sectionPresets), true)

    // state 提供面板所需的白名单元数据与空清单（未采集时）
    const state = await post({})
    assert.equal(state.ok, true)
    assert.equal(state.state.whitelist.models.length, 3)
    assert.deepEqual(state.state.whitelist.models.find((m) => m.id === 'deepseek-r1-8b').defaultKeepMeta, ['context:file-reference'])
    assert.deepEqual(state.state.whitelist.catalog, { updatedAt: null, tools: [], sections: [] })
    assert.deepEqual(state.state.whitelist.toolPresets, [])
    assert.deepEqual(state.state.whitelist.sectionPresets, [])
    assert.equal(state.state.engine.path, '')
    assert.deepEqual(state.state.engine.managed, [])
    assert.equal(state.state.engine.job, null)
    assert.deepEqual(state.state.engine.backends.map((item) => item.id), ['cuda13.5', 'vulkan', 'cpu'])
    assert.equal(state.state.engine.backends[0].assets.length, 2)

    // 预设整体替换 + 同名覆盖 + 非法项过滤
    const presets = await post({
      toolPresets: [
        { id: 'tp-1', name: '代码审查', tools: ['read', 'grep'] },
        { id: 'tp-2', name: '代码审查', tools: ['read', 'glob'] },
        { id: 'tp-3', name: '', tools: ['read'] },
      ],
      sectionPresets: [{ id: 'sp-1', name: '轻量', sections: ['context:file-reference'] }],
    })
    assert.equal(presets.ok, true)
    assert.deepEqual(presets.state.whitelist.toolPresets, [
      { id: 'tp-2', name: '代码审查', tools: ['read', 'glob'] },
    ])
    assert.deepEqual(presets.state.whitelist.sectionPresets, [
      { id: 'sp-1', name: '轻量', sections: ['context:file-reference'] },
    ])
    const badPresets = await post({ toolPresets: 'not-an-array' })
    assert.equal(badPresets.ok, false)

    // 空 allow 保存 = 删除覆盖（回退默认）
    const reset = await post({ toolProfiles: { 'deepseek-r1-8b': null } })
    assert.equal(reset.ok, true)
    assert.deepEqual(reset.state.toolProfiles, {})
    const savedPresets = await post({})
    assert.equal(savedPresets.state.whitelist.toolPresets.length, 1)
  } finally {
    for (const dispose of cleanups) { try { dispose() } catch { /* ignore */ } }
    if (previous === undefined) delete process.env.DSH_LOCAL_MODELS_STATE_DIR
    else process.env.DSH_LOCAL_MODELS_STATE_DIR = previous
    removeDir(tempDir)
  }
})

test('本地模型 preset：apply 注册含 compaction modelPolicies；save-model 后重建；preset-default 经 settings 写入并可恢复', async () => {
  const previous = process.env.DSH_LOCAL_MODELS_STATE_DIR
  const tempDir = makeTempDir('dsh-local-models-preset-')
  process.env.DSH_LOCAL_MODELS_STATE_DIR = tempDir
  const cleanups = []
  const registered = []
  const registry = {
    defaultId: 'ptc',
    async register(definition) {
      registered.push(definition)
      return async () => {
        const at = registered.indexOf(definition)
        if (at >= 0) registered.splice(at, 1)
      }
    },
  }
  const settingsWrites = []
  const settings = {
    describe() {
      return [{
        ns: 'agent-preset-registry',
        revision: 3,
        value: { selectedDefault: registry.defaultId },
      }]
    },
    async update(ns, patch, revision) {
      settingsWrites.push({ ns, patch, revision })
      if (typeof patch.selectedDefault === 'string') registry.defaultId = patch.selectedDefault
    },
  }
  try {
    const routes = []
    const ctx = {
      llm: { registerAdapter() { return () => {} } },
      inject(deps, callback) {
        callback({
          webServer: { register(route) { routes.push(route) } },
          effect(fn) { const d = fn(); if (typeof d === 'function') cleanups.push(d) },
        })
      },
      effect(fn) { const d = fn(); if (typeof d === 'function') cleanups.push(d) },
      get(name) {
        if (name === 'agentPresets') return registry
        if (name === 'settings') return settings
        return undefined
      },
      emit() {},
    }
    const smoke = {
      id: 'smoke-model',
      name: 'Smoke Model',
      gguf: 'C:/fake/smoke.gguf',
      mmproj: null,
      contextWindow: 8192,
      maxTokens: 2048,
      vision: false,
      thinking: 'toggle',
      extraArgs: [],
    }
    plugin.apply(ctx, { models: [smoke] })
    const settle = async () => {
      for (let i = 0; i < 8; i += 1) await new Promise((resolve) => setTimeout(resolve, 0))
    }
    const flatten = (entries, out = []) => {
      for (const entry of entries) {
        out.push(entry)
        if (Array.isArray(entry.config)) flatten(entry.config, out)
      }
      return out
    }
    const compactionBasic = (definition) => flatten(definition.plugins).find((entry) => entry.id === 'compaction-basic')
    const post = (name, payload) => new Promise((resolve) => {
      const route = routes.find((r) => r.path === `/api/dsh-local-models/${name}`)
      const req = {
        method: 'POST',
        socket: { remoteAddress: '127.0.0.1' },
        headers: { host: '127.0.0.1' },
        on(event, fn) {
          if (event === 'data') queueMicrotask(() => fn(Buffer.from(JSON.stringify(payload))))
          if (event === 'end') queueMicrotask(() => fn())
        },
      }
      const res = { statusCode: 0, setHeader() {}, end(text) { resolve(JSON.parse(text)) } }
      route.handler(req, res)
    })

    await settle()
    assert.equal(registered.length, 1, 'apply 应通过 agentPresets.register 注册本地模型 preset')
    const definition = registered[0]
    assert.equal(definition.id, 'local-models')
    assert.equal(definition.name, '本地模型')
    assert.deepEqual(compactionBasic(definition).config.modelPolicies, [
      { provider: 'local-native', model: 'smoke-model', headroomTokens: 2048, maxTokens: 2048 },
    ])

    const initial = await post('state', {})
    assert.equal(initial.ok, true)
    assert.equal(initial.state.preset.registered, true)
    assert.equal(initial.state.preset.isDefault, false)
    assert.equal(initial.state.preset.defaultId, 'ptc')

    const enabled = await post('preset-default', { enabled: true })
    assert.equal(enabled.ok, true)
    assert.deepEqual(settingsWrites.at(-1), {
      ns: 'agent-preset-registry',
      patch: { selectedDefault: 'local-models' },
      revision: 3,
    })
    assert.equal(enabled.state.preset.isDefault, true)
    assert.equal(enabled.state.preset.defaultId, 'local-models')

    const disabled = await post('preset-default', { enabled: false })
    assert.equal(disabled.ok, true)
    assert.deepEqual(settingsWrites.at(-1), {
      ns: 'agent-preset-registry',
      patch: { selectedDefault: 'ptc' },
      revision: 3,
    })
    assert.equal(disabled.state.preset.isDefault, false)
    assert.equal(disabled.state.preset.defaultId, 'ptc')

    // 保存模型后按新配置重建 preset（旧定义注销、新 policies 生效）
    const saved = await post('save-model', { model: { ...smoke, contextWindow: 16384, maxTokens: 3072 } })
    assert.equal(saved.ok, true)
    await settle()
    assert.equal(registered.length, 1, '重建后只保留一份注册定义')
    assert.deepEqual(compactionBasic(registered[0]).config.modelPolicies, [
      { provider: 'local-native', model: 'smoke-model', headroomTokens: 3072, maxTokens: 3072 },
    ])
  } finally {
    for (const dispose of cleanups) { try { dispose() } catch { /* ignore */ } }
    if (previous === undefined) delete process.env.DSH_LOCAL_MODELS_STATE_DIR
    else process.env.DSH_LOCAL_MODELS_STATE_DIR = previous
    removeDir(tempDir)
  }
})
