import { execFile } from 'node:child_process'

const GPU_CACHE_MS = 5000
const PROCESS_CACHE_MS = 2000
let cache = { at: 0, value: undefined }
let processCache = { at: 0, value: [] }
let lastGoodGpu = null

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

// Windows 消费级 GeForce 在 WDDM 下 nvidia-smi 的 per-process 显存列恒为 [N/A]；
// 回落到 Windows 性能计数器（PDH，即任务管理器"专用 GPU 内存"同源）按 PID 取专用显存。
// 非 win32 或 nvidia-smi 已能取到值时不会触发，避免无谓的 powershell 开销。
const PDH_CACHE_MS = 4000
let pdhCache = { pid: 0, at: 0, value: null }
const PDH_PS_SCRIPT = '$ErrorActionPreference="SilentlyContinue";$c=Get-Counter "\\GPU Process Memory(pid_${env:DSH_PID}_*)\\Local Usage";if($c){$v=($c.CounterSamples|Measure-Object CookedValue -Sum).Sum/1MB;[math]::Round($v,1).ToString([System.Globalization.CultureInfo]::InvariantCulture)}else{-1}'

/** 解析 PDH 输出中的 MiB 数值；-1/空/非数字视为取不到。 */
export function parsePdhMiB(raw) {
  const match = String(raw ?? '').match(/-?\d+(\.\d+)?/g)
  if (!match) return null
  const value = Number(match[match.length - 1])
  if (!Number.isFinite(value) || value < 0) return null
  return Math.round(value * 10) / 10
}

function queryPdhProcessMemoryMiB(pid) {
  return new Promise((resolve) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', PDH_PS_SCRIPT],
      { windowsHide: true, timeout: 5000, maxBuffer: 32 * 1024, env: { ...process.env, DSH_PID: String(pid) } },
      (error, stdout) => {
        if (error) return resolve(null)
        resolve(parsePdhMiB(stdout))
      },
    )
  })
}

/** 按 PID 取运行中 llama-server 的真实显存（MiB）：先查 nvidia-smi 列表，取不到再惰性回落 PDH。 */
export async function processMemoryMiBForPid(pid, processes, { force = false } = {}) {
  const fromNvidia = gpuProcessMemoryMiB(pid, processes)
  if (fromNvidia !== null) return fromNvidia
  if (process.platform !== 'win32') return null
  const num = Number(pid)
  if (!Number.isInteger(num) || num <= 0) return null
  const now = Date.now()
  if (!force && pdhCache.pid === num && now - pdhCache.at < PDH_CACHE_MS) return pdhCache.value
  const value = await queryPdhProcessMemoryMiB(num)
  pdhCache = { pid: num, at: Date.now(), value }
  return value
}

/**
 * 探测结果合并：成功则返回新值（stale=false）；失败（fresh 为 null）但此前有成功值时，
 * 沿用上次结果并标 stale=true，避免消费级 N 卡 nvidia-smi 偶发失败把 total/free 投毒成 null，
 * 导致前端档位/推荐值瞬间放开到无穷再回落（切窗闪烁）。无任何历史时返回 null。
 */
export function mergeStaleGpu(lastGood, fresh) {
  if (fresh) return { ...fresh, stale: false }
  if (lastGood) return { ...lastGood, stale: true }
  return null
}

/**
 * 清掉 GPU 探测的 5 秒缓存，让下一次 detectGpu() 重新执行 nvidia-smi。
 * 用于模型启停后：缓存的可能是模型运行期间的低空闲值，停完若继续读缓存，
 * 面板会把「模型已停止」的预算按运行时的旧低空闲算成全超限（反之启动后也会短暂高空闲）。
 * 保留 lastGoodGpu 仅作探测失败时的 stale 回退。
 */
export function invalidateGpuCache() {
  cache = { at: 0, value: undefined }
}

export function detectGpu({ force = false } = {}) {
  const now = Date.now()
  if (!force && cache.value !== undefined && now - cache.at < GPU_CACHE_MS) return Promise.resolve(cache.value)
  const processesPromise = detectGpuProcesses({ force })
  // 保留上一次成功值，探测失败时回退，避免投毒成 null
  const prevGood = lastGoodGpu
  cache = { at: now, value: prevGood ?? null }
  return new Promise((resolve) => {
    execFile(
      'nvidia-smi',
      ['--query-gpu=name,memory.total,memory.free', '--format=csv,noheader,nounits'],
      { windowsHide: true, timeout: 4000, maxBuffer: 64 * 1024 },
      async (error, stdout) => {
        const processes = await processesPromise
        if (error) {
          const fallback = mergeStaleGpu(prevGood, null)
          cache = { at: Date.now(), value: fallback }
          return resolve(fallback)
        }
        const gpu = adaptNvidia(stdout)
        const merged = mergeStaleGpu(prevGood, gpu ? { ...gpu, processes } : null)
        if (gpu) lastGoodGpu = { ...gpu, processes }
        cache = { at: Date.now(), value: merged }
        resolve(merged)
      },
    )
  })
}
