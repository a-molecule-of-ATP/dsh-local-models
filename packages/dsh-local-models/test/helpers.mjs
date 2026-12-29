// Shared helpers for the dsh-local-models test suite.
// Self-contained: no network access, no real models, no writes outside temp dirs.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const LIB_DIR = path.resolve(HERE, '..', 'lib')

/** Import one lib module, with a readable error when it is missing or broken. */
export async function loadLib(fileName) {
  const url = new URL(`../lib/${fileName}`, import.meta.url).href
  try {
    return await import(url)
  } catch (error) {
    if (error?.code === 'ERR_MODULE_NOT_FOUND' && String(error.message).includes(LIB_DIR.replaceAll('\\', '/'))) {
      throw new Error(`lib/${fileName} 尚未实现（无法加载 ${url}）：${error.message}`)
    }
    throw error
  }
}

/** Create an isolated temp state dir owned by the test suite. */
export function makeTempDir(prefix = 'dsh-local-models-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

export function removeDir(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true })
  } catch {
    /* best-effort cleanup of our own temp dir */
  }
}

/** Build one OpenAI/llama-server style streaming chunk object. */
export function sseChunk(delta, finishReason = null, extra = {}) {
  return {
    id: 'chatcmpl-test',
    object: 'chat.completion.chunk',
    created: 1,
    model: 'local-test',
    choices: [{ index: 0, delta, finish_reason: finishReason }],
    ...extra,
  }
}

/** Serialize events (objects or raw strings such as '[DONE]') into SSE wire text. */
export function sseText(events) {
  return events
    .map((event) => (typeof event === 'string' ? `data: ${event}\n\n` : `data: ${JSON.stringify(event)}\n\n`))
    .join('')
}

/** Async iterable that yields the given chunks (strings or byte arrays as-is). */
export async function* iterate(chunks) {
  for (const chunk of chunks) yield chunk
}

/** Split text into UTF-8 byte chunks of at most `size` bytes (may cut multi-byte chars). */
export function splitUtf8(text, size) {
  const bytes = new TextEncoder().encode(text)
  const out = []
  for (let offset = 0; offset < bytes.length; offset += size) out.push(bytes.slice(offset, offset + size))
  return out
}

export async function collect(iterable) {
  const out = []
  for await (const item of iterable) out.push(item)
  return out
}

export function typesOf(chunks) {
  return chunks.map((chunk) => chunk.type)
}

export function only(chunks, type) {
  return chunks.filter((chunk) => chunk.type === type)
}

export function one(chunks, type) {
  const found = only(chunks, type)
  if (found.length !== 1) {
    throw new Error(`expected exactly one "${type}" chunk, got ${found.length}: ${JSON.stringify(chunks)}`)
  }
  return found[0]
}

export function finishOf(chunks) {
  return one(chunks, 'finish')
}

/** Structural invariants every StreamChunk sequence must satisfy. */
export function assertChunkInvariants(assert, chunks) {
  assert.ok(chunks.length > 0, 'chunk sequence must not be empty')
  const last = chunks[chunks.length - 1]
  assert.equal(last.type, 'finish', 'finish must be the last chunk')
  assert.equal(only(chunks, 'finish').length, 1, 'exactly one finish chunk')
  assert.equal(only(chunks, 'usage').length <= 1, true, 'at most one usage chunk')
  const usageIndex = chunks.findIndex((chunk) => chunk.type === 'usage')
  if (usageIndex >= 0) assert.ok(usageIndex < chunks.length - 1, 'usage must precede finish')

  const started = new Map()
  const ended = new Map()
  const opened = new Set()
  for (let i = 0; i < chunks.length; i++) {
    const chunk = chunks[i]
    switch (chunk.type) {
      case 'block-start':
        assert.ok(Number.isInteger(chunk.index) && chunk.index >= 0, 'block-start index')
        assert.ok(!started.has(chunk.index), `block index ${chunk.index} started twice`)
        started.set(chunk.index, i)
        opened.add(chunk.index)
        break
      case 'block-end':
        assert.ok(started.has(chunk.index), `block-end for unstarted index ${chunk.index}`)
        assert.ok(!ended.has(chunk.index), `block-end duplicated for index ${chunk.index}`)
        assert.ok(opened.has(chunk.index), `block-end after index ${chunk.index} already closed`)
        ended.set(chunk.index, i)
        opened.delete(chunk.index)
        break
      case 'text-delta':
      case 'reasoning-delta':
      case 'tool-call-delta':
        assert.ok(started.has(chunk.index), `${chunk.type} before block-start for index ${chunk.index}`)
        assert.ok(!ended.has(chunk.index), `${chunk.type} after block-end for index ${chunk.index}`)
        assert.ok(started.get(chunk.index) < i, `${chunk.type} must come after block-start`)
        break
      default:
        break
    }
  }
  assert.equal(opened.size, 0, `all started blocks must be closed, still open: ${[...opened].join(',')}`)
  for (const index of started.keys()) {
    assert.ok(ended.has(index), `block ${index} has no block-end`)
  }
  return { started, ended, usageIndex }
}

/**
 * Fake HTTP server bound to 127.0.0.1:0. `handler(req, res, bodyText)` is called
 * once the request body has been fully read. Tracks sockets so close() is prompt.
 */
export async function startFakeServer(handler) {
  const requests = []
  const sockets = new Set()
  const server = http.createServer((req, res) => {
    const chunks = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', () => {
      const bodyText = Buffer.concat(chunks).toString('utf8')
      const record = { method: req.method, url: req.url, headers: req.headers, bodyText }
      try {
        record.body = bodyText.length > 0 ? JSON.parse(bodyText) : undefined
      } catch {
        record.body = undefined
      }
      requests.push(record)
      Promise.resolve(handler(req, res, bodyText, record)).catch((error) => {
        try {
          res.statusCode = 599
          res.end(`fake server handler error: ${error?.message ?? error}`)
        } catch {
          /* ignore */
        }
      })
    })
  })
  server.on('connection', (socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const address = server.address()
  return {
    port: address.port,
    requests,
    close() {
      for (const socket of sockets) socket.destroy()
      sockets.clear()
      return new Promise((resolve) => server.close(() => resolve()))
    },
  }
}

/**
 * Cordis-like stub host for tests that call plugin.apply(ctx, config).
 * Captures bridge routes, event listeners, effects, and offers POST over the bridge.
 */
export function makeStubHost({ llm = {}, get = () => undefined } = {}) {
  const routes = []
  const listeners = new Map()
  const cleanups = []
  const provides = {}
  const registerEffect = (fn) => {
    const dispose = fn()
    if (typeof dispose === 'function') cleanups.push(dispose)
  }
  const ctx = {
    llm: { registerAdapter() { return () => {} }, ...llm },
    provide(name, value) {
      provides[name] = value
      return () => {
        if (provides[name] === value) delete provides[name]
      }
    },
    inject(deps, callback) {
      callback({
        webServer: { register(route) { routes.push(route) } },
        effect: registerEffect,
      })
    },
    effect: registerEffect,
    on(name, fn) {
      if (!listeners.has(name)) listeners.set(name, [])
      listeners.get(name).push(fn)
      return () => {
        const list = listeners.get(name) || []
        const at = list.indexOf(fn)
        if (at >= 0) list.splice(at, 1)
      }
    },
    get(name) { return get(name) },
    emit(name, ...args) {
      for (const fn of [...(listeners.get(name) || [])]) fn(...args)
    },
  }
  const route = (name) => routes.find((item) => item.path === `/api/dsh-local-models/${name}`)
  const post = (name, payload = {}) => new Promise((resolve, reject) => {
    const target = route(name)
    if (!target) {
      reject(new Error(`missing bridge route: ${name}`))
      return
    }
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
      end(text) { resolve(text ? JSON.parse(text) : null) },
    }
    target.handler(req, res)
  })
  const dispose = () => {
    for (const fn of cleanups.splice(0)) {
      try {
        fn()
      } catch {
        /* best-effort teardown */
      }
    }
  }
  return { ctx, routes, route, post, emit: ctx.emit, listeners, cleanups, provides, dispose }
}

/** Reserve then release an ephemeral loopback port, so nothing listens on it. */
export async function closedPort() {
  const server = http.createServer()
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const { port } = server.address()
  await new Promise((resolve) => server.close(resolve))
  return port
}

/** Wait for a condition without busy-spinning; used for abort-mid-stream tests. */
export function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}
