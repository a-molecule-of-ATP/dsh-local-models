// Contract tests for the rebuilt client.js: classic-script loader, plugins.tab slot,
// bridge-only data access, horizontal model strip, checkbox whitelist with tri-state
// groups, custom presets, budget display and CSS-variable-only styles.
// Self-contained: client.js runs inside node:vm with a mock __ModuleLoader__, mock React
// hooks renderer and an in-memory mock fetch bridge. No browser, no network, no host.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'
import { ERROR_CODES, ERROR_TEMPLATES, formatErrorMessage } from '../lib/error-codes.js'

const CLIENT_PATH = fileURLToPath(new URL('../client.js', import.meta.url))
const clientSource = fs.readFileSync(CLIENT_PATH, 'utf8')
// 源码静态断言的边界（2026-12-27 起约定）：
//   1. 护栏类保留在源码上断言：CSS 令牌白名单 / .dsh-lm- 作用域 / 禁用原生 select、option、Fragment /
//      inline style 限制 / 共享错误码引用 / CSS 布局尺寸（这些无法由 mini DOM 渲染断言）。
//   2. 行为类一律用 bootClient() + 渲染树/请求断言，不再用正则锁定内部函数名、语句顺序或临时变量。
//   3. 函数子组件用 mountAdvanced() 挂载到独立 hooks 视图做渲染断言（mini React 不递归父树里的函数组件）；
//      新增断言优先走渲染树/请求，不得用正则锁内部函数名或临时变量。

// ---------------- tiny React (hooks renderer) ----------------
// 每个 mount 持有独立 hooks/tree，所以高级设置这类函数组件可以单独挂载做渲染断言，
// 不干扰主面板视图；hook 调度通过 current 指向正在渲染的那个视图。
function createMiniReact() {
  let current = null

  function depsChanged(prev, next) {
    if (!prev || !next) return true
    if (prev.length !== next.length) return true
    for (let i = 0; i < prev.length; i += 1) if (!Object.is(prev[i], next[i])) return true
    return false
  }

  function renderView(state) {
    if (state.unmounted) return
    const prev = current
    current = state
    try {
      state.hookIndex = 0
      state.pendingEffects = []
      state.tree = state.component(state.componentProps)
      const toRun = state.pendingEffects
      state.pendingEffects = []
      for (const eff of toRun) {
        const prevCell = state.hooks[eff.index]
        if (prevCell && typeof prevCell.cleanup === 'function') {
          try {
            prevCell.cleanup()
          } catch {
            /* ignore */
          }
        }
        const cell = { deps: eff.deps, cleanup: undefined }
        state.hooks[eff.index] = cell
        const res = eff.fn()
        if (typeof res === 'function') cell.cleanup = res
      }
    } finally {
      current = prev
    }
  }

  function makeState(component, componentProps) {
    const state = {
      hooks: [],
      hookIndex: 0,
      component,
      componentProps,
      tree: null,
      pendingEffects: [],
      unmounted: false,
      scheduled: false,
    }
    state.scheduleRender = () => {
      if (state.unmounted || state.scheduled) return
      state.scheduled = true
      queueMicrotask(() => {
        state.scheduled = false
        if (!state.unmounted) renderView(state)
      })
    }
    return state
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
      const state = current
      const i = state.hookIndex++
      if (!(i in state.hooks)) state.hooks[i] = { value: typeof initial === 'function' ? initial() : initial }
      const cell = state.hooks[i]
      return [
        cell.value,
        (next) => {
          const value = typeof next === 'function' ? next(cell.value) : next
          if (Object.is(value, cell.value)) return
          cell.value = value
          state.scheduleRender()
        },
      ]
    },
    useRef(initial) {
      const state = current
      const i = state.hookIndex++
      if (!(i in state.hooks)) state.hooks[i] = { current: initial }
      return state.hooks[i]
    },
    useCallback(fn, deps) {
      const state = current
      const i = state.hookIndex++
      const cell = state.hooks[i]
      if (!cell || depsChanged(cell.deps, deps)) state.hooks[i] = { fn, deps }
      return state.hooks[i].fn
    },
    useEffect(fn, deps) {
      const state = current
      const i = state.hookIndex++
      const cell = state.hooks[i]
      if (!cell || depsChanged(cell.deps, deps)) state.pendingEffects.push({ index: i, fn, deps })
    },
  }

  return {
    React,
    mount(comp, initialProps) {
      const state = makeState(comp, initialProps)
      renderView(state)
      return {
        tree: () => state.tree,
        rerender(nextProps) {
          if (arguments.length > 0) state.componentProps = nextProps
          renderView(state)
        },
        unmount() {
          state.unmounted = true
          for (const cell of state.hooks) {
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
  if (hits.length !== 1) throw new Error(`expected exactly one button "${label}", got ${hits.length}; text=${textOf(tree).slice(0, 400)}`)
  return hits[0]
}

function buttonIn(node, label) {
  const hits = buttonsByText(node, label)
  if (hits.length !== 1) throw new Error(`expected exactly one button "${label}" in subtree, got ${hits.length}`)
  return hits[0]
}

function buttonByAria(tree, label) {
  const hits = buttons(tree).filter((node) => node.props['aria-label'] === label)
  if (hits.length !== 1) throw new Error(`expected exactly one button[aria-label="${label}"], got ${hits.length}`)
  return hits[0]
}

function nodeById(tree, id) {
  const hits = findAll(tree, (node) => node.props && node.props.id === id)
  if (hits.length !== 1) throw new Error(`expected exactly one node#${id}, got ${hits.length}`)
  return hits[0]
}

function inputById(tree, id) {
  const hits = findAll(tree, (node) => node.type === 'input' && node.props.id === id)
  if (hits.length !== 1) throw new Error(`expected exactly one input#${id}, got ${hits.length}`)
  return hits[0]
}

function toolLabel(tree, name) {
  const hits = findAll(tree, (node) => node.props && node.props['data-tool'] === name)
  if (hits.length !== 1) throw new Error(`expected exactly one tool label ${name}, got ${hits.length}`)
  return hits[0]
}

function toolInput(tree, name) {
  return findAll(toolLabel(tree, name), (node) => node.type === 'input')[0]
}

function sectionLabel(tree, name) {
  const hits = findAll(tree, (node) => node.props && node.props['data-section'] === name)
  if (hits.length !== 1) throw new Error(`expected exactly one section label ${name}, got ${hits.length}`)
  return hits[0]
}

function sectionInput(tree, name) {
  return findAll(sectionLabel(tree, name), (node) => node.type === 'input')[0]
}

function groupNode(tree, kind, sourceId) {
  const hits = findAll(tree, (node) => node.props && node.props['data-kind'] === kind && node.props['data-group'] === sourceId)
  if (hits.length !== 1) throw new Error(`expected exactly one group ${kind}/${sourceId}, got ${hits.length}`)
  return hits[0]
}

function groupNodes(tree, kind) {
  return findAll(tree, (node) => node.props && node.props['data-kind'] === kind && node.props['data-group'] !== undefined)
}

function groupCheck(tree, kind, sourceId) {
  const node = groupNode(tree, kind, sourceId)
  const hits = findAll(node, (child) => child.props && child.props['data-group-check'] === sourceId)
  if (hits.length !== 1) throw new Error(`expected group check label for ${sourceId}, got ${hits.length}`)
  return hits[0]
}

function roleText(tree, role) {
  const hits = findAll(tree, (node) => node.props && node.props['data-role'] === role)
  if (hits.length !== 1) throw new Error(`expected one data-role=${role}, got ${hits.length}`)
  return textOf(hits[0])
}

function cardById(tree, id) {
  return nodeById(tree, id)
}

function callChange(input, value) {
  input.props.onChange({ target: { value } })
}

const CONTEXT_TIERS = [4096, 8192, 12288, 16384, 24576, 32768, 40960, 49152, 65536, 81920, 98304, 131072, 163840, 196608, 262144, 393216, 524288, 1048576]
const R1_NATIVE_CONTEXT = 131072
function callContextChange(input, tokens) {
  const tiers = String(input.props['data-tiers'] ?? '').split(',').map(Number).filter(Number.isFinite)
  const list = tiers.length > 0 ? tiers : CONTEXT_TIERS
  const index = list.indexOf(Number(tokens))
  if (index < 0) throw new Error('not a context tier: ' + tokens)
  input.props.onChange({ target: { value: String(index) } })
}
function ctxTokens(tree) {
  const el = findAll(tree, (n) => n.props && n.props['data-role'] === 'ctx-value')[0]
  const match = /（([\d,]+)）/.exec(el ? textOf(el) : '')
  return match ? Number(match[1].replace(/,/g, '')) : null
}

function callCheck(input, checked) {
  input.props.onChange({ target: { checked } })
}

// ---------------- style contract ----------------
// DSH 0.3.0-rc.4 真实定义的主题令牌；旧 --card / --foreground / --dsw-alias-bg-l2 等均不存在。
const ALLOWED_TOKENS = new Set([
  '--dsw-alias-bg-base',
  '--dsw-alias-bg-layer-1',
  '--dsw-alias-bg-layer-2',
  '--dsw-alias-card-fill',
  '--dsw-alias-border-l1',
  '--dsw-alias-border-l2',
  '--dsw-alias-label-primary',
  '--dsw-alias-label-secondary',
  '--dsw-alias-brand-primary',
  '--dsw-alias-label-primary-foreground',
  // B+C 配色：蓝色强调（主按钮 / 勾选 / 进度 / 选中左条）+ 来源点色
  '--dsw-alias-link',
  '--dsw-alias-button-info-fill',
  '--dsw-alias-button-info-hover',
  '--dsw-static-violet-400',
  '--dsw-alias-state-success-primary',
  '--dsw-alias-state-warn-primary',
  '--dsw-alias-state-error-primary',
])

async function openPresetMenu(card) {
  buttonIn(card, '预设 ▾').props.onClick()
  await flush()
}

async function openMoreMenu(detail, name) {
  buttonByAria(detail, '更多操作：' + name).props.onClick()
  await flush()
}

const SAVE_PRESET_LABEL = '＋ 保存当前为预设…'
const RESET_PRESET_LABEL = '恢复默认（删除此模型覆盖）'

function checkInlineStyles(tree) {
  const nodes = findAll(tree, (node) => node.props && node.props.style)
  for (const node of nodes) {
    for (const [key, value] of Object.entries(node.props.style)) {
      if (value === null || value === undefined) continue
      assert.ok(key === 'width' || key === 'left', `内联样式只允许动态百分比几何（width/left），发现 ${key}=${String(value)}`)
      assert.match(String(value), /^\d+(\.\d+)?%$/, `内联几何应为百分比：${String(value)}`)
    }
  }
}

function styleText(tree) {
  const styles = findAll(tree, (node) => node.type === 'style')
  assert.equal(styles.length, 1, '页面应注入一份 <style>')
  return textOf(styles[0])
}

async function flush(rounds = 20) {
  for (let i = 0; i < rounds; i += 1) await new Promise((resolve) => setImmediate(resolve))
}

const clone = (value) => JSON.parse(JSON.stringify(value))

const stoppedRuntime = () => ({ state: 'stopped', pid: null, port: null, contextWindow: null, startedAt: null, lastError: null })

const WHITELIST_MODELS = [
  {
    id: 'qwen3.5-4b',
    label: '4B 视觉 OCR',
    defaultAllow: ['read_image', 'read', 'grep', 'glob'],
    defaultKeepMeta: ['context:file-reference'],
  },
  {
    id: 'deepseek-r1-8b',
    label: 'R1 长文推理',
    defaultAllow: ['read', 'grep', 'glob', 'web_fetch'],
    defaultKeepMeta: ['context:file-reference'],
  },
  {
    id: 'qwen3.5-9b',
    label: '9B 中文与代码',
    defaultAllow: ['read', 'grep', 'glob', 'web_fetch'],
    defaultKeepMeta: ['context:file-reference'],
  },
]

function sampleCatalog() {
  return {
    updatedAt: '2026-12-23T12:00:00.000Z',
    tools: [
      { name: 'read', zh: '读取文件内容', sourceId: 'DSH 核心', sourceLabel: '原生内置（app.asar）', kind: 'native', installed: true, visible: true, locked: false },
      { name: 'read_image', zh: '读取图片（视觉模型）', sourceId: 'DSH 核心', sourceLabel: '原生内置（app.asar）', kind: 'native', installed: true, visible: true, locked: false },
      { name: 'write', zh: '新建或覆盖写入文件', sourceId: 'DSH 核心', sourceLabel: '原生内置（app.asar）', kind: 'native', installed: true, visible: false, locked: false },
      { name: 'cua_run_code', zh: '执行 Computer Use 桌面操作', sourceId: '其他', sourceLabel: '未归类', kind: 'plugin', installed: false, visible: true, locked: true },
      { name: 'dsh_browser_click', zh: '点击页面元素', sourceId: 'dsh-builtin-browser', sourceLabel: '第三方插件 · 浏览器自动化', kind: 'plugin', installed: true, visible: true, locked: false },
      { name: 'dsh_browser_open', zh: '打开或复用页面', sourceId: 'dsh-builtin-browser', sourceLabel: '第三方插件 · 浏览器自动化', kind: 'plugin', installed: true, visible: true, locked: false },
    ],
    sections: [
      { name: 'context:file-reference', zh: '文件引用元信息（@ 路径说明）', sourceId: 'DSH 核心', sourceLabel: '原生内置（app.asar）', kind: 'native', chars: 30, text: '@ paths help text' },
      { name: 'harness:identity', zh: 'Harness 身份声明', sourceId: 'DSH 核心', sourceLabel: '原生内置（app.asar）', kind: 'native', chars: 400 },
      { name: 'tool:dsh-builtin-browser', zh: '内置浏览器工具说明', sourceId: 'dsh-builtin-browser', sourceLabel: '第三方插件 · 浏览器自动化', kind: 'plugin', chars: 200 },
    ],
  }
}

function sampleModel(id, name, extra = {}) {
  return {
    id,
    name,
    gguf: 'C:/models/' + id + '.gguf',
    mmproj: null,
    contextWindow: 32768,
    nativeContextLength: 262144,
    maxTokens: 4096,
    vision: false,
    thinking: 'toggle',
    ngl: 99,
    fit: false,
    flashAttention: 'on',
    kvType: 'q8_0',
    parallel: 1,
    imageMinTokens: null,
    imageMaxTokens: null,
    extraArgs: [],
    runtime: stoppedRuntime(),
    budget: {
      estimatedMiB: 6559,
      weightsMiB: 3724,
      kvMiB: 1012,
      runtimeMiB: 1168,
      computeMiB: 560,
      driverMiB: 224,
      visionMiB: 384,
      safetyMiB: 655,
      wddmMiB: 655,
      freeMiB: 7412,
      basisFreeMiB: 7412,
      liveFreeMiB: 7412,
      totalMiB: 8188,
      fits: true,
      fitContextWindow: 262144,
      suggestedContextWindow: 32768,
      kvBytesPerToken: 32384,
      calibrated: false,
      architectureNote: '8 层占用 KV',
    },
    ...extra,
  }
}

function serializeState(db) {
  return {
    version: 1,
    errorCodes: ERROR_CODES,
    errorTemplates: ERROR_TEMPLATES,
    engine: db.engine,
    importJob: db.importJob ?? null,
    probeJob: db.probeJob ?? null,
    runHistory: db.runHistory ?? [],
    libraryDisk: db.libraryDisk ?? null,
    gpu: db.gpu,
    preset: db.preset || null,
    idleMinutes: db.idleMinutes,
    autoStartOnRequest: db.autoStartOnRequest,
    toolProfiles: db.toolProfiles,
    whitelist: {
      models: db.whitelistModels,
      catalog: db.catalog,
      toolPresets: db.toolPresets,
      sectionPresets: db.sectionPresets,
    },
    models: db.models,
  }
}

function makeSandbox() {
  const intervals = []
  const requests = []
  const violations = []
  const requires = []
  let confirmCalls = []
  let confirmResult = true
  let clockOffset = 0
  const sessionStore = {}
  const db = {
    engine: {
      path: 'D:/llama-poc/engine/llama-server.exe',
      exists: true,
      runningModelId: null,
      runtimeRoot: 'C:/Users/a_mol/.dsh/local-models/runtime',
      managed: [],
      job: null,
      backends: [
        { id: 'cuda13.5', label: 'CUDA 13.5（推荐，NVIDIA 显卡）', dirName: 'b13526-cuda13.5-x64', recommended: true, note: '需 NVIDIA 驱动支持 CUDA 13', downloadBytes: 636 * 1024 * 1024, requiredFreeBytes: 1300 * 1024 * 1024 },
        { id: 'cpu', label: 'CPU 应急（无独立显卡时）', dirName: 'b13526-cpu-x64', recommended: false, note: '无显卡也能跑', downloadBytes: 26 * 1024 * 1024, requiredFreeBytes: 552 * 1024 * 1024 },
      ],
    },
    gpu: { name: 'Fake GPU', totalMiB: 8188, freeMiB: 7412 },
    preset: { id: 'local-models', name: '本地模型', registered: true, error: null },
    idleMinutes: 10,
    autoStartOnRequest: true,
    toolProfiles: {},
    whitelistModels: clone(WHITELIST_MODELS),
    catalog: sampleCatalog(),
    toolPresets: [],
    sectionPresets: [],
    models: [
      sampleModel('qwen3.5-4b', 'Qwen3.5 4B 视觉', { vision: true, mmproj: 'C:/models/mmproj.gguf' }),
      sampleModel('deepseek-r1-8b', 'DeepSeek R1 8B 推理', { thinking: 'always' }),
      sampleModel('qwen3.5-9b', 'Qwen3.5 9B 纯文本'),
    ],
  }
  const controls = {
    db,
    intervals,
    requests,
    violations,
    requires,
    sessionStore,
    failNext: null,
    rawStateBody: null,
    importJobPhase: null,
    autoMmproj: null,
    autoMmprojCandidates: null,
    autoMmprojSkippedSymlinks: null,
    get confirmCalls() {
      return confirmCalls
    },
    setConfirm(value) {
      confirmResult = value
      confirmCalls = []
    },
    setClockOffset(value) {
      clockOffset = value
    },
  }
  function respond(payload, status = 200) {
    return { ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(payload) }
  }
  const sandbox = {
    Date: class extends Date {
      static now() { return super.now() + clockOffset }
    },
    console: { log() {}, warn() {}, error() {} },
    setTimeout,
    clearTimeout,
    AbortController,
    sessionStorage: {
      getItem(key) { return Object.prototype.hasOwnProperty.call(sessionStore, key) ? sessionStore[key] : null },
      setItem(key, value) { sessionStore[key] = String(value) },
      removeItem(key) { delete sessionStore[key] },
    },
    document: {
      hidden: false,
      listeners: {},
      addEventListener(type, fn) {
        if (!this.listeners[type]) this.listeners[type] = []
        this.listeners[type].push(fn)
      },
      removeEventListener(type, fn) {
        const list = this.listeners[type] || []
        const at = list.indexOf(fn)
        if (at >= 0) list.splice(at, 1)
      },
    },
    listeners: {},
    addEventListener(type, fn) {
      if (!this.listeners[type]) this.listeners[type] = []
      this.listeners[type].push(fn)
    },
    removeEventListener(type, fn) {
      const list = this.listeners[type] || []
      const at = list.indexOf(fn)
      if (at >= 0) list.splice(at, 1)
    },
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
        const extra = fail.code ? { code: fail.code, params: fail.params || {} } : {}
        if (fail.kind === 'http') return respond({ ok: false, error: fail.message, ...extra }, 500)
        return respond({ ok: false, error: fail.message, ...extra })
      }
      if (route === 'state') {
        if (controls.rawStateBody) return respond(controls.rawStateBody)
        return respond({ ok: true, state: clone(serializeState(db)) })
      }
      if (route === 'save-model') {
        const model = body.model
        const index = db.models.findIndex((m) => m.id === model.id)
        const existing = index >= 0 ? db.models[index] : {}
        const merged = { ...existing, ...model, runtime: existing.runtime || stoppedRuntime(), budget: existing.budget }
        if (index >= 0) db.models[index] = merged
        else db.models.push(merged)
        return respond({ ok: true, state: clone(serializeState(db)) })
      }
      if (route === 'start') {
        const model = db.models.find((m) => m.id === body.id)
        if (!model) return respond({ ok: false, error: '模型未找到：' + body.id })
        model.runtime = { state: 'running', pid: 4321, port: 18080, contextWindow: model.contextWindow, startedAt: '2026-12-23T10:00:00Z', lastError: null }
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
        return respond({ ok: true, state: clone(serializeState(db)) })
      }
      if (route === 'engine-install') {
        if (body.confirm !== true) return respond({ ok: false, error: '下载引擎前需要用户确认（confirm: true）' })
        db.engine.job = {
          id: 1,
          state: 'downloading',
          version: 'b13526',
          backend: body.backend || 'cuda13.5',
          label: 'CUDA 13.5（推荐，NVIDIA 显卡）',
          asset: 'llama-b13526-bin-win-cuda-13.5-x64.zip',
          received: 50 * 1024 * 1024,
          total: 100 * 1024 * 1024,
          completedBytes: 100 * 1024 * 1024,
          totalBytes: 400 * 1024 * 1024,
          percent: 25,
          resumed: false,
          direct: false,
          via: 'api',
          dir: 'C:/Users/a_mol/.dsh/local-models/runtime/b13526-cuda13.5-x64',
          exePath: '',
          enginePath: '',
          alreadyValid: false,
          error: null,
          startedAt: '2026-12-24T10:00:00.000Z',
          finishedAt: null,
        }
        return respond({ ok: true, state: clone(serializeState(db)) })
      }
      if (route === 'engine-cancel') {
        if (db.engine.job) db.engine.job = { ...db.engine.job, state: 'canceled' }
        return respond({ ok: true, state: clone(serializeState(db)) })
      }
      if (route === 'models-scan-ollama') {
        return respond({
          ok: true,
          ollama: {
            root: 'C:/Users/a_mol/.ollama/models',
            models: [
              { id: 'qwen3.5-4b', name: 'qwen3.5', tag: '4b', ref: 'qwen3.5:4b', sizeBytes: 2600000000, hasProjector: true, manifestPath: 'C:/Users/a_mol/.ollama/models/manifests/registry.ollama.ai/library/qwen3.5/4b', blobs: { model: 'C:/blob', projector: 'C:/blob2' }, modifiedAt: '2026-12-20T00:00:00.000Z' },
              { id: 'deepseek-r1-8b', name: 'deepseek-r1', tag: '8b', ref: 'deepseek-r1:8b', sizeBytes: 4900000000, hasProjector: false, manifestPath: 'C:/manifest', blobs: { model: 'C:/blob3', projector: null }, modifiedAt: '2026-12-20T00:00:00.000Z' },
            ],
            errors: [{ path: 'C:/bad', error: '清单损坏' }],
          },
        })
      }
      if (route === 'models-inspect') {
        const isOllama = body.kind === 'ollama'
        if (!isOllama && (!body.path || !String(body.path).length)) return respond({ ok: false, error: '缺少 GGUF 文件路径' })
        const detectedMmproj = !isOllama && !body.mmprojPath && body.autoDetectMmproj !== false && controls.autoMmproj
          ? controls.autoMmproj : null
        const effectiveMmproj = body.mmprojPath || detectedMmproj
        const suggested = isOllama
          ? { contextWindow: 32768, maxTokens: 4096, vision: true, thinking: 'toggle' }
          : { contextWindow: 16384, maxTokens: 4096, vision: !!effectiveMmproj, thinking: 'toggle' }
        const inspection = {
          path: isOllama ? 'C:/ollama/blob' : body.path,
          kind: isOllama ? 'ollama' : 'gguf',
          bytes: isOllama ? 2600000000 : 123456789,
          autoDetectedMmproj: !!detectedMmproj,
          autoMmprojCandidates: detectedMmproj ? (controls.autoMmprojCandidates || [detectedMmproj]) : [],
          autoMmprojSkippedSymlinks: detectedMmproj ? (controls.autoMmprojSkippedSymlinks || []) : [],
          files: { model: isOllama ? 'C:/ollama/blob' : body.path, modelFiles: [body.path], mmproj: effectiveMmproj || null },
          shard: { sharded: false, count: 1, index: 1 },
          metadata: { architecture: isOllama ? 'qwen35' : 'llama', name: 'demo', contextLength: 131072, blockCount: 32, embeddingLength: 4096, fileBytes: 123456789 },
          capabilities: { chatTemplate: true, thinking: 'toggle', reasoning: true, reasoningContent: false, toolCall: true, vision: isOllama || !!effectiveMmproj, projectorType: isOllama || effectiveMmproj ? 'clip' : null },
          mmproj: null,
          suggested,
        }
        if (isOllama) {
          inspection.id = body.id || 'qwen3.5-4b'
          inspection.name = 'qwen3.5'
          inspection.tag = '4b'
          inspection.ref = 'qwen3.5:4b'
          inspection.entry = { id: inspection.id, name: 'qwen3.5', tag: '4b', ref: 'qwen3.5:4b', sizeBytes: 2600000000, hasProjector: true, manifestPath: 'C:/Users/a_mol/.ollama/models/manifests/registry.ollama.ai/library/qwen3.5/4b', blobs: { model: 'C:/blob', projector: 'C:/blob2' }, modifiedAt: '2026-12-20T00:00:00.000Z' }
        } else {
          inspection.suggestedName = 'demo-7b'
        }
        return respond({ ok: true, inspection })
      }
      if (route === 'models-import') {
        const id = String(body.id || 'imported-model')
        const dir = 'C:/Users/a_mol/.dsh/local-models/models/' + id
        const model = sampleModel(id, body.name || id, {
          gguf: dir + '/model.gguf',
          profileId: body.profileId || 'text-code',
          contextWindow: body.kind === 'ollama' ? 32768 : 16384,
        })
        delete model.runtime
        delete model.budget
        db.models = db.models.filter((m) => m.id !== id).concat([{ ...model, runtime: stoppedRuntime(), budget: null }])
        const result = { id, dir, copied: false, kind: body.kind || 'gguf', name: model.name, model }
        const phase = controls.importJobPhase || 'done'
        if (phase === 'copying') {
          db.importJob = {
            id: 1, seq: 1, state: 'copying', kind: body.kind || 'gguf', modelId: id, name: model.name,
            asset: 'model-00001-of-00004.gguf', received: 40, total: 100,
            completedBytes: 400, totalBytes: 1000, percent: 40, copied: false, dir,
            result: null, error: null,
            startedAt: '2026-12-24T10:00:00.000Z', finishedAt: null,
          }
          return respond({ ok: true, importJob: clone(db.importJob) })
        }
        db.importJob = {
          id: 1,
          seq: 1,
          state: 'done',
          kind: body.kind || 'gguf',
          modelId: id,
          name: model.name,
          asset: '',
          received: 0,
          total: 0,
          completedBytes: 100,
          totalBytes: 100,
          percent: 100,
          copied: false,
          dir,
          result,
          error: null,
          startedAt: '2026-12-24T10:00:00.000Z',
          finishedAt: '2026-12-24T10:00:05.000Z',
        }
        return respond({ ok: true, importJob: clone(db.importJob) })
      }
      if (route === 'models-import-cancel') {
        if (db.importJob) db.importJob = { ...db.importJob, state: 'canceled' }
        return respond({ ok: true, state: clone(serializeState(db)) })
      }
      if (route === 'models-probe') {
        db.probeJob = {
          id: 1, seq: 1, state: 'probing', modelId: String(body.id || ''),
          tiers: [4096, 8192, 16384, 32768, 65536], currentContext: 32768, bestContext: 16384,
          tested: 2, total: 5, steps: 2, error: null,
          startedAt: '2026-12-24T10:00:00.000Z', finishedAt: null,
        }
        return respond({ ok: true, probeJob: clone(db.probeJob) })
      }
      if (route === 'models-probe-cancel') {
        if (db.probeJob) db.probeJob = { ...db.probeJob, state: 'canceled', currentContext: null }
        return respond({ ok: true, state: clone(serializeState(db)) })
      }
      if (route === 'library-adopt-model') {
        const model = db.models.find((m) => m.id === body.id)
        if (!model) return respond({ ok: false, error: '没有这个模型：' + body.id })
        const dir = 'C:/Users/a_mol/.dsh/local-models/models/' + body.id
        model.gguf = dir + '/model.gguf'
        model.inLibrary = true
        if (db.libraryDisk) {
          const external = db.libraryDisk.externalModels || []
          const target = external.find((item) => item.id === body.id)
          db.libraryDisk = {
            ...db.libraryDisk,
            externalModels: external.filter((item) => item.id !== body.id),
            configuredCount: (db.libraryDisk.configuredCount || 0) + 1,
            entries: [
              ...(db.libraryDisk.entries || []),
              {
                id: body.id, dir, totalBytes: 2 * 1024 * 1024, fileCount: 1,
                files: [{ name: 'model.gguf', role: 'model', sizeBytes: 2 * 1024 * 1024 }],
                configured: true, orphan: false, modelIds: [body.id], modelNames: [model.name],
                metaId: body.id, metaName: model.name, brokenMeta: false, hasGguf: true, hasMmproj: false,
                shardCount: 0, modelFileCount: 1, symlinkCount: 0,
              },
            ],
          }
          if (!target) db.libraryDisk.externalModels = external
        }
        return respond({
          ok: true,
          state: clone(serializeState(db)),
          adopted: { id: body.id, dir, gguf: model.gguf, mmproj: null, copied: body.transfer === 'copy', removedSourceFiles: body.removeSource === true ? 1 : 0 },
        })
      }
      if (route === 'library-remove-orphan') {
        if (body.confirm !== true) return respond({ ok: false, error: '删除孤儿目录需要用户确认（confirm: true）' })
        if (!db.libraryDisk) return respond({ ok: false, error: '模型库不存在' })
        const entries = db.libraryDisk.entries || []
        const target = entries.find((item) => item.id === body.id)
        if (!target) return respond({ ok: false, error: '模型库中没有目录：' + body.id })
        if (target.configured) return respond({ ok: false, error: '目录仍被模型配置引用，拒绝删除：' + body.id })
        db.libraryDisk = {
          ...db.libraryDisk,
          entries: entries.filter((item) => item.id !== body.id),
          orphanCount: Math.max(0, (db.libraryDisk.orphanCount || 0) - 1),
          orphanBytes: Math.max(0, (db.libraryDisk.orphanBytes || 0) - (target.totalBytes || 0)),
          totalBytes: Math.max(0, (db.libraryDisk.totalBytes || 0) - (target.totalBytes || 0)),
        }
        return respond({ ok: true, state: clone(serializeState(db)), removed: true })
      }
      if (route === 'save-settings') {
        if (typeof body.idleMinutes === 'number') db.idleMinutes = body.idleMinutes
        if (typeof body.enginePath === 'string') db.engine.path = body.enginePath
        if (typeof body.autoStartOnRequest === 'boolean') db.autoStartOnRequest = body.autoStartOnRequest
        if (body.toolProfiles && typeof body.toolProfiles === 'object') {
          for (const [key, value] of Object.entries(body.toolProfiles)) {
            if (value === null) delete db.toolProfiles[key]
            else db.toolProfiles[key] = value
          }
        }
        if (Array.isArray(body.toolPresets)) db.toolPresets = body.toolPresets
        if (Array.isArray(body.sectionPresets)) db.sectionPresets = body.sectionPresets
        return respond({ ok: true, state: clone(serializeState(db)) })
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
  assert.deepEqual(controls.requires, ['react', '@deepseek-ai/dsh-client-ui-primitives/client'], 'factory 只允许 require("react") 与宿主自带的品牌组件包')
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
  assert.equal(client.registerResult, undefined)
  assert.equal(typeof client.plugin.apply({}), 'undefined')
  assert.equal(typeof client.plugin.apply(null), 'undefined')
  assert.equal(typeof client.plugin.apply(undefined), 'undefined')
})

test('静态契约：样式表只用已核实令牌、选择器以 .dsh-lm- 限定；无未定义变量与原生下拉', async () => {
  const client = await bootClient()
  const css = styleText(client.tree())
  assert.ok(css.length > 1000, '应注入完整样式表')
  const tokens = [...css.matchAll(/var\((--[a-z0-9-]+)\)/g)].map((m) => m[1])
  assert.ok(tokens.length > 50)
  for (const token of new Set(tokens)) {
    assert.ok(ALLOWED_TOKENS.has(token), `CSS 使用了白名单外的变量 ${token}`)
  }
  assert.equal(clientSource.includes('--dsw-alias-bg-l2'), false, '不得残留未定义的 --dsw-alias-bg-l2')
  assert.equal(/var\(--(card|muted|border|foreground|muted-foreground|status-)/.test(css), false, '不得使用旧主题变量')
  assert.equal(/--dsw-alias-bg-layer-2/.test(css), true)
  // 单色主题回归：brand-primary 在深色下为近白，主按钮与勾号不得配固定白字/白勾
  assert.equal(css.includes('background: var(--dsw-alias-brand-primary);') && css.includes('color: #fff'), false, '主按钮不得用 brand-primary 背景配固定白字')
  assert.equal(/border: solid #fff|background: #fff/.test(css), false, '勾号颜色必须用 label-primary-foreground')
  assert.equal(/label-primary-foreground/.test(css), true)
  // B+C：主按钮走官方 info 蓝，选中态走 link 蓝
  assert.equal(/background: var\(--dsw-alias-button-info-fill\)/.test(css), true)
  assert.equal(/\.dsh-lm-tool\.is-on \{[^}]*inset 2px 0 0 var\(--dsw-alias-link\)/.test(css), true, '选中项左条应为蓝色')
  assert.equal(/\.dsh-lm-dot\.third \{[^}]*violet/.test(css), true, '第三方分组圆点应为紫色')
  assert.match(css, /\.dsh-lm-panel-nav \{[^}]*border-bottom:/, '一级页签应为下划线样式')
  assert.match(css, /\.dsh-lm-panel-nav \.dsh-lm-tab \{[^}]*flex: 0 0 auto/, '一级页签不得被宿主 tab 样式均分拉伸')
  assert.match(css, /\.dsh-lm-panel-nav \.dsh-lm-tab\.is-on::after/, '选中页签应有下划线指示条')

  // 选择器全部以 .dsh-lm- 限定（@media / @container 内部规则同样如此）
  const withoutMedia = css.replace(/@(?:media|container)[^{]*\{/g, '')
  for (const block of withoutMedia.split('}')) {
    const text = block.trim()
    if (!text) continue
    const brace = text.indexOf('{')
    if (brace < 0) continue
    const selectorPart = text.slice(0, brace).trim()
    for (const selector of selectorPart.split(',')) {
      assert.ok(selector.trim().startsWith('.dsh-lm-'), `选择器未限定前缀：${selector.trim()}`)
    }
  }

  // 禁止原生 select / option 元素（Windows 弹层白底白字）
  assert.equal(clientSource.includes("h('select'"), false)
  assert.equal(clientSource.includes("h('option'"), false)
  assert.equal(clientSource.includes('React.Fragment'), false)

  // 内联样式只允许动态宽度
  checkInlineStyles(client.tree())
})

test('首屏：POST /state，渲染页头 / 引擎 / 横向模型条 / 详情 / 白名单两卡 / 操作条', async () => {
  const client = await bootClient()
  const tree = client.tree()
  const text = client.text()

  assert.deepEqual(client.controls.requests[0], { route: 'state', body: {} })
  assert.match(text, /本地模型/)
  assert.match(text, /llama\.cpp 引擎与本地 GGUF 模型/)
  assert.equal(inputById(tree, 'local-models-engine-path').props.value, 'D:/llama-poc/engine/llama-server.exe')
  assert.match(text, /设备：Fake GPU · 总计 8188 MiB · 空闲 7412 MiB/)
  // 只有页头一个「刷新」；不再有独立的全局设置卡与「保存引擎设置」按钮
  assert.equal(buttonsByText(tree, '刷新').length, 1)
  assert.equal(buttonsByText(tree, '刷新清单').length, 0)
  assert.equal(buttonsByText(tree, '保存引擎设置').length, 0)
  assert.equal(findAll(tree, (node) => node.props && node.props.id === 'local-models-auto-start').length, 1)
  assert.equal(findAll(tree, (node) => node.props && node.props.id === 'local-models-idle-minutes').length, 1)
  assert.equal(text.includes('全局设置'), false)
  assert.equal(text.includes('按需自动启动：'), false)

  // 横向模型条三张
  const tiles = findAll(tree, (node) => node.type === 'button' && node.props['data-model-id'])
  assert.deepEqual(tiles.map((tile) => tile.props['data-model-id']), ['qwen3.5-4b', 'deepseek-r1-8b', 'qwen3.5-9b'])
  assert.equal(tiles[0].props.className.includes('is-active'), true)
  assert.equal(tiles[0].props['aria-pressed'], true)
  assert.equal(tiles[1].props.className.includes('is-active'), false)
  assert.match(textOf(tiles[0]), /Qwen3\.5 4B 视觉/)
  assert.match(textOf(tiles[0]), /32K · 预计 6559 MiB/)

  // 详情卡展示选中模型与预算
  const detail = cardById(tree, 'local-models-detail')
  const detailText = textOf(detail)
  assert.match(detailText, /Qwen3\.5 4B 视觉/)
  assert.match(detailText, /qwen3\.5-4b/)
  assert.match(detailText, /GGUF：C:\/models\/qwen3\.5-4b\.gguf/)
  assert.match(detailText, /显存预算/)
  assert.match(detailText, /可容纳/)
  assert.match(detailText, /预计 6559 MiB \/ 空闲 7412 MiB \/ 总计 8188 MiB/)
  assert.match(detailText, /权重 3724 MiB · KV 1012 MiB · 计算与运行 1168 MiB（驱动 224 \+ 计算 560 \+ 视觉 384） · 安全余量 655 MiB · 8 层占用 KV/)
  assert.match(detailText, /上下文长度/)
  assert.ok(inputById(tree, 'local-models-ctx-qwen3.5-4b'))
  assert.match(detailText, /启动/)
  assert.match(detailText, /停止/)
  assert.equal(buttonsByText(detail, '保存').length, 0, '上下文未改动时不显示「保存」')
  // 删除收进标题行右侧「⋯」菜单
  await openMoreMenu(cardById(client.tree(), 'local-models-detail'), 'Qwen3.5 4B 视觉')
  assert.match(textOf(cardById(client.tree(), 'local-models-detail')), /删除模型/)
  buttonByAria(cardById(client.tree(), 'local-models-detail'), '更多操作：Qwen3.5 4B 视觉').props.onClick()
  await flush()
  assert.equal(findAll(cardById(client.tree(), 'local-models-detail'), (n) => n.props && n.props.role === 'menuitem').length, 0, '再次点击收起菜单')

  // 预算的 i 提示说明了空闲显存口径
  const hints = findAll(detail, (node) => node.props && node.props['aria-label'] === '显存预算按空闲显存基线估算')
  assert.equal(hints.length, 1)
  assert.match(hints[0].props.title, /按当前实时空闲显存估算/)
  assert.match(hints[0].props.title, /不再加回/)

  // 白名单两卡
  const toolCard = cardById(tree, 'local-models-tools-card')
  const sectionCard = cardById(tree, 'local-models-sections-card')
  assert.match(textOf(toolCard), /允许的工具/)
  assert.match(roleText(tree, 'tool-summary'), /已选 4 项/)
  assert.equal(roleText(tree, 'tool-model-chip'), '4B 视觉 OCR')
  assert.match(textOf(sectionCard), /保留的说明段/)
  assert.match(roleText(tree, 'section-summary'), /已选 1 项/)

  // 工具分组：原生 / 未归类(locked) / 第三方 / 默认勾选但不在清单中的项
  const toolGroups = groupNodes(tree, 'tool')
  assert.deepEqual(toolGroups.map((group) => group.props['data-group']), ['DSH 核心', '其他', 'dsh-builtin-browser', '已失效（当前环境没有）'])
  assert.match(textOf(groupNode(tree, 'tool', 'DSH 核心')), /DSH 核心/)
  assert.equal(textOf(groupNode(tree, 'tool', 'DSH 核心')).includes('2 / 3'), true, '组头计数应为「已选 / 总数」')
  assert.equal(textOf(groupNode(tree, 'tool', 'DSH 核心')).includes('原生内置（app.asar）'), false, '组头不再重复显示来源胶囊')
  assert.equal(findAll(groupNode(tree, 'tool', 'DSH 核心'), (n) => n.props && n.props.className === 'dsh-lm-dot native').length, 1, '原生组应有蓝色圆点')
  assert.equal(findAll(groupNode(tree, 'tool', 'dsh-builtin-browser'), (n) => n.props && n.props.pkgName === 'dsh-builtin-browser').length, 1, '第三方组应挂载自己的运行时图标组件（无图标时回退紫色圆点）')
  assert.equal(groupNode(tree, 'tool', 'DSH 核心').props.className.includes('is-collapsed'), false, '首组默认展开')
  assert.equal(groupNode(tree, 'tool', 'dsh-builtin-browser').props.className.includes('is-collapsed'), true, '其余组默认收起')

  // 状态小标签：只保留 locked 标签，未选中的已安装工具不再显示「不可用」
  assert.match(textOf(toolLabel(tree, 'write')), /^write新建或覆盖写入文件$/)
  assert.equal(textOf(tree).includes('不可用'), false, '不应出现「当前不可用」标签')
  assert.match(toolLabel(tree, 'write').props.title, /新建或覆盖写入文件/)
  assert.match(textOf(toolLabel(tree, 'cua_run_code')), /执行 Computer Use 桌面操作/, '锁定工具同样保留中文简述')
  assert.match(textOf(toolLabel(tree, 'cua_run_code')), /宿主自注册 · 不可移除/)
  assert.equal(findAll(toolLabel(tree, 'cua_run_code'), (n) => n.type === 'svg').length, 1, '锁定标签应带小锁图标')
  const lockedInput = toolInput(tree, 'cua_run_code')
  assert.equal(lockedInput.props.disabled, true)
  assert.equal(lockedInput.props.checked, true)
  assert.match(textOf(toolLabel(tree, 'dsh_browser_click')), /点击页面元素/)
  assert.match(textOf(toolLabel(tree, 'read')), /读取文件内容/)

  // 组头三态：原生 2/3 部分选中 → some；浏览器 0/2 → none
  assert.equal(groupCheck(tree, 'tool', 'DSH 核心').props['data-state'], 'some')
  assert.equal(groupCheck(tree, 'tool', 'dsh-builtin-browser').props['data-state'], 'none')

  // 说明段：只列可控段，每行带字数
  const sectionGroups = groupNodes(tree, 'section')
  assert.deepEqual(sectionGroups.map((group) => group.props['data-group']), ['DSH 核心', 'dsh-builtin-browser'])
  assert.match(textOf(sectionLabel(tree, 'context:file-reference')), /文件引用元信息（@ 路径说明）30 字/)
  assert.equal(sectionLabel(tree, 'harness:identity').props.title.includes('Harness 身份声明'), true)

  // 操作条
  assert.match(roleText(tree, 'whitelist-status'), /^采集于 \d\d:\d\d · 工具 6 项 · 说明段 3 项$/)
  assert.equal(buttonByText(tree, '保存白名单').props.disabled, true, '未改动时保存禁用')
  assert.equal(buttonsByText(tree, '恢复默认').length, 0, '恢复默认收进预设菜单，不在操作条')
  assert.equal(findAll(tree, (node) => node.props && node.props['data-role'] === 'whitelist-empty-warning').length, 0)
  assert.match(textOf(toolCard), /共 6 项 · 3 个来源/)
  assert.equal(buttonIn(toolCard, '全部折叠').props.disabled, false)
  checkInlineStyles(tree)
  assert.deepEqual(client.controls.violations, [])
})

test('面板分页：全局页签与模型内工具页签只切换显隐，卡片保持挂载', async () => {
  const client = await bootClient()
  const pane = (name) => findAll(client.tree(), (node) => node.props && node.props['data-panel-pane'] === name)[0]
  const modelPane = (name) => findAll(client.tree(), (node) => node.props && node.props['data-model-pane'] === name)[0]

  assert.deepEqual(
    findAll(client.tree(), (node) => node.props && typeof node.props['data-panel-view'] === 'string')
      .map((node) => node.props['data-panel-view']),
    ['engine', 'models', 'library', 'history'],
    '引擎页签应排在模型之前',
  )
  assert.equal(pane('models').props.hidden, false)
  assert.equal(pane('engine').props.hidden, true)
  assert.equal(pane('library').props.hidden, true)
  assert.equal(pane('history').props.hidden, true)
  assert.equal(modelPane('run').props.hidden, false)
  assert.equal(modelPane('access').props.hidden, true)
  assert.ok(cardById(client.tree(), 'local-models-tools-card'), '隐藏的工具卡仍在渲染树中，保留草稿与测试可查询性')

  buttonByText(client.tree(), '引擎').props.onClick()
  await flush()
  assert.equal(pane('models').props.hidden, true)
  assert.equal(pane('engine').props.hidden, false)
  assert.ok(inputById(client.tree(), 'local-models-engine-path'))

  buttonByText(client.tree(), '模型').props.onClick()
  await flush()
  buttonByText(client.tree(), '工具权限').props.onClick()
  await flush()
  assert.equal(modelPane('run').props.hidden, true)
  assert.equal(modelPane('access').props.hidden, false)
  assert.ok(cardById(client.tree(), 'local-models-detail'), '运行页仅隐藏，不卸载详情与未保存草稿')
  assert.ok(cardById(client.tree(), 'local-models-tools-card'))
})

test('轮询：2 秒一次；document.hidden 时跳过；卸载时清理定时器', async () => {
  const client = await bootClient()
  assert.equal(client.controls.intervals.length, 1)
  assert.equal(client.controls.intervals[0].ms, 2000)
  const poll = client.controls.intervals[0].fn
  const before = client.controls.requests.filter((req) => req.route === 'state').length
  poll()
  await flush()
  assert.equal(client.controls.requests.filter((req) => req.route === 'state').length, before + 1)
  client.sandbox.document.hidden = true
  poll()
  await flush()
  assert.equal(client.controls.requests.filter((req) => req.route === 'state').length, before + 1, '页面隐藏时不轮询')
  client.sandbox.document.hidden = false
  client.view.unmount()
  assert.equal(client.controls.intervals[0].cleared, true)
  assert.deepEqual(client.controls.violations, [])
})

test('横向模型条：点击切换详情与白名单目标，各模型草稿互不影响', async () => {
  const client = await bootClient()
  const tile = (id) => findAll(client.tree(), (node) => node.type === 'button' && node.props['data-model-id'] === id)[0]

  // 切到 R1
  tile('deepseek-r1-8b').props.onClick()
  await flush()
  assert.equal(tile('deepseek-r1-8b').props.className.includes('is-active'), true)
  assert.equal(tile('qwen3.5-4b').props.className.includes('is-active'), false)
  const detail = textOf(cardById(client.tree(), 'local-models-detail'))
  assert.match(detail, /DeepSeek R1 8B 推理/)
  assert.match(detail, /deepseek-r1-8b/)
  assert.ok(inputById(client.tree(), 'local-models-ctx-deepseek-r1-8b'))
  assert.equal(roleText(client.tree(), 'tool-model-chip'), 'R1 长文推理')
  assert.match(roleText(client.tree(), 'tool-summary'), /已选 4 项/)

  // 在 R1 上勾选浏览器工具（未保存）
  callCheck(toolInput(client.tree(), 'dsh_browser_click'), true)
  await flush()
  assert.match(roleText(client.tree(), 'tool-summary'), /已选 5 项/)
  assert.match(roleText(client.tree(), 'whitelist-status'), /有未保存改动/)

  // 有未保存白名单改动时切模型：先弹拦截，取消留在原模型
  tile('qwen3.5-9b').props.onClick()
  await flush()
  let dialog = findAll(client.tree(), (node) => node.props && node.props['data-role'] === 'unsaved-dialog')[0]
  assert.ok(dialog)
  assert.match(textOf(dialog), /白名单/)
  buttonIn(dialog, '取消').props.onClick()
  await flush()
  assert.equal(tile('deepseek-r1-8b').props.className.includes('is-active'), true)
  assert.match(roleText(client.tree(), 'whitelist-status'), /有未保存改动/)

  // 再切 9B 并选「保存并继续」：保存 R1 白名单后切到 9B 默认 4 项
  tile('qwen3.5-9b').props.onClick()
  await flush()
  dialog = findAll(client.tree(), (node) => node.props && node.props['data-role'] === 'unsaved-dialog')[0]
  buttonIn(dialog, '保存并继续').props.onClick()
  await flush()
  assert.ok(inputById(client.tree(), 'local-models-ctx-qwen3.5-9b'))
  assert.match(roleText(client.tree(), 'tool-summary'), /已选 4 项/)
  assert.equal(toolInput(client.tree(), 'dsh_browser_click').props.checked, false)
  assert.equal(client.controls.db.toolProfiles['deepseek-r1-8b'].allow.includes('dsh_browser_click'), true)

  // 切回 R1：已保存的浏览器工具仍在
  tile('deepseek-r1-8b').props.onClick()
  await flush()
  assert.equal(toolInput(client.tree(), 'dsh_browser_click').props.checked, true)
  assert.match(roleText(client.tree(), 'tool-summary'), /已选 5 项/)
})

test('启动 / 停止：POST /start 与 /stop，状态标签与按钮可用性随运行态变化', async () => {
  const client = await bootClient()
  const detail = () => cardById(client.tree(), 'local-models-detail')
  const startBtn = () => buttonIn(detail(), '启动')
  const stopBtn = () => buttonIn(detail(), '停止')
  assert.equal(startBtn().props.disabled, false)
  assert.equal(stopBtn().props.disabled, true)

  startBtn().props.onClick()
  await flush()
  const startReq = client.controls.requests.filter((req) => req.route === 'start')
  assert.equal(startReq.length, 1)
  assert.deepEqual(startReq[0].body, { id: 'qwen3.5-4b' })
  assert.match(textOf(detail()), /运行中/)
  assert.match(textOf(detail()), /端口 18080/)
  assert.match(textOf(detail()), /PID 4321/)
  assert.equal(buttonIn(detail(), '启动').props.disabled, true)
  assert.equal(buttonIn(detail(), '停止').props.disabled, false)
  assert.match(client.text(), /已启动：Qwen3\.5 4B 视觉/)

  buttonIn(detail(), '停止').props.onClick()
  await flush()
  const stopReq = client.controls.requests.filter((req) => req.route === 'stop')
  assert.equal(stopReq.length, 1)
  assert.deepEqual(stopReq[0].body, { id: 'qwen3.5-4b' })
  assert.match(textOf(detail()), /已停止/)
  assert.equal(buttonIn(detail(), '启动').props.disabled, false)
})

test('保存上下文：提交去掉 runtime 的 model + 新 contextWindow；非法值给出错误提示且不发请求', async () => {
  const client = await bootClient()
  const detail = () => cardById(client.tree(), 'local-models-detail')
  const input = () => inputById(client.tree(), 'local-models-ctx-qwen3.5-4b')
  assert.equal(buttonsByText(detail(), '保存').length, 0, '未改动不渲染保存按钮')

  callContextChange(input(), 16384)
  await flush()
  assert.equal(buttonIn(detail(), '保存').props.disabled, false)
  buttonIn(detail(), '保存').props.onClick()
  await flush()
  const saves = client.controls.requests.filter((req) => req.route === 'save-model')
  assert.equal(saves.length, 1)
  assert.equal(saves[0].body.model.id, 'qwen3.5-4b')
  assert.equal(saves[0].body.model.contextWindow, 16384)
  assert.equal(saves[0].body.model.runtime, undefined)
  assert.equal(saves[0].body.model.name, 'Qwen3.5 4B 视觉')
  assert.equal(client.controls.db.models[0].contextWindow, 16384)
  assert.match(client.text(), /已保存上下文/)
  assert.equal(buttonsByText(detail(), '保存').length, 0, '保存后回落为未改动状态')

  // 越界/非法滑块索引不会写入草稿，也不会产生可保存改动
  input().props.onChange({ target: { value: 'abc' } })
  await flush()
  assert.equal(buttonsByText(detail(), '保存').length, 0, '非法档位索引不产生未保存改动')
  assert.equal(client.controls.db.models[0].contextWindow, 16384)
})

test('删除：确认弹窗取消不发请求；确认后 POST /delete-model，不再用原生 window.confirm', async () => {
  const client = await bootClient()
  const detail = () => cardById(client.tree(), 'local-models-detail')
  const dialog = () => findAll(client.tree(), (n) => n.props && n.props['data-role'] === 'delete-dialog')[0]
  const openDelete = async (name) => {
    await openMoreMenu(detail(), name)
    buttonIn(detail(), '删除模型').props.onClick()
    await flush()
  }

  // 外部路径模型：无“同时删除库内文件”选项，只删配置
  await openDelete('Qwen3.5 4B 视觉')
  assert.ok(dialog(), '应弹出删除确认弹窗')
  assert.equal(client.controls.confirmCalls.length, 0, '不再使用原生 window.confirm')
  assert.equal(findAll(dialog(), (n) => n.props && n.props.id === 'delete-model-files').length, 0)
  assert.match(textOf(dialog()), /不在插件模型库内/)

  buttonIn(dialog(), '取消').props.onClick()
  await flush()
  assert.equal(dialog(), undefined, '取消后弹窗关闭')
  assert.equal(client.controls.requests.filter((req) => req.route === 'delete-model').length, 0)
  assert.equal(client.controls.db.models.length, 3)

  await openDelete('Qwen3.5 4B 视觉')
  buttonIn(dialog(), '删除').props.onClick()
  await flush()
  const deletes = client.controls.requests.filter((req) => req.route === 'delete-model')
  assert.equal(deletes.length, 1)
  assert.deepEqual(deletes[0].body, { id: 'qwen3.5-4b' })
  assert.equal(client.controls.db.models.length, 2)
  assert.equal(findAll(client.tree(), (node) => node.type === 'button' && node.props['data-model-id']).length, 2)
  assert.match(client.text(), /已删除：Qwen3\.5 4B 视觉/)
  assert.match(textOf(cardById(client.tree(), 'local-models-detail')), /DeepSeek R1 8B 推理/)
})

test('删除库内模型：出现“同时删除库内文件”，勾选后发送 removeFiles:true', async () => {
  let client
  client = await bootClient({
    beforeLoad({ controls }) {
      controls.db.models.push(sampleModel('lib-7b', '库内 7B', { gguf: 'C:/Users/a_mol/.dsh/local-models/models/lib-7b/model.gguf' }))
    },
  })
  const tree = () => client.tree()
  const detail = () => cardById(tree(), 'local-models-detail')
  const dialog = () => findAll(tree(), (n) => n.props && n.props['data-role'] === 'delete-dialog')[0]
  const tile = findAll(tree(), (node) => node.type === 'button' && node.props['data-model-id'] === 'lib-7b')[0]
  tile.props.onClick()
  await flush()

  await openMoreMenu(detail(), '库内 7B')
  buttonIn(detail(), '删除模型').props.onClick()
  await flush()
  const filesCheck = findAll(dialog(), (n) => n.props && n.props.id === 'delete-model-files')[0]
  assert.ok(filesCheck, '库内模型应显示“同时删除库内文件”复选框')
  assert.equal(filesCheck.props.checked, false, '默认不删除文件')
  callCheck(filesCheck, true)
  await flush()
  buttonIn(dialog(), '删除').props.onClick()
  await flush()
  const del = client.controls.requests.filter((req) => req.route === 'delete-model').at(-1)
  assert.deepEqual(del.body, { id: 'lib-7b', removeFiles: true })
})

test('全局设置：空闲卸载保存与非法输入拦截', async () => {
  const client = await bootClient()
  const input = () => inputById(client.tree(), 'local-models-idle-minutes')
  const saveSettings = () => findAll(client.tree(), (node) => node.type === 'button' && node.props.title === '保存引擎路径、自动启动与空闲卸载设置')[0]
  assert.equal(findAll(client.tree(), (node) => node.type === 'button' && node.props.title === '保存引擎路径、自动启动与空闲卸载设置').length, 1, '引擎与运行设置只有一个保存按钮')

  callChange(input(), '30')
  callCheck(inputById(client.tree(), 'local-models-auto-start'), false)
  callCheck(inputById(client.tree(), 'local-models-prewarm'), false)
  callChange(inputById(client.tree(), 'local-models-engine-path'), 'D:/other/llama-server.exe')
  await flush()
  saveSettings().props.onClick()
  await flush()
  const reqs = client.controls.requests.filter((req) => req.route === 'save-settings')
  assert.equal(reqs.length, 1)
  assert.deepEqual(reqs[0].body, {
    enginePath: 'D:/other/llama-server.exe',
    autoStartOnRequest: false,
    prewarmEngine: false,
    idleMinutes: 30,
  })
  assert.equal(client.controls.db.idleMinutes, 30)
  assert.equal(client.controls.db.engine.path, 'D:/other/llama-server.exe')
  assert.equal(client.controls.db.autoStartOnRequest, false)
  assert.equal(client.text().includes('当前生效'), false, '不再重复显示当前生效');
  assert.equal(inputById(client.tree(), 'local-models-idle-minutes').props.disabled, false, '空闲卸载独立于自动启动，手动启动的模型同样适用')
  assert.equal(inputById(client.tree(), 'local-models-engine-path').props.value, 'D:/other/llama-server.exe')

  callChange(input(), '-1')
  await flush()
  saveSettings().props.onClick()
  await flush()
  assert.equal(client.controls.requests.filter((req) => req.route === 'save-settings').length, 1, '非法值不发请求')
  assert.match(client.text(), /空闲卸载分钟数需为非负整数/)})

test('白名单分组交互：组级三态复选框、搜索强制展开、只看已勾选、展开 / 收起全部', async () => {
  const client = await bootClient()
  const tree = () => client.tree()

  // 组头三态：浏览器组未选 → 点整组选中，两个工具都选中
  assert.equal(groupCheck(tree(), 'tool', 'dsh-builtin-browser').props['data-state'], 'none')
  callCheck(findAll(groupCheck(tree(), 'tool', 'dsh-builtin-browser'), (node) => node.type === 'input')[0], true)
  await flush()
  assert.equal(toolInput(tree(), 'dsh_browser_click').props.checked, true)
  assert.equal(toolInput(tree(), 'dsh_browser_open').props.checked, true)
  assert.match(roleText(tree(), 'tool-summary'), /已选 6 项/)
  assert.equal(groupCheck(tree(), 'tool', 'dsh-builtin-browser').props['data-state'], 'all')
  assert.equal(textOf(groupNode(tree(), 'tool', 'dsh-builtin-browser')).includes('2 / 2'), true)

  // 再次点整组 → 清空该组
  callCheck(findAll(groupCheck(tree(), 'tool', 'dsh-builtin-browser'), (node) => node.type === 'input')[0], false)
  await flush()
  assert.equal(toolInput(tree(), 'dsh_browser_click').props.checked, false)
  assert.match(roleText(tree(), 'tool-summary'), /已选 4 项/)

  // locked 工具不受整组操作影响，也不能勾选
  assert.equal(toolInput(tree(), 'cua_run_code').props.disabled, true)

  // 搜索：命中浏览器组并强制展开，其它组隐藏
  callChange(inputById(tree(), 'local-models-tool-search'), '浏览器')
  await flush()
  assert.equal(groupNodes(tree(), 'tool').length, 1)
  assert.equal(groupNode(tree(), 'tool', 'dsh-builtin-browser').props.className.includes('is-collapsed'), false)
  assert.equal(toolLabel(tree(), 'dsh_browser_click').props.title, 'dsh_browser_click — 点击页面元素')
  assert.equal(findAll(tree(), (node) => node.props && node.props['data-tool'] === 'read').length, 0)

  // 清空搜索恢复折叠状态
  callChange(inputById(tree(), 'local-models-tool-search'), '')
  await flush()
  assert.equal(groupNodes(tree(), 'tool').length, 4)
  assert.equal(groupNode(tree(), 'tool', 'dsh-builtin-browser').props.className.includes('is-collapsed'), true)

  // 只看已勾选：隐藏未选项（write 与浏览器组）
  buttonIn(cardById(tree(), 'local-models-tools-card'), '只看已勾选').props.onClick()
  await flush()
  assert.equal(findAll(tree(), (node) => node.props && node.props['data-tool'] === 'write').length, 0)
  assert.equal(groupNodes(tree(), 'tool').some((node) => node.props['data-group'] === 'dsh-builtin-browser'), false)
  assert.equal(findAll(tree(), (node) => node.props && node.props['data-tool'] === 'read').length, 1)
  buttonIn(cardById(tree(), 'local-models-tools-card'), '显示全部工具').props.onClick()
  await flush()

  // 单个折叠切换按钮：全部折叠 ↔ 全部展开（限定到工具卡）
  buttonIn(cardById(tree(), 'local-models-tools-card'), '全部折叠').props.onClick()
  await flush()
  assert.equal(groupNodes(tree(), 'tool').every((node) => node.props.className.includes('is-collapsed')), true)
  buttonIn(cardById(tree(), 'local-models-tools-card'), '全部展开').props.onClick()
  await flush()
  assert.equal(groupNodes(tree(), 'tool').every((node) => !node.props.className.includes('is-collapsed')), true)
  buttonIn(cardById(tree(), 'local-models-tools-card'), '全部折叠').props.onClick()
  await flush()
  assert.equal(groupNodes(tree(), 'tool').every((node) => node.props.className.includes('is-collapsed')), true)

  // 说明段整组全选：原生组两项全选，并显示 2 项已选
  assert.equal(groupCheck(tree(), 'section', 'DSH 核心').props['data-state'], 'some')
  callCheck(findAll(groupCheck(tree(), 'section', 'DSH 核心'), (node) => node.type === 'input')[0], true)
  await flush()
  assert.equal(sectionInput(tree(), 'harness:identity').props.checked, true)
  assert.match(roleText(tree(), 'section-summary'), /已选 2 项/)
  assert.equal(toolInput(tree(), 'dsh_browser_click').props.checked, false, '说明段改动不影响工具草稿')
})

test('白名单保存 / 恢复默认：仅提交当前模型覆盖，支持空 keepMeta 与空工具拦截', async () => {
  const client = await bootClient()
  const tree = () => client.tree()
  const saveBtn = () => buttonByText(tree(), '保存白名单')

  // 初始未改动：保存禁用
  assert.equal(saveBtn().props.disabled, true)
  assert.match(roleText(tree(), 'whitelist-status'), /^采集于/)

  // 勾选 write → dirty → 保存
  callCheck(toolInput(tree(), 'write'), true)
  await flush()
  assert.match(roleText(tree(), 'whitelist-status'), /有未保存改动/)
  assert.equal(saveBtn().props.disabled, false)
  saveBtn().props.onClick()
  await flush()

  const saveReq = client.controls.requests.filter((req) => req.route === 'save-settings').at(-1)
  assert.deepEqual(saveReq.body, {
    toolProfiles: {
      'qwen3.5-4b': {
        allow: ['read_image', 'read', 'grep', 'glob', 'write'],
        keepMeta: ['context:file-reference'],
        agentInstructions: 'hide',
      },
    },
  })
  assert.equal(client.controls.db.toolProfiles['qwen3.5-4b'].allow.includes('write'), true)
  assert.match(roleText(tree(), 'whitelist-status'), /^已保存 · 4B 视觉 OCR · \d\d:\d\d$/)
  assert.equal(saveBtn().props.disabled, true)
  assert.match(client.text(), /已保存工具与说明白名单/)

  // 恢复默认：在预设菜单里，发送 null 删除覆盖，草稿回到默认
  await openPresetMenu(cardById(tree(), 'local-models-tools-card'))
  buttonIn(cardById(tree(), 'local-models-tools-card'), RESET_PRESET_LABEL).props.onClick()
  await flush()
  const resetReq = client.controls.requests.filter((req) => req.route === 'save-settings').at(-1)
  assert.deepEqual(resetReq.body, { toolProfiles: { 'qwen3.5-4b': null } })
  assert.equal(client.controls.db.toolProfiles['qwen3.5-4b'], undefined)
  assert.equal(toolInput(tree(), 'write').props.checked, false)
  assert.match(roleText(tree(), 'tool-summary'), /已选 4 项/)
  assert.match(roleText(tree(), 'whitelist-status'), /^采集于/)

  // 说明段全部取消勾选：keepMeta 显式保存为 []
  callCheck(sectionInput(tree(), 'context:file-reference'), false)
  await flush()
  assert.match(roleText(tree(), 'whitelist-status'), /有未保存改动/)
  saveBtn().props.onClick()
  await flush()
  const keepReq = client.controls.requests.filter((req) => req.route === 'save-settings').at(-1)
  assert.deepEqual(keepReq.body.toolProfiles['qwen3.5-4b'].keepMeta, [])
  assert.deepEqual(client.controls.db.toolProfiles['qwen3.5-4b'].keepMeta, [])
  assert.equal(sectionInput(tree(), 'context:file-reference').props.checked, false)
  assert.match(roleText(tree(), 'section-summary'), /已选 0 项/)

  // 清空全部工具（预设菜单内）：出现“至少保留一个工具”警告，保存按钮禁用
  await openPresetMenu(cardById(tree(), 'local-models-tools-card'))
  buttonIn(cardById(tree(), 'local-models-tools-card'), '清空全部勾选').props.onClick()
  await flush()
  assert.match(roleText(tree(), 'whitelist-empty-warning'), /至少保留一个工具/)
  assert.equal(saveBtn().props.disabled, true)
  assert.match(roleText(tree(), 'tool-summary'), /已选 0 项/)
})

test('自定义预设：保存 / 同名覆盖 / 改名 / 删除 / 内置预设应用 / 说明段预设 / 名称冲突拦截', async () => {
  const client = await bootClient()
  const tree = () => client.tree()
  const toolCard = () => cardById(tree(), 'local-models-tools-card')
  const sectionCard = () => cardById(tree(), 'local-models-sections-card')
  const lastSave = () => client.controls.requests.filter((req) => req.route === 'save-settings').at(-1)

  // 内置工具预设（预设菜单内）：识图 OCR 按当前 catalog 可用工具过滤（read_image、read）
  await openPresetMenu(toolCard())
  assert.equal(typeof buttonIn(toolCard(), SAVE_PRESET_LABEL).props.onClick, 'function')
  buttonIn(toolCard(), '识图 OCR').props.onClick()
  await flush()
  assert.equal(toolInput(tree(), 'read_image').props.checked, true)
  assert.equal(toolInput(tree(), 'read').props.checked, true)
  assert.equal(toolInput(tree(), 'write').props.checked, false)
  assert.equal(toolInput(tree(), 'dsh_browser_click').props.checked, false)
  assert.match(roleText(tree(), 'tool-summary'), /已选 2 项/)
  assert.match(roleText(tree(), 'whitelist-status'), /有未保存改动/)

  // 另存为预设
  await openPresetMenu(toolCard())
  buttonIn(toolCard(), SAVE_PRESET_LABEL).props.onClick()
  await flush()
  callChange(inputById(tree(), 'local-models-preset-name'), '识图精简')
  await flush()
  buttonIn(toolCard(), '保存预设').props.onClick()
  await flush()
  let saved = lastSave()
  assert.equal(Array.isArray(saved.body.toolPresets), true)
  assert.equal(saved.body.toolPresets.length, 1)
  assert.match(saved.body.toolPresets[0].id, /^tp-[a-z0-9]+$/)
  assert.deepEqual(
    { name: saved.body.toolPresets[0].name, tools: saved.body.toolPresets[0].tools },
    { name: '识图精简', tools: ['read_image', 'read'] },
  )
  await openPresetMenu(toolCard())
  assert.match(textOf(toolCard()), /识图精简/, '保存后在预设菜单中可见')
  buttonIn(toolCard(), '预设 ▾').props.onClick()
  await flush()
  assert.equal(findAll(tree(), (node) => node.props && node.props.id === 'local-models-preset-name').length, 0, '保存后编辑器关闭')

  // 同名再次保存 → 覆盖而不新增
  await openPresetMenu(toolCard())
  buttonIn(toolCard(), SAVE_PRESET_LABEL).props.onClick()
  await flush()
  callChange(inputById(tree(), 'local-models-preset-name'), '识图精简')
  await flush()
  buttonIn(toolCard(), '保存预设').props.onClick()
  await flush()
  saved = lastSave()
  assert.equal(saved.body.toolPresets.length, 1)
  const presetId = saved.body.toolPresets[0].id

  // 改名（预设菜单内）
  await openPresetMenu(toolCard())
  buttonByAria(tree(), '重命名预设：识图精简').props.onClick()
  await flush()
  assert.equal(inputById(tree(), 'local-models-preset-name').props.value, '识图精简')
  callChange(inputById(tree(), 'local-models-preset-name'), '我的识图')
  await flush()
  buttonIn(toolCard(), '保存预设').props.onClick()
  await flush()
  saved = lastSave()
  assert.deepEqual(saved.body.toolPresets, [{ id: presetId, name: '我的识图', tools: ['read_image', 'read'] }])
  await openPresetMenu(toolCard())
  assert.match(textOf(toolCard()), /我的识图/)
  assert.equal(findAll(tree(), (node) => node.props && node.props['aria-label'] === '删除预设：我的识图').length, 1)
  buttonIn(toolCard(), '预设 ▾').props.onClick()
  await flush()

  // 内置预设名称冲突：拦截且不发请求
  const beforeCount = client.controls.requests.filter((req) => req.route === 'save-settings').length
  await openPresetMenu(toolCard())
  buttonIn(toolCard(), SAVE_PRESET_LABEL).props.onClick()
  await flush()
  callChange(inputById(tree(), 'local-models-preset-name'), '编程')
  await flush()
  buttonIn(toolCard(), '保存预设').props.onClick()
  await flush()
  assert.match(client.text(), /预设名称与内置预设重复：编程/)
  assert.equal(client.controls.requests.filter((req) => req.route === 'save-settings').length, beforeCount)

  // 空名拦截
  callChange(inputById(tree(), 'local-models-preset-name'), '   ')
  await flush()
  buttonIn(toolCard(), '保存预设').props.onClick()
  await flush()
  assert.match(client.text(), /预设名称不能为空/)

  // 取消编辑器
  buttonIn(toolCard(), '取消').props.onClick()
  await flush()
  assert.equal(findAll(tree(), (node) => node.props && node.props.id === 'local-models-preset-name').length, 0)

  // 删除用户预设（预设菜单内）
  await openPresetMenu(toolCard())
  buttonByAria(tree(), '删除预设：我的识图').props.onClick()
  await flush()
  assert.deepEqual(lastSave().body, { toolPresets: [] })
  assert.equal(client.controls.db.toolPresets.length, 0)
  await openPresetMenu(toolCard())
  assert.equal(findAll(tree(), (node) => node.props && node.props['data-preset-name'] === '我的识图').length, 0)
  assert.match(client.text(), /已删除预设：我的识图/)

  // 说明段预设：全部撤回 → 清空 keepMeta → 保存为 []
  await openPresetMenu(sectionCard())
  buttonIn(sectionCard(), '全部撤回').props.onClick()
  await flush()
  assert.match(roleText(tree(), 'section-summary'), /已选 0 项/)
  buttonByText(tree(), '保存白名单').props.onClick()
  await flush()
  assert.deepEqual(lastSave().body.toolProfiles['qwen3.5-4b'].keepMeta, [])

  // 说明段自定义预设（保存空列表也合法，表示撤回全部）
  await openPresetMenu(sectionCard())
  buttonIn(sectionCard(), SAVE_PRESET_LABEL).props.onClick()
  await flush()
  callChange(inputById(tree(), 'local-models-preset-name'), '全撤回')
  await flush()
  buttonIn(sectionCard(), '保存预设').props.onClick()
  await flush()
  saved = lastSave()
  assert.equal(saved.body.sectionPresets.length, 1)
  assert.deepEqual({ name: saved.body.sectionPresets[0].name, sections: saved.body.sectionPresets[0].sections }, { name: '全撤回', sections: [] })
  assert.match(saved.body.sectionPresets[0].id, /^sp-[a-z0-9]+$/)

  // 应用说明段预设「仅元信息」：重新勾选 context:file-reference
  await openPresetMenu(sectionCard())
  buttonIn(sectionCard(), '仅元信息').props.onClick()
  await flush()
  assert.equal(sectionInput(tree(), 'context:file-reference').props.checked, true)
  assert.match(roleText(tree(), 'section-summary'), /已选 1 项/)
})

test('清单为空：显示两处提示、默认勾选项进入“已失效”分组、预设给出错误', async () => {
  const client = await bootClient({
    beforeLoad({ controls }) {
      controls.db.catalog = { updatedAt: null, tools: [], sections: [] }
    },
  })
  const tree = () => client.tree()
  assert.match(client.text(), /尚未采集到工具清单：点击「刷新」重试/)
  assert.match(client.text(), /尚未采集到说明段清单：先用本地模型发一条消息，再点「刷新」/)
  assert.equal(roleText(tree(), 'whitelist-status'), '尚未采集清单 · 点击「刷新」重试')
  const missingTool = groupNode(tree(), 'tool', '已失效（当前环境没有）')
  assert.equal(textOf(missingTool).includes('4 / 4'), true, '缺失项分组计数应为 4 / 4')
  assert.equal(findAll(missingTool, (node) => node.props && node.props['data-tool'] === 'read').length, 1)
  assert.match(textOf(missingTool), /当前环境没有此工具（已失效）/)
  const missingSection = groupNode(tree(), 'section', '已失效（当前环境没有）')
  assert.equal(findAll(missingSection, (node) => node.props && node.props['data-section'] === 'context:file-reference').length, 1)

  await openPresetMenu(cardById(tree(), 'local-models-tools-card'))
  buttonIn(cardById(tree(), 'local-models-tools-card'), '识图 OCR').props.onClick()
  await flush()
  assert.match(client.text(), /尚未采集到工具清单，无法应用预设/)
})

test('显存预算：按实时空闲显示，不重复加回运行中模型占用', async () => {
  const client = await bootClient({
    beforeLoad({ controls }) {
      const model = controls.db.models[0]
      model.budget = {
        ...model.budget,
        freeMiB: 5690,
        basisFreeMiB: 5690,
        liveFreeMiB: 5690,
        fits: false,
        estimatedMiB: 6559,
        note: '预计超出空闲显存 869 MiB',
      }
    },
  })
  const detail = textOf(cardById(client.tree(), 'local-models-detail'))
  assert.match(detail, /预计 6559 MiB \/ 空闲 5690 MiB \/ 总计 8188 MiB/)
  assert.equal(detail.includes('已加回当前运行模型占用'), false)
  assert.match(detail, /超出空闲显存/)
})

test('读取失败与异常 state：显示错误提示、连接中断标记，不白屏', async () => {
  const failing = await bootClient({
    beforeLoad({ controls }) {
      controls.failNext = { route: 'state', kind: 'network' }
    },
  })
  assert.match(failing.text(), /读取状态失败/)
  assert.match(failing.text(), /无法连接本地模型接口/)
  assert.match(failing.text(), /连接中断，正在重试…/)
  assert.match(failing.text(), /本地模型/)

  const minimal = await bootClient({
    beforeLoad({ controls }) {
      controls.rawStateBody = { ok: true, state: {} }
    },
  })
  assert.match(minimal.text(), /还没有配置模型/)
  assert.equal(minimal.controls.violations.length, 0)

  // 业务错误（save-settings 返回 ok:false）显示服务端文案
  const client = await bootClient()
  callCheck(toolInput(client.tree(), 'write'), true)
  await flush()
  client.controls.failNext = { route: 'save-settings', kind: 'biz', message: '磁盘写入失败' }
  buttonByText(client.tree(), '保存白名单').props.onClick()
  await flush()
  assert.match(client.text(), /磁盘写入失败/)
  assert.match(roleText(client.tree(), 'whitelist-status'), /有未保存改动/)
  // 关闭提示
  buttonByText(client.tree(), '关闭').props.onClick()
  await flush()
  assert.equal(client.text().includes('磁盘写入失败'), false)
})

test('说明段预览：点「预览」弹窗显示原文；关闭按钮可关闭；无原文时给出采集提示', async () => {
  const client = await bootClient()
  const findPreview = (tree, name) => findAll(sectionLabel(tree, name), (n) => n.type === 'button' && textOf(n) === '预览')[0]
  const previewBtn = findPreview(client.tree(), 'context:file-reference')
  assert.ok(previewBtn, '说明段行应有「预览」按钮')
  previewBtn.props.onClick()
  await flush()
  let dialog = findAll(client.tree(), (n) => n.props && n.props['data-role'] === 'section-preview')[0]
  assert.ok(dialog, '应弹出预览对话框')
  assert.match(textOf(dialog), /context:file-reference/)
  assert.match(textOf(dialog), /@ paths help text/)
  assert.match(textOf(dialog), /30 字/)
  const closeBtn = findAll(dialog, (n) => n.type === 'button' && textOf(n) === '关闭')[0]
  assert.ok(closeBtn, '对话框应有「关闭」')
  closeBtn.props.onClick()
  await flush()
  assert.equal(findAll(client.tree(), (n) => n.props && n.props['data-role'] === 'section-preview').length, 0, '关闭后弹窗消失')

  // 只有字数、没采集到原文的说明段：预览给提示
  findPreview(client.tree(), 'tool:dsh-builtin-browser').props.onClick()
  await flush()
  dialog = findAll(client.tree(), (n) => n.props && n.props['data-role'] === 'section-preview')[0]
  assert.match(textOf(dialog), /尚未采集到该说明段的原文/)
  // 点遮罩关闭
  const mask = findAll(client.tree(), (n) => n.props && n.props.className === 'dsh-lm-modal-mask')[0]
  const sameTarget = {}
  mask.props.onClick({ target: sameTarget, currentTarget: sameTarget })
  await flush()
  assert.equal(findAll(client.tree(), (n) => n.props && n.props['data-role'] === 'section-preview').length, 0)
})

test('说明段空文本：显示「本次为空」且不显示预览按钮；有字数的仍显示预览', async () => {
  const client = await bootClient({
    beforeLoad: ({ controls }) => {
      controls.db.catalog.sections.push({
        name: 'plan:status',
        zh: '计划状态',
        sourceId: 'DSH 核心',
        sourceLabel: 'DSH 官方（原生）',
        kind: 'native',
        chars: 0,
        text: '',
      })
    },
  })
  const emptyRow = sectionLabel(client.tree(), 'plan:status')
  assert.match(textOf(emptyRow), /计划状态/)
  assert.match(textOf(emptyRow), /本次为空/)
  assert.equal(findAll(emptyRow, (n) => n.type === 'button' && textOf(n) === '预览').length, 0)
  const hint = findAll(emptyRow, (n) => n.props && n.props['data-empty-section'] === 'plan:status')[0]
  assert.ok(hint, '空说明段应有 data-empty-section 标记')
  assert.match(hint.props.title, /条件性/)
  const withText = sectionLabel(client.tree(), 'context:file-reference')
  assert.equal(findAll(withText, (n) => n.type === 'button' && textOf(n) === '预览').length, 1)
})

test('空态说明段：点击「本次为空」弹出空正文说明弹窗，可关闭', async () => {
  const client = await bootClient({
    beforeLoad: ({ controls }) => {
      controls.db.catalog.sections.push({
        name: 'plan:status',
        zh: '计划状态',
        sourceId: 'DSH 核心',
        sourceLabel: 'DSH 官方（原生）',
        kind: 'native',
        chars: 0,
        text: '',
      })
    },
  })
  const emptyBtn = findAll(client.tree(), (n) => n.props && n.props['data-role'] === 'empty-section')[0]
  assert.ok(emptyBtn, '空说明段应为可点击按钮')
  assert.match(emptyBtn.props['aria-label'], /为何本次为空/)
  emptyBtn.props.onClick()
  await flush()
  const dialog = findAll(client.tree(), (n) => n.props && n.props['data-role'] === 'section-preview')[0]
  assert.ok(dialog, '点击空态应弹出预览对话框')
  assert.match(textOf(dialog), /plan:status/)
  assert.match(textOf(dialog), /本次拼装没有正文/, '空态弹窗应给出空正文说明')
  const closeBtn = findAll(dialog, (n) => n.type === 'button' && textOf(n) === '关闭')[0]
  closeBtn.props.onClick()
  await flush()
  assert.equal(findAll(client.tree(), (n) => n.props && n.props['data-role'] === 'section-preview').length, 0, '关闭后弹窗消失')
})

test('白名单分组折叠：写入 sessionStorage 并在重挂载后恢复，组头有 aria-label', async () => {
  const groupNodes = (tree) => findAll(tree, (n) => n.props && typeof n.props['data-group'] === 'string')
  const client = await bootClient()
  const before = groupNodes(client.tree())
  const target = before.find((g) => g.props.className.indexOf('is-collapsed') === -1)
  assert.ok(target, '应存在一个默认展开的分组')
  const gid = target.props['data-group']
  const toggle = findAll(target, (n) => n.type === 'button' && n.props.className === 'dsh-lm-group-toggle')[0]
  assert.ok(toggle, '组头应有折叠按钮')
  assert.match(toggle.props['aria-label'], /收起分组：/, '展开态组头 aria-label 应为收起')
  toggle.props.onClick()
  await flush()
  const after = groupNodes(client.tree()).find((g) => g.props['data-group'] === gid)
  assert.match(after.props.className, /is-collapsed/, '点击后该分组应折叠')
  const serialized = client.controls.sessionStore['dsh-lm:collapsed']
  assert.ok(serialized, '折叠状态应写入 sessionStorage')
  assert.equal(JSON.parse(serialized)[Object.keys(JSON.parse(serialized))[0]] !== undefined, true)

  // 重挂载（同一会话 sessionStorage 已存在）：该分组应恢复为折叠
  const restored = await bootClient({
    beforeLoad: ({ controls }) => {
      controls.sessionStore['dsh-lm:collapsed'] = serialized
    },
  })
  const restoredGroup = groupNodes(restored.tree()).find((g) => g.props['data-group'] === gid)
  assert.ok(restoredGroup, '重挂载后仍应找到同分组')
  assert.match(restoredGroup.props.className, /is-collapsed/, '重挂载后折叠状态应从 sessionStorage 恢复')
})

test('白名单面板：工作区指令注入（AGENTS.md）开关默认关，勾选保存 keep，恢复默认回 hide', async () => {
  const client = await bootClient()
  const tree = () => client.tree()
  const toggle = () => findAll(tree(), (n) => n.props && n.props['data-role'] === 'agent-instructions-toggle')[0]
  assert.ok(cardById(tree(), 'local-models-sections-card'), '开关位于保留的说明段卡')
  assert.ok(toggle(), '应有工作区指令注入开关')
  assert.equal(toggle().props.checked, false, '默认不向本地模型注入 AGENTS.md')

  callCheck(toggle(), true)
  await flush()
  assert.equal(toggle().props.checked, true)
  assert.match(roleText(tree(), 'whitelist-status'), /有未保存改动/)
  buttonByText(tree(), '保存白名单').props.onClick()
  await flush()
  const saveReq = client.controls.requests.filter((req) => req.route === 'save-settings').at(-1)
  assert.equal(saveReq.body.toolProfiles['qwen3.5-4b'].agentInstructions, 'keep')
  assert.equal(client.controls.db.toolProfiles['qwen3.5-4b'].agentInstructions, 'keep')
  assert.equal(toggle().props.checked, true, '保存后保持勾选')
  assert.equal(buttonByText(tree(), '保存白名单').props.disabled, true)

  // 重新进入面板（已保存 keep）：开关应为勾选
  const second = await bootClient({
    beforeLoad({ controls }) {
      controls.db.toolProfiles['qwen3.5-4b'] = { allow: ['read', 'grep'], keepMeta: ['context:file-reference'], agentInstructions: 'keep' }
    },
  })
  const secondToggle = findAll(second.tree(), (n) => n.props && n.props['data-role'] === 'agent-instructions-toggle')[0]
  assert.equal(secondToggle.props.checked, true, '已保存的 keep 覆盖在面板中回显')

  // 恢复默认：发送 null 删除覆盖，开关回到默认关闭
  await openPresetMenu(cardById(tree(), 'local-models-tools-card'))
  buttonIn(cardById(tree(), 'local-models-tools-card'), RESET_PRESET_LABEL).props.onClick()
  await flush()
  assert.equal(toggle().props.checked, false, '恢复默认后回到不注入')
})

test('自定义模型：选中后白名单用真实 id 保存/恢复，不回退到 4B；无 whitelist 元数据时按覆盖草稿', async () => {
  let first
  first = await bootClient({
    beforeLoad: ({ controls }) => {
      controls.db.models.push(sampleModel('custom-9b', '自定义 9B', { profileId: 'text-code' }))
      controls.db.toolProfiles['custom-9b'] = { allow: ['read', 'grep'], keepMeta: ['context:file-reference'] }
    },
  })
  const tileOf = (client) => findAll(client.tree(), (node) => node.type === 'button' && node.props['data-model-id'] === 'custom-9b')[0]
  tileOf(first).props.onClick()
  await flush()
  assert.equal(tileOf(first).props.className.includes('is-active'), true)
  assert.equal(toolInput(first.tree(), 'read').props.checked, true, '自定义模型使用自己的覆盖 allow')
  assert.equal(toolInput(first.tree(), 'write').props.checked, false)
  assert.match(roleText(first.tree(), 'tool-model-chip'), /自定义 9B/)
  callCheck(toolInput(first.tree(), 'write'), true)
  await flush()
  buttonByText(first.tree(), '保存白名单').props.onClick()
  await flush()
  const saveReq = first.controls.requests.filter((req) => req.route === 'save-settings').at(-1)
  assert.deepEqual(Object.keys(saveReq.body.toolProfiles), ['custom-9b'], '不得提交到 qwen3.5-4b')
  assert.equal(first.controls.db.toolProfiles['qwen3.5-4b'], undefined)
  assert.equal(first.controls.db.toolProfiles['custom-9b'].allow.includes('write'), true)
  assert.match(roleText(first.tree(), 'whitelist-status'), /已保存 · 自定义 9B/)

  await openPresetMenu(cardById(first.tree(), 'local-models-tools-card'))
  buttonIn(cardById(first.tree(), 'local-models-tools-card'), RESET_PRESET_LABEL).props.onClick()
  await flush()
  const resetReq = first.controls.requests.filter((req) => req.route === 'save-settings').at(-1)
  assert.deepEqual(resetReq.body, { toolProfiles: { 'custom-9b': null } })
  assert.equal(first.controls.db.toolProfiles['custom-9b'], undefined)
  assert.equal(toolInput(first.tree(), 'read').props.checked, false, '无内置默认元数据时不回退到 4B 默认工具')

  const second = await bootClient({
    beforeLoad: ({ controls }) => {
      controls.db.models.push(sampleModel('custom-9b', '自定义 9B', { profileId: 'long-reason' }))
      controls.db.whitelistModels.push({
        id: 'custom-9b',
        label: '自定义 9B',
        profileId: 'long-reason',
        defaultAllow: ['read'],
        defaultKeepMeta: ['context:file-reference'],
      })
    },
  })
  tileOf(second).props.onClick()
  await flush()
  assert.equal(toolInput(second.tree(), 'read').props.checked, true)
  assert.equal(toolInput(second.tree(), 'write').props.checked, false)
  assert.match(roleText(second.tree(), 'tool-model-chip'), /自定义 9B/)
})

test('引擎下载：托管引擎区、下载按钮弹出向导、确认带 confirm:true、进度/取消/完成/失败重试', async () => {
  const client = await bootClient()
  const tree = () => client.tree()
  const dialog = () => findAll(tree(), (n) => n.props && n.props['data-role'] === 'engine-download')[0]
  const card = () => findAll(tree(), (n) => n.props && n.props.className === 'dsh-lm-card' && textOf(n).includes('引擎路径'))[0]

  // 引擎卡：托管引擎区 + 下载按钮
  const engineCardText = textOf(card())
  assert.match(engineCardText, /托管引擎/)
  assert.match(engineCardText, /还没有托管引擎/)

  buttonByText(tree(), '下载引擎').props.onClick()
  await flush()
  let dlg = dialog()
  assert.ok(dlg, '点击「下载引擎」应打开向导')
  const radios = findAll(dlg, (n) => n.type === 'input' && n.props.type === 'radio')
  assert.equal(radios.length, 2)
  assert.equal(radios[0].props.checked, true, '默认选中推荐后端 CUDA 13.5')
  assert.match(textOf(dlg), /下载 636 MiB/)
  assert.match(textOf(dlg), /需空闲 ≥/)
  // 未确认前不发 engine-install
  assert.equal(client.controls.requests.filter((req) => req.route === 'engine-install').length, 0)

  // 确认下载：带 confirm:true
  const confirmBtn = findAll(dlg, (n) => n.type === 'button' && textOf(n).startsWith('确认下载'))[0]
  assert.ok(confirmBtn, '应有确认下载按钮')
  confirmBtn.props.onClick()
  await flush()
  const startReq = client.controls.requests.filter((req) => req.route === 'engine-install')
  assert.equal(startReq.length, 1)
  assert.deepEqual(startReq[0].body, { backend: 'cuda13.5', confirm: true })

  // 轮询到 downloading：显示进度、当前文件、取消按钮
  dlg = dialog()
  assert.ok(dlg)
  assert.match(textOf(dlg), /25%/)
  assert.match(textOf(dlg), /当前文件 llama-b13526-bin-win-cuda-13\.5-x64\.zip/)
  const cancelBtn = buttonIn(dlg, '取消下载')
  cancelBtn.props.onClick()
  await flush()
  assert.equal(client.controls.requests.filter((req) => req.route === 'engine-cancel').length, 1)

  // 取消后回到后端选择态，可重新确认
  dlg = dialog()
  assert.match(textOf(dlg), /上次下载已取消/)
  const again = findAll(dlg, (n) => n.type === 'button' && textOf(n).startsWith('确认下载'))[0]
  again.props.onClick()
  await flush()

  // 模拟下载失败：显示错误与重试按钮
  client.controls.db.engine.job = {
    ...client.controls.db.engine.job,
    state: 'error',
    error: { code: 'ENGINE_ARCHIVE_HASH_MISMATCH', message: '下载校验失败：sha256 不一致' },
  }
  client.controls.intervals[0].fn()
  await flush()
  dlg = dialog()
  assert.match(textOf(dlg), /ENGINE_ARCHIVE_HASH_MISMATCH/)
  assert.match(textOf(dlg), /sha256 不一致/)
  const retryBtn = findAll(dlg, (n) => n.type === 'button' && textOf(n).startsWith('重试'))[0]
  assert.ok(retryBtn, '失败态应有重试按钮')
  const before = client.controls.requests.filter((req) => req.route === 'engine-install').length
  retryBtn.props.onClick()
  await flush()
  assert.equal(client.controls.requests.filter((req) => req.route === 'engine-install').length, before + 1)

  // 模拟完成：显示引擎就绪与已设为引擎路径
  client.controls.db.engine.job = {
    ...client.controls.db.engine.job,
    state: 'done',
    percent: 100,
    completedBytes: 400 * 1024 * 1024,
    exePath: 'C:/Users/a_mol/.dsh/local-models/runtime/b13526-cuda13.5-x64/llama-server.exe',
    enginePath: 'C:/Users/a_mol/.dsh/local-models/runtime/b13526-cuda13.5-x64/llama-server.exe',
    error: null,
  }
  client.controls.db.engine.managed = [{ version: 'b13526', backend: 'cuda13.5', label: 'CUDA 13.5（推荐，NVIDIA 显卡）', dirName: 'b13526-cuda13.5-x64', dir: 'C:/Users/a_mol/.dsh/local-models/runtime/b13526-cuda13.5-x64', exePath: 'C:/x/llama-server.exe', valid: true, installedAt: '2026-12-24T10:05:00.000Z' }]
  client.controls.intervals[0].fn()
  await flush()
  dlg = dialog()
  assert.match(textOf(dlg), /引擎已就绪/)
  assert.match(textOf(dlg), /已设为引擎路径/)
  buttonIn(dlg, '完成').props.onClick()
  await flush()
  assert.equal(dialog(), undefined)
  assert.match(textOf(card()), /CUDA 13\.5（推荐，NVIDIA 显卡）/)
  assert.match(textOf(card()), /可用/)
  assert.equal(buttonByText(tree(), '下载引擎').props.disabled, false)
})

test('导入向导：GGUF 检查 → 修改上下文 → 导入并自动选中；Ollama 扫描/选择/检查/导入', async () => {
  const client = await bootClient()
  const tree = () => client.tree()
  const dialog = () => findAll(tree(), (n) => n.props && n.props['data-role'] === 'import-wizard')[0]

  // 模型条末尾入口
  const addTile = findAll(tree(), (n) => n.type === 'button' && n.props.className === 'dsh-lm-tile-add')[0]
  assert.ok(addTile, '模型条末尾应有「＋ 新增 / 导入」')
  assert.match(textOf(addTile), /新增 \/ 导入/)
  addTile.props.onClick()
  await flush()
  let dlg = dialog()
  assert.ok(dlg, '应打开导入向导')
  assert.match(textOf(dlg), /本机 GGUF 文件/)
  assert.match(textOf(dlg), /从 Ollama 导入/)

  // 1) GGUF：填路径 → 检查
  callChange(inputById(tree(), 'import-gguf-path'), 'D:/models/demo-7b.gguf')
  await flush()
  buttonIn(dialog(), '检查文件').props.onClick()
  await flush()
  const inspectReq = client.controls.requests.filter((req) => req.route === 'models-inspect').at(-1)
  assert.deepEqual(inspectReq.body, { kind: 'gguf', path: 'D:/models/demo-7b.gguf', autoDetectMmproj: true })
  assert.equal(inputById(tree(), 'import-id').props.value, 'demo-7b')
  assert.equal(inputById(tree(), 'import-name').props.value, 'demo-7b')
  assert.equal(inputById(tree(), 'import-ctx').props.value, '16384')
  assert.match(textOf(dialog()), /架构 llama/)
  assert.match(textOf(dialog()), /纯文本/)

  // 修改上下文 → 导入 → 追加 save-model 修正上下文
  callChange(inputById(tree(), 'import-ctx'), '8192')
  await flush()
  buttonIn(dialog(), '开始导入').props.onClick()
  await flush()
  await flush()
  const importReq = client.controls.requests.filter((req) => req.route === 'models-import').at(-1)
  assert.equal(importReq.body.kind, 'gguf')
  assert.equal(importReq.body.path, 'D:/models/demo-7b.gguf')
  assert.equal(importReq.body.id, 'demo-7b')
  assert.equal(importReq.body.profileId, 'text-code')
  const adjustReq = client.controls.requests.filter((req) => req.route === 'save-model').at(-1)
  assert.ok(adjustReq, '修改过上下文应追加一次 save-model')
  assert.equal(adjustReq.body.model.id, 'demo-7b')
  assert.equal(adjustReq.body.model.contextWindow, 8192)
  assert.match(textOf(dialog()), /已导入/)
  assert.match(textOf(dialog()), /硬链接/)
  buttonIn(dialog(), '完成').props.onClick()
  await flush()
  assert.equal(dialog(), undefined)
  assert.match(client.text(), /已导入模型：demo-7b/)
  const newTile = findAll(tree(), (n) => n.type === 'button' && n.props['data-model-id'] === 'demo-7b')[0]
  assert.ok(newTile, '导入后模型条应出现新模型')
  assert.equal(newTile.props.className.includes('is-active'), true, '导入后应自动选中新模型')

  // 2) Ollama：再次打开 → 切换 tab 自动扫描 → 选择 → 检查 → 导入
  findAll(tree(), (n) => n.type === 'button' && n.props.className === 'dsh-lm-tile-add')[0].props.onClick()
  await flush()
  buttonIn(dialog(), '从 Ollama 导入').props.onClick()
  await flush()
  const scanReq = client.controls.requests.filter((req) => req.route === 'models-scan-ollama')
  assert.equal(scanReq.length, 1)
  dlg = dialog()
  assert.match(textOf(dlg), /扫描到 2 个模型/)
  const sourceBtns = findAll(dlg, (n) => n.props && n.props['data-ollama-id'])
  assert.equal(sourceBtns.length, 2)
  assert.equal(buttonIn(dlg, '检查所选').props.disabled, true, '未选择时不可检查')
  sourceBtns[0].props.onClick()
  await flush()
  dlg = dialog()
  buttonIn(dlg, '检查所选').props.onClick()
  await flush()
  const ollamaInspect = client.controls.requests.filter((req) => req.route === 'models-inspect').at(-1)
  assert.deepEqual(ollamaInspect.body, { kind: 'ollama', id: 'qwen3.5-4b' })
  assert.equal(inputById(tree(), 'import-id').props.value, 'qwen3.5-4b')
  assert.match(textOf(dialog()), /视觉（clip）/)
  buttonIn(dialog(), '开始导入').props.onClick()
  await flush()
  const ollamaImport = client.controls.requests.filter((req) => req.route === 'models-import').at(-1)
  assert.equal(ollamaImport.body.kind, 'ollama')
  assert.equal(ollamaImport.body.entry.id, 'qwen3.5-4b')
  assert.equal(ollamaImport.body.profileId, 'vision-ocr')
  await flush()
  buttonIn(dialog(), '完成').props.onClick()
  await flush()
  assert.equal(findAll(tree(), (n) => n.props && n.props['data-role'] === 'import-wizard').length, 0)
})

test('跨盘导入进度：复制中显示百分比与取消入口，取消后回到确认页', async () => {
  const client = await bootClient({ beforeLoad({ controls }) { controls.importJobPhase = 'copying' } })
  const tree = () => client.tree()
  const dialog = () => findAll(tree(), (n) => n.props && n.props['data-role'] === 'import-wizard')[0]

  findAll(tree(), (n) => n.type === 'button' && n.props.className === 'dsh-lm-tile-add')[0].props.onClick()
  await flush()
  callChange(inputById(tree(), 'import-gguf-path'), 'D:/models/demo-7b.gguf')
  await flush()
  buttonIn(dialog(), '检查文件').props.onClick()
  await flush()
  buttonIn(dialog(), '开始导入').props.onClick()
  await flush()
  await flush()

  // 复制中：进度区、百分比、当前文件与取消按钮可见，开始导入按钮转为禁用进度态
  let dlg = dialog()
  assert.ok(dlg, '导入进行中弹窗应保持打开')
  assert.ok(findAll(dlg, (n) => n.props && n.props['data-role'] === 'import-progress').length, '应显示导入进度区')
  assert.match(textOf(dlg), /40%/)
  assert.match(textOf(dlg), /model-00001-of-00004\.gguf/)
  assert.equal(findAll(dlg, (n) => n.type === 'button' && textOf(n) === '开始导入').length, 0, '复制中不应出现可点的开始导入')
  const cancelBtn = buttonIn(dlg, '取消导入')
  assert.ok(cancelBtn, '复制中应有取消导入按钮')

  cancelBtn.props.onClick()
  await flush()
  await flush()

  // 取消后回到第二步并提示，且只发一次取消请求
  dlg = dialog()
  assert.ok(dlg, '取消后弹窗仍在第二步')
  assert.match(textOf(dlg), /导入已取消/)
  assert.equal(findAll(dlg, (n) => n.props && n.props['data-role'] === 'import-progress').length, 0, '取消后进度区应消失')
  assert.ok(findAll(dlg, (n) => n.type === 'button' && textOf(n) === '开始导入').length >= 1, '取消后应恢复开始导入按钮')
  assert.equal(client.controls.requests.filter((r) => r.route === 'models-import-cancel').length, 1)
})

test('一键实测：点击后显示二分进度，取消后转为已取消提示', async () => {
  const client = await bootClient()
  const tree = () => client.tree()
  const detail = () => nodeById(tree(), 'local-models-detail')

  buttonIn(detail(), '一键实测').props.onClick()
  await flush()
  await flush()

  // 实测中：进度块可见，含百分比、当前档位与已探明最大，按钮转为禁用进度态并给出取消入口
  let d = detail()
  assert.ok(findAll(d, (n) => n.props && n.props['data-role'] === 'probe-progress').length, '应显示实测进度区')
  assert.match(textOf(d), /40%/)
  assert.match(textOf(d), /正在实测 32K 档/)
  assert.match(textOf(d), /已探明可用最大：16K/)
  assert.ok(buttonIn(d, '实测中 2/5'), '实测中应显示禁用进度按钮')
  const cancelBtn = buttonIn(d, '取消实测')
  assert.ok(cancelBtn, '实测中应有取消按钮')

  cancelBtn.props.onClick()
  await flush()
  await flush()

  // 取消后：进度区消失，转为已取消提示，且各只发一次请求
  d = detail()
  assert.equal(findAll(d, (n) => n.props && n.props['data-role'] === 'probe-progress').length, 0, '取消后进度区应消失')
  assert.ok(findAll(d, (n) => n.props && n.props['data-role'] === 'probe-notice').length, '取消后应显示结果提示')
  assert.match(textOf(d), /实测已取消/)
  assert.equal(client.controls.requests.filter((r) => r.route === 'models-probe').length, 1)
  assert.equal(client.controls.requests.filter((r) => r.route === 'models-probe-cancel').length, 1)
})

test('用途档位与模型文件路径不在面板露出；保存模型时保留原有值', async () => {
  const client = await bootClient({
    beforeLoad({ controls }) {
      controls.db.models[0].rawKeep = 'keep-4b'
      controls.db.models[1].rawKeep = 'keep-r1'
    },
  })
  const tree = () => client.tree()
  const lane = mountAdvanced(client)
  const visible = client.text() + lane.text()
  assert.equal(visible.includes('用途档位'), false)
  assert.equal(visible.includes('PROFILE_OPTIONS'), false)
  assert.equal(visible.includes('GGUF 路径'), false)
  assert.equal(visible.includes('mmproj 路径'), false)
  assert.equal(lane.props.form.profileId, 'vision-ocr', '视觉模型默认 profileId 由原始属性推导')

  // 保存上下文：原始模型字段原样带出，只替换 contextWindow，不携带 runtime
  callContextChange(inputById(tree(), 'local-models-ctx-qwen3.5-4b'), 16384)
  await flush()
  buttonIn(cardById(tree(), 'local-models-detail'), '保存').props.onClick()
  await flush()
  const ctxSaved = client.controls.requests.filter((r) => r.route === 'save-model').at(-1)
  assert.equal(ctxSaved.body.model.contextWindow, 16384)
  assert.equal(ctxSaved.body.model.rawKeep, 'keep-4b')
  assert.equal(ctxSaved.body.model.gguf, 'C:/models/qwen3.5-4b.gguf')
  assert.equal(ctxSaved.body.model.runtime, undefined)

  // 高级设置保存：切换纯文本模型，profileId 取 text-code，mmproj 去空白后置 null，原始字段保留
  findAll(tree(), (n) => n.type === 'button' && n.props['data-model-id'] === 'qwen3.5-9b')[0].props.onClick()
  await flush()
  const lane9 = mountAdvanced(client)
  assert.equal(lane9.props.form.profileId, 'text-code')
  lane9.update({ form: { ...lane9.props.form, name: '改名-9B', mmproj: '   ', extraArgs: '--cache-type-k q8_0\n--no-mmap\n--alias "my model"' } })
  buttonIn(lane9.tree(), '保存高级设置').props.onClick()
  await flush()
  const saved = client.controls.requests.filter((r) => r.route === 'save-model').at(-1)
  assert.equal(saved.body.model.name, '改名-9B')
  assert.deepEqual(saved.body.model.extraArgs, ['--cache-type-k', 'q8_0', '--no-mmap', '--alias', 'my model'], '每行按空格/引号拆成 argv，不能把 flag 与值粘成一个参数')
  assert.equal(saved.body.model.mmproj, null, '纯空白 mmproj 应规范为 null')
  assert.equal(saved.body.model.profileId, 'text-code')
  assert.equal(saved.body.model.gguf, 'C:/models/qwen3.5-9b.gguf', '高级保存保留原有模型字段')
  assert.equal(saved.body.model.nativeContextLength, 262144)
  assert.equal(saved.body.model.contextWindow, 32768)
})

test('预设菜单 / 详情菜单：点击不冒泡到 document（真实 DOM 不会被外部点击监听立刻关掉）', async () => {
  const client = await bootClient()
  const tree = () => client.tree()
  const wraps = findAll(tree(), (n) => n.props && n.props.className === 'dsh-lm-menu-wrap')
  assert.ok(wraps.length >= 2, '详情菜单与白名单预设菜单都应存在')
  for (const wrap of wraps) {
    let stopped = 0
    wrap.props.onClick({ stopPropagation() { stopped += 1 } })
    assert.equal(stopped, 1, '菜单容器点击应阻止冒泡到 document')
  }

  const toolCard = () => cardById(tree(), 'local-models-tools-card')
  await openPresetMenu(toolCard())
  const menuItems = () => findAll(tree(), (n) => n.props && n.props['data-preset-name'])
  assert.ok(menuItems().length > 0, '预设菜单应已展开')
  const clickListeners = () => client.sandbox.document.listeners.click || []
  assert.ok(clickListeners().length > 0, '展开菜单后应注册 document 点击监听')
  for (const fn of [...clickListeners()]) {
    fn({ target: { closest: (selector) => (selector === '.dsh-lm-menu-wrap' ? {} : null) } })
  }
  await flush()
  assert.ok(menuItems().length > 0, '点击菜单内部不应被外部监听关掉')
  for (const fn of [...clickListeners()]) {
    fn({ target: { closest: () => null } })
  }
  await flush()
  assert.equal(menuItems().length, 0, '点击菜单外部应关闭菜单')
})

test('已失效工具：分组标注原因，点击「移除失效项」从白名单草稿清除并可保存', async () => {
  const client = await bootClient({
    beforeLoad({ controls }) {
      controls.db.toolProfiles['qwen3.5-4b'] = {
        allow: ['read', 'im_read', 'im_history'],
        keepMeta: ['context:file-reference'],
      }
    },
  })
  const tree = () => client.tree()
  const missing = () => groupNode(tree(), 'tool', '已失效（当前环境没有）')
  assert.match(textOf(missing()), /2 \/ 2/)
  assert.match(textOf(missing()), /im_read/)
  assert.match(textOf(missing()), /当前环境没有此工具（已失效）/)
  assert.equal(findAll(missing(), (n) => n.props && n.props['data-tool'] === 'im_read').length, 1)
  assert.equal(toolInput(tree(), 'read').props.checked, true)

  const removeBtn = buttonIn(missing(), '移除失效项')
  assert.ok(removeBtn, '失效分组应提供「移除失效项」')
  removeBtn.props.onClick()
  await flush()
  assert.equal(findAll(tree(), (n) => n.props && n.props['data-group'] === '已失效（当前环境没有）').length, 0, '移除后失效分组消失')
  assert.equal(toolInput(tree(), 'read').props.checked, true)
  assert.match(roleText(tree(), 'tool-summary'), /已选 1 项/)
  assert.match(roleText(tree(), 'whitelist-status'), /有未保存改动/)

  buttonByText(tree(), '保存白名单').props.onClick()
  await flush()
  const saveReq = client.controls.requests.filter((req) => req.route === 'save-settings').at(-1)
  assert.deepEqual(saveReq.body.toolProfiles['qwen3.5-4b'].allow, ['read'])
})

test('未保存改动拦截：启动前弹窗，取消不发请求；保存并继续先保存再启动', async () => {
  const client = await bootClient()
  const tree = () => client.tree()
  callContextChange(inputById(tree(), 'local-models-ctx-qwen3.5-4b'), '16384')
  await flush()
  assert.match(roleText(tree(), 'whitelist-status'), /有未保存改动：上下文/)

  buttonIn(cardById(tree(), 'local-models-detail'), '启动').props.onClick()
  await flush()
  let dlg = findAll(tree(), (n) => n.props && n.props['data-role'] === 'unsaved-dialog')[0]
  assert.ok(dlg, '有未保存上下文时启动应弹拦截')
  assert.match(textOf(dlg), /上下文/)
  buttonIn(dlg, '取消').props.onClick()
  await flush()
  assert.equal(client.controls.requests.filter((r) => r.route === 'start').length, 0)
  assert.equal(findAll(tree(), (n) => n.props && n.props['data-role'] === 'unsaved-dialog').length, 0)

  buttonIn(cardById(tree(), 'local-models-detail'), '启动').props.onClick()
  await flush()
  dlg = findAll(tree(), (n) => n.props && n.props['data-role'] === 'unsaved-dialog')[0]
  buttonIn(dlg, '保存并继续').props.onClick()
  await flush()
  const routes = client.controls.requests.map((r) => r.route)
  assert.ok(routes.includes('save-model'))
  assert.ok(routes.indexOf('start') > routes.indexOf('save-model'), '应先 save-model 再 start')
  assert.equal(client.controls.db.models[0].contextWindow, 16384)
})

test('显存超限：模型卡片有「超限」标识，详情显示警告且启动按钮禁用', async () => {
  const client = await bootClient({
    beforeLoad({ controls }) {
      controls.db.models[0].budget = {
        ...controls.db.models[0].budget,
        estimatedMiB: 9000,
        freeMiB: 7412,
        fits: false,
        suggestedContextWindow: 8192,
      }
    },
  })
  const tree = () => client.tree()
  const tile = findAll(tree(), (n) => n.type === 'button' && n.props['data-model-id'] === 'qwen3.5-4b')[0]
  assert.match(textOf(tile), /超限/)
  assert.equal(tile.props.className.includes('is-over'), true)
  const detail = cardById(tree(), 'local-models-detail')
  const expected = formatErrorMessage(ERROR_CODES.VRAM_INSUFFICIENT, { estimatedMiB: 9000, freeMiB: 7412 })
  assert.ok(textOf(findAll(detail, (n) => n.props && n.props['data-role'] === 'budget-over')[0]).startsWith(expected))
  assert.equal(buttonIn(detail, '启动').props.disabled, true)
})

test('预算提示与建议按钮共用固定槽位：超限切换不增减预算块行数，不挤动滑轨', async () => {
  const client = await bootClient()
  const tree = () => client.tree()
  const detail = () => cardById(tree(), 'local-models-detail')
  const slot = () => findAll(detail(), (n) => n.props && n.props.className === 'dsh-lm-budget-slot')[0]
  const budget = () => findAll(detail(), (n) => n.props && n.props.className === 'dsh-lm-budget')[0]
  const rowCount = () => budget().children.length
  assert.ok(slot(), '可用范围内也有固定槽位')
  assert.equal(slot().children.length, 0)
  const before = rowCount()
  const input = inputById(tree(), 'local-models-ctx-qwen3.5-4b')
  const tiers = String(input.props['data-tiers'] ?? '').split(',').map(Number).filter(Number.isFinite)
  const overTier = tiers[tiers.length - 1]
  assert.ok(overTier !== undefined, '动态档位应含超出 fit_max 的档位')
  callContextChange(input, overTier)
  await flush()
  assert.ok(slot(), '超限时仍是同一固定槽位')
  assert.equal(rowCount(), before, '超限提示与建议按钮不新增预算块行数')
  assert.equal(slot().children.length, 2)
  assert.match(textOf(slot()), /预计超出空闲显存/)
  assert.match(textOf(slot()), /应用建议上下文/)
})

test('运行中模型不做显存预算判定：显示按 PID 实测占用，无预计/超限/建议上下文', async () => {
  const client = await bootClient({
    beforeLoad({ controls }) {
      controls.db.models[0].runtime = { state: 'running', pid: 6648, port: 14972, contextWindow: 20480, startedAt: '2026-12-25T10:00:00Z', lastError: null }
      controls.db.engine.runningModelId = 'qwen3.5-4b'
      controls.db.models[0].budget = {
        running: true,
        measuredTotalMiB: 2210,
        measuredBy: 'pid',
        estimatedMiB: 2210,
        weightsMiB: 1310,
        kvMiB: 420,
        runtimeMiB: 480,
        safetyMiB: 0,
        fits: true,
        strictFits: true,
        headroomMiB: 5941,
        fitContextWindow: 32768,
        suggestedContextWindow: null,
        freeMiB: 1474,
        totalMiB: 8151,
        calibrated: true,
        calibrationSource: 'log',
        note: '按 llama-server 进程实测显存（含部分层 offload 到 CPU 的实际结果）；停止后再按实时空闲估算启动预算。',
      }
    },
  })
  const tree = () => client.tree()
  const tile = findAll(tree(), (n) => n.type === 'button' && n.props['data-model-id'] === 'qwen3.5-4b')[0]
  const detail = cardById(tree(), 'local-models-detail')
  const detailText = textOf(detail)
  assert.match(textOf(tile), /实测占用 2210 MiB/)
  assert.equal(textOf(tile).includes('超限'), false)
  assert.equal(tile.props.className.includes('is-over'), false)
  assert.equal(findAll(detail, (n) => n.props && n.props['data-role'] === 'budget-running').length, 1)
  assert.match(detailText, /运行中 · 实测占用 2210 MiB（27%）/)
  assert.match(detailText, /已用 2210 MiB \/ 空闲 1474 MiB \/ 总计 8151 MiB/)
  assert.match(detailText, /权重 1310 MiB · KV 420 MiB · 计算与运行 480 MiB = 实测占用 2210 MiB · 其他占用 4467 MiB · 空闲 1474 MiB · 总计 8151 MiB/)
  assert.match(detailText, /按 llama-server 进程实测显存/)
  const runningBlock = findAll(detail, (n) => n.props && n.props['data-role'] === 'budget-running')[0]
  const runningBar = findAll(runningBlock, (n) => n.props && n.props.className === 'dsh-lm-track')[0]
  assert.match(runningBar.props['aria-label'], /显存使用情况：权重 \/ KV \/ 计算与运行 \/ 其他占用 \/ 空闲/)
  assert.equal(findAll(runningBlock, (n) => n.props && String(n.props.className).includes('dsh-lm-seg other')).length, 1)
  assert.equal(findAll(runningBlock, (n) => n.props && String(n.props.className).includes('dsh-lm-seg safety')).length, 0, '运行中实测值已含真实开销，不再叠安全余量段')
  assert.equal(detailText.includes('预计 '), false, '运行中不再显示静态预计显存')
  assert.equal(detailText.includes('超出可用显存'), false, '运行中可用显存=空闲+实测占用，不得把正在跑的 32K 判成超限')
  assert.equal(detailText.includes('可用显存不足以容纳 4K'), false)
  assert.equal(detailText.includes('应用建议上下文'), false)
  assert.equal(findAll(detail, (n) => n.props && n.props['data-role'] === 'budget-over').length, 0)
  assert.equal(findAll(detail, (n) => n.props && n.props['data-role'] === 'ctx-preview-note').length, 0)
  // 后端 /state 对运行中模型按实测占用计算：estimatedMiB = PID 实测（或实测校准回退）
  const serverSource = await (await import('node:fs/promises')).readFile(new URL('../lib/manager.js', import.meta.url), 'utf8')
  assert.match(serverSource, /const isActive = runtime\.state === 'running' \|\| runtime\.state === 'starting' \|\| runtime\.state === 'stopping'/)
  assert.match(serverSource, /isActive\s*\?\s*\(\(\) => \{/)
  assert.match(serverSource, /measuredBy: measuredTotalMiB !== null \&\& measuredTotalMiB !== undefined \? 'pid'/)
})

test('导入向导：浏览文件与拖拽自动填路径（GGUF / mmproj 分流）', async () => {
  const client = await bootClient()
  const tree = () => client.tree()
  const dialog = () => findAll(tree(), (n) => n.props && n.props['data-role'] === 'import-wizard')[0]
  findAll(tree(), (n) => n.type === 'button' && n.props.className === 'dsh-lm-tile-add')[0].props.onClick()
  await flush()
  inputById(tree(), 'import-gguf-file').props.onChange({ target: { files: [{ path: 'D:/models/picked.gguf' }] } })
  await flush()
  assert.equal(inputById(tree(), 'import-gguf-path').props.value, 'D:/models/picked.gguf')

  const dz = findAll(dialog(), (n) => n.props && n.props['data-role'] === 'import-dropzone')[0]
  assert.ok(dz, '应有拖拽区')
  dz.props.onDrop({
    preventDefault() {},
    dataTransfer: { files: [{ path: 'D:/models/drop-model.gguf' }, { path: 'D:/models/mmproj-drop.gguf' }] },
  })
  await flush()
  assert.equal(inputById(tree(), 'import-gguf-path').props.value, 'D:/models/drop-model.gguf')
  assert.equal(inputById(tree(), 'import-mmproj-path').props.value, 'D:/models/mmproj-drop.gguf')
})

test('导入向导：检查时后端自动探测同目录 mmproj，确认页显示提示并随导入提交', async () => {
  const client = await bootClient({ beforeLoad({ controls }) { controls.autoMmproj = 'D:/models/demo-mmproj.gguf' } })
  const tree = () => client.tree()
  const dialog = () => findAll(tree(), (n) => n.props && n.props['data-role'] === 'import-wizard')[0]
  findAll(tree(), (n) => n.type === 'button' && n.props.className === 'dsh-lm-tile-add')[0].props.onClick()
  await flush()
  callChange(inputById(tree(), 'import-gguf-path'), 'D:/models/demo-7b.gguf')
  await flush()
  buttonIn(dialog(), '检查文件').props.onClick()
  await flush()
  const note = findAll(dialog(), (n) => n.props && n.props['data-role'] === 'import-auto-mmproj')[0]
  assert.ok(note, '确认页应显示同目录自动探测提示')
  assert.match(textOf(note), /D:\/models\/demo-mmproj\.gguf/)
  assert.match(textOf(dialog()), /视觉/)
  buttonIn(dialog(), '开始导入').props.onClick()
  await flush()
  const importReq = client.controls.requests.filter((r) => r.route === 'models-import').at(-1)
  assert.equal(importReq.body.mmprojPath, 'D:/models/demo-mmproj.gguf')
})

test('高级设置：mmproj 绑定与视觉勾选/运行中保存确认', async () => {
  const client = await bootClient()
  const lane = mountAdvanced(client)
  const laneTree = () => lane.tree()
  assert.match(lane.text(), /视觉模型（需要 mmproj）/)
  assert.ok(findAll(laneTree(), (n) => n.props && n.props.className === 'dsh-lm-adv-block').length > 0)
  assert.match(lane.text(), /已绑定：C:\/models\/mmproj\.gguf/)
  const visionInput = () => inputById(laneTree(), 'local-models-adv-qwen3.5-4b-vision')
  assert.equal(visionInput().props.checked, true)
  assert.equal(visionInput().props.disabled, false)

  // 历史绑定失效且未启用视觉：允许纯文本使用，可一键解除绑定
  const form0 = lane.props.form
  const model0 = lane.props.model
  lane.update({
    model: { ...lane.props.model, mmprojExists: false },
    form: { ...form0, mmproj: 'C:/old.gguf', vision: false },
  })
  assert.ok(findAll(laneTree(), (n) => n.props && n.props['data-role'] === 'mmproj-invalid-legacy').length > 0)
  assert.equal(visionInput().props.disabled, true, '无有效 mmproj 时禁止勾选视觉')
  let changed = null
  lane.update({ onChange: (next) => { changed = next } })
  buttonIn(laneTree(), '解除绑定').props.onClick()
  assert.equal(changed.mmproj, '')
  assert.equal(changed.vision, false)

  // 已启用视觉但绑定失效：显示错误并禁用保存
  lane.update({ form: { ...form0, mmproj: 'C:/old.gguf', vision: true } })
  assert.ok(findAll(laneTree(), (n) => n.props && n.props['data-role'] === 'mmproj-invalid').length > 0)
  assert.equal(buttonIn(laneTree(), '保存高级设置').props.disabled, true)
  assert.match(buttonIn(laneTree(), '保存高级设置').props.title, /已绑定的 mmproj 文件不存在/)

  // 运行中的模型：保存需二次确认，取消可退回
  const saved = []
  lane.update({
    model: { ...model0, runtime: { ...model0.runtime, state: 'running' } },
    form: form0,
    onSave: (patch) => { saved.push(patch) },
  })
  const runningSave = () => buttonIn(laneTree(), '保存并停止模型')
  assert.equal(runningSave().props.title, '保存会先停止正在运行的模型')
  assert.match(lane.text(), /模型正在运行：保存会先停止它，下次启动按新参数生效。/)
  runningSave().props.onClick()
  await flush()
  const confirmButton = buttonIn(laneTree(), '确认保存并停止模型')
  assert.match(lane.text(), /再点一次确认：保存会先停止运行中的模型。/)
  buttonIn(laneTree(), '取消').props.onClick()
  await flush()
  assert.equal(buttonIn(laneTree(), '保存并停止模型').props.disabled, false)
  buttonIn(laneTree(), '保存并停止模型').props.onClick()
  await flush()
  buttonIn(laneTree(), '确认保存并停止模型').props.onClick()
  await flush()
  assert.equal(saved.length, 1)
  assert.equal(saved[0].mmproj, 'C:/models/mmproj.gguf')
  assert.equal(saved[0].vision, true)
  assert.ok(confirmButton)
})

function advancedEditor(tree) {
  const hit = findAll(tree, (n) => typeof n.type === 'function' && /ModelAdvancedEditor/.test(n.type.name || ''))[0]
  assert.ok(hit, '高级设置组件应出现在详情节点中')
  return hit
}

// mini React 不递归函数组件；高级设置编辑器单独挂载即可对其渲染子树做行为断言。
function mountAdvanced(client, overrides = {}) {
  const element = advancedEditor(client.tree())
  const props = { ...element.props, ...overrides }
  const view = client.mini.mount(element.type, props)
  return {
    props,
    view,
    tree: () => view.tree(),
    text: () => textOf(view.tree()),
    update(patch) {
      Object.assign(props, patch)
      view.rerender(props)
    },
  }
}

async function markAllDirty(client) {
  const tree = () => client.tree()
  callContextChange(inputById(tree(), 'local-models-ctx-qwen3.5-4b'), '16384')
  callCheck(toolInput(tree(), 'dsh_browser_click'), true)
  await flush()
  const adv = advancedEditor(tree())
  adv.props.onChange({ ...adv.props.form, name: '改名-4B' })
  await flush()
  assert.match(roleText(tree(), 'whitelist-status'), /上下文、高级模型设置、白名单/)
}

function unsavedDialog(client) {
  return findAll(client.tree(), (n) => n.props && n.props['data-role'] === 'unsaved-dialog')[0]
}

test('三草稿同时脏：一次弹窗列出全部，保存并继续一次提交上下文+高级设置+白名单，再执行动作', async () => {
  const client = await bootClient()
  const tree = () => client.tree()
  await markAllDirty(client)
  buttonIn(cardById(tree(), 'local-models-detail'), '启动').props.onClick()
  await flush()
  let dlg = unsavedDialog(client)
  assert.ok(dlg)
  assert.match(textOf(dlg), /上下文、高级模型设置、白名单/)
  buttonIn(dlg, '保存并继续').props.onClick()
  await flush()
  const routes = client.controls.requests.map((r) => r.route)
  const saveModel = client.controls.requests.filter((r) => r.route === 'save-model').at(-1)
  const saveSettings = client.controls.requests.filter((r) => r.route === 'save-settings').at(-1)
  assert.equal(saveModel.body.model.id, 'qwen3.5-4b')
  assert.equal(saveModel.body.model.contextWindow, 16384)
  assert.equal(saveModel.body.model.name, '改名-4B')
  assert.equal(saveSettings.body.toolProfiles['qwen3.5-4b'].allow.includes('dsh_browser_click'), true)
  assert.ok(routes.indexOf('start') > routes.indexOf('save-model'))
  assert.equal(client.controls.db.models[1].contextWindow, 32768, '不串改其他模型')
  assert.equal(findAll(tree(), (n) => n.props && n.props['data-role'] === 'unsaved-dialog').length, 0)
})

test('切卡/刷新/启动 × 取消/放弃/保存 九条分支，且草稿按模型归属不串', async () => {
  const actions = ['start', 'switch', 'refresh']
  const branches = ['cancel', 'discard', 'save']
  for (const action of actions) {
    for (const branch of branches) {
      const client = await bootClient()
      const tree = () => client.tree()
      await markAllDirty(client)
      const stateBefore = client.controls.requests.filter((r) => r.route === 'state').length
      if (action === 'start') buttonIn(cardById(tree(), 'local-models-detail'), '启动').props.onClick()
      else if (action === 'switch') {
        const tile = findAll(tree(), (n) => n.type === 'button' && n.props['data-model-id'] === 'qwen3.5-9b')[0]
        tile.props.onClick()
      } else buttonByText(tree(), '刷新').props.onClick()
      await flush()
      const dlg = unsavedDialog(client)
      assert.ok(dlg, `${action}/${branch} 应弹未保存拦截`)
      buttonIn(dlg, branch === 'cancel' ? '取消' : branch === 'discard' ? '放弃改动' : '保存并继续').props.onClick()
      await flush()

      const saves = client.controls.requests.filter((r) => r.route === 'save-model' || r.route === 'save-settings')
      const started = client.controls.requests.filter((r) => r.route === 'start').length > 0
      const switched = findAll(tree(), (n) => n.type === 'button' && n.props['data-model-id'] === 'qwen3.5-9b')[0].props.className.includes('is-active')
      const refreshed = client.controls.requests.filter((r) => r.route === 'state').slice(stateBefore).some((r) => r.body && r.body.force === true)
      const executed = action === 'start' ? started : action === 'switch' ? switched : refreshed
      assert.equal(executed, branch !== 'cancel', `${action}/${branch} 动作执行不符`)
      assert.equal(saves.length > 0, branch === 'save', `${action}/${branch} 保存调用不符`)

      if (action === 'start') {
        assert.equal(ctxTokens(tree()), branch === 'discard' ? 32768 : 16384, `${action}/${branch} 上下文草稿不符`)
      } else if (action === 'switch') {
        if (branch === 'cancel') {
          assert.equal(ctxTokens(tree()), 16384, '取消后仍留在原模型且草稿保留')
        } else {
          assert.equal(ctxTokens(tree()), 32768, '9B 草稿不能串入 4B 的值')
          const back = findAll(tree(), (n) => n.type === 'button' && n.props['data-model-id'] === 'qwen3.5-4b')[0]
          back.props.onClick()
          await flush()
          assert.equal(unsavedDialog(client), undefined, '切回原模型不应再弹拦截')
          assert.equal(ctxTokens(tree()), branch === 'discard' ? 32768 : 16384)
        }
      } else {
        assert.equal(ctxTokens(tree()), branch === 'discard' ? 32768 : 16384)
      }
    }
  }
})

test('拖拽分流：非 .gguf 报错/忽略，分片模型只取第一片并提示，mmproj 同步填入', async () => {
  const client = await bootClient()
  const tree = () => client.tree()
  const dialog = () => findAll(tree(), (n) => n.props && n.props['data-role'] === 'import-wizard')[0]
  findAll(tree(), (n) => n.type === 'button' && n.props.className === 'dsh-lm-tile-add')[0].props.onClick()
  await flush()
  const dz = () => findAll(dialog(), (n) => n.props && n.props['data-role'] === 'import-dropzone')[0]
  const drop = (files) => {
    dz().props.onDrop({ preventDefault() {}, dataTransfer: { files } })
    return flush()
  }
  const note = () => findAll(tree(), (n) => n.props && n.props['data-role'] === 'import-drop-note')[0]

  await drop([{ path: 'D:/models/readme.txt' }])
  assert.match(textOf(dialog()), /仅支持 \.gguf 文件/)
  assert.equal(inputById(tree(), 'import-gguf-path').props.value, '')

  await drop([{ path: 'D:/models/m-00003-of-00004.gguf' }, { path: 'D:/models/m-00001-of-00004.gguf' },
    { path: 'D:/models/m-00002-of-00004.gguf' }, { path: 'D:/models/m-00004-of-00004.gguf' },
    { path: 'D:/models/m-mmproj.gguf' }, { path: 'D:/models/notes.txt' }])
  assert.equal(inputById(tree(), 'import-gguf-path').props.value, 'D:/models/m-00001-of-00004.gguf')
  assert.equal(inputById(tree(), 'import-mmproj-path').props.value, 'D:/models/m-mmproj.gguf')
  assert.match(textOf(note()), /分片模型已选第一片.*共 4 片/)
  assert.match(textOf(note()), /已忽略非 \.gguf 文件：notes\.txt/)
})

test('mmproj 文件失效：标红且禁用启动/保存，重新选择后可保存并启动', async () => {
  const client = await bootClient({
    beforeLoad({ controls }) {
      controls.db.models[0].mmprojExists = false
    },
  })
  const tree = () => client.tree()
  const detail = () => cardById(tree(), 'local-models-detail')
  assert.equal(buttonIn(detail(), '启动').props.disabled, true)
  assert.match(textOf(findAll(detail(), (n) => n.props && n.props['data-role'] === 'mmproj-missing')[0]), /已绑定的 mmproj 文件不存在/)

  // 只改上下文时，保存并继续应被拒绝
  callContextChange(inputById(tree(), 'local-models-ctx-qwen3.5-4b'), '16384')
  await flush()
  buttonIn(detail(), '启动').props.onClick()
  await flush()
  buttonIn(unsavedDialog(client), '保存并继续').props.onClick()
  await flush()
  assert.match(client.text(), /已绑定的 mmproj 文件不存在/)
  assert.equal(client.controls.requests.filter((r) => r.route === 'save-model').length, 0)
  assert.equal(client.controls.requests.filter((r) => r.route === 'start').length, 0)

  // 重新选择 mmproj 后，保存并继续放行
  const adv = advancedEditor(tree())
  adv.props.onChange({ ...adv.props.form, mmproj: 'C:/models/mmproj-new.gguf' })
  await flush()
  buttonIn(detail(), '启动').props.onClick()
  await flush()
  buttonIn(unsavedDialog(client), '保存并继续').props.onClick()
  await flush()
  const saved = client.controls.requests.filter((r) => r.route === 'save-model').at(-1)
  assert.equal(saved.body.model.mmproj, 'C:/models/mmproj-new.gguf')
  assert.ok(client.controls.requests.some((r) => r.route === 'start'))
})

test('显存实时性：聚焦/可见/手动刷新强制重探测并防抖；前后端超限与 mmproj 文案统一', async () => {
  const client = await bootClient()
  const tree = () => client.tree()
  const forceStates = () => client.controls.requests.filter((r) => r.route === 'state' && r.body && r.body.force === true)
  const before = forceStates().length
  client.sandbox.listeners.focus[0]()
  await flush()
  assert.equal(forceStates().length, before + 1, '窗口聚焦应强制刷新 GPU 状态')

  client.sandbox.document.hidden = true
  client.sandbox.listeners.focus[0]()
  await flush()
  assert.equal(forceStates().length, before + 1, '隐藏时不刷新')
  client.sandbox.document.hidden = false
  client.sandbox.document.listeners.visibilitychange[0]()
  await flush()
  assert.equal(forceStates().length, before + 1, '短时内聚焦/可见连续触发应防抖')
  buttonByText(tree(), '刷新').props.onClick()
  await flush()
  assert.equal(forceStates().length, before + 1, '短时内手动刷新也不重复强制探测')

  client.controls.setClockOffset(5000)
  client.sandbox.document.listeners.visibilitychange[0]()
  await flush()
  assert.equal(forceStates().length, before + 2, '超过防抖间隔后可见应强制刷新')

  client.controls.setClockOffset(10000)
  buttonByText(tree(), '刷新').props.onClick()
  await flush()
  assert.equal(forceStates().length, before + 3, '超过防抖间隔后手动刷新应强制刷新')

  // 文案由 lib/error-codes.js 单一来源维护，客户端按错误码套用 /state 下发的模板。
  const serverSource = fs.readFileSync(fileURLToPath(new URL('../lib/manager.js', import.meta.url)), 'utf8')
  // 共享错误码契约：前后端都引用 lib/error-codes.js 的同一组 code（文案模板经 /state 下发）；
  // 不再绑定内部函数名（如 serverErrorText / attachErrorInfo），行为由上方超限/部分失败用例覆盖。
  assert.ok(clientSource.includes('ERROR_CODES.VRAM_INSUFFICIENT'))
  assert.ok(clientSource.includes('ERROR_CODES.MMPROJ_MISSING'))
  assert.ok(serverSource.includes('ERROR_CODES.VRAM_INSUFFICIENT'))
  assert.ok(serverSource.includes('ERROR_CODES.MMPROJ_MISSING'))
  // 允许多模型并行：启动前不得再停旧模型，只按此刻实时空闲显存校验新模型
  assert.equal(serverSource.includes('await stopOtherModels(id)'), false, 'start() 不再先停旧模型')
  assert.ok(
    serverSource.indexOf('invalidateGpuCache()') < serverSource.indexOf('const evaluateStartBudget = async () =>'),
    'start() 实时探测前清 GPU 缓存',
  )
  assert.ok(
    serverSource.indexOf('const evaluateStartBudget = async () =>') < serverSource.indexOf('await evaluateStartBudget()'),
    'start() 预算校验复用与面板同口径的评估（静态估算 + 实测曲线覆盖）',
  )
  assert.match(serverSource, /estimateModelVram\(model, gpuNow, \{ calibration \}\)[\s\S]{0,200}probeBudgetOverlay\(model, probeResults, caps, basisNow, base\)/, '启动校验应用实测曲线覆盖，避免面板可容纳却启动报不足')
  assert.equal(serverSource.includes('idleFreeMiB'), false, '不再把运行中模型估算占用加回空闲')
  // 模型启停后必须清 GPU 探测缓存并等显存释放再重探，否则「已停止」状态仍读到运行时的旧低空闲
  assert.ok(serverSource.includes('invalidateGpuCache()'), '启停后清 GPU 5 秒缓存')
  assert.ok(serverSource.includes('stopWithGpuSettle('), '停止后按基线轮询等显存释放并强制重探测')
})

test('部分保存失败：save-model 成功、save-settings 失败时提示部分失败并保留白名单草稿', async () => {
  const client = await bootClient()
  const tree = () => client.tree()
  await markAllDirty(client)
  client.controls.failNext = { route: 'save-settings', kind: 'ok', message: '白名单写入失败' }
  buttonIn(cardById(tree(), 'local-models-detail'), '启动').props.onClick()
  await flush()
  buttonIn(unsavedDialog(client), '保存并继续').props.onClick()
  await flush()
  assert.match(client.text(), /部分保存失败：上下文、高级模型设置已保存/)
  assert.match(client.text(), /白名单写入失败/)
  assert.equal(client.controls.db.models[0].contextWindow, 16384)
  assert.match(roleText(tree(), 'whitelist-status'), /有未保存改动：白名单/)
  assert.equal(client.controls.requests.filter((r) => r.route === 'start').length, 0)
})

test('mmproj 失效出口：解除绑定按纯文本使用；未启用视觉的历史失效绑定不拦截', async () => {
  // 1) 历史绑定过但 vision=false：不禁用启动、不拦截保存
  const legacy = await bootClient({
    beforeLoad({ controls }) {
      controls.db.models[0].vision = false
      controls.db.models[0].mmprojExists = false
    },
  })
  const t1 = () => legacy.tree()
  assert.equal(buttonIn(cardById(t1(), 'local-models-detail'), '启动').props.disabled, false)
  assert.ok(findAll(t1(), (n) => n.props && n.props['data-role'] === 'mmproj-missing-legacy'))
  callContextChange(inputById(t1(), 'local-models-ctx-qwen3.5-4b'), '16384')
  await flush()
  buttonIn(cardById(t1(), 'local-models-detail'), '启动').props.onClick()
  await flush()
  buttonIn(unsavedDialog(legacy), '保存并继续').props.onClick()
  await flush()
  assert.equal(legacy.controls.db.models[0].contextWindow, 16384)
  assert.ok(legacy.controls.requests.some((r) => r.route === 'start'))

  // 2) vision=true 且 mmproj 失效：取消视觉绑定并清空 mmproj 后可保存并启动
  const client = await bootClient({
    beforeLoad({ controls }) {
      controls.db.models[0].mmprojExists = false
    },
  })
  const tree = () => client.tree()
  const adv = advancedEditor(tree())
  adv.props.onChange({ ...adv.props.form, mmproj: '', vision: false })
  await flush()
  assert.match(roleText(tree(), 'whitelist-status'), /有未保存改动：高级模型设置/)
  buttonIn(cardById(tree(), 'local-models-detail'), '启动').props.onClick()
  await flush()
  buttonIn(unsavedDialog(client), '保存并继续').props.onClick()
  await flush()
  const saved = client.controls.requests.filter((r) => r.route === 'save-model').at(-1)
  assert.equal(saved.body.model.mmproj, null)
  assert.equal(saved.body.model.vision, false)
  assert.ok(client.controls.requests.some((r) => r.route === 'start'))
})

test('自动探测与明确清空：多候选/软链提示；取消视觉或清空后不再回填 mmproj', async () => {
  const client = await bootClient({
    beforeLoad({ controls }) {
      controls.autoMmproj = 'D:/models/demo-mmproj-a.gguf'
      controls.autoMmprojCandidates = ['D:/models/demo-mmproj-a.gguf', 'D:/models/demo-mmproj-b.gguf']
      controls.autoMmprojSkippedSymlinks = ['demo-mmproj-link.gguf']
    },
  })
  const tree = () => client.tree()
  const dialog = () => findAll(tree(), (n) => n.props && n.props['data-role'] === 'import-wizard')[0]
  const openAndInspect = async () => {
    findAll(tree(), (n) => n.type === 'button' && n.props.className === 'dsh-lm-tile-add')[0].props.onClick()
    await flush()
    callChange(inputById(tree(), 'import-gguf-path'), 'D:/models/demo-7b.gguf')
    await flush()
    buttonIn(dialog(), '检查文件').props.onClick()
    await flush()
  }
  await openAndInspect()
  const note = findAll(dialog(), (n) => n.props && n.props['data-role'] === 'import-auto-mmproj')[0]
  assert.match(textOf(note), /2 个候选/)
  assert.match(textOf(note), /符号链接已跳过/)
  const effective = () => textOf(findAll(dialog(), (n) => n.props && n.props['data-role'] === 'import-effective-mmproj')[0])
  assert.match(effective(), /当前将启用视觉：D:\/models\/demo-mmproj-a\.gguf/)
  const toggle = inputById(tree(), 'import-use-auto-mmproj')
  assert.equal(toggle.props.checked, true)
  assert.ok(inputById(tree(), 'import-step2-mmproj-file'), '确认页应可手动选择 mmproj')

  // 取消视觉：导入请求不带 mmprojPath，且不再自动探测
  callChange(toggle, false)
  await flush()
  assert.match(effective(), /当前按纯文本导入（不启用视觉）/)
  buttonIn(dialog(), '开始导入').props.onClick()
  await flush()
  const importReq = client.controls.requests.filter((r) => r.route === 'models-import').at(-1)
  assert.equal(importReq.body.mmprojPath, undefined)
  assert.equal(importReq.body.autoDetectMmproj, false)

})

test('明确清空 mmproj 路径：检查与导入都关闭自动探测，不回填', async () => {
  const client = await bootClient({ beforeLoad({ controls }) { controls.autoMmproj = 'D:/models/demo-mmproj.gguf' } })
  const tree = () => client.tree()
  const dialog = () => findAll(tree(), (n) => n.props && n.props['data-role'] === 'import-wizard')[0]
  findAll(tree(), (n) => n.type === 'button' && n.props.className === 'dsh-lm-tile-add')[0].props.onClick()
  await flush()
  callChange(inputById(tree(), 'import-gguf-path'), 'D:/models/demo-7b.gguf')
  callChange(inputById(tree(), 'import-mmproj-path'), 'D:/models/tmp.gguf')
  await flush()
  callChange(inputById(tree(), 'import-mmproj-path'), '')
  await flush()
  buttonIn(dialog(), '检查文件').props.onClick()
  await flush()
  const inspectReq = client.controls.requests.filter((r) => r.route === 'models-inspect').at(-1)
  assert.equal(inspectReq.body.autoDetectMmproj, false)
  assert.equal(findAll(dialog(), (n) => n.props && n.props['data-role'] === 'import-auto-mmproj').length, 0)
  assert.match(textOf(findAll(dialog(), (n) => n.props && n.props['data-role'] === 'import-effective-mmproj')[0]), /当前按纯文本导入/)
  buttonIn(dialog(), '开始导入').props.onClick()
  await flush()
  const importReq = client.controls.requests.filter((r) => r.route === 'models-import').at(-1)
  assert.equal(importReq.body.mmprojPath, undefined)
  assert.equal(importReq.body.autoDetectMmproj, false)
})

test('解除绑定后的库内模型：重新检查同一 GGUF 时关闭自动探测，不填回 mmproj', async () => {
  const client = await bootClient({
    beforeLoad({ controls }) {
      controls.autoMmproj = 'D:/models/demo-mmproj.gguf'
      controls.db.models[0].mmproj = null
      controls.db.models[0].vision = false
    },
  })
  const tree = () => client.tree()
  const dialog = () => findAll(tree(), (n) => n.props && n.props['data-role'] === 'import-wizard')[0]
  findAll(tree(), (n) => n.type === 'button' && n.props.className === 'dsh-lm-tile-add')[0].props.onClick()
  await flush()
  callChange(inputById(tree(), 'import-gguf-path'), client.controls.db.models[0].gguf)
  await flush()
  buttonIn(dialog(), '检查文件').props.onClick()
  await flush()
  const inspectReq = client.controls.requests.filter((r) => r.route === 'models-inspect').at(-1)
  assert.equal(inspectReq.body.autoDetectMmproj, false)
  assert.equal(findAll(dialog(), (n) => n.props && n.props['data-role'] === 'import-auto-mmproj').length, 0)
})

test('分片拖入非第一片：定位同组第一片并提示检查全部分片', async () => {
  const client = await bootClient()
  const tree = () => client.tree()
  const dialog = () => findAll(tree(), (n) => n.props && n.props['data-role'] === 'import-wizard')[0]
  findAll(tree(), (n) => n.type === 'button' && n.props.className === 'dsh-lm-tile-add')[0].props.onClick()
  await flush()
  const dz = findAll(dialog(), (n) => n.props && n.props['data-role'] === 'import-dropzone')[0]
  dz.props.onDrop({
    preventDefault() {},
    dataTransfer: { files: [{ path: 'D:/models/qwen-00002-of-00003.gguf' }] },
  })
  await flush()
  assert.equal(inputById(tree(), 'import-gguf-path').props.value, 'D:/models/qwen-00001-of-00003.gguf')
  assert.match(textOf(findAll(dialog(), (n) => n.props && n.props['data-role'] === 'import-drop-note')[0]), /拖入的是第 2 片.*已定位同组第一片.*全部分片是否完整/)
})

test('手动刷新在节流窗口内：给出已刷新状态提示而非静默', async () => {
  const client = await bootClient()
  const tree = () => client.tree()
  client.sandbox.listeners.focus[0]()
  await flush()
  buttonByText(tree(), '刷新').props.onClick()
  await flush()
  assert.match(client.text(), /已刷新状态.*节流窗口内/)
})

test('部分保存失败带错误码时：嵌入文案走共享 formatErrorMessage 模板', async () => {
  const client = await bootClient()
  const tree = () => client.tree()
  await markAllDirty(client)
  const params = { estimatedMiB: 9000, freeMiB: 7412 }
  client.controls.failNext = {
    route: 'save-settings',
    kind: 'ok',
    message: 'raw backend error',
    code: ERROR_CODES.VRAM_INSUFFICIENT,
    params,
  }
  buttonIn(cardById(tree(), 'local-models-detail'), '启动').props.onClick()
  await flush()
  const dlg = unsavedDialog(client)
  buttonIn(dlg, '保存并继续').props.onClick()
  await flush()
  const text = client.text()
  assert.match(text, /部分保存失败/)
  assert.ok(text.includes(formatErrorMessage(ERROR_CODES.VRAM_INSUFFICIENT, params)), '部分失败提示应使用共享模板文案')
  assert.equal(text.includes('raw backend error'), false)
})

test('上下文动态档位：按 fit_max / native_max 生成，自定义不吸附且保存生效', async () => {
  const client = await bootClient()
  const tree = () => client.tree()
  const detail = () => cardById(tree(), 'local-models-detail')
  const input = () => inputById(tree(), 'local-models-ctx-qwen3.5-4b')
  const custom = () => inputById(tree(), 'local-models-ctx-custom-qwen3.5-4b')
  const tiers = () => String(input().props['data-tiers']).split(',').map(Number)
  assert.equal(input().props.type, 'range')
  assert.equal(input().props.min, 0)
  assert.equal(Number(input().props.max), tiers().length - 1)
  assert.ok(tiers().length >= 10 && tiers().length <= 18, '动态档位控制在 10–18 档')
  assert.equal(tiers()[0], 4096)
  assert.equal(tiers().at(-1), 327680, '原生 256K 之后保留一档扩展展示')
  assert.ok(tiers().includes(16384) && tiers().includes(32768) && tiers().includes(262144))
  assert.equal(Number(input().props.value), tiers().indexOf(32768))
  assert.match(roleText(tree(), 'ctx-value'), /32K（32,768）/)
  // 自定义输入 32769 按 256 归一到 32768，不产生 off-by-one 脏值
  callChange(custom(), '32769')
  await flush()
  assert.equal(custom().props.value, '32768')
  assert.equal(findAll(detail(), (n) => n.props && n.props['data-role'] === 'ctx-dirty').length, 0)

  buttonIn(detail(), '4K').props.onClick()
  await flush()
  assert.equal(Number(input().props.value), tiers().indexOf(4096))
  assert.equal(ctxTokens(tree()), 4096)

  callChange(custom(), '262144')
  await flush()
  assert.match(roleText(tree(), 'ctx-value'), /256K（262,144）/)
  buttonIn(detail(), '保存').props.onClick()
  await flush()
  assert.equal(client.controls.db.models[0].contextWindow, 262144)

  callChange(custom(), '1048576')
  await flush()
  assert.match(roleText(tree(), 'ctx-value'), /1M（1,048,576）/)
  buttonIn(detail(), '保存').props.onClick()
  await flush()
  assert.equal(client.controls.db.models[0].contextWindow, 1048576)
})

test('模型卡片对齐：标题行只放名称与可容纳/超限徽标，状态与统计各占固定行', async () => {
  const client = await bootClient()
  const tiles = findAll(client.tree(), (n) => n.props && n.props['data-model-id'])
  assert.equal(tiles.length, 3)
  for (const tile of tiles) {
    const head = findAll(tile, (n) => n.props && n.props.className === 'dsh-lm-tile-head')[0]
    const meta = findAll(tile, (n) => n.props && n.props.className === 'dsh-lm-tile-meta')[0]
    const stat = findAll(tile, (n) => n.props && n.props.className && n.props.className.includes('dsh-lm-tile-stat'))[0]
    assert.ok(head && meta && stat)
    assert.equal(findAll(head, (n) => n.props && n.props.className && String(n.props.className).startsWith('dsh-lm-pill')).length, 1, '标题行只有一个显存徽标')
    assert.equal(findAll(meta, (n) => n.props && n.props.className && String(n.props.className).startsWith('dsh-lm-pill')).length, 1, '状态胶囊固定在第二行')
    assert.match(textOf(stat), /· 预计 \d+ MiB/)
  }
  assert.match(clientSource, /\.dsh-lm-tile-head \{[^}]*height: 22px/)
  assert.match(clientSource, /\.dsh-lm-model-tile \{[^}]*min-height: 108px/)
})

test('显存预算条分段堆叠：权重 / KV / 计算与运行 / 安全余量四段', async () => {
  const client = await bootClient()
  const track = findAll(client.tree(), (n) => n.props && n.props.className === 'dsh-lm-track')[0]
  assert.ok(track)
  assert.deepEqual(findAll(track, (n) => n.props && n.props.className && n.props.className.includes('dsh-lm-seg')).map((n) => n.props.className),
    ['dsh-lm-seg weights', 'dsh-lm-seg kv', 'dsh-lm-seg runtime', 'dsh-lm-seg safety'])
  assert.match(client.text(), /权重 \d+ MiB · KV \d+ MiB · 计算与运行 \d+ MiB（驱动 \d+ \+ 计算 \d+ \+ 视觉 \d+） · 安全余量 \d+ MiB/)
})

test('引擎卡标出当前实际生效引擎；自定义路径弱化；刷新 tooltip 说明作用域', async () => {
  const custom = await bootClient()
  assert.match(custom.text(), /当前实际生效引擎/)
  assert.match(custom.text(), /自定义引擎路径（可选）/)
  assert.match(custom.text(), /自定义路径/)
  assert.equal(inputById(custom.tree(), 'local-models-engine-path').props.value, 'D:/llama-poc/engine/llama-server.exe')
  const refreshTips = findAll(custom.tree(), (n) => n.type === 'button' && String(n.props.title || '').includes('工具清单需发送一条本地模型消息后才会更新'))
  assert.ok(refreshTips.length > 0, '刷新按钮 tooltip 应说明工具清单更新时机')

  const unset = await bootClient({
    beforeLoad({ controls }) {
      controls.db.engine.path = ''
      controls.db.engine.exists = false
    },
  })
  assert.match(unset.text(), /未设置/)
  assert.equal(inputById(unset.tree(), 'local-models-engine-path').props.value, '')
  assert.match(unset.text(), /（未设置）|\(未设置\)/)

  const managed = await bootClient({
    beforeLoad({ controls }) {
      controls.db.engine.path = 'C:/managed/llama-server.exe'
      controls.db.engine.exists = true
      controls.db.engine.managed = [{
        version: 'b13526', backend: 'cuda13.5', label: 'CUDA 13.5',
        dirName: 'b13526-cuda13.5-x64', dir: 'C:/managed',
        exePath: 'C:/managed/llama-server.exe', valid: true, installedAt: '2026-12-24T10:00:00.000Z',
      }]
    },
  })
  assert.match(managed.text(), /托管 · CUDA 13\.5/)
  assert.match(managed.text(), /可用/)

  const switcher = await bootClient({
    beforeLoad({ controls }) {
      controls.db.engine.path = 'D:/custom/llama-server.exe'
      controls.db.engine.exists = true
      controls.db.engine.managed = [{
        version: 'b13526', backend: 'cuda13.5', label: 'CUDA 13.5',
        dirName: 'b13526-cuda13.5-x64', dir: 'C:/managed',
        exePath: 'C:/managed/llama-server.exe', valid: true, installedAt: '2026-12-24T10:00:00.000Z',
      }]
    },
  })
  const switchBtn = findAll(switcher.tree(), (n) => n.type === 'button' && String(n.props.title || '').includes('切换为该托管引擎'))[0]
  assert.ok(switchBtn, '托管引擎行应有一键切换按钮')
  switchBtn.props.onClick()
  await flush()
  const switchReq = switcher.controls.requests.filter((req) => req.route === 'save-settings')[0]
  assert.ok(switchReq, '一键切换应保存 enginePath')
  assert.equal(switchReq.body.enginePath, 'C:/managed/llama-server.exe')
  assert.equal(inputById(switcher.tree(), 'local-models-engine-path').props.value, 'C:/managed/llama-server.exe')
  assert.match(switcher.text(), /托管 · CUDA 13\.5/)

  const noGpu = await bootClient({
    beforeLoad({ controls }) { controls.db.gpu = null },
  })
  assert.match(noGpu.text(), /设备：未探测到显存信息/)
  assert.equal(noGpu.text().includes('NVIDIA'), false)
})

test('高级设置布局联动：字段标题/约束/联动由渲染树保证；CSS 网格保持 4 列对齐', async () => {
  const client = await bootClient()
  const lane = mountAdvanced(client)
  const tree = () => lane.tree()
  const prefix = 'local-models-adv-qwen3.5-4b-'
  const id = (key) => prefix + key
  const css = styleText(client.tree())
  assert.match(css, /grid-template-columns: repeat\(4, minmax\(0, 1fr\)\)/)
  // 第一行标签保持单行省略，范围/步进放 title；输入框顶部对齐
  assert.match(css, /\.dsh-lm-field > \.dsh-lm-muted \{[^}]*white-space: nowrap[^}]*text-overflow: ellipsis/)
  assert.match(css, /\.dsh-lm-adv-grid \{[^}]*align-items: start/)
  assert.equal(css.includes('最大输出 tokens（256–32768，步进 256）'), false)

  assert.ok(findAll(tree(), (n) => n.props && n.props.className === 'dsh-lm-adv-grid').length > 0)
  assert.ok(findAll(tree(), (n) => n.props && n.props.className === 'dsh-lm-adv-block').length > 0)
  for (const label of ['显示名', '最大输出 tokens', 'GPU 层数 -ngl', '并行槽数 -np', '思考模式', 'Flash Attention', 'KV 类型', '显存适配']) {
    assert.ok(findAll(tree(), (n) => n.props && n.props.className === 'dsh-lm-muted' && textOf(n) === label).length > 0, `缺少字段标签：${label}`)
  }
  assert.equal(findAll(tree(), (n) => textOf(n).includes('最大输出 tokens（256–32768，步进 256）')).length, 0)
  assert.equal(findAll(tree(), (n) => textOf(n).includes('并行槽数 -np（1–8）')).length, 0)

  const maxTokens = inputById(tree(), id('maxTokens'))
  assert.equal(maxTokens.props.min, 256)
  assert.equal(maxTokens.props.max, 32768)
  assert.equal(maxTokens.props.step, 256)
  assert.equal(maxTokens.props.title, '范围 256–32768，步进 256，默认 4096')
  const parallel = inputById(tree(), id('parallel'))
  assert.equal(parallel.props.title, '范围 1–8，默认 1')
  assert.equal(parallel.props.min, 1)
  assert.equal(parallel.props.max, 8)
  const ngl = () => inputById(tree(), id('ngl'))
  assert.equal(ngl().props.disabled, false)
  assert.equal(ngl().props.title, '范围 0–99，99=全部，默认 99')

  // 开启 --fit 后 -ngl 禁用并改名，title 说明原因
  const form0 = lane.props.form
  lane.update({ form: { ...form0, fit: true } })
  assert.equal(ngl().props.disabled, true)
  assert.equal(ngl().props.title, '已开启自动显存适配 --fit，此项已禁用')
  assert.ok(findAll(tree(), (n) => n.props && n.props.className === 'dsh-lm-muted' && textOf(n) === 'GPU 层数 -ngl（已由 --fit 接管）').length > 0)
  lane.update({ form: form0 })

  // 视觉开启时显示图片 tokens 输入；关闭后隐藏
  const visionBlock = () => findAll(tree(), (n) => n.props && n.props.className === 'dsh-lm-adv-tokens')[0]
  assert.ok(visionBlock())
  for (const key of ['imageMinTokens', 'imageMaxTokens']) {
    const input = inputById(tree(), id(key))
    assert.equal(input.props.min, 0)
    assert.equal(input.props.max, key === 'imageMinTokens' ? 4096 : 8192)
    assert.equal(input.props.step, 256)
    assert.equal(input.props.placeholder, '0')
    assert.match(input.props.title, key === 'imageMinTokens' ? /范围 0–4096，步进 256，默认 0/ : /范围 0–8192，步进 256，默认 0/)
  }
  lane.update({ form: { ...form0, vision: false } })
  assert.equal(visionBlock(), undefined)
  lane.update({ form: form0 })

  // 下拉选项与当前值：思考模式、Flash Attention、KV 类型
  assert.match(textOf(nodeById(tree(), id('thinking'))), /可切换/)
  nodeById(tree(), id('thinking')).props.onClick()
  await flush()
  assert.match(textOf(findAll(tree(), (n) => n.props && n.props.role === 'listbox')[0]), /可切换.*始终思考.*不思考/)
  nodeById(tree(), id('thinking')).props.onClick()
  await flush()
  lane.update({ form: { ...form0, thinking: 'always' } })
  assert.match(textOf(nodeById(tree(), id('thinking'))), /始终思考/)
  lane.update({ form: form0 })
  nodeById(tree(), id('flashAttention')).props.onClick()
  await flush()
  assert.match(textOf(findAll(tree(), (n) => n.props && n.props.role === 'listbox')[0]), /开启.*关闭.*自动/)
  nodeById(tree(), id('flashAttention')).props.onClick()
  await flush()
  assert.match(textOf(nodeById(tree(), id('flashAttention'))), /开启/)
  assert.match(textOf(nodeById(tree(), id('kvType'))), /q8_0（省显存）/)

  const extra = nodeById(tree(), id('extraArgs'))
  assert.match(extra.props.placeholder, /^例如：/)
})


test('上下文档位轨道：动态档位、锚点刻度、原生徽标、推荐最大与扩展区', async () => {
  const client = await bootClient()
  const tree = () => client.tree()
  const detail = () => cardById(tree(), 'local-models-detail')
  const input = () => inputById(tree(), 'local-models-ctx-qwen3.5-4b')
  const custom = () => inputById(tree(), 'local-models-ctx-custom-qwen3.5-4b')
  const tiers = () => String(input().props['data-tiers']).split(',').map(Number)
  const ctxBlock = () => findAll(detail(), (n) => n.props && n.props.className === 'dsh-lm-ctx')[0]
  assert.ok(textOf(detail()).includes('原生 256K'), '标题行显示原生上下文徽标')
  assert.match(roleText(tree(), 'ctx-range-note'), /档位 \d+\/\d+（4K–320K）/)
  assert.match(roleText(tree(), 'ctx-recommend-note'), /推荐最大 256K/)
  assert.ok(textOf(detail()).includes('推荐最大 256K'), '推荐按钮直接显示结果')
  assert.equal(findAll(detail(), (n) => n.props && n.props['data-role'] === 'ctx-preview-note').length, 0, '静止时不显示 KV 预估，只留档位与推荐最大')

  const anchors = findAll(ctxBlock(), (n) => n.props && n.props['data-role'] === 'ctx-anchor')
  assert.deepEqual(anchors.map((n) => n.props['data-tokens']), [4096, 8192, 16384, 32768, 65536, 131072, 262144])
  const dots = findAll(ctxBlock(), (n) => n.props && n.props.className && String(n.props.className).split(' ').includes('dsh-lm-ctx-tick'))
  assert.equal(dots.length, tiers().length)
  assert.equal(dots.filter((d) => String(d.props.className).includes('is-ext')).length, 1, '原生 256K 之后仅 320K 标为扩展档')
  assert.equal(findAll(ctxBlock(), (n) => n.props && n.props.className === 'dsh-lm-ctx-rail').length, 1)
  assert.equal(dots[0].props.style.left, '0%')
  assert.equal(dots.at(-1).props.style.left, '100%')
  assert.equal(dots[3].props.style.left, Math.round((3 / (tiers().length - 1)) * 10000) / 100 + '%', '刻度按动态档位数等距定位')
  assert.match(clientSource, /\.dsh-lm-ctx-tick \{[^}]*position: absolute/)
  assert.match(clientSource, /\.dsh-lm-ctx-tick-dot \{[^}]*box-shadow/)
  assert.match(clientSource, /\.dsh-lm-ctx-track \{[^}]*inset 0 1px 2px/)
  assert.match(clientSource, /\.dsh-lm-range::-webkit-slider-thumb \{[^}]*box-shadow/)
  assert.match(clientSource, /\.dsh-lm-ctx-track \{[^}]*height: 8px/)
  assert.match(clientSource, /\.dsh-lm-range::-webkit-slider-thumb \{[^}]*width: 20px; height: 20px/)
  assert.match(clientSource, /\.dsh-lm-range \{[^}]*height: 32px/)
  assert.match(clientSource, /\.dsh-lm-ctx-tick \{[^}]*top: 32px[^}]*width: 26px; height: 30px[^}]*font-size: 13px/)
  assert.match(clientSource, /\.dsh-lm-ctx-tick-dot \{[^}]*top: -20px[^}]*width: 8px; height: 8px/)
  assert.match(clientSource, /\.dsh-lm-ctx-tick\.is-current \.dsh-lm-ctx-tick-dot \{[^}]*width: 12px; height: 12px/)
  assert.match(clientSource, /\.dsh-lm-ctx-tick-mini \{[^}]*width: 6px; height: 2px/)
  assert.equal(findAll(ctxBlock(), (n) => n.props && n.props.className === 'dsh-lm-ctx-tick-mini').length, tiers().length - findAll(ctxBlock(), (n) => n.props && n.props.className === 'dsh-lm-ctx-tick-label').length)
  assert.ok(findAll(ctxBlock(), (n) => n.props && n.props.className === 'dsh-lm-ctx-tick-label').length >= 5)
  const fill = findAll(ctxBlock(), (n) => n.props && n.props['data-role'] === 'ctx-track-fill')[0]
  const ext = findAll(ctxBlock(), (n) => n.props && n.props['data-role'] === 'ctx-ext-zone')[0]
  assert.ok(fill && fill.props.style.width.endsWith('%'))
  assert.ok(ext && ext.props.style.left.endsWith('%') && ext.props.style.width.endsWith('%'))
  assert.equal(ext.props.style.width, Math.round((100 - (tiers().indexOf(262144) / (tiers().length - 1)) * 100) * 10) / 10 + '%', '原生上限之后为扩展斜纹区')
  assert.match(clientSource, /\.dsh-lm-ctx-ext \{[^}]*repeating-linear-gradient/)

  // 悬停/拖动才显示未保存预估（固定槽位，不挤滑块）
  input().props.onMouseEnter()
  buttonIn(ctxBlock(), '16K').props.onClick()
  await flush()
  assert.equal(ctxTokens(tree()), 16384)
  assert.equal(Number(input().props.value), tiers().indexOf(16384))
  assert.match(roleText(tree(), 'ctx-preview-note'), /未保存预估：按 16K（16,384）计算，KV 约 506 MiB/)
  // 自定义值不在档位时显示独立标记
  callChange(custom(), '19968')
  await flush()
  assert.equal(findAll(ctxBlock(), (n) => n.props && n.props['data-role'] === 'ctx-custom-mark').length, 1)

  // 推荐最大 256K（fit 充足时受原生上限约束）
  buttonByText(detail(), '推荐最大 256K').props.onClick()
  await flush()
  assert.equal(ctxTokens(tree()), 262144)
  assert.equal(findAll(ctxBlock(), (n) => n.props && n.props['data-role'] === 'ctx-custom-mark').length, 0)

  // 超过原生上下文时给出警告（自定义允许输入到 1M）
  callChange(custom(), '524288')
  await flush()
  const warn = findAll(detail(), (n) => n.props && n.props['data-role'] === 'ctx-native-warn')[0]
  assert.ok(warn, '超过原生上下文应显示警告')
  assert.match(textOf(warn), /超过模型原生上下文 256K/)
  assert.ok(textOf(detail()).includes('扩展模式'))
  callChange(custom(), '32768')
  await flush()
  assert.equal(findAll(detail(), (n) => n.props && n.props['data-role'] === 'ctx-native-warn').length, 0)
})

test('上下文自定义精调、撤销与低于最大输出的提示', async () => {
  const client = await bootClient()
  const tree = () => client.tree()
  const detail = () => cardById(tree(), 'local-models-detail')
  const custom = () => inputById(tree(), 'local-models-ctx-custom-qwen3.5-4b')
  assert.equal(custom().props.step, 256)
  assert.equal(custom().props.value, '32768', '默认显示已保存值 32768，不出现 32769')
  assert.match(custom().props.placeholder, /默认 32768/)

  // 输入 32769 会立即按 256 归一到 32768，不会留在界面上形成假改动
  callChange(custom(), '32769')
  await flush()
  assert.equal(inputById(tree(), 'local-models-ctx-custom-qwen3.5-4b').props.value, '32768')
  assert.equal(ctxTokens(tree()), 32768)
  assert.equal(textOf(detail()).includes('未保存改动'), false)

  callChange(custom(), '36000')
  await flush()
  assert.equal(ctxTokens(tree()), 36096, '自定义值按 256 对齐')
  assert.ok(findAll(detail(), (n) => n.props && n.props['data-role'] === 'ctx-custom-badge').length === 1, '显示自定义徽标')
  assert.ok(textOf(detail()).includes('未保存改动'))
  assert.ok(textOf(detail()).includes('撤销'))

  // 撤销恢复为已保存值
  buttonByText(detail(), '撤销').props.onClick()
  await flush()
  assert.equal(ctxTokens(tree()), 32768)

  // 4K 仅够最大输出 4096 → 黄色提示
  callContextChange(inputById(tree(), 'local-models-ctx-qwen3.5-4b'), 4096)
  await flush()
  const warn = findAll(detail(), (n) => n.props && n.props['data-role'] === 'ctx-max-output-warn')[0]
  assert.ok(warn)
  assert.match(textOf(warn), /仅够当前最大输出（4096 tokens）/)
})

function formatCtx(value) {
  return value >= 1024 ? Math.round(value / 1024) + 'K' : String(value)
}

test('运行中修改上下文：按钮变为「保存并停止模型」，需二次确认，可取消', async () => {
  const client = await bootClient({
    beforeLoad({ controls }) {
      controls.db.models[0].runtime = { state: 'running', pid: 4321, port: 18080, contextWindow: 32768, startedAt: '2026-12-23T10:00:00Z', lastError: null }
    },
  })
  const tree = () => client.tree()
  const detail = () => cardById(tree(), 'local-models-detail')
  const saves = () => client.controls.requests.filter((r) => r.route === 'save-model').length
  callContextChange(inputById(tree(), 'local-models-ctx-qwen3.5-4b'), 16384)
  await flush()
  assert.match(textOf(findAll(detail(), (n) => n.props && n.props['data-role'] === 'ctx-stop-hint')[0]), /保存会先停止它/)

  buttonByText(detail(), '保存并停止模型').props.onClick()
  await flush()
  assert.equal(saves(), 0, '首次点击只进入确认，不直接保存')
  assert.match(textOf(findAll(detail(), (n) => n.props && n.props['data-role'] === 'ctx-stop-hint')[0]), /再点一次确认/)
  buttonByText(detail(), '取消').props.onClick()
  await flush()
  assert.equal(saves(), 0)
  assert.equal(buttonsByText(detail(), '保存并停止模型').length, 1, '取消后回到未确认状态')

  buttonByText(detail(), '保存并停止模型').props.onClick()
  await flush()
  buttonByText(detail(), '确认保存并停止模型').props.onClick()
  await flush()
  assert.equal(saves(), 1)
  const req = client.controls.requests.filter((r) => r.route === 'save-model').at(-1)
  assert.equal(req.body.model.contextWindow, 16384)
})

test('导入确认页：显示原生上下文，填写超过原生值时给出警告', async () => {
  const client = await bootClient()
  const tree = () => client.tree()
  const dialog = () => findAll(tree(), (n) => n.props && n.props['data-role'] === 'import-wizard')[0]
  findAll(tree(), (n) => n.type === 'button' && n.props.className === 'dsh-lm-tile-add')[0].props.onClick()
  await flush()
  callChange(inputById(tree(), 'import-gguf-path'), 'D:/models/demo-7b.gguf')
  await flush()
  buttonIn(dialog(), '检查文件').props.onClick()
  await flush()
  const native = findAll(dialog(), (n) => n.props && n.props['data-role'] === 'import-native-ctx')[0]
  assert.match(textOf(native), /原生上下文 128K（131072）/)
  assert.match(textOf(dialog()), /原生上下文 128K（131072）/, '检查结果标签也显示原生上下文')

  callChange(inputById(tree(), 'import-ctx'), '262144')
  await flush()
  const warn = findAll(tree(), (n) => n.props && n.props['data-role'] === 'import-ctx-native-warn')[0]
  assert.ok(warn, '超过原生上下文应显示警告')
  assert.match(textOf(warn), /超过模型原生上下文 128K/)
  callChange(inputById(tree(), 'import-ctx'), '32768')
  await flush()
  assert.equal(findAll(tree(), (n) => n.props && n.props['data-role'] === 'import-ctx-native-warn').length, 0)
})


test('上下文悬停/拖动时显存预算条实时更新（固定槽位、静止不显示预估）', async () => {
  const client = await bootClient()
  const tree = () => client.tree()
  const detail = () => cardById(tree(), 'local-models-detail')
  const input = () => inputById(tree(), 'local-models-ctx-qwen3.5-4b')
  assert.match(textOf(detail()), /预计 6559 MiB/)
  input().props.onMouseEnter()
  await flush()
  callContextChange(input(), 65536)
  await flush()
  // KV 1012 @32K → 2024 @64K；预计 3724 + 2024 + 1168 + 655 = 7571
  assert.match(textOf(detail()), /预计 7571 MiB/)
  assert.match(roleText(tree(), 'ctx-preview-note'), /KV 约 2024 MiB/)
  assert.match(textOf(findAll(detail(), (n) => n.props && n.props['data-role'] === 'ctx-preview-note')[0]), /按 64K（65,536）/)
  assert.match(clientSource, /\.dsh-lm-ctx-head \{[^}]*flex-wrap: wrap[^}]*min-height: 32px/)
  assert.match(clientSource, /\.dsh-lm-budget-slot \{[^}]*min-height: 32px/)
  assert.match(clientSource, /\.dsh-lm-ctx-preview \{[^}]*min-height: 17px/)
  assert.equal(clientSource.includes('budget-preview-note'), false, '不再在预算与滑块之间插入额外行')

  // 自定义超限：预算条即时变红并提示超出空闲
  callChange(inputById(tree(), 'local-models-ctx-custom-qwen3.5-4b'), '1048576')
  await flush()
  assert.ok(textOf(detail()).includes('超出空闲显存'))
  assert.match(textOf(detail()), /预计超出空闲显存/)

  // 保存并移开鼠标后预估标注消失
  buttonByText(detail(), '保存').props.onClick()
  await flush()
  input().props.onMouseLeave()
  await flush()
  assert.equal(findAll(detail(), (n) => n.props && n.props['data-role'] === 'ctx-preview-note').length, 0)
})

test('free 未就绪时用总计显存框住上下文档位，不放开到无穷', async () => {
  const client = await bootClient({
    beforeLoad({ controls }) {
      const m = controls.db.models[0]
      m.nativeContextLength = 262144
      m.contextWindow = 20480
      m.budget = {
        ...m.budget,
        weightsMiB: 5000,
        kvMiB: 1440,
        kvBytesPerToken: 73728,
        runtimeMiB: 784,
        safetyMiB: 655,
        estimatedMiB: 7863,
        freeMiB: null,
        basisFreeMiB: null,
        liveFreeMiB: null,
        totalMiB: 8192,
        fits: null,
        strictFits: null,
        toleranceMiB: 205,
        fitContextWindow: null,
        suggestedContextWindow: null,
        running: false,
      }
    },
  })
  const detail = () => cardById(client.tree(), 'local-models-detail')
  const input = () => inputById(client.tree(), 'local-models-ctx-qwen3.5-4b')
  const tiers = String(input().props['data-tiers']).split(',').map(Number)
  // 后端未下发 fit、free 尚未就绪：应以总计(8192)保守反推框住档位上限，而非放开到原生 262144/无穷
  assert.ok(tiers[tiers.length - 1] <= 65536, '档位上限应被总计框住，而非无穷大，实际封顶 ' + tiers[tiers.length - 1])
  assert.match(textOf(detail()), /推荐最大 24K/, '用总计反推的推荐最大应显示为 24K')
})

test('R1-8B + 8GB 场景：动态档位含 18K/20K/22K，推荐最大 20K，24K 标超限且不可直接启动', async () => {
  const client = await bootClient({
    beforeLoad({ controls }) {
      const r1 = controls.db.models[1]
      r1.nativeContextLength = R1_NATIVE_CONTEXT
      r1.contextWindow = 20480
      r1.budget = {
        ...r1.budget,
        weightsMiB: 4984,
        kvMiB: 1440,
        runtimeMiB: 784,
        computeMiB: 560,
        driverMiB: 224,
        visionMiB: 0,
        safetyMiB: 655,
        estimatedMiB: 7863,
        freeMiB: 7900,
        basisFreeMiB: 7900,
        liveFreeMiB: 7900,
        totalMiB: 8192,
        fits: true,
        strictFits: true,
        toleranceMiB: 204,
        fitContextWindow: 20480,
        suggestedContextWindow: 20480,
        kvBytesPerToken: 73728,
      }
    },
  })
  const tree = () => client.tree()
  findAll(tree(), (n) => n.props && n.props['data-model-id'] === 'deepseek-r1-8b')[0].props.onClick()
  await flush()
  const detail = () => cardById(tree(), 'local-models-detail')
  const input = () => inputById(tree(), 'local-models-ctx-deepseek-r1-8b')
  const tiers = () => String(input().props['data-tiers']).split(',').map(Number)
  assert.deepEqual(tiers(), [4096, 6144, 8192, 10240, 12288, 14336, 16384, 18432, 20480, 22528, 24576], '16–24K 含 18K/20K/22K 细档')
  assert.match(roleText(tree(), 'ctx-recommend-note'), /推荐最大 20K/)
  assert.ok(textOf(detail()).includes('推荐最大 20K'))
  assert.equal(findAll(detail(), (n) => n.props && n.props['data-role'] === 'ctx-over-zone').length, 1, '超过 fit 的区段有红斜纹')
  const overDots = findAll(detail(), (n) => n.props && n.props.className && String(n.props.className).includes('is-hard-over'))
  assert.equal(overDots.length, 1, '24K 标为超限')
  const tightDots = findAll(detail(), (n) => n.props && n.props.className && String(n.props.className).includes('is-over') && !String(n.props.className).includes('is-hard-over'))
  assert.equal(tightDots.length, 1, '22K 标为紧张')
  callContextChange(input(), 22528)
  await flush()
  assert.ok(textOf(detail()).includes('接近上限（未校准）'), '未校准容差内标为接近上限，仍可启动')
  callContextChange(input(), 24576)
  await flush()
  assert.match(roleText(tree(), 'ctx-fit-warn'), /超出可用显存反推上限 20K/)
  assert.ok(textOf(detail()).includes('超出空闲显存'))
  assert.match(textOf(detail()), /预计超出空闲显存/)
  buttonByText(detail(), '保存').props.onClick()
  await flush()
  assert.equal(client.controls.db.models[1].contextWindow, 24576)
})

test('本地模型 preset 卡片：只展示注册状态与自动切换说明，不再有全局默认开关', async () => {
  const client = await bootClient()
  const tree = () => client.tree()
  const card = () => cardById(tree(), 'local-models-preset-card')
  assert.ok(card(), '应显示 preset 卡片')
  assert.match(textOf(card()), /「本地模型」会话 preset/)
  assert.match(textOf(card()), /已注册/)
  assert.match(textOf(card()), /每个本地模型自动生成压缩策略/)
  assert.match(textOf(card()), /自动切到此 preset/)
  assert.match(textOf(card()), /不修改全局默认 preset/)
  assert.equal(textOf(card()).includes('设为新会话默认 preset'), false)
  assert.equal(findAll(card(), (n) => n.props && n.props.id === 'local-models-default-preset').length, 0)
  assert.equal(client.controls.requests.filter((r) => r.route === 'preset-default').length, 0)
})

test('本地模型 preset 卡片：未注册时显示未注册与原因', async () => {
  const client = await bootClient({
    beforeLoad({ controls }) {
      controls.db.preset = { id: 'local-models', name: '本地模型', registered: false, error: '未找到 agentPresets 服务' }
    },
  })
  const card = cardById(client.tree(), 'local-models-preset-card')
  assert.ok(card)
  assert.match(textOf(card), /未注册/)
  assert.match(textOf(card), /未找到 agentPresets 服务/)
})

test('空闲极低时：当前 24K 仍留在滑轨档位内不被标自定义，且不出现低于 4K 的 2048 建议按钮', async () => {
  const client = await bootClient({
    beforeLoad({ controls }) {
      const r1 = controls.db.models[1]
      r1.nativeContextLength = 131072
      r1.contextWindow = 24576
      r1.budget = {
        ...r1.budget,
        weightsMiB: 4315,
        kvMiB: 1077,
        runtimeMiB: 709,
        safetyMiB: 652,
        estimatedMiB: 6753,
        freeMiB: 1148,
        basisFreeMiB: 1148,
        liveFreeMiB: 1148,
        totalMiB: 8151,
        fits: false,
        strictFits: false,
        fitContextWindow: 0,
        suggestedContextWindow: null,
        measuredByCurve: true,
        curveInterceptMiB: 5073,
        curveSlopeMiBPer1k: 70,
      }
    },
  })
  const tree = () => client.tree()
  findAll(tree(), (n) => n.props && n.props['data-model-id'] === 'deepseek-r1-8b')[0].props.onClick()
  await flush()
  const detail = () => cardById(tree(), 'local-models-detail')
  const input = () => inputById(tree(), 'local-models-ctx-deepseek-r1-8b')
  const tiers = String(input().props['data-tiers']).split(',').map(Number)
  assert.equal(tiers[tiers.length - 1], 24576, '滑轨上限扩到当前配置值，不再塌缩到 8K')
  assert.ok(tiers.includes(24576))
  assert.equal(tiers[0], 4096)
  assert.equal(Number(input().props.value), tiers.indexOf(24576), '滑块停在当前 24K 档而不是 8K 末端')
  assert.equal(findAll(detail(), (n) => n.props && n.props['data-role'] === 'ctx-custom-badge').length, 0, '当前配置值在档位表内，不再标自定义')
  assert.equal(textOf(detail()).includes('应用建议上下文'), false, '连 4K 都放不下时不给建议按钮')
  assert.match(roleText(tree(), 'budget-over'), /换用更小的模型或关闭占用显存的程序/)
  assert.equal(roleText(tree(), 'budget-over').includes('可点击上方建议上下文'), false)
})

test('一键实测回填：干净草稿跟随新保存值、编辑中草稿不被覆盖，并清掉旧的显存不足横幅', async () => {
  const client = await bootClient()
  const tree = () => client.tree()
  const detail = () => cardById(tree(), 'local-models-detail')
  const custom = () => inputById(tree(), 'local-models-ctx-custom-qwen3.5-4b')
  const poll = () => client.controls.intervals[0].fn()

  // 已保存值先改为 30720（模拟此前保存过 30K），草稿干净应跟随
  client.controls.db.models[0].contextWindow = 30720
  poll()
  await flush()
  assert.equal(ctxTokens(tree()), 30720)

  // 模拟一次启动失败留下红色「显存不足」横幅
  client.controls.failNext = { route: 'start', kind: 'biz', message: '显存不足，无法启动：预计需要 8580 MiB，当前空闲 7899 MiB' }
  buttonIn(detail(), '启动').props.onClick()
  await flush()
  assert.match(client.text(), /预计需要 8580 MiB/)

  // 一键实测开始 → 完成并回填 32768：草稿原本干净（=旧保存值 30720）应跟随到 32768，旧错误横幅应被清掉
  buttonIn(detail(), '一键实测').props.onClick()
  await flush()
  client.controls.db.models[0].contextWindow = 32768
  client.controls.db.probeJob = {
    ...client.controls.db.probeJob,
    state: 'done', bestContext: 32768, currentContext: null, tested: 5, total: 5,
  }
  poll()
  await flush()
  assert.equal(ctxTokens(tree()), 32768, '实测回填后输入框应显示 32K 而不是停在旧的 30K 自定义')
  assert.equal(findAll(detail(), (n) => n.props && n.props['data-role'] === 'ctx-custom-badge').length, 0)
  assert.match(textOf(detail()), /实测完成：可用最大上下文 32K，已回填本模型并保存/)
  assert.equal(client.text().includes('预计需要 8580 MiB'), false, '实测结束后应清掉之前残留的显存不足横幅')

  // 用户正在编辑的草稿（与旧保存值不同）不得被外部保存值更新覆盖
  callChange(custom(), '28672')
  await flush()
  assert.equal(ctxTokens(tree()), 28672)
  client.controls.db.models[0].contextWindow = 24576
  poll()
  await flush()
  assert.equal(ctxTokens(tree()), 28672, '编辑中的草稿保留')
})

test('运行性能历史卡片：空态提示；有记录时展示时间列表与按参数分组对比', async () => {
  const empty = await bootClient()
  const emptyCard = findAll(empty.tree(), (n) => n.props && n.props['data-role'] === 'history-card')[0]
  assert.ok(emptyCard, '应渲染运行性能历史卡片')
  assert.match(textOf(emptyCard), /运行性能历史记录/)
  assert.match(textOf(emptyCard), /暂无运行记录/)

  const sharedParams = {
    contextWindow: 32768, maxTokens: 4096, kvType: 'q8_0', parallel: 1,
    flashAttention: 'on', fit: true, ngl: 99, vision: true, extraArgs: [],
    cpuMoe: true, specType: 'draft-mtp', specDraftMax: 3, cacheRamMiB: 4096, ctxCheckpoints: 8,
  }
  const records = [
    {
      id: 'run-1', modelId: 'qwen3.5-4b', modelName: 'Qwen3.5 4B 视觉', origin: 'manual', status: 'stopped',
      stopReason: 'user', error: null, startedAt: '2026-12-29T08:00:00.000Z', endedAt: '2026-12-29T08:01:00.000Z',
      durationMs: 60000, params: sharedParams, peakVramMiB: 6200.4, requestCount: 2,
      ttftMs: 120, avgTtftMs: 150, tokensPerSec: 46, avgTokensPerSec: 45.2, inputTokens: 300, outputTokens: 50, totalTokens: 350,
    },
    {
      id: 'run-2', modelId: 'qwen3.5-4b', modelName: 'Qwen3.5 4B 视觉', origin: 'manual', status: 'stopped',
      stopReason: 'idle', error: null, startedAt: '2026-12-29T09:00:00.000Z', endedAt: '2026-12-29T09:02:00.000Z',
      durationMs: 120000, params: sharedParams, peakVramMiB: 6000, requestCount: 4,
      ttftMs: 180, avgTtftMs: 200, tokensPerSec: 38, avgTokensPerSec: 40, inputTokens: 800, outputTokens: 120, totalTokens: 920,
    },
    {
      id: 'run-3', modelId: 'deepseek-r1-8b', modelName: 'DeepSeek R1 8B 推理', origin: 'request', status: 'crashed',
      stopReason: 'crashed', error: 'llama-server 意外退出（code=137, signal=null）', startedAt: '2026-12-29T07:00:00.000Z',
      endedAt: '2026-12-29T07:00:30.000Z', durationMs: 30000,
      params: { contextWindow: 16384, maxTokens: 2048, kvType: 'f16', parallel: 1, flashAttention: 'on', fit: false, ngl: 99, vision: false, extraArgs: [] },
      peakVramMiB: 5100.2, requestCount: 1, ttftMs: 300, avgTtftMs: 300, tokensPerSec: 20, avgTokensPerSec: 20, inputTokens: 10, outputTokens: 5, totalTokens: 15,
    },
  ]
  const client = await bootClient({ beforeLoad: ({ controls }) => { controls.db.runHistory = records } })
  const card = () => findAll(client.tree(), (n) => n.props && n.props['data-role'] === 'history-card')[0]
  const text = textOf(card())
  assert.match(text, /最近 3 次/)
  assert.match(text, /Qwen3\.5 4B 视觉/)
  assert.match(text, /DeepSeek R1 8B 推理/)

  const rows = findAll(card(), (n) => n.props && n.props['data-role'] === 'history-row')
  assert.equal(rows.length, 3)
  assert.equal(rows[0].props['data-run-id'], 'run-2', '按时间倒序：最新在前')
  assert.equal(rows[1].props['data-run-id'], 'run-1')
  assert.equal(rows[2].props['data-run-id'], 'run-3')
  const latestText = textOf(rows[0])
  assert.match(latestText, /已停止/)
  assert.match(latestText, /空闲自动停止/)
  assert.match(latestText, /ctx 32K · max 4096 · kv q8_0 · np 1 · fa on · fit 开 · ngl 99 · vision/)
  assert.match(latestText, /cpuMoe/)
  assert.match(latestText, /spec draft-mtp/)
  assert.match(latestText, /cacheRam 4096 MiB/)
  assert.match(latestText, /checkpoints 8/)
  assert.match(latestText, /200 ms/)
  assert.match(latestText, /40 tok\/s/)
  assert.match(latestText, /6000 MiB/)
  assert.match(latestText, /800 \/ 120/)
  assert.match(latestText, /2 分 00 秒/)
  const crashedText = textOf(rows[2])
  assert.match(crashedText, /异常退出/)
  assert.match(crashedText, /llama-server 意外退出（code=137/)
  assert.match(crashedText, /ctx 16K · max 2048 · kv f16/)

  const compare = findAll(card(), (n) => n.props && n.props['data-role'] === 'history-compare')[0]
  const compareRows = findAll(compare, (n) => n.props && n.props['data-role'] === 'history-compare-row')
  assert.equal(compareRows.length, 2, '同模型同参数合并，不同参数分开')
  const qwenGroup = compareRows.find((row) => textOf(row).includes('Qwen3.5 4B 视觉'))
  const qwenText = textOf(qwenGroup)
  assert.match(qwenText, /ctx 32K/)
  assert.match(qwenText, /次次数|2/, 'qwen 参数组次数应为 2')
  assert.match(qwenText, /42\.6 tok\/s/, '平均速度 = (45.2 + 40) / 2')
  assert.match(qwenText, /175 ms/, '平均 TTFT = (150 + 200) / 2')
  assert.match(qwenText, /6200\.4 MiB/, '峰值显存取组内最大')
  const compareCells = findAll(qwenGroup, (n) => n.type === 'td').map((n) => textOf(n).trim())
  assert.deepEqual(compareCells.slice(2, 7), ['2', '6', '42.6 tok/s', '175 ms', '6200.4 MiB'])
})

test('模型库磁盘管理：盘点展示、外部模型移入弹窗与参数、孤儿目录删除确认', async () => {
  const libraryDisk = {
    root: 'C:/Users/a_mol/.dsh/local-models/models',
    exists: true,
    totalBytes: 3 * 1024 * 1024 * 1024,
    configuredCount: 1,
    orphanCount: 1,
    orphanBytes: 100 * 1024 * 1024,
    entries: [
      {
        id: 'qwen3.5-4b', dir: 'C:/Users/a_mol/.dsh/local-models/models/qwen3.5-4b',
        totalBytes: 2900 * 1024 * 1024, fileCount: 3,
        files: [
          { name: 'mmproj.gguf', role: 'mmproj', sizeBytes: 300 * 1024 * 1024 },
          { name: 'model.gguf', role: 'model', sizeBytes: 2600 * 1024 * 1024 },
          { name: 'model.json', role: 'meta', sizeBytes: 1200 },
        ],
        configured: true, orphan: false, modelIds: ['qwen3.5-4b'], modelNames: ['Qwen3.5 4B 视觉'],
        metaId: 'qwen3.5-4b', metaName: 'Qwen3.5 4B 视觉', brokenMeta: false, hasGguf: true, hasMmproj: true,
        shardCount: 0, modelFileCount: 1, symlinkCount: 0,
      },
      {
        id: 'orphan-old', dir: 'C:/Users/a_mol/.dsh/local-models/models/orphan-old',
        totalBytes: 100 * 1024 * 1024, fileCount: 2,
        files: [
          { name: 'old-00001-of-00002.gguf', role: 'shard', sizeBytes: 50 * 1024 * 1024 },
          { name: 'old-00002-of-00002.gguf', role: 'shard', sizeBytes: 50 * 1024 * 1024 },
        ],
        configured: false, orphan: true, modelIds: [], modelNames: [],
        metaId: null, metaName: null, brokenMeta: true, hasGguf: true, hasMmproj: false,
        shardCount: 2, modelFileCount: 2, symlinkCount: 0,
      },
    ],
    externalModels: [
      { id: 'deepseek-r1-8b', name: 'DeepSeek R1 8B 推理', gguf: 'D:/external/ds.gguf', mmproj: null, contextWindow: 32768 },
    ],
  }
  const client = await bootClient({
    beforeLoad: ({ controls }) => {
      controls.db.libraryDisk = libraryDisk
      controls.db.models[0].inLibrary = true
    },
  })
  const card = () => findAll(client.tree(), (n) => n.props && n.props['data-role'] === 'library-card')[0]
  assert.ok(card(), '应渲染模型库磁盘卡')
  const cardText = textOf(card())
  assert.match(cardText, /模型库磁盘管理/)
  assert.match(cardText, /总占用 3 GiB/)
  assert.match(cardText, /C:\/Users\/a_mol\/\.dsh\/local-models\/models/)
  assert.match(cardText, /已配置目录 1/)
  assert.match(cardText, /孤儿目录 1/)
  assert.match(cardText, /qwen3\.5-4b/)
  assert.match(cardText, /已配置模型/)
  assert.match(cardText, /模型映射|Qwen3\.5 4B 视觉/)
  assert.match(cardText, /mmproj\.gguf/)
  assert.match(cardText, /model\.json/)
  assert.match(cardText, /orphan-old/)
  assert.match(cardText, /分片 × 2/)
  assert.match(cardText, /model\.json 缺失或损坏/)
  assert.match(cardText, /旧|old-00001-of-00002\.gguf/)
  assert.match(cardText, /未入库的外部模型/)
  assert.match(cardText, /DeepSeek R1 8B 推理/)
  assert.match(cardText, /D:\/external\/ds\.gguf/)

  // 删除确认弹窗识别 inLibrary 标记（路径不在库内也显示“同时删除库内文件”选项）
  await openMoreMenu(cardById(client.tree(), 'local-models-detail'), 'Qwen3.5 4B 视觉')
  buttonIn(cardById(client.tree(), 'local-models-detail'), '删除模型').props.onClick()
  await flush()
  const deleteDialog = findAll(client.tree(), (n) => n.props && n.props['data-role'] === 'delete-dialog')[0]
  assert.ok(deleteDialog)
  assert.equal(findAll(deleteDialog, (n) => n.props && n.props.id === 'delete-model-files').length, 1, 'inLibrary=true 时应可勾选同时删除库内文件')
  buttonIn(deleteDialog, '取消').props.onClick()
  await flush()

  // 孤儿目录删除：取消不发请求；确认后带 confirm:true
  const orphanEntry = () => findAll(card(), (n) => n.props && n.props['data-role'] === 'library-entry' && n.props['data-library-id'] === 'orphan-old')[0]
  buttonIn(orphanEntry(), '删除孤儿目录').props.onClick()
  await flush()
  let orphanDialog = findAll(client.tree(), (n) => n.props && n.props['data-role'] === 'orphan-dialog')[0]
  assert.ok(orphanDialog)
  const orphanText = textOf(orphanDialog)
  assert.match(orphanText, /orphan-old/)
  assert.match(orphanText, /2 个文件/)
  assert.match(orphanText, /100 MiB/)
  assert.match(orphanText, /不可恢复/)
  buttonIn(orphanDialog, '取消').props.onClick()
  await flush()
  assert.equal(findAll(client.tree(), (n) => n.props && n.props['data-role'] === 'orphan-dialog').length, 0)
  assert.equal(client.controls.requests.filter((r) => r.route === 'library-remove-orphan').length, 0)

  buttonIn(orphanEntry(), '删除孤儿目录').props.onClick()
  await flush()
  orphanDialog = findAll(client.tree(), (n) => n.props && n.props['data-role'] === 'orphan-dialog')[0]
  buttonIn(orphanDialog, '删除孤儿目录').props.onClick()
  await flush()
  await flush()
  const orphanRequests = client.controls.requests.filter((r) => r.route === 'library-remove-orphan')
  assert.equal(orphanRequests.length, 1)
  assert.deepEqual(orphanRequests[0].body, { id: 'orphan-old', confirm: true })
  assert.equal(findAll(client.tree(), (n) => n.props && n.props['data-role'] === 'orphan-dialog').length, 0)
  assert.equal(orphanEntry(), undefined, '删除成功后孤儿条目消失')
  assert.match(client.text(), /已删除孤儿目录：orphan-old（释放 100 MiB）/)

  // 外部模型移入：弹窗默认 auto，可选 copy，可勾选删除源文件
  const externalRow = () => findAll(card(), (n) => n.props && n.props['data-role'] === 'library-external-model' && n.props['data-model-id'] === 'deepseek-r1-8b')[0]
  buttonIn(externalRow(), '移入模型库').props.onClick()
  await flush()
  let adoptDialog = findAll(client.tree(), (n) => n.props && n.props['data-role'] === 'adopt-dialog')[0]
  assert.ok(adoptDialog)
  assert.match(textOf(adoptDialog), /DeepSeek R1 8B 推理/)
  assert.match(textOf(adoptDialog), /D:\/external\/ds\.gguf/)
  assert.match(textOf(adoptDialog), /models\/deepseek-r1-8b\//)
  const transferButtons = () => findAll(adoptDialog, (n) => n.type === 'button' && n.props['aria-pressed'] !== undefined)
  assert.equal(transferButtons().length, 3)
  assert.equal(transferButtons().find((b) => textOf(b).includes('自动')).props['aria-pressed'], true)
  assert.equal(findAll(adoptDialog, (n) => n.props && n.props.id === 'adopt-remove-source').length, 1)
  buttonIn(adoptDialog, '取消').props.onClick()
  await flush()
  assert.equal(findAll(client.tree(), (n) => n.props && n.props['data-role'] === 'adopt-dialog').length, 0)
  assert.equal(client.controls.requests.filter((r) => r.route === 'library-adopt-model').length, 0)

  buttonIn(externalRow(), '移入模型库').props.onClick()
  await flush()
  adoptDialog = findAll(client.tree(), (n) => n.props && n.props['data-role'] === 'adopt-dialog')[0]
  buttonIn(adoptDialog, '复制（占用更多磁盘，不影响源文件）').props.onClick()
  await flush()
  adoptDialog = findAll(client.tree(), (n) => n.props && n.props['data-role'] === 'adopt-dialog')[0]
  assert.equal(transferButtons().find((b) => textOf(b).startsWith('复制（')).props['aria-pressed'], true)
  callCheck(inputById(adoptDialog, 'adopt-remove-source'), true)
  await flush()
  adoptDialog = findAll(client.tree(), (n) => n.props && n.props['data-role'] === 'adopt-dialog')[0]
  assert.equal(findAll(adoptDialog, (n) => n.props && n.props['data-role'] === 'adopt-remove-warning').length, 1)
  buttonIn(adoptDialog, '确认移入').props.onClick()
  await flush()
  await flush()
  const adoptRequests = client.controls.requests.filter((r) => r.route === 'library-adopt-model')
  assert.equal(adoptRequests.length, 1)
  assert.deepEqual(adoptRequests[0].body, { id: 'deepseek-r1-8b', transfer: 'copy', removeSource: true })
  assert.equal(findAll(client.tree(), (n) => n.props && n.props['data-role'] === 'adopt-dialog').length, 0)
  assert.match(client.text(), /已移入模型库：DeepSeek R1 8B 推理（外部原文件已删除）/)
  assert.equal(externalRow(), undefined, '移入后不再出现在外部模型列表')
  assert.match(textOf(card()), /所有已配置模型都在模型库内/)
})
