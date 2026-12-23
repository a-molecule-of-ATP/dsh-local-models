import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { EngineError } from './engine-errors.js'
import { downloadAsset } from './engine-download.js'
import {
  downloadBytesOf,
  ENGINE_VERSION,
  getEngineBackend,
  getEnginePlan,
  requiredFreeBytes,
} from './engine-plans.js'
import { stateDir } from './store.js'

/**
 * 引擎托管安装（下载 → 解压 → 校验 → 原子落盘到 `$DSH_STATE/runtime/<dirName>/`）。
 * 不覆盖有效安装；只清理无效旧目录/临时目录。已下载 zip 留在 `runtime/.downloads/`
 * 供续传与重装；`.install.json` 是安装完成标记。
 */

export function runtimeRoot() {
  return path.join(stateDir(), 'runtime')
}

export function tarPath() {
  const explicit = String(process.env.DSH_LOCAL_MODELS_TAR ?? '').trim()
  if (explicit) return explicit
  if (process.platform === 'win32') {
    const root = String(process.env.SystemRoot || process.env.windir || 'C:\\Windows').trim()
    const systemTar = path.join(root, 'System32', 'tar.exe')
    if (fs.existsSync(systemTar)) return systemTar
  }
  return 'tar'
}

function formatMiB(bytes) {
  const value = Number(bytes)
  if (!Number.isFinite(value)) return '未知'
  return `${(value / 1024 / 1024).toFixed(0)} MiB`
}

/** 目录所在卷的可用字节数；不可得时返回 null（不阻断安装）。 */
export function freeBytes(dir) {
  try {
    let target = String(dir ?? '')
    if (!target) return null
    while (!fs.existsSync(target)) {
      const parent = path.dirname(target)
      if (parent === target) break
      target = parent
    }
    const stats = fs.statfsSync(target)
    const avail = Number(stats.bavail ?? stats.bfree ?? 0)
    const blockSize = Number(stats.bsize ?? 0)
    if (!Number.isFinite(avail) || !Number.isFinite(blockSize) || blockSize <= 0) return null
    return avail * blockSize
  } catch {
    return null
  }
}

/** 纯函数：磁盘空间是否够（free 为 null 视为放行）。 */
export function spaceCheck(backend, free) {
  const required = requiredFreeBytes(backend)
  if (free === null || free === undefined || !Number.isFinite(Number(free))) {
    return { ok: true, required, free: null }
  }
  const available = Number(free)
  return { ok: available >= required, required, free: available }
}

/**
 * 纯函数：检查 `tar -tf` 列出的 zip 条目。
 * 拒绝绝对路径（`/x`、`\x`、`C:\x`）、含反斜杠、任意 `..` 路径段、空字节、超长名称。
 * 返回 { ok, count, entries, unsafe:[{name, reason}] }。
 */
export function checkZipListing(listText) {
  const entries = []
  const unsafe = []
  for (const raw of String(listText ?? '').split(/\r?\n/)) {
    const name = raw.replace(/\r$/, '')
    if (name.length === 0) continue
    entries.push(name)
    if (name.length > 1024) {
      unsafe.push({ name: name.slice(0, 80), reason: '名称过长' })
      continue
    }
    if (name.includes('\0')) {
      unsafe.push({ name: name.slice(0, 80), reason: '包含空字节' })
      continue
    }
    if (name.startsWith('/') || name.startsWith('\\') || /^[A-Za-z]:/.test(name)) {
      unsafe.push({ name, reason: '绝对路径' })
      continue
    }
    if (name.includes('\\')) {
      unsafe.push({ name, reason: '包含反斜杠' })
      continue
    }
    if (name.split('/').some((segment) => segment === '..')) {
      unsafe.push({ name, reason: "包含 '..'" })
      continue
    }
  }
  return { ok: unsafe.length === 0, count: entries.length, entries, unsafe }
}

/** 纯函数：bsdtar `-tvf` 详表里以 l/h 开头的行视为符号链接/硬链接条目。 */
export function findLinkEntries(detailText) {
  const found = []
  for (const raw of String(detailText ?? '').split(/\r?\n/)) {
    const line = raw.replace(/\r$/, '')
    if (line.length === 0) continue
    if (line.startsWith('l') || line.startsWith('h')) found.push(line.slice(0, 200))
  }
  return found
}

export function runTarDefault(args, { signal, timeoutMs = 10 * 60 * 1000, tar = tarPath() } = {}) {
  return new Promise((resolve, reject) => {
    execFile(
      tar,
      args,
      { windowsHide: true, maxBuffer: 16 * 1024 * 1024, timeout: timeoutMs, signal, encoding: 'utf8' },
      (error, stdout, stderr) => {
        if (error) {
          const tail = String(stderr ?? '').trim().slice(-800)
          reject(new EngineError('ENGINE_TAR_FAILED', `tar 执行失败：${error.message}${tail ? `（${tail}）` : ''}`, {
            args,
            code: error.code ?? null,
            stderr: tail,
          }))
          return
        }
        resolve({ stdout: String(stdout ?? ''), stderr: String(stderr ?? '') })
      },
    )
  })
}

/** 列出并校验 zip 条目后解压到 tempDir。拒绝路径穿越与链接条目。 */
export async function extractZip(zipFile, tempDir, { signal, runTarFn = runTarDefault } = {}) {
  const list = await runTarFn(['-tf', zipFile], { signal })
  const checked = checkZipListing(list?.stdout ?? '')
  if (!checked.ok) {
    const first = checked.unsafe[0]
    throw new EngineError('ENGINE_ARCHIVE_UNSAFE', `引擎压缩包包含不安全路径（${first.name}：${first.reason}），已拒绝解压`, {
      unsafe: checked.unsafe,
    })
  }
  if (checked.count === 0) {
    throw new EngineError('ENGINE_ARCHIVE_EMPTY', `引擎压缩包为空：${path.basename(zipFile)}`)
  }
  const detail = await runTarFn(['-tvf', zipFile], { signal })
  const links = findLinkEntries(detail?.stdout ?? '')
  if (links.length > 0) {
    throw new EngineError('ENGINE_ARCHIVE_UNSAFE', '引擎压缩包包含符号链接/硬链接条目，已拒绝解压', { links })
  }
  await runTarFn(['-xf', zipFile, '-C', tempDir], { signal })
  return { entries: checked.count }
}

export function readInstallInfo(dir) {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(dir, '.install.json'), 'utf8'))
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : null
  } catch {
    return null
  }
}

/** 安装目录有效 = 标记字段与静态表一致 + 必需文件都存在。 */
export function isValidInstall(dir, backend, version = ENGINE_VERSION) {
  try {
    const marker = JSON.parse(fs.readFileSync(path.join(dir, '.install.json'), 'utf8'))
    if (!marker || typeof marker !== 'object' || Array.isArray(marker)) return false
    if (marker.schemaVersion !== 1 || marker.version !== version || marker.backend !== backend.id) return false
    const listed = Array.isArray(marker.assets) ? marker.assets : []
    if (listed.length !== backend.assets.length) return false
    for (const asset of backend.assets) {
      const hit = listed.find((item) => item && item.name === asset.name)
      if (!hit || hit.sha256 !== asset.sha256 || hit.size !== asset.size) return false
    }
    for (const rel of backend.requiredFiles) {
      if (!fs.existsSync(path.join(dir, rel))) return false
    }
    return true
  } catch {
    return false
  }
}

async function removeDirWithRetry(dir) {
  let lastError = null
  for (let i = 0; i < 3; i += 1) {
    try {
      await fsp.rm(dir, { recursive: true, force: true })
      return
    } catch (error) {
      lastError = error
      if (!['EPERM', 'EBUSY', 'ENOTEMPTY', 'EACCES'].includes(error?.code)) break
      await new Promise((resolve) => setTimeout(resolve, 150 * (i + 1)))
    }
  }
  if (lastError) throw lastError
}

async function renameWithRetry(from, to) {
  let lastError = null
  for (let i = 0; i < 3; i += 1) {
    try {
      await fsp.rename(from, to)
      return
    } catch (error) {
      lastError = error
      if (!['EPERM', 'EBUSY', 'EACCES'].includes(error?.code)) break
      await new Promise((resolve) => setTimeout(resolve, 150 * (i + 1)))
    }
  }
  if (lastError) throw lastError
}

/**
 * 安装/复用托管引擎。
 *
 * options:
 * - version?: 默认 b13526
 * - backend?: 'cuda13.5'（默认）| 'vulkan' | 'cpu'
 * - root?: 托管根目录（默认 stateDir()/runtime；测试注入临时目录）
 * - downloadsDir?: 下载缓存目录（默认 root/.downloads）
 * - signal?: AbortSignal
 * - onProgress?: ({ phase, backend, version, asset?, received?, total?, completedBytes?, totalBytes?, percent, resumed?, direct?, via? }) => void
 * - deps 注入（测试）：{ downloadAsset, extractZip, freeBytes, now }
 *
 * 返回 { dir, exePath, version, backend, alreadyValid, info }。
 * 有效安装直接返回（不联网、不重下）。
 */
export async function installEngine(options = {}) {
  const plan = getEnginePlan(options.version ?? ENGINE_VERSION)
  const backend = getEngineBackend(options.backend ?? 'cuda13.5', plan.version)
  const root = options.root ? path.resolve(String(options.root)) : runtimeRoot()
  const downloads = options.downloadsDir ? path.resolve(String(options.downloadsDir)) : path.join(root, '.downloads')
  const signal = options.signal
  const emit = (data) => {
    try { options.onProgress?.(data) } catch { /* ignore observer errors */ }
  }
  const deps = options.deps && typeof options.deps === 'object' ? options.deps : {}
  const download = deps.downloadAsset ?? downloadAsset
  const extract = deps.extractZip ?? extractZip
  const readFree = deps.freeBytes ?? freeBytes
  const now = deps.now ?? (() => new Date())

  const dir = path.join(root, backend.dirName)
  const exePath = path.join(dir, 'llama-server.exe')
  if (isValidInstall(dir, backend, plan.version)) {
    return { dir, exePath, version: plan.version, backend: backend.id, alreadyValid: true, info: readInstallInfo(dir) }
  }

  const aborted = () => {
    if (signal?.aborted) throw new EngineError('ENGINE_INSTALL_CANCELED', '安装已取消（临时目录已清理，已下载的压缩包保留）')
  }
  aborted()
  emit({ phase: 'checking', version: plan.version, backend: backend.id, percent: 0 })

  const free = readFree(root)
  const check = spaceCheck(backend, free)
  if (!check.ok) {
    throw new EngineError(
      'ENGINE_DISK_FULL',
      `磁盘空间不足：安装 ${backend.label} 至少需要 ${formatMiB(check.required)}，当前可用 ${formatMiB(check.free)}`,
      check,
    )
  }

  await fsp.mkdir(root, { recursive: true })
  await fsp.mkdir(downloads, { recursive: true })

  const totalBytes = downloadBytesOf(backend)
  let completed = 0
  for (const asset of backend.assets) {
    aborted()
    emit({
      phase: 'downloading',
      version: plan.version,
      backend: backend.id,
      asset: asset.name,
      received: 0,
      total: asset.size,
      completedBytes: completed,
      totalBytes,
      percent: Math.min(100, Math.floor((completed / totalBytes) * 100)),
    })
    await download(asset, {
      destDir: downloads,
      signal,
      onProgress: (event) => {
        if (!event || event.phase !== 'downloading') return
        const received = Math.max(0, Math.min(asset.size, Number(event.received) || 0))
        emit({
          phase: 'downloading',
          version: plan.version,
          backend: backend.id,
          asset: asset.name,
          received,
          total: asset.size,
          completedBytes: completed + received,
          totalBytes,
          percent: Math.min(100, Math.floor(((completed + received) / totalBytes) * 100)),
          resumed: event.resumed === true,
          direct: event.direct === true,
          via: event.via,
        })
      },
    })
    completed += asset.size
  }
  aborted()

  emit({ phase: 'extracting', version: plan.version, backend: backend.id, completedBytes: totalBytes, totalBytes, percent: 100 })

  const temp = path.join(root, `.tmp-${backend.dirName}-${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`)
  await fsp.mkdir(temp, { recursive: true })
  try {
    for (const asset of backend.assets) {
      aborted()
      await extract(path.join(downloads, asset.name), temp, { signal })
      aborted()
    }
    const missing = backend.requiredFiles.filter((rel) => !fs.existsSync(path.join(temp, rel)))
    if (missing.length > 0) {
      throw new EngineError('ENGINE_INSTALL_INCOMPLETE', `引擎包解压后缺少必需文件：${missing.join(', ')}`, { missing })
    }
    const info = {
      schemaVersion: 1,
      version: plan.version,
      backend: backend.id,
      dirName: backend.dirName,
      assets: backend.assets.map((a) => ({ name: a.name, sha256: a.sha256, size: a.size })),
      requiredFiles: [...backend.requiredFiles],
      installedAt: now().toISOString(),
      totalBytes,
    }
    await fsp.writeFile(path.join(temp, '.install.json'), `${JSON.stringify(info, null, 2)}\n`, 'utf8')
    await removeDirWithRetry(dir)
    await renameWithRetry(temp, dir)
    emit({ phase: 'done', version: plan.version, backend: backend.id, completedBytes: totalBytes, totalBytes, percent: 100 })
    return { dir, exePath, version: plan.version, backend: backend.id, alreadyValid: false, info }
  } catch (error) {
    await fsp.rm(temp, { recursive: true, force: true }).catch(() => {})
    if (signal?.aborted) {
      throw new EngineError('ENGINE_INSTALL_CANCELED', '安装已取消（临时目录已清理，已下载的压缩包保留）')
    }
    throw error
  }
}
