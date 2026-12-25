import { execFile } from 'node:child_process'

const GPU_CACHE_MS = 5000
let cache = { at: 0, value: undefined }

// 设备/显存抽象：保留 vendor / backend / unifiedMemory / devices / multiDevice 字段，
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

export function detectGpu({ force = false } = {}) {
  const now = Date.now()
  if (!force && cache.value !== undefined && now - cache.at < GPU_CACHE_MS) return cache.value
  cache = { at: now, value: null }
  return new Promise((resolve) => {
    execFile(
      'nvidia-smi',
      ['--query-gpu=name,memory.total,memory.free', '--format=csv,noheader,nounits'],
      { windowsHide: true, timeout: 4000, maxBuffer: 64 * 1024 },
      (error, stdout) => {
        if (error) return resolve(null)
        const value = adaptNvidia(stdout)
        if (!value) return resolve(null)
        cache = { at: Date.now(), value }
        resolve(value)
      },
    )
  })
}
