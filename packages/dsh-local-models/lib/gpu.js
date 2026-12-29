import { execFile } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const GPU_CACHE_MS = 5000
const PROCESS_CACHE_MS = 2000
const MIB = 1024 * 1024
let cache = { at: 0, value: undefined }
let processCache = { at: 0, value: [] }
let lastGoodGpu = null

function execText(file, args, options = {}) {
  return new Promise((resolve) => {
    execFile(
      file,
      args,
      { windowsHide: true, timeout: 4000, maxBuffer: 256 * 1024, ...options },
      (error, stdout) => {
        if (error) return resolve(null)
        resolve(String(stdout ?? ''))
      },
    )
  })
}

function sumGpu(devices, meta) {
  if (!Array.isArray(devices) || devices.length === 0) return null
  const totalMiB = devices.reduce((sum, item) => sum + (Number(item.totalMiB) || 0), 0)
  const freeMiB = devices.reduce((sum, item) => sum + (Number(item.freeMiB) || 0), 0)
  const multiDevice = devices.length > 1
  return {
    name: devices[0].name || meta.name || meta.vendor,
    totalMiB: Math.round(totalMiB * 10) / 10,
    freeMiB: Math.round(freeMiB * 10) / 10,
    vendor: meta.vendor,
    backend: meta.backend,
    unifiedMemory: meta.unifiedMemory === true,
    deviceCount: devices.length,
    multiDevice,
    devices,
    ...(multiDevice ? { multiDeviceNote: `${devices.length} 张显卡合计显存；预算按合计空闲估算，实际负载均衡由 llama.cpp 决定` } : {}),
  }
}

// 设备/显存抽象：vendor / backend / unifiedMemory / devices / deviceCount / multiDevice 统一输出，
// 探测源按平台组成 provider 链：Windows/Linux NVIDIA → Linux ROCm/DRM sysfs → macOS Apple Silicon 统一内存。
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
  return sumGpu(devices, { vendor: 'nvidia', backend: 'cuda' })
}

/** 解析 nvidia-smi --query-gpu 输出（导出供 fixture 测试）。 */
export function parseNvidiaGpu(stdout) {
  return adaptNvidia(stdout)
}

/** 解析 rocm-smi --showmeminfo vram --showproductname --json 输出（AMD Linux）。 */
export function parseRocmSmi(stdout) {
  let raw
  try {
    raw = JSON.parse(String(stdout ?? ''))
  } catch {
    return null
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const devices = []
  const keys = Object.keys(raw).sort((a, b) => {
    const na = Number(String(a).replace(/\D+/g, ''))
    const nb = Number(String(b).replace(/\D+/g, ''))
    return na - nb
  })
  for (const key of keys) {
    const card = raw[key]
    if (!card || typeof card !== 'object' || Array.isArray(card)) continue
    const fields = Object.entries(card)
    const totalEntry = fields.find(([name]) => /vram total memory/i.test(name) && !/used/i.test(name))
    const usedEntry = fields.find(([name]) => /vram total used memory/i.test(name))
    if (!totalEntry || !usedEntry) continue
    const totalBytes = Number(String(totalEntry[1]).replace(/[^\d.]/g, ''))
    const usedBytes = Number(String(usedEntry[1]).replace(/[^\d.]/g, ''))
    if (!Number.isFinite(totalBytes) || totalBytes <= 0 || !Number.isFinite(usedBytes)) continue
    const nameEntry = fields.find(([name]) =>
      /^(card series|card model|device name|product name|card name)$/i.test(String(name).trim()),
    )
    const totalMiB = Math.round((totalBytes / MIB) * 10) / 10
    const usedMiB = Math.min(totalMiB, Math.max(0, Math.round((usedBytes / MIB) * 10) / 10))
    devices.push({
      index: devices.length,
      name: String(nameEntry?.[1] ?? key).trim() || key,
      totalMiB,
      freeMiB: Math.max(0, Math.round((totalMiB - usedMiB) * 10) / 10),
    })
  }
  return sumGpu(devices, { vendor: 'amd', backend: 'rocm' })
}

/** 读取 Linux DRM sysfs（/sys/class/drm 下 cardN 节点的 mem_info_vram 统计）；无 AMD/独立显存节点时返回 null。 */
export function readDrmSysfs(root = '/sys/class/drm', fsImpl = fs) {
  let entries
  try {
    entries = fsImpl.readdirSync(root, { withFileTypes: true })
  } catch {
    return null
  }
  const devices = []
  for (const entry of entries) {
    if (!/^card\d+$/.test(entry.name)) continue
    const deviceDir = path.join(root, entry.name, 'device')
    let totalBytes
    let usedBytes
    let vendorId
    try {
      totalBytes = Number(String(fsImpl.readFileSync(path.join(deviceDir, 'mem_info_vram_total'), 'utf8')).trim())
      usedBytes = Number(String(fsImpl.readFileSync(path.join(deviceDir, 'mem_info_vram_used'), 'utf8')).trim())
      vendorId = String(fsImpl.readFileSync(path.join(deviceDir, 'vendor'), 'utf8')).trim().toLowerCase()
    } catch {
      continue
    }
    if (!Number.isFinite(totalBytes) || totalBytes <= 0 || !Number.isFinite(usedBytes)) continue
    // 只接受独立显存节点；核显共享系统内存没有 mem_info_vram_total 或 total=0，已被跳过。
    const totalMiB = Math.round((totalBytes / MIB) * 10) / 10
    const usedMiB = Math.min(totalMiB, Math.max(0, Math.round((usedBytes / MIB) * 10) / 10))
    const vendor = vendorId === '0x1002' ? 'amd' : vendorId === '0x10de' ? 'nvidia' : vendorId === '0x8086' ? 'intel' : 'unknown'
    devices.push({
      index: devices.length,
      name: `${vendor === 'unknown' ? 'GPU' : vendor.toUpperCase()} (${entry.name})`,
      totalMiB,
      freeMiB: Math.max(0, Math.round((totalMiB - usedMiB) * 10) / 10),
    })
  }
  if (devices.length === 0) return null
  const vendor = devices.every((item) => item.name.startsWith('AMD')) ? 'amd' : 'unknown'
  const backend = vendor === 'amd' ? 'rocm' : 'vulkan'
  return sumGpu(devices, { vendor, backend })
}

/** 解析 macOS vm_stat 输出，返回可用内存 MiB（free + inactive + speculative，近似系统可回收内存）。 */
export function parseVmStat(stdout, fallbackPageSize = 16384) {
  const text = String(stdout ?? '')
  const pageMatch = text.match(/page size of\s+(\d+)\s+bytes/i)
  const pageSize = pageMatch ? Number(pageMatch[1]) : fallbackPageSize
  if (!Number.isFinite(pageSize) || pageSize <= 0) return null
  const pages = {}
  for (const line of text.split(/\r?\n/)) {
    const match = line.match(/^Pages\s+(free|active|inactive|speculative|wired down|purgeable|stored in compressor|occupied by compressor)[^:]*:\s*(\d+)\.?/i)
    if (match) pages[match[1].toLowerCase()] = Number(match[2])
  }
  if (!Number.isFinite(pages.free)) return null
  const availablePages = (pages.free || 0) + (pages.inactive || 0) + (pages.speculative || 0)
  return Math.round((availablePages * pageSize) / MIB)
}

/** 构造 Apple Silicon 统一内存 GPU 描述。 */
export function adaptMacUnified({ totalBytes, freeBytes, name }) {
  const totalMiB = Math.round(Number(totalBytes) / MIB)
  const freeMiB = Math.round(Math.max(0, Number(freeBytes) || 0) / MIB)
  if (!Number.isFinite(totalMiB) || totalMiB <= 0) return null
  const label = String(name ?? '').trim() || 'Apple Silicon'
  return {
    ...sumGpu([{ index: 0, name: label, totalMiB, freeMiB }], {
      vendor: 'apple',
      backend: 'metal',
      unifiedMemory: true,
    }),
    unified: true,
  }
}

async function detectMacGpu() {
  const totalBytes = os.totalmem()
  const vmStat = await execText('vm_stat', [])
  const vmFree = vmStat ? parseVmStat(vmStat) : null
  const freeBytes = vmFree !== null ? vmFree * MIB : os.freemem()
  let name = ''
  const brand = await execText('sysctl', ['-n', 'machdep.cpu.brand_string'])
  if (brand && brand.trim()) name = brand.trim()
  if (!name) name = os.cpus()?.[0]?.model || 'Apple Silicon'
  return adaptMacUnified({ totalBytes, freeBytes, name })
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
  if (process.platform === 'darwin') {
    processCache = { at: Date.now(), value: [] }
    return Promise.resolve([])
  }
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
let rssCache = { pid: 0, at: 0, value: null }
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

/** 解析 ps -o rss= 输出（KiB）为 MiB。 */
export function parsePsRssMiB(raw) {
  const value = Number(String(raw ?? '').trim())
  if (!Number.isFinite(value) || value <= 0) return null
  return Math.round((value / 1024) * 10) / 10
}

async function queryPsRssMiB(pid) {
  const out = await execText('ps', ['-o', 'rss=', '-p', String(pid)], { timeout: 2500 })
  return out ? parsePsRssMiB(out) : null
}

/** 按 PID 取运行中 llama-server 的真实显存（MiB）：nvidia-smi → Windows PDH / macOS 进程 RSS。 */
export async function processMemoryMiBForPid(pid, processes, { force = false } = {}) {
  const fromNvidia = gpuProcessMemoryMiB(pid, processes)
  if (fromNvidia !== null) return fromNvidia
  const num = Number(pid)
  if (!Number.isInteger(num) || num <= 0) return null
  const now = Date.now()
  if (process.platform === 'darwin') {
    if (!force && rssCache.pid === num && now - rssCache.at < PDH_CACHE_MS) return rssCache.value
    const value = await queryPsRssMiB(num)
    rssCache = { pid: num, at: Date.now(), value }
    return value
  }
  if (process.platform !== 'win32') return null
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

/** 清掉 GPU 探测的 5 秒缓存，让下一次 detectGpu() 重新探测。 */
export function invalidateGpuCache() {
  cache = { at: 0, value: undefined }
}

async function detectLinuxGpu() {
  const nvidia = await execText('nvidia-smi', ['--query-gpu=name,memory.total,memory.free', '--format=csv,noheader,nounits'])
  if (nvidia) {
    const gpu = adaptNvidia(nvidia)
    if (gpu) return gpu
  }
  const rocm = await execText('rocm-smi', ['--showmeminfo', 'vram', '--showproductname', '--json'])
  if (rocm) {
    const gpu = parseRocmSmi(rocm)
    if (gpu) return gpu
  }
  return readDrmSysfs()
}

export async function detectGpu({ force = false } = {}) {
  const now = Date.now()
  if (!force && cache.value !== undefined && now - cache.at < GPU_CACHE_MS) return Promise.resolve(cache.value)
  // 保留上一次成功值，探测失败时回退，避免投毒成 null
  const prevGood = lastGoodGpu
  cache = { at: now, value: prevGood ?? null }
  const platform = process.platform
  const processesPromise = detectGpuProcesses({ force })
  let gpu = null
  try {
    if (platform === 'darwin') {
      gpu = await detectMacGpu()
    } else if (platform === 'linux') {
      gpu = await detectLinuxGpu()
    } else {
      const nvidia = await execText('nvidia-smi', ['--query-gpu=name,memory.total,memory.free', '--format=csv,noheader,nounits'])
      gpu = nvidia ? adaptNvidia(nvidia) : null
      // Windows 非 NVIDIA：若安装了 ROCm 工具也可继续尝试；否则无法可靠取得实时空闲显存，返回 null。
      if (!gpu) {
        const rocm = await execText('rocm-smi', ['--showmeminfo', 'vram', '--showproductname', '--json'])
        if (rocm) gpu = parseRocmSmi(rocm)
      }
    }
  } catch {
    gpu = null
  }
  const processes = await processesPromise
  const merged = mergeStaleGpu(prevGood, gpu ? { ...gpu, processes } : null)
  if (gpu) lastGoodGpu = { ...gpu, processes }
  cache = { at: Date.now(), value: merged }
  return merged
}