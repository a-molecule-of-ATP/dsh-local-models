// Tests for lib/bridge.js: loopback guard, pure route handlers, and (when exported)
// the HTTP route wrappers for status codes (403/405/400/200 business errors).
import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { loadLib } from './helpers.mjs'
import { ERROR_CODES, formatErrorMessage } from '../lib/error-codes.js'

const bridge = await loadLib('bridge.js')
const { BRIDGE_PREFIX, isBridgeRequestAllowed, createBridgeHandlers } = bridge
const createBridgeRoutes = typeof bridge.createBridgeRoutes === 'function' ? bridge.createBridgeRoutes : null

function reqLike({ remote = '127.0.0.1', host = '127.0.0.1:1181', origin, site, socket = true } = {}) {
  const headers = {}
  // host: null / origin: null 表示该头缺失（与 undefined 的「使用默认值」区分）
  if (host !== null) headers.host = host
  if (origin !== undefined && origin !== null) headers.origin = origin
  if (site !== undefined && site !== null) headers['sec-fetch-site'] = site
  return { method: 'POST', socket: socket ? { remoteAddress: remote } : undefined, headers }
}

test('BRIDGE_PREFIX 为 /api/dsh-local-models', () => {
  assert.equal(BRIDGE_PREFIX, '/api/dsh-local-models')
})

test('isBridgeRequestAllowed：回环来源 + 回环 Host（含不带 Origin/sec-fetch-site）放行', () => {
  const allowed = [
    { label: '127.0.0.1 + 127.0.0.1:port', input: reqLike({ remote: '127.0.0.1', host: '127.0.0.1:1181' }) },
    { label: '127.0.0.1 + localhost:port', input: reqLike({ remote: '127.0.0.1', host: 'localhost:1181' }) },
    { label: '::1 + [::1]:port', input: reqLike({ remote: '::1', host: '[::1]:1181' }) },
    { label: '::ffff:127.0.0.1 + LOCALHOST', input: reqLike({ remote: '::ffff:127.0.0.1', host: 'LOCALHOST:1181' }) },
    { label: 'Host 无端口', input: reqLike({ remote: '127.0.0.1', host: 'localhost' }) },
    {
      label: '同源 Origin + same-origin',
      input: reqLike({ remote: '127.0.0.1', host: 'localhost:1181', origin: 'http://localhost:1181', site: 'same-origin' }),
    },
    {
      label: '回环 Origin 127.0.0.1 + same-site',
      input: reqLike({ remote: '127.0.0.1', host: '127.0.0.1:1181', origin: 'http://127.0.0.1:1181', site: 'same-site' }),
    },
    {
      label: '回环 Origin [::1] + none',
      input: reqLike({ remote: '::1', host: '[::1]:1181', origin: 'http://[::1]:1181', site: 'none' }),
    },
    {
      label: '回环 Origin https://localhost:3000',
      input: reqLike({ remote: '127.0.0.1', host: 'localhost:1181', origin: 'https://localhost:3000' }),
    },
    { label: '仅 sec-fetch-site: none', input: reqLike({ site: 'none' }) },
    { label: 'sec-fetch-site 缺失', input: reqLike({}) },
  ]
  for (const { label, input } of allowed) {
    assert.equal(isBridgeRequestAllowed(input), true, `应放行：${label}`)
  }
})

test('isBridgeRequestAllowed：非回环来源一律拒绝', () => {
  const rejected = [
    { label: '局域网 IP', input: reqLike({ remote: '192.168.1.20', host: '192.168.1.20:1181' }) },
    { label: '10.x 网段', input: reqLike({ remote: '10.0.0.5', host: 'localhost:1181' }) },
    { label: 'IPv4-mapped 非回环', input: reqLike({ remote: '::ffff:192.168.1.20', host: 'localhost:1181' }) },
    { label: '公网 IP', input: reqLike({ remote: '8.8.8.8', host: 'localhost:1181' }) },
    { label: 'remoteAddress 为空', input: reqLike({ remote: '', host: 'localhost:1181' }) },
    { label: 'remoteAddress 为 null', input: reqLike({ remote: null, host: 'localhost:1181' }) },
    { label: '缺少 socket', input: reqLike({ socket: false }) },
  ]
  for (const { label, input } of rejected) {
    assert.equal(isBridgeRequestAllowed(input), false, `应拒绝：${label}`)
  }
})

test('isBridgeRequestAllowed：恶意/非回环 Host 拒绝', () => {
  const rejected = [
    'evil.com',
    'evil.com:1181',
    'localhost.evil.com:1181',
    '127.0.0.1.evil.com:1181',
    'localhost.evil.com',
    '192.168.1.5:1181',
    '10.0.0.1:1181',
    'example.com:1181',
    '',
    null,
  ]
  for (const host of rejected) {
    assert.equal(isBridgeRequestAllowed(reqLike({ remote: '127.0.0.1', host })), false, `应拒绝 Host=${JSON.stringify(host)}`)
  }
})

test('isBridgeRequestAllowed：非回环/伪造 Origin 拒绝', () => {
  const rejected = [
    'http://evil.com',
    'https://evil.com:1181',
    'https://localhost.evil.com',
    'http://127.0.0.1.evil.com',
    'http://192.168.1.5:1181',
    'null',
    'not a url',
    'file://',
    'http://localhost:1181.evil.com',
  ]
  for (const origin of rejected) {
    assert.equal(
      isBridgeRequestAllowed(reqLike({ remote: '127.0.0.1', host: 'localhost:1181', origin })),
      false,
      `应拒绝 Origin=${JSON.stringify(origin)}`,
    )
  }
})

test('isBridgeRequestAllowed：sec-fetch-site=cross-site 拒绝（即使其余均合法）', () => {
  assert.equal(
    isBridgeRequestAllowed(reqLike({ remote: '127.0.0.1', host: 'localhost:1181', origin: 'http://localhost:1181', site: 'cross-site' })),
    false,
  )
  assert.equal(isBridgeRequestAllowed(reqLike({ remote: '127.0.0.1', host: '127.0.0.1:1181', site: 'cross-site' })), false)
})

const sampleState = {
  version: 1,
  engine: { path: 'D:/llama-poc/engine/llama-server.exe', exists: true, runningModelId: 'qwen3.5-4b' },
  idleMinutes: 10,
  autoStartOnRequest: true,
  models: [
    {
      id: 'qwen3.5-4b',
      name: 'Qwen3.5 4B 视觉',
      gguf: 'C:/models/qwen3.5-4b.gguf',
      mmproj: 'C:/models/qwen3.5-4b-mmproj.gguf',
      contextWindow: 32768,
      maxTokens: 4096,
      vision: true,
      thinking: 'toggle',
      extraArgs: [],
      runtime: { state: 'running', pid: 4321, port: 51234, contextWindow: 32768, startedAt: 1700000000000, lastError: null },
    },
  ],
}

const sampleRuntime = { state: 'running', pid: 4321, port: 51234, contextWindow: 32768, startedAt: 1700000000000, lastError: null }

function makeStub(overrides = {}) {
  const calls = []
  const manager = {
    getState() {
      calls.push(['getState'])
      return sampleState
    },
    async start(id) {
      calls.push(['start', id])
      return sampleRuntime
    },
    async stop(id) {
      calls.push(['stop', id])
    },
    async saveModel(model) {
      calls.push(['saveModel', model])
      return sampleState
    },
    async deleteModel(id, options) {
      calls.push(options === undefined ? ['deleteModel', id] : ['deleteModel', id, options])
      return sampleState
    },
    async scanOllamaModels() {
      calls.push(['scanOllamaModels'])
      return { root: 'C:/Users/me/.ollama/models', models: [], errors: [] }
    },
    async inspectModel(payload) {
      calls.push(['inspectModel', payload])
      return { kind: payload?.kind || 'gguf', capabilities: { vision: false } }
    },
    async importModel(payload) {
      calls.push(['importModel', payload])
      return { importJob: { id: 1, seq: 1, state: 'preparing', kind: payload?.kind || 'gguf', modelId: payload?.id || 'imported', result: null } }
    },
    async cancelImport() {
      calls.push(['cancelImport'])
      return sampleState
    },
    async startProbe(payload) {
      calls.push(['startProbe', payload])
      return { probeJob: { id: 1, seq: 1, state: 'probing', modelId: payload?.id || 'r1', tiers: [20480], bestContext: null } }
    },
    async cancelProbe() {
      calls.push(['cancelProbe'])
      return sampleState
    },
    async saveSettings(patch) {
      calls.push(['saveSettings', patch])
      return sampleState
    },
    async startEngineInstall(payload) {
      calls.push(['startEngineInstall', payload])
      return sampleState
    },
    async cancelEngineInstall() {
      calls.push(['cancelEngineInstall'])
      return sampleState
    },
    async logTail(id, bytes) {
      calls.push(['logTail', id, bytes])
      return 'log tail text'
    },
    ...overrides,
  }
  return { manager, calls }
}

test('createBridgeHandlers：路由集合与契约一致', () => {
  const { manager } = makeStub()
  const handlers = createBridgeHandlers(manager)
  assert.deepEqual(Object.keys(handlers).sort(), [
    'delete-model',
    'engine-cancel',
    'engine-install',
    'library-adopt-model',
    'library-remove-orphan',
    'log-tail',
    'models-import',
    'models-import-cancel',
    'models-inspect',
    'models-probe',
    'models-probe-cancel',
    'models-scan-ollama',
    'plugin-icon',
    'run-history',
    'run-history-clear',
    'save-model',
    'save-settings',
    'start',
    'state',
    'stop',
  ])
  for (const [name, fn] of Object.entries(handlers)) assert.equal(typeof fn, 'function', `${name} 应为函数`)
})

test('createBridgeHandlers：各路由成功返回契约规定的 data 形状', async () => {
  const { manager, calls } = makeStub()
  const handlers = createBridgeHandlers(manager)

  assert.deepEqual(await handlers.state({}), { state: sampleState })
  assert.deepEqual(calls.at(-1), ['getState'])

  assert.deepEqual(await handlers.start({ id: 'qwen3.5-4b' }), { runtime: sampleRuntime })
  assert.deepEqual(calls.at(-1), ['start', 'qwen3.5-4b'])

  assert.deepEqual(await handlers.stop({}), {})
  assert.deepEqual(calls.at(-1), ['stop', undefined])
  assert.deepEqual(await handlers.stop({ id: 'qwen3.5-4b' }), {})
  assert.deepEqual(calls.at(-1), ['stop', 'qwen3.5-4b'])

  const model = {
    id: 'new-model',
    name: 'New',
    gguf: 'C:/models/new.gguf',
    mmproj: null,
    contextWindow: 8192,
    maxTokens: 2048,
    vision: false,
    thinking: 'none',
    extraArgs: [],
  }
  assert.deepEqual(await handlers['save-model']({ model }), { state: sampleState })
  assert.deepEqual(calls.at(-1), ['saveModel', model])

  assert.deepEqual(await handlers['delete-model']({ id: 'new-model' }), { state: sampleState })
  assert.deepEqual(calls.at(-1), ['deleteModel', 'new-model'])
  assert.deepEqual(await handlers['delete-model']({ id: 'new-model', removeFiles: true }), { state: sampleState })
  assert.deepEqual(calls.at(-1), ['deleteModel', 'new-model', { removeFiles: true }])

  assert.deepEqual(await handlers['models-scan-ollama']({}), { ollama: { root: 'C:/Users/me/.ollama/models', models: [], errors: [] } })
  assert.deepEqual(calls.at(-1), ['scanOllamaModels'])
  assert.deepEqual(await handlers['models-inspect']({ kind: 'gguf', path: 'C:/m.gguf' }), { inspection: { kind: 'gguf', capabilities: { vision: false } } })
  assert.deepEqual(calls.at(-1), ['inspectModel', { kind: 'gguf', path: 'C:/m.gguf' }])
  const importPayload = { kind: 'gguf', path: 'C:/m.gguf', id: 'imported' }
  assert.deepEqual(await handlers['models-import'](importPayload), { importJob: { id: 1, seq: 1, state: 'preparing', kind: 'gguf', modelId: 'imported', result: null } })
  assert.deepEqual(calls.at(-1), ['importModel', importPayload])
  assert.deepEqual(await handlers['models-import-cancel']({}), { state: sampleState })
  assert.deepEqual(calls.at(-1), ['cancelImport'])

  const patch = { enginePath: 'D:/engine/llama-server.exe', idleMinutes: 5, autoStartOnRequest: false }
  assert.deepEqual(await handlers['save-settings'](patch), { state: sampleState })
  assert.deepEqual(calls.at(-1), ['saveSettings', patch])

  assert.deepEqual(await handlers['engine-install']({ confirm: true, backend: 'cpu' }), { state: sampleState })
  assert.deepEqual(calls.at(-1), ['startEngineInstall', { confirm: true, backend: 'cpu' }])
  assert.deepEqual(await handlers['engine-cancel']({}), { state: sampleState })
  assert.deepEqual(calls.at(-1), ['cancelEngineInstall'])

  assert.deepEqual(await handlers['log-tail']({ id: 'qwen3.5-4b' }), { text: 'log tail text' })
  assert.deepEqual(calls.at(-1), ['logTail', 'qwen3.5-4b', undefined])
  assert.deepEqual(await handlers['log-tail']({ id: 'qwen3.5-4b', bytes: 2048 }), { text: 'log tail text' })
  assert.deepEqual(calls.at(-1), ['logTail', 'qwen3.5-4b', 2048])
})

test('createBridgeHandlers：start 缺少 id 时抛 Error（业务校验）', async () => {
  const { manager, calls } = makeStub()
  const handlers = createBridgeHandlers(manager)
  for (const payload of [{}, { id: '' }, { id: '   ' }, undefined, null]) {
    await assert.rejects(() => handlers.start(payload), (error) => error instanceof Error && error.message.length > 0)
  }
  assert.equal(calls.length, 0, '校验失败不应调用 manager.start')
})

test('createBridgeHandlers：manager 抛业务错误时 handler 以 Error 拒绝', async () => {
  const failing = {
    getState() {
      throw new Error('boom:getState')
    },
    async start() {
      throw new Error('boom:start')
    },
    async stop() {
      throw new Error('boom:stop')
    },
    async saveModel() {
      throw new Error('boom:saveModel')
    },
    async deleteModel() {
      throw new Error('boom:deleteModel')
    },
    async scanOllamaModels() {
      throw new Error('boom:scanOllamaModels')
    },
    async inspectModel() {
      throw new Error('boom:inspectModel')
    },
    async importModel() {
      throw new Error('boom:importModel')
    },
    async saveSettings() {
      throw new Error('boom:saveSettings')
    },
    async startEngineInstall() {
      throw new Error('boom:startEngineInstall')
    },
    async cancelEngineInstall() {
      throw new Error('boom:cancelEngineInstall')
    },
    async logTail() {
      throw new Error('boom:logTail')
    },
  }
  const handlers = createBridgeHandlers(failing)
  const cases = [
    ['state', () => handlers.state({}), /boom:getState/],
    ['start', () => handlers.start({ id: 'm1' }), /boom:start/],
    ['stop', () => handlers.stop({ id: 'm1' }), /boom:stop/],
    ['save-model', () => handlers['save-model']({ model: { id: 'm1' } }), /boom:saveModel/],
    ['delete-model', () => handlers['delete-model']({ id: 'm1' }), /boom:deleteModel/],
    ['models-scan-ollama', () => handlers['models-scan-ollama']({}), /boom:scanOllamaModels/],
    ['models-inspect', () => handlers['models-inspect']({ kind: 'gguf', path: 'C:/m.gguf' }), /boom:inspectModel/],
    ['models-import', () => handlers['models-import']({ kind: 'gguf', path: 'C:/m.gguf' }), /boom:importModel/],
    ['save-settings', () => handlers['save-settings']({ idleMinutes: 5 }), /boom:saveSettings/],
    ['engine-install', () => handlers['engine-install']({ confirm: true }), /boom:startEngineInstall/],
    ['engine-cancel', () => handlers['engine-cancel']({}), /boom:cancelEngineInstall/],
    ['log-tail', () => handlers['log-tail']({ id: 'm1' }), /boom:logTail/],
  ]
  for (const [name, invoke, pattern] of cases) {
    await assert.rejects(invoke, (error) => error instanceof Error && pattern.test(error.message), `${name} 应抛业务 Error`)
  }
})

test('createBridgeHandlers：真实 manager 业务错误（模型不存在）原样抛出', async () => {
  const handlers = createBridgeHandlers({
    ...makeStub().manager,
    async start(id) {
      throw new Error(`没有这个模型：${id}`)
    },
    async deleteModel(id) {
      throw new Error(`没有这个模型：${id}`)
    },
  })
  await assert.rejects(() => handlers.start({ id: 'ghost' }), /没有这个模型：ghost/)
  await assert.rejects(() => handlers['delete-model']({ id: 'ghost' }), /没有这个模型：ghost/)
})

// ---- HTTP wrapper tests (createBridgeRoutes) ----
function startBridgeServer(routes) {
  const sockets = new Set()
  const server = http.createServer((req, res) => {
    const route = routes.find((item) => item.path === req.url)
    if (!route) {
      res.statusCode = 404
      res.setHeader('content-type', 'application/json; charset=utf-8')
      res.end(JSON.stringify({ ok: false, error: 'not found' }))
      return
    }
    Promise.resolve(route.handler(req, res)).catch((error) => {
      res.statusCode = 500
      res.end(String(error?.message ?? error))
    })
  })
  server.on('connection', (socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
  })
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      resolve({
        port: server.address().port,
        close() {
          for (const socket of sockets) socket.destroy()
          sockets.clear()
          return new Promise((done) => server.close(() => done()))
        },
      })
    })
  })
}

function rawRequest(port, { method = 'POST', path, headers = {}, body }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path, headers }, (res) => {
      const chunks = []
      res.on('data', (chunk) => chunks.push(chunk))
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        let json
        try {
          json = JSON.parse(text)
        } catch {
          json = undefined
        }
        resolve({ status: res.statusCode, text, json, headers: res.headers })
      })
    })
    req.on('error', reject)
    if (body !== undefined) req.write(body)
    req.end()
  })
}

test('createBridgeRoutes：路由注册为 exact POST 匿名路由，前缀正确', { skip: !createBridgeRoutes && '当前 lib/bridge.js 未导出 createBridgeRoutes' }, () => {
  const { manager } = makeStub()
  const routes = createBridgeRoutes(manager)
  assert.equal(routes.length, 20)
  for (const route of routes) {
    assert.equal(route.kind, 'exact')
    assert.equal(route.auth, 'anonymous')
    assert.ok(route.path.startsWith(`${BRIDGE_PREFIX}/`), route.path)
    assert.equal(typeof route.handler, 'function')
  }
  assert.deepEqual(routes.map((r) => r.path).sort(), [
    'delete-model',
    'engine-cancel',
    'engine-install',
    'library-adopt-model',
    'library-remove-orphan',
    'log-tail',
    'models-import',
    'models-import-cancel',
    'models-inspect',
    'models-probe',
    'models-probe-cancel',
    'models-scan-ollama',
    'plugin-icon',
    'run-history',
    'run-history-clear',
    'save-model',
    'save-settings',
    'start',
    'state',
    'stop',
  ].map((name) => `${BRIDGE_PREFIX}/${name}`).sort())
})

test('createBridgeRoutes HTTP：200 成功 / 业务错误 200 {ok:false} / 405 / 400 / 403', { skip: !createBridgeRoutes && '当前 lib/bridge.js 未导出 createBridgeRoutes', timeout: 15000 }, async (t) => {
  const { manager } = makeStub({
    async start(id) {
      if (id === 'ghost') throw new Error('没有这个模型：ghost')
      return sampleRuntime
    },
  })
  const routes = createBridgeRoutes(manager)
  const server = await startBridgeServer(routes)
  t.after(() => server.close())
  const base = `http://127.0.0.1:${server.port}${BRIDGE_PREFIX}`

  // 成功：POST /state {} → 200 {ok:true, state}
  const okRes = await fetch(`${base}/state`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  })
  assert.equal(okRes.status, 200)
  const okJson = await okRes.json()
  assert.equal(okJson.ok, true)
  assert.deepEqual(okJson.state, sampleState)

  // 业务错误：manager.start 抛错 → HTTP 200 {ok:false, error}
  const bizRes = await fetch(`${base}/start`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id: 'ghost' }),
  })
  assert.equal(bizRes.status, 200)
  const bizJson = await bizRes.json()
  assert.equal(bizJson.ok, false)
  assert.match(bizJson.error, /没有这个模型：ghost/)

  // 成功：/start ghost-free
  const startRes = await fetch(`${base}/start`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id: 'qwen3.5-4b' }),
  })
  assert.equal(startRes.status, 200)
  assert.deepEqual(await startRes.json(), { ok: true, runtime: sampleRuntime })

  // 非 POST → 405
  const getRes = await fetch(`${base}/state`, { method: 'GET' })
  assert.equal(getRes.status, 405)
  const putRes = await fetch(`${base}/state`, { method: 'PUT', body: '{}' })
  assert.equal(putRes.status, 405)

  // 坏 JSON → 400
  const badRes = await fetch(`${base}/state`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{not json',
  })
  assert.equal(badRes.status, 400)
  const badJson = await badRes.json()
  assert.equal(badJson.ok, false)

  // sec-fetch-site: cross-site → 403
  const crossRes = await fetch(`${base}/state`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'sec-fetch-site': 'cross-site' },
    body: '{}',
  })
  assert.equal(crossRes.status, 403)

  // 恶意 Origin → 403
  const originRes = await fetch(`${base}/state`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: 'http://evil.com' },
    body: '{}',
  })
  assert.equal(originRes.status, 403)

  // 恶意 Host（伪造）→ 403
  const spoof = await rawRequest(server.port, {
    method: 'POST',
    path: `${BRIDGE_PREFIX}/state`,
    headers: { host: 'evil.com', 'content-type': 'application/json' },
    body: '{}',
  })
  assert.equal(spoof.status, 403)
  assert.equal(spoof.json.ok, false)

  // 合法 Host 的原始请求 → 200
  const legit = await rawRequest(server.port, {
    method: 'POST',
    path: `${BRIDGE_PREFIX}/log-tail`,
    headers: { host: `localhost:${server.port}`, 'content-type': 'application/json' },
    body: JSON.stringify({ id: 'qwen3.5-4b', bytes: 100 }),
  })
  assert.equal(legit.status, 200)
  assert.deepEqual(legit.json, { ok: true, text: 'log tail text' })
})

test('createBridgeHandlers：engine-install 必须 confirm:true，缺确认不调用 manager', async () => {
  const { manager, calls } = makeStub()
  const handlers = createBridgeHandlers(manager)
  for (const payload of [{}, { backend: 'cpu' }, { confirm: false, backend: 'cpu' }, undefined, null]) {
    await assert.rejects(() => handlers['engine-install'](payload), /confirm: true/)
  }
  assert.equal(calls.length, 0, '未确认不应触发下载任务')
})

test('createBridgeRoutes HTTP：带 code 的错误透传 code / params，文案由共享模板生成', { skip: !createBridgeRoutes && '当前 lib/bridge.js 未导出 createBridgeRoutes', timeout: 15000 }, async () => {
  const { localModelsError } = await import('../lib/error-codes.js')
  const params = { estimatedMiB: 9000, freeMiB: 7412 }
  const manager = {
    start: async () => { throw localModelsError(ERROR_CODES.VRAM_INSUFFICIENT, params) },
    stop: async () => { throw localModelsError(ERROR_CODES.MMPROJ_MISSING) },
  }
  const routes = createBridgeRoutes(manager)
  const server = http.createServer((request, response) => {
    const route = routes.find((item) => item.path === request.url.split('?')[0])
    if (!route) { response.statusCode = 404; response.end(); return }
    route.handler(request, response)
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  try {
    const base = `http://127.0.0.1:${server.address().port}`
    const startRes = await fetch(`${base}${BRIDGE_PREFIX}/start`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"id":"demo"}' })
    const start = await startRes.json()
    assert.equal(start.ok, false)
    assert.equal(start.code, ERROR_CODES.VRAM_INSUFFICIENT)
    assert.deepEqual(start.params, params)
    assert.equal(start.error, formatErrorMessage(ERROR_CODES.VRAM_INSUFFICIENT, params))

    const stopRes = await fetch(`${base}${BRIDGE_PREFIX}/stop`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })
    const stop = await stopRes.json()
    assert.equal(stop.ok, false)
    assert.equal(stop.code, ERROR_CODES.MMPROJ_MISSING)
    assert.equal(stop.error, formatErrorMessage(ERROR_CODES.MMPROJ_MISSING))
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
})
