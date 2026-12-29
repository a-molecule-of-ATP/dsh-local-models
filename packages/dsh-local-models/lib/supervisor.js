import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { rotateIfLarge } from './logrotate.js'
import { parseLlamaServerLog, parseLlamaServerRuntime } from './gguf.js'
import { detectGpuProcesses, processMemoryMiBForPid } from './gpu.js'
import { logPath, stateDir } from './store.js'

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const port = typeof address === 'object' && address !== null ? address.port : 0
      server.close(() => resolve(port))
    })
  })
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function tailFile(file, bytes) {
  try {
    const stat = fs.statSync(file)
    const size = stat.size
    const want = Math.min(Math.max(0, bytes), size)
    if (want === 0) return ''
    const fd = fs.openSync(file, 'r')
    try {
      const buffer = Buffer.allocUnsafe(want)
      fs.readSync(fd, buffer, 0, want, size - want)
      return buffer.toString('utf8')
    } finally {
      fs.closeSync(fd)
    }
  } catch {
    return ''
  }
}

/**
 * 跨平台停止进程树：Windows 用 taskkill /T /F；POSIX 优先向独立进程组（-pid）发信号，
 * 组不存在时回落单 PID。导出便于用假 sendSignal/spawnSync 做单测。
 */
export function signalProcessTree(pid, signal = 'SIGTERM', options = {}) {
  const platform = options.platform ?? process.platform
  const spawnSyncImpl = options.spawnSyncImpl ?? spawnSync
  const sendSignal = options.sendSignal ?? ((target, sig) => process.kill(target, sig))
  const num = Number(pid)
  if (!Number.isInteger(num) || num <= 0) return false
  if (platform === 'win32') {
    try {
      spawnSyncImpl('taskkill', ['/PID', String(num), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
      return true
    } catch {
      return false
    }
  }
  try {
    sendSignal(-num, signal)
    return true
  } catch {
    try {
      sendSignal(num, signal)
      return true
    } catch {
      return false
    }
  }
}

function killTree(pid, signal = 'SIGKILL') {
  signalProcessTree(pid, signal)
}

export function buildLaunchArgs(model, port, options = {}) {
  const args = [
    '-m', model.gguf,
    ...(model.mmproj ? ['--mmproj', model.mmproj] : []),
    '-c', String(model.contextWindow),
  ]
  if (model.fit === true) {
    args.push('--fit', 'on')
  } else {
    args.push('-ngl', String(model.ngl ?? 99))
  }
  if (model.flashAttention === 'on' || model.flashAttention === 'off') {
    args.push('-fa', model.flashAttention)
  }
  args.push('-ctk', model.kvType ?? 'q8_0', '-ctv', model.kvType ?? 'q8_0')
  args.push('-np', String(model.parallel ?? 1))
  if (model.vision && Number.isInteger(model.imageMinTokens) && model.imageMinTokens > 0) {
    args.push('--image-min-tokens', String(model.imageMinTokens))
  }
  if (model.vision && Number.isInteger(model.imageMaxTokens) && model.imageMaxTokens > 0) {
    args.push('--image-max-tokens', String(model.imageMaxTokens))
  }
  // MoE 专家放置与 GPU 专家缓存（语义化字段，避免用户手写 --n-cpu-moe 等裸参数）。
  if (model.cpuMoe === true) {
    args.push('--cpu-moe')
  } else if (Number.isInteger(model.nCpuMoe) && model.nCpuMoe > 0) {
    args.push('--n-cpu-moe', String(model.nCpuMoe))
  }
  if (Number.isInteger(model.moeCacheMiB) && model.moeCacheMiB > 0) {
    args.push('--moe-cache-mib', String(model.moeCacheMiB))
    if (typeof model.moeCacheCpuShare === 'number' && Number.isFinite(model.moeCacheCpuShare) && model.moeCacheCpuShare > 0) {
      args.push('--moe-cache-cpu-share', String(model.moeCacheCpuShare))
    }
  }
  // 投机解码：MTP / DFlash / DSpark / 草稿模型 / n-gram；不再只能靠 extraArgs 手写。
  if (typeof model.specType === 'string' && model.specType.trim().length > 0) {
    args.push('--spec-type', model.specType)
    if (typeof model.specDraftModel === 'string' && model.specDraftModel.trim().length > 0) {
      args.push('-md', model.specDraftModel)
    }
    if (Number.isInteger(model.specDraftMax) && model.specDraftMax > 0) {
      args.push('--spec-draft-n-max', String(model.specDraftMax))
    }
    if (Number.isInteger(model.specDraftMin) && model.specDraftMin > 0) {
      args.push('--spec-draft-n-min', String(model.specDraftMin))
    }
    if (Number.isInteger(model.specDraftNgl)) {
      args.push('--spec-draft-ngl', String(model.specDraftNgl))
    }
    if (Number.isInteger(model.specDraftUbatch) && model.specDraftUbatch > 0) {
      args.push('--spec-draft-n-ubatch', String(model.specDraftUbatch))
    }
    if (model.specDraftCpuMoe === true) {
      args.push('--spec-draft-cpu-moe')
    }
  }
  // 主机内存中的提示缓存：--cache-ram MiB（-1 不限 / 0 关闭）与每路上下文检查点数（0 关闭）。
  if (Number.isInteger(model.cacheRamMiB)) {
    args.push('--cache-ram', String(model.cacheRamMiB))
  }
  if (Number.isInteger(model.ctxCheckpoints)) {
    args.push('--ctx-checkpoints', String(model.ctxCheckpoints))
  }
  args.push(
    '--host', '127.0.0.1',
    '--port', String(port),
    '--jinja',
    '--no-webui',
    '--metrics',
    ...(Array.isArray(model.extraArgs) ? model.extraArgs : []),
  )
  return args
}

export function createSupervisor({ getEnginePath, onCalibration, onLifecycle, spawnImpl }) {
  /** @type {Map<string, any>} */
  const runtimes = new Map()

  function emitLifecycle(event) {
    if (typeof onLifecycle !== 'function' || !event || typeof event !== 'object') return
    try {
      onLifecycle(event)
    } catch {
      /* 观测回调不能影响模型进程生命周期 */
    }
  }

  function eventMeta(rt, extra = {}) {
    return {
      modelId: rt?.model?.id ?? null,
      model: rt?.model ?? null,
      runtime: rt ? snapshot(rt.model.id) : null,
      origin: rt?.origin ?? 'manual',
      recordHistory: rt?.recordHistory !== false && rt?.origin !== 'probe',
      ...extra,
    }
  }

  function snapshot(id) {
    const rt = runtimes.get(id)
    if (!rt) {
      return { state: 'stopped', pid: null, port: null, contextWindow: null, startedAt: null, lastError: null }
    }
    return {
      state: rt.state,
      pid: rt.pid,
      port: rt.port,
      contextWindow: rt.contextWindow,
      startedAt: rt.startedAt,
      lastError: rt.lastError,
    }
  }

  function listRuntime() {
    const out = {}
    for (const id of runtimes.keys()) out[id] = snapshot(id)
    return out
  }


  async function waitReady(rt, port, timeoutMs) {
    const deadline = Date.now() + timeoutMs
    const url = `http://127.0.0.1:${port}/v1/models`
    while (Date.now() < deadline) {
      if (rt.child.exitCode !== null || rt.exited) {
        throw new Error(`llama-server 提前退出（code=${rt.child.exitCode ?? 'unknown'}）\n${tailFile(rt.logFile, 1500)}`)
      }
      try {
        const response = await fetch(url, { method: 'GET' })
        if (response.ok) return
      } catch {
        /* not ready yet */
      }
      await sleep(400)
    }
    throw new Error(`等待 llama-server 就绪超时（${Math.round(timeoutMs / 1000)}s）`)
  }

  async function startProcess(model, options = {}) {
    const existing = runtimes.get(model.id)
    if (existing?.state === 'running') return snapshot(model.id)
    if (existing?.state === 'starting' && existing.readyPromise) {
      await existing.readyPromise
      return snapshot(model.id)
    }
    if (existing?.state === 'stopping' && existing.stopPromise) await existing.stopPromise

    const enginePath = String(getEnginePath() ?? '').trim()
    if (enginePath.length === 0) throw new Error('未配置 llama-server 引擎路径（enginePath）')
    if (!fs.existsSync(enginePath)) throw new Error(`找不到 llama-server 引擎：${enginePath}`)
    if (!fs.existsSync(model.gguf)) throw new Error(`找不到模型文件：${model.gguf}`)
    if (model.mmproj && !fs.existsSync(model.mmproj)) throw new Error(`找不到视觉投影文件：${model.mmproj}`)

    const port = await freePort()
    const dir = path.join(stateDir(), 'logs')
    fs.mkdirSync(dir, { recursive: true })
    const logFile = logPath(model.id)
    rotateIfLarge(logFile, 5 * 1024 * 1024)
    const logStream = fs.createWriteStream(logFile, { flags: 'a' })
    const args = buildLaunchArgs(model, port)
    logStream.write(`\n[${new Date().toISOString()}] spawn ${enginePath} ${args.join(' ')}\n`)

    const rt = {
      id: model.id,
      model,
      state: 'starting',
      pid: null,
      port,
      contextWindow: model.contextWindow,
      startedAt: null,
      lastError: null,
      child: null,
      logFile,
      logStream,
      exited: false,
      readyPromise: null,
      stopPromise: null,
      origin: typeof options.origin === 'string' && options.origin ? options.origin : 'manual',
      recordHistory: options.recordHistory !== false && options.origin !== 'probe',
      startedEmitted: false,
      stopEmitted: false,
    }
    runtimes.set(model.id, rt)

    let child
    try {
      child = (typeof spawnImpl === 'function' ? spawnImpl : spawn)(enginePath, args, {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        ...(process.platform === 'win32' ? {} : { detached: true }),
      })
    } catch (error) {
      rt.state = 'error'
      rt.lastError = String(error?.message ?? error)
      logStream.end()
      throw new Error(`无法启动 llama-server：${rt.lastError}`)
    }
    rt.child = child
    rt.pid = child.pid ?? null
    const append = (chunk) => {
      try {
        logStream.write(chunk)
      } catch {
        /* ignore log errors */
      }
    }
    child.stdout?.on('data', append)
    child.stderr?.on('data', append)
    child.once('error', (error) => {
      rt.exited = true
      if (rt.state === 'starting' || rt.state === 'running') {
        const wasRunning = rt.state === 'running'
        rt.state = 'error'
        rt.lastError = String(error?.message ?? error)
        if (wasRunning) emitLifecycle({ type: 'crashed', ...eventMeta(rt, { at: Date.now(), error: rt.lastError }) })
      }
    })
    child.once('exit', (code, signal) => {
      rt.exited = true
      rt.child.exitCode = code
      const wasStopping = rt.state === 'stopping' || rt.stopRequested === true
      if (wasStopping) {
        rt.state = 'stopped'
        rt.pid = null
        rt.port = null
        rt.exited = false
      } else if (rt.state === 'running' || rt.state === 'starting') {
        const wasRunning = rt.state === 'running'
        rt.state = 'error'
        rt.lastError = `llama-server 意外退出（code=${code ?? 'null'}, signal=${signal ?? 'null'}）\n${tailFile(logFile, 1200)}`
        if (wasRunning) {
          emitLifecycle({
            type: 'crashed',
            ...eventMeta(rt, { at: Date.now(), code: code ?? null, signal: signal ?? null, error: rt.lastError }),
          })
        }
      }
      try {
        logStream.end()
      } catch {
        /* ignore */
      }
      if (rt.resolveStop) rt.resolveStop()
    })

    rt.readyPromise = (async () => {
      try {
        await waitReady(rt, port, 120000)
        if (rt.state !== 'starting') throw new Error(rt.lastError ?? 'llama-server 启动被中断')
        rt.state = 'running'
        rt.startedAt = Date.now()
        // 实测校准：优先解析日志 model/KV/compute buffer；新构建无这些行时，
        // 用 nvidia-smi 按 PID 读运行中 llama-server 的真实显存占用 + 日志运行态标记。
        try {
          const logText = tailFile(rt.logFile, 64 * 1024)
          const parsed = parseLlamaServerLog(logText) || {}
          const runtime = parseLlamaServerRuntime(logText) || {}
          const hasBufferCalibration = parsed.weightsMiB !== undefined ||
            parsed.kvMiB !== undefined || parsed.computeMiB !== undefined
          let calibration = null
          if (hasBufferCalibration) {
            calibration = {
              ...parsed,
              contextWindow: rt.model.contextWindow,
              ...(runtime.fitFailed ? { fitFailed: true } : {}),
              source: 'log',
            }
          } else {
            const processes = await detectGpuProcesses({ force: true })
            const measuredMiB = await processMemoryMiBForPid(rt.pid, processes, { force: true })
            if (measuredMiB !== null) {
              calibration = {
                totalMiB: measuredMiB,
                contextWindow: rt.model.contextWindow,
                ...(runtime.nCtxSlot !== undefined ? { nCtxSlot: runtime.nCtxSlot } : {}),
                ...(runtime.fitFailed ? { fitFailed: true } : {}),
                ...(runtime.offloadedLayers !== undefined ? { offloadedLayers: runtime.offloadedLayers } : {}),
                source: 'gpu-process',
              }
            }
          }
          if (calibration) {
            // 无论走日志 buffer 分支还是 gpu-process 分支，统一补上 offload 证据，供实测判定「是否溢出到 CPU」。
            if (runtime.offloadedLayers !== undefined) calibration.offloadedLayers = runtime.offloadedLayers
            if (runtime.totalLayers !== undefined) calibration.totalLayers = runtime.totalLayers
            if (runtime.fitFailed) calibration.fitFailed = true
          }
          if (calibration && typeof onCalibration === 'function') {
            await onCalibration({ model: rt.model, calibration, logFile: rt.logFile, pid: rt.pid })
          }
          rt.startedEmitted = true
          emitLifecycle({
            type: 'started',
            ...eventMeta(rt, {
              at: Date.now(),
              startedAt: rt.startedAt,
              peakVramMiB: calibration && Number.isFinite(Number(calibration.totalMiB)) ? Number(calibration.totalMiB) : null,
            }),
          })
        } catch {
          /* calibration is best-effort */
        }
        if (!rt.startedEmitted) {
          rt.startedEmitted = true
          emitLifecycle({ type: 'started', ...eventMeta(rt, { at: Date.now(), startedAt: rt.startedAt, peakVramMiB: null }) })
        }
      } catch (error) {
        rt.state = 'error'
        rt.lastError = String(error?.message ?? error)
        if (rt.pid !== null) killTree(rt.pid, 'SIGKILL')
        throw error
      }
    })()
    try {
      await rt.readyPromise
    } finally {
      rt.readyPromise = null
    }
    return snapshot(model.id)
  }

  async function start(model, options = {}) {
    const origin = typeof options.origin === 'string' && options.origin ? options.origin : 'manual'
    try {
      return await startProcess(model, options)
    } catch (error) {
      const rt = runtimes.get(model?.id)
      emitLifecycle({
        type: 'start-failed',
        modelId: model?.id ?? null,
        model: model ?? null,
        runtime: rt ? snapshot(rt.model.id) : null,
        origin,
        recordHistory: options.recordHistory !== false && origin !== 'probe',
        at: Date.now(),
        error: String(error?.message ?? error),
      })
      throw error
    }
  }

  async function stop(id, reason = 'user') {
    const rt = runtimes.get(id)
    if (!rt) return
    if (rt.readyPromise) {
      try {
        await rt.readyPromise
      } catch {
        /* start failed */
      }
    }
    // 已异常退出（state=error）的运行由 crashed 事件收尾，后续 stop 不应再补发 stopped。
    const lifecycleOpen = rt.startedEmitted === true && !rt.stopEmitted && rt.state !== 'error'
    const emitStopped = () => {
      if (!lifecycleOpen || rt.stopEmitted) return
      rt.stopEmitted = true
      emitLifecycle({
        type: 'stopped',
        ...eventMeta(rt, {
          at: Date.now(),
          startedAt: rt.startedAt,
          reason: rt.stopReason || reason,
        }),
      })
    }
    if (rt.stopReason === undefined || rt.stopReason === null) rt.stopReason = reason
    if (rt.pid === null || rt.exited || rt.state === 'stopped') {
      rt.state = 'stopped'
      rt.pid = null
      rt.port = null
      rt.lastError = null
      emitStopped()
      return
    }
    rt.state = 'stopping'
    rt.stopRequested = true
    const pid = rt.pid
    rt.stopPromise = new Promise((resolve) => {
      let done = false
      const finish = () => {
        if (done) return
        done = true
        clearTimeout(timer)
        rt.stopPromise = null
        resolve()
      }
      rt.resolveStop = finish
      const timer = setTimeout(() => {
        killTree(pid, 'SIGKILL')
        finish()
      }, 8000)
      killTree(pid, 'SIGTERM')
      rt.child.once('exit', finish)
    })
    await rt.stopPromise
    rt.state = 'stopped'
    rt.pid = null
    rt.port = null
    rt.lastError = null
    emitStopped()
    try {
      rt.logStream.end()
    } catch {
      /* ignore */
    }
  }

  async function stopAll(reason = 'shutdown') {
    for (const id of [...runtimes.keys()]) {
      try {
        await stop(id, reason)
      } catch {
        /* ignore */
      }
    }
  }

  return { start, stop, stopAll, snapshot, listRuntime }
}
