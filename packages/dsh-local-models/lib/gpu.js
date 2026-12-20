import { execFile } from 'node:child_process'

const GPU_CACHE_MS = 5000
let cache = { at: 0, value: undefined }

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
        const line = String(stdout ?? '').split(/\r?\n/).find((item) => item.trim().length > 0)
        if (!line) return resolve(null)
        const parts = line.split(',').map((item) => item.trim())
        if (parts.length < 3) return resolve(null)
        const totalMiB = Number(parts[1])
        const freeMiB = Number(parts[2])
        if (!Number.isFinite(totalMiB) || !Number.isFinite(freeMiB)) return resolve(null)
        const value = { name: parts[0], totalMiB, freeMiB }
        cache = { at: Date.now(), value }
        resolve(value)
      },
    )
  })
}
