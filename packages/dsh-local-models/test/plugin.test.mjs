// Smoke tests for lib/index.js: exports and apply() wiring against a stub host.
// Uses a temp DSH_LOCAL_MODELS_STATE_DIR so the user's profile is never read or written.
import test from 'node:test'
import assert from 'node:assert/strict'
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

    assert.equal(routes.length, 7, '应注册 7 条 bridge 路由')
    for (const route of routes) {
      assert.equal(route.kind, 'exact')
      assert.equal(route.auth, 'anonymous')
      assert.ok(route.path.startsWith('/api/dsh-local-models/'), route.path)
    }
    assert.ok(routes.some((route) => route.path === '/api/dsh-local-models/state'))
    assert.ok(routes.some((route) => route.path === '/api/dsh-local-models/save-model'))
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
    const saved = await post({ toolProfiles: { 'deepseek-r1-8b': { allow: ['read', 'grep', 'bash'] } } })
    assert.equal(saved.ok, true)
    assert.deepEqual(saved.state.toolProfiles, { 'deepseek-r1-8b': { allow: ['read', 'grep'] } })
    const disk = JSON.parse((await import('node:fs')).readFileSync(`${tempDir}/config.json`, 'utf8'))
    assert.deepEqual(disk.toolProfiles, { 'deepseek-r1-8b': { allow: ['read', 'grep'] } })
    const reset = await post({ toolProfiles: { 'deepseek-r1-8b': null } })
    assert.equal(reset.ok, true)
    assert.deepEqual(reset.state.toolProfiles, {})
  } finally {
    for (const dispose of cleanups) { try { dispose() } catch { /* ignore */ } }
    if (previous === undefined) delete process.env.DSH_LOCAL_MODELS_STATE_DIR
    else process.env.DSH_LOCAL_MODELS_STATE_DIR = previous
    removeDir(tempDir)
  }
})
