import { execFile } from 'node:child_process'

const GPU_CACHE_MS = 5000
const PROCESS_CACHE_MS = 2000
let cache = { at: 0, value: undefined }
let processCache = { at: 0, value: [] }

// 设备/显存抽象：保留 vendor / backend / unifiedMemory / devices / deviceCount / multiDevice 字段，
// 便于后续接入 Vulkan、ROCm、Apple Metal 或核显共享内存；目前探测源为 nvidia-smi。
function adaptNvidia(stdout) {
  const lines = String(stdout ?? '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
  const devices = []
  for (const line of lines) {
    const parts = line.split(',').map((item) => item.trim())
    if (parts.length < 3) continue
    const totalMiB = Number(parts[1])
    const freeMiB = Number(parts[2])
    if (!Number.isFinite(totalMiB) || !Number.isFinite(freeMiB)) continue
    devices.push({ index: devices.length, name: parts[0], totalMiB, freeMiB })
  }
  if (devices.length === 0) return null
  const totalMiB = devices.reduce((sum, item) => sum + item.totalMiB, 0)
  const freeMiB = devices.reduce((sum, item) => sum + item.freeMiB, 0)
  const multiDevice = devices.length > 1
  return {
    name: devices[0].name,
    totalMiB,
    freeMiB,
    vendor: 'nvidia',
    backend: 'cuda',
    unifiedMemory: false,
    deviceCount: devices.length,
    multiDevice,
    devices,
    ...(multiDevice ? { multiDeviceNote: `${devices.length} 张显卡合计显存；预算按合计空闲估算，实际负载均衡由 llama.cpp 决定` } : {}),
  }
}

/** 解析 nvidia-smi --query-compute-apps 输出；支持 pid,used_gpu_memory 或 pid,process_name,used_gpu_memory。 */
export function parseGpuProcesses(stdout) {
  const out = []
  for (const raw of String(stdout ?? '').split(/\r?\n/)) {
    const parts = raw.split(',').map((item) => item.trim())
    if (parts.length < 2) continue
    const pid = Number(parts[0])
    const usedMiB = Number(parts[parts.length - 1])
    if (!Number.isInteger(pid) || pid <= 0 || !Number.isFinite(usedMiB) || usedMiB < 0) continue
    out.push({ pid, usedMiB: Math.round(usedMiB * 100) / 100 })
  }
  return out
}

/** 按 PID 查运行中 llama-server 的真实显存占用（MiB）；查不到返回 null。 */
export function gpuProcessMemoryMiB(pid, processes) {
  const num = Number(pid)
  if (!Number.isInteger(num) || num <= 0 || !Array.isArray(processes)) return null
  const hit = processes.find((item) => Number(item?.pid) === num && Number.isFinite(Number(item?.usedMiB)))
  return hit ? Number(hit.usedMiB) : null
}

export function detectGpuProcesses({ force = false } = {}) {
  const now = Date.now()
  if (!force && now - processCache.at < PROCESS_CACHE_MS) return Promise.resolve(processCache.value)
  return new Promise((resolve) => {
    execFile(
      'nvidia-smi',
      ['--query-compute-apps=pid,used_gpu_memory', '--format=csv,noheader,nounits'],
      { windowsHide: true, timeout: 4000, maxBuffer: 64 * 1024 },
      (error, stdout) => {
        if (error) return resolve(processCache.value)
        const value = parseGpuProcesses(stdout)
        processCache = { at: Date.now(), value }
        resolve(value)
      },
    )
  })
}

export function detectGpu({ force = false } = {}) {
  const now = Date.now()
  if (!force && cache.value !== undefined && now - cache.at < GPU_CACHE_MS) return Promise.resolve(cache.value)
  const processesPromise = detectGpuProcesses({ force })
  cache = { at: now, value: null }
  return new Promise((resolve) => {
    execFile(
      'nvidia-smi',
      ['--query-gpu=name,memory.total,memory.free', '--format=csv,noheader,nounits'],
      { windowsHide: true, timeout: 4000, maxBuffer: 64 * 1024 },
      async (error, stdout) => {
        if (error) {
          await processesPromise
          return resolve(null)
        }
        const gpu = adaptNvidia(stdout)
        const processes = await processesPromise
        if (!gpu) return resolve(null)
        const value = { ...gpu, processes }
        cache = { at: Date.now(), value }
        resolve(value)
      },
    )
  })
}
