// Contract tests for client.js (§4): module loader registration, plugins.tab slot,
// bridge-only data access, rendering, actions, error handling and CSS-variable-only styles.
// Self-contained: client.js runs inside node:vm with a mock __ModuleLoader__, mock React
// hooks renderer and an in-memory mock fetch bridge. No browser, no network, no host.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'

const CLIENT_PATH = fileURLToPath(new URL('../client.js', import.meta.url))
const clientSource = fs.readFileSync(CLIENT_PATH, 'utf8')

// ---------------- tiny React (hooks renderer) ----------------
function createMiniReact() {
  let hooks = []
  let hookIndex = 0
  let component = null
  let tree = null
  let pendingEffects = []
  let unmounted = true

  function depsChanged(prev, next) {
    if (!prev || !next) return true
    if (prev.length !== next.length) return true
    for (let i = 0; i < prev.length; i += 1) if (!Object.is(prev[i], next[i])) return true
    return false
  }
  function scheduleRender() {
    if (unmounted) return
    queueMicrotask(() => {
      if (!unmounted) renderNow()
    })
  }
  const React = {
    createElement(type, props, ...children) {
      const flat = []
      const push = (child) => {
        if (child === null || child === undefined || child === false || child === true) return
        if (Array.isArray(child)) {
          child.forEach(push)
          return
        }
        flat.push(child)
      }
      push(children)
      return { type, props: props || {}, children: flat }
    },
    useState(initial) {
      const i = hookIndex++
      if (!(i in hooks)) hooks[i] = { value: typeof initial === 'function' ? initial() : initial }
      const cell = hooks[i]
      return [
        cell.value,
        (next) => {
          const value = typeof next === 'function' ? next(cell.value) : next
          if (Object.is(value, cell.value)) return
          cell.value = value
          scheduleRender()
        },
      ]
    },
    useRef(initial) {
      const i = hookIndex++
      if (!(i in hooks)) hooks[i] = { current: initial }
      return hooks[i]
    },
    useCallback(fn, deps) {
      const i = hookIndex++
      const cell = hooks[i]
      if (!cell || depsChanged(cell.deps, deps)) hooks[i] = { fn, deps }
      return hooks[i].fn
    },
    useEffect(fn, deps) {
      const i = hookIndex++
      const cell = hooks[i]
      if (!cell || depsChanged(cell.deps, deps)) pendingEffects.push({ index: i, fn, deps })
    },
  }
  function renderNow() {
    if (unmounted || !component) return
    hookIndex = 0
    pendingEffects = []
    tree = component()
    const toRun = pendingEffects
    pendingEffects = []
    for (const eff of toRun) {
      const prev = hooks[eff.index]
      if (prev && typeof prev.cleanup === 'function') {
        try {
          prev.cleanup()
        } catch {
          /* ignore */
        }
      }
      const cell = { deps: eff.deps, cleanup: undefined }
      hooks[eff.index] = cell
      const res = eff.fn()
      if (typeof res === 'function') cell.cleanup = res
    }
  }
  return {
    React,
    mount(comp) {
      component = comp
      hooks = []
      hookIndex = 0
      unmounted = false
      renderNow()
      return {
        tree: () => tree,
        unmount() {
          unmounted = true
          for (const cell of hooks) {
            if (cell && typeof cell.cleanup === 'function') {
              try {
                cell.cleanup()
              } catch {
                /* ignore */
              }
            }
          }
        },
      }
    },
  }
}

// ---------------- tree helpers ----------------
function textOf(node) {
  if (node === null || node === undefined || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  if (node.type) return node.children.map(textOf).join('')
  return ''
}

function findAll(node, pred, out = []) {
  if (!node || typeof node !== 'object') return out
  if (Array.isArray(node)) {
    node.forEach((item) => findAll(item, pred, out))
    return out
  }
  if (pred(node)) out.push(node)
  if (node.children) node.children.forEach((child) => findAll(child, pred, out))
  return out
}

function buttons(tree) {
  return findAll(tree, (node) => node.type === 'button')
}

function buttonsByText(tree, label) {
  return buttons(tree).filter((node) => textOf(node).trim() === label)
}

function buttonByText(tree, label) {
  const hits = buttonsByText(tree, label)
  if (hits.length !== 1) throw new Error(`expected exactly one button "${label}", got ${hits.length}; text=${textOf(tree)}`)
  return hits[0]
}

function inputById(tree, id) {
  const hits = findAll(tree, (node) => node.type === 'input' && node.props.id === id)
  if (hits.length !== 1) throw new Error(`expected exactly one input#${id}, got ${hits.length}`)
  return hits[0]
}

function nodeById(tree, id) {
  const hits = findAll(tree, (node) => node.props && node.props.id === id)
  if (hits.length !== 1) throw new Error(`expected exactly one node#${id}, got ${hits.length}`)
  return hits[0]
}

// DSH 0.3 真实提供的主题变量；旧 --card/--foreground 等变量在当前宿主中不存在。
const ALLOWED_VAR = /^--(dsw-alias-[a-z0-9-]+|dsw-radius-[a-z0-9-]+)$/

/** Styles must be inline + host CSS variables only: no hardcoded colors/gradients/shadows. */
function checkStyles(tree) {
  const nodes = findAll(tree, (node) => node.props && node.props.style)
  for (const node of nodes) {
    for (const [key, value] of Object.entries(node.props.style)) {
      if (value === null || value === undefined) continue
      const text = String(value)
      assert.ok(!/#[0-9a-fA-F]{3,8}\b/.test(text), `硬编码十六进制颜色 ${key}=${text}`)
      assert.ok(!/\brgba?\(|\bhsla?\(/i.test(text), `硬编码 rgb/hsl 颜色 ${key}=${text}`)
      assert.ok(!/gradient/i.test(text), `不允许渐变 ${key}=${text}`)
      assert.ok(!/shadow/i.test(key) && !/shadow/i.test(text), `不允许阴影 ${key}=${text}`)
      if (text.includes('var(--')) {
        for (const match of text.matchAll(/var\((--[a-z0-9-]+)\)/g)) {
          assert.match(match[1], ALLOWED_VAR, `使用了白名单外的 CSS 变量 ${match[1]}`)
        }
      }
    }
  }
}

async function flush(rounds = 14) {
  for (let i = 0; i < rounds; i += 1) await new Promise((resolve) => setTimeout(resolve, 0))
}

const clone = (value) => JSON.parse(JSON.stringify(value))

const stoppedRuntime = () => ({ state: 'stopped', pid: null, port: null, contextWindow: null, startedAt: null, lastError: null })

function makeSandbox() {
  const intervals = []
  const requests = []
  const violations = []
  const requires = []
  let confirmCalls = []
  let confirmResult = true
  const db = {
    version: 1,
    engine: { path: 'D:/llama-poc/engine/llama-server.exe', exists: true, runningModelId: null },
    idleMinutes: 10,
    autoStartOnRequest: true,
    toolProfiles: {},
    models: [
      {
        id: 'qwen3.5-4b',
        name: 'Qwen3.5 4B 视觉',
        gguf: 'C:/models/qwen3.5-4b.gguf',
        mmproj: null,
        contextWindow: 32768,
        maxTokens: 4096,
        vision: true,
        thinking: 'toggle',
        extraArgs: [],
        runtime: stoppedRuntime(),
      },
    ],
  }
  const controls = {
    db,
    intervals,
    requests,
    violations,
    requires,
    failNext: null,
    rawStateBody: null,
    get confirmCalls() {
      return confirmCalls
    },
    setConfirm(value) {
      confirmResult = value
      confirmCalls = []
    },
  }
  function respond(payload, status = 200) {
    return { ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(payload) }
  }
  const sandbox = {
    console: { log() {}, warn() {}, error() {} },
    setTimeout,
    clearTimeout,
    AbortController,
    document: { hidden: false },
    setInterval(fn, ms) {
      const record = { fn, ms, cleared: false }
      intervals.push(record)
      return record
    },
    clearInterval(record) {
      if (record) record.cleared = true
    },
    confirm(message) {
      confirmCalls.push(message)
      return confirmResult
    },
    async fetch(url, init) {
      if (!init || init.method !== 'POST') violations.push(`非 POST 请求：${init && init.method} ${url}`)
      const headers = (init && init.headers) || {}
      if (String(headers['content-type'] || headers['Content-Type'] || '').toLowerCase().indexOf('application/json') === -1) {
        violations.push(`content-type 非 JSON：${url}`)
      }
      if (!init || !init.signal) violations.push(`请求未携带 AbortController signal：${url}`)
      const prefix = '/api/dsh-local-models/'
      if (typeof url !== 'string' || !url.startsWith(prefix)) {
        violations.push(`请求未走 bridge 前缀：${url}`)
        return respond({ ok: false, error: 'bad url ' + url }, 404)
      }
      const route = url.slice(prefix.length)
      let body
      try {
        body = JSON.parse(init.body)
      } catch {
        violations.push(`请求体不是合法 JSON：${route}`)
        body = undefined
      }
      requests.push({ route, body })
      const fail = controls.failNext
      if (fail && fail.route === route) {
        controls.failNext = null
        if (fail.kind === 'network') throw new TypeError('fetch failed')
        if (fail.kind === 'abort') {
          const error = new Error('This operation was aborted')
          error.name = 'AbortError'
          throw error
        }
        if (fail.kind === 'http') return respond({ ok: false, error: fail.message }, 500)
        return respond({ ok: false, error: fail.message })
      }
      if (route === 'state') {
        if (controls.rawStateBody) return respond(controls.rawStateBody)
        return respond({ ok: true, state: clone(db) })
      }
      if (route === 'save-model') {
        const model = body.model
        const index = db.models.findIndex((m) => m.id === model.id)
        const existing = index >= 0 ? db.models[index] : {}
        const merged = { ...existing, ...model, runtime: existing.runtime || stoppedRuntime() }
        if (index >= 0) db.models[index] = merged
        else db.models.push(merged)
        return respond({ ok: true, state: clone(db) })
      }
      if (route === 'start') {
        const model = db.models.find((m) => m.id === body.id)
        if (!model) return respond({ ok: false, error: '模型未找到：' + body.id })
        model.runtime = { state: 'running', pid: 4321, port: 18080, contextWindow: model.contextWindow, startedAt: '2026-12-20T10:00:00Z', lastError: null }
        db.engine.runningModelId = model.id
        return respond({ ok: true, runtime: clone(model.runtime) })
      }
      if (route === 'stop') {
        const targets = body && body.id ? db.models.filter((m) => m.id === body.id) : db.models
        for (const model of targets) model.runtime = stoppedRuntime()
        db.engine.runningModelId = null
        return respond({ ok: true })
      }
      if (route === 'delete-model') {
        db.models = db.models.filter((m) => m.id !== body.id)
        return respond({ ok: true, state: clone(db) })
      }
      if (route === 'save-settings') {
        if (typeof body.idleMinutes === 'number') db.idleMinutes = body.idleMinutes
        if (typeof body.enginePath === 'string') db.engine.path = body.enginePath
        if (body.toolProfiles && typeof body.toolProfiles === 'object') {
          db.toolProfiles = db.toolProfiles || {}
          for (const [key, value] of Object.entries(body.toolProfiles)) {
            if (value === null) delete db.toolProfiles[key]
            else db.toolProfiles[key] = value
          }
        }
        return respond({ ok: true, state: clone(db) })
      }
      return respond({ ok: false, error: 'unknown route ' + route }, 404)
    },
  }
  vm.createContext(sandbox)
  sandbox.window = sandbox
  return { sandbox, controls }
}

/** Evaluate client.js in a fresh sandbox and mount the registered tab component. */
async function bootClient(options = {}) {
  const { sandbox, controls } = makeSandbox()
  if (options.beforeLoad) options.beforeLoad({ sandbox, controls })
  const loaded = []
  if (!options.noLoader) sandbox.__ModuleLoader__ = { load(mod) { loaded.push(mod) } }
  vm.runInContext(clientSource, sandbox, { filename: 'client.js' })
  if (options.noLoader) return { sandbox, controls, loaded }

  assert.equal(loaded.length, 1, '__ModuleLoader__.load 应被调用一次')
  const mod = loaded[0]
  const mini = createMiniReact()
  const plugin = mod.factory((name) => {
    controls.requires.push(name)
    return mini.React
  })
  let Tab = null
  const slotCalls = { inject: [], register: [] }
  const registerResult = plugin.apply({
    slots: {
      inject(name, fn) {
        slotCalls.inject.push(name)
        return fn()
      },
      register(config, component) {
        slotCalls.register.push({ config, component })
        Tab = component
        return () => {}
      },
    },
  })
  if (options.beforeMount) await options.beforeMount({ sandbox, controls, mod, plugin, mini, slotCalls })
  const view = mini.mount(Tab)
  await flush()
  return {
    sandbox,
    controls,
    mod,
    plugin,
    mini,
    view,
    Tab,
    slotCalls,
    registerResult,
    tree: () => view.tree(),
    text: () => textOf(view.tree()),
  }
}

// ---------------- tests ----------------

test('client.js 以经典脚本加载：缺失 __ModuleLoader__ 不抛错；有 loader 时注册 id=dsh-local-models 模块', async () => {
  const bare = await bootClient({ noLoader: true })
  assert.equal(bare.loaded.length, 0)

  const { mod, controls } = await bootClient()
  assert.equal(mod.id, 'dsh-local-models')
  assert.equal(typeof mod.factory, 'function')
  assert.deepEqual(controls.requires, ['react'], 'factory 只允许 require("react")')
})

test('factory/apply：inject=[slots]，在 plugins.tab 注册「本地模型」标签页（order 30）；坏 ctx 不抛错', async () => {
  const client = await bootClient()
  assert.deepEqual(JSON.parse(JSON.stringify(client.plugin.inject)), ['slots'])
  assert.deepEqual(client.slotCalls.inject, ['plugins.tab'])
  assert.equal(client.slotCalls.register.length, 1)
  assert.deepEqual(JSON.parse(JSON.stringify(client.slotCalls.register[0].config)), {
    name: 'plugins.tab',
    id: 'local-models',
    order: 30,
    label: '本地模型',
  })
  assert.equal(typeof client.slotCalls.register[0].component, 'function')

  assert.doesNotThrow(() => client.plugin.apply({}))
  assert.doesNotThrow(() => client.plugin.apply(null))
  assert.doesNotThrow(() => client.plugin.apply(undefined))
})

test('静态契约：只 require("react")，样式里的 CSS 变量都在宿主白名单内', () => {
  const requires = [...clientSource.matchAll(/require\(\s*(['"])(.*?)\1\s*\)/g)].map((m) => m[2])
  assert.ok(requires.length > 0)
  for (const name of requires) assert.equal(name, 'react', `client.js 不得引入其它包：${name}`)

  const vars = new Set([...clientSource.matchAll(/var\((--[a-z0-9-]+)\)/g)].map((m) => m[1]))
  assert.ok(vars.size > 0, '应使用宿主 CSS 变量')
  for (const name of vars) assert.match(name, ALLOWED_VAR, `CSS 变量 ${name} 不在契约白名单内`)
  // DSH 0.3 真实提供的核心变量；不得再使用旧版不存在的 --card / --foreground 等
  for (const required of [
    '--dsw-alias-label-primary',
    '--dsw-alias-label-secondary',
    '--dsw-alias-card-fill',
    '--dsw-alias-bg-base',
    '--dsw-alias-bg-l2',
    '--dsw-alias-border-l2',
    '--dsw-radius-md',
  ]) {
    assert.ok(vars.has(required), `应使用 ${required}`)
  }
  assert.ok(![...vars].some((name) => !name.startsWith('--dsw-')), '不得使用 DSH 不存在的旧 CSS 变量')
  assert.ok(
    !/h\(\s*['"](select|option)['"]/.test(clientSource),
    '不得使用原生 <select>/<option>（弹层在 Windows 上白底白字）',
  )
})

test('首屏：挂载即 POST /state，渲染标题/引擎/模型卡/状态/输入框/按钮；样式合规', async () => {
  const client = await bootClient()
  const { controls } = client
  assert.deepEqual(controls.violations, [])
  assert.equal(controls.requests[0].route, 'state', '挂载后首个请求应为 /state')
  const text = client.text()
  assert.ok(text.includes('本地模型'))
  assert.ok(text.includes('D:/llama-poc/engine/llama-server.exe'))
  assert.ok(text.includes('正常'))
  assert.ok(!text.includes('未找到'))
  assert.ok(text.includes('Qwen3.5 4B 视觉'))
  assert.ok(text.includes('已停止'))
  assert.ok(text.includes('全局设置'))
  checkStyles(client.tree())

  assert.equal(inputById(client.tree(), 'local-models-ctx-qwen3.5-4b').props.value, '32768')
  assert.equal(inputById(client.tree(), 'local-models-idle-minutes').props.value, '10')

  assert.ok(buttonsByText(client.tree(), '刷新').length >= 1)
  assert.equal(buttonByText(client.tree(), '启动').props.disabled, false)
  assert.equal(buttonByText(client.tree(), '停止').props.disabled, true)
  assert.equal(buttonByText(client.tree(), '删除').props.disabled, false)
  // 模型卡保存在前，全局设置保存在后
  const saves = buttonsByText(client.tree(), '保存')
  assert.ok(saves.length >= 2, `应有模型卡与全局设置两个「保存」按钮，实际 ${saves.length}`)

  assert.equal(controls.intervals.length, 1, '应注册一个轮询定时器')
  assert.equal(controls.intervals[0].ms, 2000, '轮询间隔应为 2 秒')
})

test('轮询：2 秒一次；document.hidden 时跳过；卸载时清理定时器', async () => {
  const client = await bootClient()
  const { controls, sandbox } = client
  const stateCount = () => controls.requests.filter((r) => r.route === 'state').length
  const before = stateCount()
  assert.ok(before >= 1)

  sandbox.document.hidden = true
  controls.intervals[0].fn()
  await flush(4)
  assert.equal(stateCount(), before, '页面不可见时不应轮询')

  sandbox.document.hidden = false
  controls.intervals[0].fn()
  await flush()
  assert.equal(stateCount(), before + 1, '页面可见时应重新拉取 /state')

  client.view.unmount()
  assert.equal(controls.intervals[0].cleared, true, '卸载后应清理定时器')
})

test('启动/停止：POST /start {id} 与 /stop {id}，状态标签与按钮可用性随运行态变化', async () => {
  const client = await bootClient()
  const { controls } = client

  buttonByText(client.tree(), '启动').props.onClick()
  await flush()
  const startReq = controls.requests.filter((r) => r.route === 'start')
  assert.equal(startReq.length, 1)
  assert.deepEqual(startReq[0].body, { id: 'qwen3.5-4b' })
  let text = client.text()
  assert.ok(text.includes('运行中'), text)
  assert.ok(text.includes('端口 18080'))
  assert.ok(text.includes('PID 4321'))
  assert.equal(buttonByText(client.tree(), '启动').props.disabled, true)
  assert.equal(buttonByText(client.tree(), '停止').props.disabled, false)
  checkStyles(client.tree())

  buttonByText(client.tree(), '停止').props.onClick()
  await flush()
  const stopReq = controls.requests.filter((r) => r.route === 'stop')
  assert.equal(stopReq.length, 1)
  assert.deepEqual(stopReq[0].body, { id: 'qwen3.5-4b' })
  text = client.text()
  assert.ok(text.includes('已停止'))
  assert.ok(!text.includes('运行中'))
  assert.equal(buttonByText(client.tree(), '启动').props.disabled, false)
  assert.equal(buttonByText(client.tree(), '停止').props.disabled, true)
  assert.deepEqual(controls.violations, [])
})

test('保存上下文：提交去掉 runtime 的整张 model 对象 + 新 contextWindow；非法值不发请求', async () => {
  const client = await bootClient()
  const { controls } = client
  const ctxInput = () => inputById(client.tree(), 'local-models-ctx-qwen3.5-4b')

  ctxInput().props.onChange({ target: { value: '12.5' } })
  await flush(4)
  buttonsByText(client.tree(), '保存')[0].props.onClick()
  await flush()
  assert.equal(controls.requests.filter((r) => r.route === 'save-model').length, 0, '非法上下文不应发送保存请求')
  assert.match(client.text(), /上下文长度需为正整数|正整数/)

  ctxInput().props.onChange({ target: { value: '65536' } })
  await flush(4)
  buttonsByText(client.tree(), '保存')[0].props.onClick()
  await flush()
  const saveReq = controls.requests.filter((r) => r.route === 'save-model')
  assert.equal(saveReq.length, 1)
  const sent = saveReq[0].body.model
  assert.equal(sent.id, 'qwen3.5-4b')
  assert.equal(sent.name, 'Qwen3.5 4B 视觉')
  assert.equal(sent.gguf, 'C:/models/qwen3.5-4b.gguf')
  assert.equal(sent.contextWindow, 65536)
  assert.equal(sent.maxTokens, 4096)
  assert.equal(sent.vision, true)
  assert.equal(sent.thinking, 'toggle')
  assert.deepEqual(sent.extraArgs, [])
  assert.equal(Object.hasOwn(sent, 'runtime'), false, '提交的 model 不应包含只读 runtime')
  assert.equal(ctxInput().props.value, '65536')
  assert.equal(controls.db.models[0].contextWindow, 65536)
  checkStyles(client.tree())
  assert.deepEqual(controls.violations, [])
})

test('业务错误：响应 ok:false 时展示 error 文案，点「关闭」收起，页面不崩溃', async () => {
  const client = await bootClient()
  const { controls } = client
  const ctxInput = () => inputById(client.tree(), 'local-models-ctx-qwen3.5-4b')

  ctxInput().props.onChange({ target: { value: '131072' } })
  await flush(4)
  controls.failNext = { route: 'save-model', kind: 'business', message: '上下文长度超出上限' }
  buttonsByText(client.tree(), '保存')[0].props.onClick()
  await flush()
  assert.ok(client.text().includes('上下文长度超出上限'), client.text())
  checkStyles(client.tree())

  buttonByText(client.tree(), '关闭').props.onClick()
  await flush(4)
  assert.ok(!client.text().includes('上下文长度超出上限'), '点关闭后错误条应消失')
  assert.ok(client.text().includes('本地模型'), '页面应仍正常渲染')
  assert.deepEqual(controls.violations, [])
})

test('删除：window.confirm 取消不发请求；确认后 POST /delete-model 并进入空态', async () => {
  const client = await bootClient()
  const { controls } = client

  controls.setConfirm(false)
  buttonByText(client.tree(), '删除').props.onClick()
  await flush(4)
  assert.equal(controls.confirmCalls.length, 1, '删除前应调用 window.confirm')
  assert.equal(controls.requests.filter((r) => r.route === 'delete-model').length, 0, '取消后不应发请求')
  assert.ok(client.text().includes('Qwen3.5 4B 视觉'))

  controls.setConfirm(true)
  buttonByText(client.tree(), '删除').props.onClick()
  await flush()
  const delReq = controls.requests.filter((r) => r.route === 'delete-model')
  assert.equal(delReq.length, 1)
  assert.deepEqual(delReq[0].body, { id: 'qwen3.5-4b' })
  const text = client.text()
  assert.ok(text.includes('还没有配置模型'), `空态提示缺失：${text}`)
  assert.ok(!text.includes('C:/models/qwen3.5-4b.gguf'), '删除后模型卡（含 GGUF 路径）应消失；成功提示里允许出现模型名')
  assert.ok(buttonsByText(client.tree(), '刷新').length >= 1, '空态下仍应能刷新')
  assert.ok(buttonsByText(client.tree(), '保存').length >= 1, '空态下仍可保存全局设置')
  checkStyles(client.tree())
  assert.deepEqual(controls.violations, [])
})

test('全局设置：保存 POST /save-settings；非法空闲分钟数不发请求并提示', async () => {
  const client = await bootClient()
  const { controls } = client
  const idleInput = () => inputById(client.tree(), 'local-models-idle-minutes')
  const settingsSave = () => {
    const saves = buttonsByText(client.tree(), '保存')
    return saves[saves.length - 1]
  }

  idleInput().props.onChange({ target: { value: '15' } })
  await flush(4)
  settingsSave().props.onClick()
  await flush()
  const setReq = controls.requests.filter((r) => r.route === 'save-settings')
  assert.equal(setReq.length, 1)
  assert.equal(setReq[0].body.idleMinutes, 15)
  assert.equal(controls.db.idleMinutes, 15)
  assert.equal(idleInput().props.value, '15')

  idleInput().props.onChange({ target: { value: '-1' } })
  await flush(4)
  settingsSave().props.onClick()
  await flush()
  assert.equal(controls.requests.filter((r) => r.route === 'save-settings').length, 1, '非法值不应发请求')
  assert.match(client.text(), /空闲卸载分钟数需为非负整数|非负整数/)
  assert.deepEqual(controls.violations, [])
})

test('错误处理：刷新失败/网络异常/超时给出可见错误提示；首次加载失败不白屏', async () => {
  // 首次加载即失败：页面仍渲染标题与错误提示
  const first = await bootClient({
    beforeMount({ controls }) {
      controls.failNext = { route: 'state', kind: 'network' }
    },
  })
  assert.ok(first.text().includes('本地模型'), '首次加载失败仍应渲染标题')
  assert.match(first.text(), /无法连接本地模型接口|读取状态失败/)
  first.view.unmount()

  const client = await bootClient()
  const { controls } = client

  controls.failNext = { route: 'state', kind: 'http', message: '内核错误' }
  buttonsByText(client.tree(), '刷新')[0].props.onClick()
  await flush()
  assert.ok(client.text().includes('内核错误'), client.text())
  assert.ok(client.text().includes('本地模型'))

  controls.failNext = { route: 'state', kind: 'abort' }
  buttonsByText(client.tree(), '刷新')[0].props.onClick()
  await flush()
  assert.match(client.text(), /请求超时|超时/)

  controls.failNext = { route: 'state', kind: 'network' }
  buttonsByText(client.tree(), '刷新')[0].props.onClick()
  await flush()
  assert.match(client.text(), /无法连接本地模型接口|读取状态失败/)

  // 恢复正常后页面仍可用
  buttonsByText(client.tree(), '刷新')[0].props.onClick()
  await flush()
  assert.ok(client.text().includes('Qwen3.5 4B 视觉'))
  checkStyles(client.tree())
  assert.deepEqual(controls.violations, [])
})

test('容错：state 缺字段/异常模型条目时仍渲染页面并给出可读状态与最近错误', async () => {
  const client = await bootClient({
    beforeMount({ controls }) {
      controls.rawStateBody = {
        ok: true,
        state: {
          models: [null, 42, {}, { id: 'x' }, { id: 'y', runtime: { state: 'error', lastError: '端口被占用' }, contextWindow: 'oops' }],
        },
      }
    },
  })
  const text = client.text()
  assert.ok(text.includes('本地模型'), '异常 state 下页面仍应渲染')
  assert.ok(text.includes('未找到'), '缺少 engine 信息时应显示引擎未找到')
  assert.ok(text.includes('出错'), 'runtime.state=error 应显示「出错」')
  assert.ok(text.includes('最近错误：端口被占用'), text)
  assert.ok(text.includes('未命名模型') || text.includes('缺少 id'), text)
  checkStyles(client.tree())

  // 接口返回缺少 state 字段：显示错误但页面不白屏
  client.controls.rawStateBody = { ok: true }
  buttonsByText(client.tree(), '刷新')[0].props.onClick()
  await flush()
  assert.match(client.text(), /读取状态失败|缺少 state/)
  assert.ok(client.text().includes('本地模型'))
  checkStyles(client.tree())
  assert.deepEqual(client.controls.violations, [])
})

test('工具白名单卡片：保存覆盖、非法工具拦截、恢复默认', async () => {
  const client = await bootClient()
  const { controls } = client
  assert.ok(client.text().includes('工具与说明白名单'))
  const allow = () => nodeById(client.tree(), 'local-models-tool-profile-allow')
  const meta = () => nodeById(client.tree(), 'local-models-tool-profile-meta')
  assert.match(allow().props.value, /read/)
  assert.match(meta().props.value, /context:file-reference/)

  allow().props.onChange({ target: { value: 'read, grep\nweb_fetch' } })
  await flush(4)
  buttonByText(client.tree(), '保存白名单').props.onClick()
  await flush()
  const saved = controls.requests.filter((r) => r.route === 'save-settings')
  assert.equal(saved.length, 1)
  assert.deepEqual(saved[0].body.toolProfiles['deepseek-r1-8b'].allow, ['read', 'grep', 'web_fetch'])
  assert.deepEqual(controls.db.toolProfiles['deepseek-r1-8b'].allow, ['read', 'grep', 'web_fetch'])
  assert.match(client.text(), /当前：已自定义/)

  allow().props.onChange({ target: { value: 'read\nbash' } })
  await flush(4)
  buttonByText(client.tree(), '保存白名单').props.onClick()
  await flush()
  assert.equal(controls.requests.filter((r) => r.route === 'save-settings').length, 1, '非法工具不应发请求')
  assert.match(client.text(), /不支持的工具：bash/)

  buttonByText(client.tree(), '恢复默认').props.onClick()
  await flush()
  assert.equal(controls.db.toolProfiles['deepseek-r1-8b'], undefined)
  assert.match(client.text(), /当前：默认/)
  checkStyles(client.tree())
  assert.deepEqual(controls.violations, [])
})

test('自定义下拉：菜单为宿主 DOM、颜色走 --dsw-alias-*，切换模型联动工具草稿', async () => {
  const client = await bootClient()
  const trigger = () => nodeById(client.tree(), 'local-models-tool-profile-model')
  assert.equal(trigger().type, 'button', '下拉触发器应为 button')
  assert.match(textOf(trigger()), /R1 长文推理/)
  assert.equal(findAll(client.tree(), (n) => n.type === 'select' || n.type === 'option').length, 0)

  trigger().props.onClick()
  await flush(4)
  const options = findAll(client.tree(), (n) => n.props && n.props.role === 'option')
  assert.equal(options.length, 3)
  assert.deepEqual(options.map((o) => textOf(o).trim()), ['4B 视觉 OCR', 'R1 长文推理✓', '9B 中文与代码'])
  const menu = findAll(client.tree(), (n) => n.props && n.props.role === 'listbox')
  assert.equal(menu.length, 1)
  assert.equal(menu[0].props.style.background, 'var(--dsw-alias-bg-l2)')
  assert.equal(menu[0].props.style.color, 'var(--dsw-alias-label-primary)')
  checkStyles(client.tree())

  options[0].props.onClick()
  await flush(4)
  assert.match(textOf(trigger()), /4B 视觉 OCR/)
  assert.match(nodeById(client.tree(), 'local-models-tool-profile-allow').props.value, /read_image/)
  checkStyles(client.tree())
  assert.deepEqual(client.controls.violations, [])
})
