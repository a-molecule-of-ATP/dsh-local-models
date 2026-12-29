export const BRIDGE_PREFIX = '/api/dsh-local-models'
import { readPluginIcon } from './profile/owner-discovery.js'
import { profileRoots } from './profile/collector.js'
const MAX_BODY_BYTES = 256 * 1024

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]'])

function isLoopbackAddress(addr) {
  const text = String(addr ?? '').trim()
  return text === '127.0.0.1' || text === '::1' || text === '::ffff:127.0.0.1'
}

function hostnameOf(hostHeader) {
  const text = String(hostHeader ?? '').trim().toLowerCase()
  if (text.length === 0) return ''
  if (text.startsWith('[')) {
    const end = text.indexOf(']')
    return end > 0 ? text.slice(0, end + 1) : ''
  }
  return text.split(':')[0]
}

export function isBridgeRequestAllowed(req) {
  const peer = String(req?.socket?.remoteAddress ?? '').trim()
  if (!isLoopbackAddress(peer)) return false
  const headers = req?.headers ?? {}
  if (headers['sec-fetch-site'] === 'cross-site') return false
  const hostname = hostnameOf(headers.host)
  if (!LOOPBACK_HOSTS.has(hostname)) return false
  const origin = headers.origin
  if (typeof origin === 'string' && origin.length > 0) {
    try {
      const url = new URL(origin)
      if (!LOOPBACK_HOSTS.has(url.hostname.toLowerCase())) return false
    } catch {
      return false
    }
  }
  return true
}

function writeJson(res, status, payload) {
  try {
    res.statusCode = status
    res.setHeader('content-type', 'application/json; charset=utf-8')
    res.end(JSON.stringify(payload))
  } catch {
    /* client may be gone */
  }
}

export function readJsonBody(req, { timeoutMs = 15000, maxBytes = MAX_BODY_BYTES } = {}) {
  return new Promise((resolve) => {
    let settled = false
    let size = 0
    const chunks = []
    const finish = (value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(value)
    }
    const timer = setTimeout(() => finish({ state: 'timeout' }), timeoutMs)
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > maxBytes) {
        finish({ state: 'toobig' })
        try { req.destroy() } catch { /* ignore */ }
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (size === 0) return finish({ state: 'ok', value: {} })
      try {
        const value = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        finish({ state: 'ok', value: value !== null && typeof value === 'object' ? value : {} })
      } catch {
        finish({ state: 'bad' })
      }
    })
    req.on('error', () => finish({ state: 'aborted' }))
    req.on('aborted', () => finish({ state: 'aborted' }))
  })
}

/** Pure route handlers usable without HTTP; each returns a data object merged into {ok:true,...}. */
export function createBridgeHandlers(manager) {
  return {
    state: async (payload) => ({ state: await manager.getState({ forceGpu: payload?.force === true }) }),
    start: async (payload) => {
      const id = String(payload?.id ?? '').trim()
      if (id.length === 0) throw new Error('缺少模型 id')
      return { runtime: await manager.start(id) }
    },
    stop: async (payload) => {
      const id = payload?.id
      await manager.stop(typeof id === 'string' && id.trim().length > 0 ? id.trim() : undefined)
      return {}
    },
    'save-model': async (payload) => ({ state: await manager.saveModel(payload?.model) }),
    'delete-model': async (payload) => {
      const id = String(payload?.id ?? '').trim()
      if (payload?.removeFiles === true) return { state: await manager.deleteModel(id, { removeFiles: true }) }
      return { state: await manager.deleteModel(id) }
    },
    'models-scan-ollama': async () => ({ ollama: await manager.scanOllamaModels() }),
    'models-inspect': async (payload) => ({ inspection: await manager.inspectModel(payload ?? {}) }),
    'models-import': async (payload) => manager.importModel(payload ?? {}),
    'models-import-cancel': async () => ({ state: await manager.cancelImport() }),
    'models-probe': async (payload) => manager.startProbe(payload ?? {}),
    'models-probe-cancel': async () => ({ state: await manager.cancelProbe() }),
    'save-settings': async (payload) => ({ state: await manager.saveSettings(payload ?? {}) }),
    'engine-install': async (payload) => {
      if (payload?.confirm !== true) throw new Error('下载引擎前需要用户确认（confirm: true）')
      return { state: await manager.startEngineInstall(payload ?? {}) }
    },
    'engine-cancel': async () => ({ state: await manager.cancelEngineInstall() }),
    'log-tail': async (payload) => ({ text: await manager.logTail(String(payload?.id ?? '').trim(), payload?.bytes) }),
    'run-history': async (payload) => manager.getRunHistory(payload ?? {}),
    'run-history-clear': async (payload) => manager.clearRunHistory(payload ?? {}),
    'library-adopt-model': async (payload) => manager.adoptModelToLibrary(payload ?? {}),
    'library-remove-orphan': async (payload) => manager.removeLibraryOrphan(payload ?? {}),
    'plugin-icon': async (payload) => {
      const packageName = String(payload?.package ?? '').trim()
      if (!packageName) throw new Error('缺少插件包名')
      const icon = readPluginIcon(packageName, { roots: profileRoots() })
      return icon ? { icon } : {}
    },
  }
}

export function createBridgeRoutes(manager) {
  const handlers = createBridgeHandlers(manager)
  return Object.entries(handlers).map(([name, fn]) => ({
    kind: 'exact',
    path: `${BRIDGE_PREFIX}/${name}`,
    auth: 'anonymous',
    handler: async (req, res) => {
      if (!isBridgeRequestAllowed(req)) {
        writeJson(res, 403, { ok: false, error: '只接受来自本机的请求' })
        return
      }
      if (String(req.method ?? '').toUpperCase() !== 'POST') {
        writeJson(res, 405, { ok: false, error: `不支持的请求方法：${req.method ?? ''}` })
        return
      }
      const read = await readJsonBody(req)
      if (read.state === 'toobig') {
        writeJson(res, 413, { ok: false, error: '请求体过大' })
        return
      }
      if (read.state === 'bad') {
        writeJson(res, 400, { ok: false, error: '请求体不是合法 JSON' })
        return
      }
      if (read.state !== 'ok') {
        writeJson(res, 408, { ok: false, error: '请求体读取超时或被中断' })
        return
      }
      try {
        const data = await fn(read.value)
        writeJson(res, 200, { ok: true, ...(data ?? {}) })
      } catch (error) {
        const payload = { ok: false, error: String(error?.message ?? error) }
        if (error && typeof error.code === 'string' && error.code.length > 0) {
          payload.code = error.code
          payload.params = error.params && typeof error.params === 'object' ? error.params : {}
        }
        writeJson(res, 200, payload)
      }
    },
  }))
}
