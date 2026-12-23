import fs from 'node:fs'
import path from 'node:path'
import { EngineError } from './engine-errors.js'
import {
  ENGINE_VERSION,
  downloadBytesOf,
  getEngineBackend,
  getEnginePlan,
} from './engine-plans.js'
import { installEngine, isValidInstall, readInstallInfo, runtimeRoot } from './engine-install.js'

/**
 * 引擎下载/安装的单任务控制器（只允许一个 job 并发；状态由 getState() 轮询）。
 * 不直接碰 HTTP：由 manager / bridge 调用 start/cancel 并读 snapshot()。
 *
 * start({ version?, backend?, confirm }) 立即返回初始快照，后台运行 install；
 * 进度事件映射为 job 字段供面板轮询（每 2 秒 state 轮询足够，不额外发流）。
 * 安装成功后：若当前 enginePath 为空或文件不存在，才通过 saveEnginePath 写入托管 exe 路径。
 */
export function createEngineManager(options = {}) {
  const getConfig = typeof options.getConfig === 'function' ? options.getConfig : () => ({ enginePath: '' })
  const saveEnginePath = typeof options.saveEnginePath === 'function' ? options.saveEnginePath : null
  const log = typeof options.log === 'function' ? options.log : () => {}
  const install = typeof options.install === 'function' ? options.install : installEngine
  const now = typeof options.now === 'function' ? options.now : () => new Date()
  const rootOf = () => {
    const root = options.root
    if (typeof root === 'function') return root()
    if (typeof root === 'string' && root.length > 0) return root
    return runtimeRoot()
  }

  let job = null
  let controller = null
  let runSeq = 0

  const TERMINAL = new Set(['done', 'error', 'canceled'])
  const isActive = () => job !== null && !TERMINAL.has(job.state)
  const snapshot = () => (job === null ? null : { ...job, error: job.error ? { ...job.error } : null })

  function setJob(patch) {
    if (!job) return
    job = { ...job, ...patch }
  }

  function managed() {
    try {
      const root = rootOf()
      const plan = getEnginePlan()
      const list = []
      for (const backend of Object.values(plan.backends)) {
        const dir = path.join(root, backend.dirName)
        const exists = fs.existsSync(dir)
        const valid = isValidInstall(dir, backend, plan.version)
        if (!exists && !valid) continue
        const info = readInstallInfo(dir)
        list.push({
          version: plan.version,
          backend: backend.id,
          label: backend.label,
          dirName: backend.dirName,
          dir,
          exePath: path.join(dir, 'llama-server.exe'),
          valid,
          installedAt: typeof info?.installedAt === 'string' ? info.installedAt : null,
        })
      }
      return list
    } catch {
      return []
    }
  }

  function start(payload = {}) {
    const input = payload && typeof payload === 'object' ? payload : {}
    if (input.confirm !== true) {
      throw new Error('下载引擎前需要用户确认（confirm: true）')
    }
    if (isActive()) {
      throw new Error('已有引擎下载任务进行中，请等待完成或先取消')
    }
    const plan = getEnginePlan(input.version ?? ENGINE_VERSION)
    const backend = getEngineBackend(input.backend ?? 'cuda13.5', plan.version)
    const id = ++runSeq
    const startedAt = now().toISOString()
    job = {
      id,
      state: 'checking',
      version: plan.version,
      backend: backend.id,
      label: backend.label,
      asset: null,
      received: 0,
      total: 0,
      completedBytes: 0,
      totalBytes: downloadBytesOf(backend),
      percent: 0,
      resumed: false,
      direct: false,
      via: null,
      dir: null,
      exePath: null,
      enginePath: null,
      alreadyValid: false,
      error: null,
      startedAt,
      finishedAt: null,
    }
    controller = new AbortController()
    const signal = controller.signal
    const run = async () => {
      try {
        const result = await install({
          version: plan.version,
          backend: backend.id,
          signal,
          onProgress: (event) => {
            if (!job || job.id !== id || !event || typeof event !== 'object') return
            const patch = {}
            if (event.phase === 'checking') {
              patch.state = 'checking'
            } else if (event.phase === 'downloading') {
              patch.state = 'downloading'
              if (Number.isFinite(event.percent)) patch.percent = Math.min(100, Math.max(0, Math.trunc(event.percent)))
              if (Number.isFinite(event.completedBytes)) patch.completedBytes = Math.max(0, Math.trunc(event.completedBytes))
              if (Number.isFinite(event.totalBytes)) patch.totalBytes = Math.max(0, Math.trunc(event.totalBytes))
              if (typeof event.asset === 'string' && event.asset.length > 0) {
                patch.asset = event.asset
                if (Number.isFinite(event.received)) patch.received = Math.max(0, Math.trunc(event.received))
                if (Number.isFinite(event.total)) patch.total = Math.max(0, Math.trunc(event.total))
              }
              if (typeof event.resumed === 'boolean') patch.resumed = event.resumed
              if (typeof event.direct === 'boolean') patch.direct = event.direct
              if (typeof event.via === 'string') patch.via = event.via
            } else if (event.phase === 'extracting') {
              patch.state = 'extracting'
              patch.percent = 100
              if (Number.isFinite(event.totalBytes)) patch.totalBytes = Math.max(0, Math.trunc(event.totalBytes))
              if (Number.isFinite(event.completedBytes)) patch.completedBytes = Math.max(0, Math.trunc(event.completedBytes))
            } else if (event.phase === 'done') {
              patch.state = 'done'
              patch.percent = 100
            } else {
              return
            }
            setJob(patch)
          },
        })
        if (!job || job.id !== id) return
        const exePath = String(result?.exePath ?? '')
        let enginePath = null
        try {
          const current = String(getConfig()?.enginePath ?? '').trim()
          const currentMissing = current.length === 0 || !fs.existsSync(current)
          if (currentMissing && saveEnginePath && exePath.length > 0) {
            saveEnginePath(exePath)
            enginePath = exePath
          }
        } catch (error) {
          log(`engine path update failed: ${error?.message ?? error}`)
        }
        setJob({
          state: 'done',
          percent: 100,
          completedBytes: job.totalBytes,
          dir: String(result?.dir ?? ''),
          exePath,
          enginePath,
          alreadyValid: result?.alreadyValid === true,
          error: null,
          finishedAt: now().toISOString(),
        })
        log(`engine ready: ${plan.version} ${backend.id} -> ${exePath}${enginePath ? ' (enginePath updated)' : ''}`)
      } catch (error) {
        if (!job || job.id !== id) return
        const code = typeof error?.code === 'string' ? error.code : null
        const isCanceled = signal.aborted || code === 'ENGINE_DOWNLOAD_CANCELED' || code === 'ENGINE_INSTALL_CANCELED'
        setJob({
          state: isCanceled ? 'canceled' : 'error',
          error: { code, message: String(error?.message ?? error) },
          finishedAt: now().toISOString(),
        })
        log(`engine install ${isCanceled ? 'canceled' : 'failed'}: ${code ?? ''} ${error?.message ?? error}`)
      }
    }
    void run()
    return snapshot()
  }

  function cancel() {
    if (!isActive()) return false
    try { controller?.abort() } catch { /* ignore */ }
    return true
  }

  function dispose() {
    try { controller?.abort() } catch { /* ignore */ }
  }

  return { start, cancel, dispose, snapshot, managed, isActive }
}

export { EngineError }
