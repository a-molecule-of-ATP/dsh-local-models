import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawn } from 'node:child_process'
import { EngineError } from './engine-errors.js'

/**
 * 引擎资产下载通道（Windows 优先用系统自带 curl.exe）。
 *
 * 实测（2026-12-24，本机代理只放行 api.github.com / release-assets.githubusercontent.com、
 * 拦截 github.com 时）：GitHub API 资产端点 + `Accept: application/octet-stream` 会 302 到
 * release-assets CDN，配合 `-C -` 可断点续传（206），636 MiB 组合也能正常下载。
 * 因此每项资产按 [apiUrl, url] 顺序尝试；若环境带代理但全部失败，再用 `--noproxy "*"` 直连重试一轮。
 *
 * 文件落地：`<destDir>/<asset.name>.part`（失败/取消保留，可续传）→ 校验大小 + sha256 →
 * 原子改名 `<destDir>/<asset.name>`。哈希或大小不匹配会删除 .part 并整体重下（默认最多重试 1 次）。
 */

export const USER_AGENT = 'dsh-local-models-engine/0.1'

const SHA256_RE = /^[0-9a-f]{64}$/
const ASSET_NAME_RE = /^[A-Za-z0-9._-]{1,160}$/

export function curlPath() {
  const explicit = String(process.env.DSH_LOCAL_MODELS_CURL ?? '').trim()
  if (explicit) return explicit
  if (process.platform === 'win32') {
    const root = String(process.env.SystemRoot || process.env.windir || 'C:\\Windows').trim()
    return path.join(root, 'System32', 'curl.exe')
  }
  return 'curl'
}

/**
 * 纯函数：生成 curl 参数（便于单测）。
 * - 始终 `-sS -L --fail`，只允许重定向到 https，带 UA 与二进制 Accept 头；
 * - `--max-filesize` 防止服务器返回超大响应；
 * - `direct` 时加 `--noproxy *`（跳过环境代理）。
 * - `resume` 时加 `-C -`（curl 按已有 .part 大小发 Range 并追加）。
 */
export function buildCurlArgs(asset, partFile, url, { resume = false, direct = false } = {}) {
  const args = [
    '-sS',
    '-L',
    '--fail',
    '--proto-redir',
    '=https',
    '--connect-timeout',
    '15',
    '--speed-limit',
    '2048',
    '--speed-time',
    '60',
    '--max-filesize',
    String(asset.size),
    '-A',
    USER_AGENT,
    '-H',
    'Accept: application/octet-stream',
    '-o',
    partFile,
  ]
  if (resume) args.push('-C', '-')
  if (direct) args.push('--noproxy', '*')
  args.push('--url', url)
  return args
}

/** 按优先级给出候选下载地址：API 资产端点（经代理更稳）→ 浏览器发布地址。 */
export function assetUrls(asset) {
  const list = []
  if (typeof asset?.apiUrl === 'string' && asset.apiUrl.length > 0) list.push({ url: asset.apiUrl, via: 'api' })
  if (typeof asset?.url === 'string' && asset.url.length > 0) list.push({ url: asset.url, via: 'browser' })
  return list
}

function envHasProxy() {
  for (const key of ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy']) {
    const value = String(process.env[key] ?? '').trim()
    if (value.length > 0) return true
  }
  return false
}

export function sha256File(file) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256')
    const stream = fs.createReadStream(file)
    stream.on('error', (error) => reject(error))
    stream.on('data', (chunk) => hash.update(chunk))
    stream.on('end', () => resolve(hash.digest('hex')))
  })
}

async function statSize(file) {
  try {
    const stat = await fsp.stat(file)
    return stat.isFile() ? stat.size : -1
  } catch {
    return -1
  }
}

/**
 * 默认 curl 执行器：子进程、windowsHide、stderr 只保留尾部。
 * 取消时 kill 子进程；不主动删 .part（留给下次续传）。
 */
export function spawnCurl(args, { signal, curl = curlPath() } = {}) {
  return new Promise((resolve) => {
    let settled = false
    let stderr = ''
    let child
    try {
      child = spawn(curl, args, { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] })
    } catch (error) {
      resolve({ code: null, stderr: String(error?.message ?? error), spawnError: error })
      return
    }
    const finish = (value) => {
      if (settled) return
      settled = true
      if (signal) signal.removeEventListener('abort', onAbort)
      resolve(value)
    }
    const onAbort = () => {
      try { child.kill() } catch { /* ignore */ }
    }
    if (signal) {
      if (signal.aborted) onAbort()
      else signal.addEventListener('abort', onAbort, { once: true })
    }
    child.stderr.on('data', (chunk) => {
      if (stderr.length < 4096) stderr += chunk.toString('utf8')
    })
    child.on('error', (error) => finish({ code: null, stderr, spawnError: error }))
    child.on('close', (code) => finish({ code, stderr }))
  })
}

function describeFailure(result) {
  if (!result) return '无结果'
  if (result.spawnError) return `无法启动 curl：${result.spawnError.message ?? result.spawnError}`
  const lines = String(result.stderr ?? '')
    .trim()
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
  const tail = lines.slice(-2).join(' | ')
  if (result.code === null || result.code === undefined) return tail || 'curl 未正常退出'
  return tail ? `curl 退出码 ${result.code}：${tail}` : `curl 退出码 ${result.code}`
}

function canceled(signal) {
  if (signal?.aborted) {
    return new EngineError('ENGINE_DOWNLOAD_CANCELED', '下载已取消（已保留 .part，可继续续传）')
  }
  return null
}

function validateAsset(asset) {
  if (!asset || typeof asset !== 'object') throw new EngineError('ENGINE_ASSET_INVALID', '引擎资产描述无效')
  const name = String(asset.name ?? '')
  if (!ASSET_NAME_RE.test(name)) throw new EngineError('ENGINE_ASSET_INVALID', `非法资产文件名：${name}`)
  const size = Number(asset.size)
  if (!Number.isInteger(size) || size <= 0) throw new EngineError('ENGINE_ASSET_INVALID', `非法资产大小：${name}`)
  const sha256 = String(asset.sha256 ?? '').toLowerCase()
  if (!SHA256_RE.test(sha256)) throw new EngineError('ENGINE_ASSET_INVALID', `非法 sha256：${name}`)
  if (assetUrls(asset).length === 0) throw new EngineError('ENGINE_ASSET_INVALID', `缺少下载地址：${name}`)
  return { name, size, sha256 }
}

/**
 * 下载单个资产并校验，返回 { file, size, sha256 }。
 *
 * options:
 * - destDir: 目标目录（必填）
 * - signal?: AbortSignal
 * - onProgress?: ({ phase, asset, received, total, resumed, via, direct, percent }) => void
 * - runCurl?: (args, { signal }) => Promise<{ code, stderr, spawnError? }>（测试注入）
 * - pollMs?: 轮询 .part 大小上报进度的间隔（默认 200ms）
 * - retries?: 大小/哈希不匹配后的整体重试次数（默认 1，即最多下载两轮）
 */
export async function downloadAsset(asset, options = {}) {
  const { name, size, sha256 } = validateAsset(asset)
  const destDir = String(options.destDir ?? '').trim()
  if (!destDir) throw new EngineError('ENGINE_ASSET_INVALID', '缺少下载目标目录 destDir')
  const { signal, onProgress, pollMs = 200, retries = 1 } = options
  const runCurl = options.runCurl ?? ((args, opts) => spawnCurl(args, opts))
  const emit = (data) => {
    try { onProgress?.(data) } catch { /* 观察者异常不能影响下载 */ }
  }

  await fsp.mkdir(destDir, { recursive: true })
  const final = path.join(destDir, name)
  const part = `${final}.part`

  // 已有完整且校验通过的同名文件：直接复用。
  if ((await statSize(final)) === size) {
    try {
      if ((await sha256File(final)) === sha256) {
        emit({ phase: 'verified', asset: name, received: size, total: size, resumed: false, cached: true, percent: 100 })
        return { file: final, size, sha256, cached: true }
      }
    } catch { /* 读取失败当作无效缓存，继续下载 */ }
    await fsp.rm(final, { force: true }).catch(() => {})
  }

  const urls = assetUrls(asset)
  const modes = [{ direct: false }]
  if (envHasProxy()) modes.push({ direct: true })
  let lastFailure = ''

  for (let attempt = 0; attempt <= Math.max(0, Math.trunc(retries)); attempt += 1) {
    const abortedAtStart = canceled(signal)
    if (abortedAtStart) throw abortedAtStart

    let downloaded = false
    let partSize = await statSize(part)
    if (partSize > size) {
      await fsp.rm(part, { force: true }).catch(() => {})
      partSize = -1
    }
    if (partSize === size) {
      let digest = ''
      try { digest = await sha256File(part) } catch { /* 读取失败当作无效缓存 */ }
      if (digest === sha256) downloaded = true
      else {
        await fsp.rm(part, { force: true }).catch(() => {})
        partSize = -1
      }
    }

    if (!downloaded) {
      outer: for (const mode of modes) {
        for (const candidate of urls) {
          const aborted = canceled(signal)
          if (aborted) throw aborted
          let offset = await statSize(part)
          if (offset > size) {
            await fsp.rm(part, { force: true }).catch(() => {})
            offset = -1
          }
          const resume = offset > 0
          const args = buildCurlArgs(asset, part, candidate.url, { resume, direct: mode.direct })
          emit({
            phase: 'downloading',
            asset: name,
            received: Math.max(0, offset),
            total: size,
            resumed: resume,
            via: candidate.via,
            direct: mode.direct,
            percent: Math.floor((Math.max(0, offset) / size) * 100),
          })
          let lastReported = Math.max(0, offset)
          const timer = setInterval(() => {
            try {
              const got = fs.statSync(part).size
              if (got !== lastReported) {
                lastReported = got
                emit({
                  phase: 'downloading',
                  asset: name,
                  received: Math.min(got, size),
                  total: size,
                  resumed: resume,
                  via: candidate.via,
                  direct: mode.direct,
                  percent: Math.min(100, Math.floor((Math.min(got, size) / size) * 100)),
                })
              }
            } catch { /* .part 尚未创建或刚被改名 */ }
          }, Math.max(20, pollMs))
          timer.unref?.()
          let result
          try {
            result = await runCurl(args, { signal })
          } catch (error) {
            result = { code: null, stderr: String(error?.message ?? error) }
          } finally {
            clearInterval(timer)
          }
          const abortedNow = canceled(signal)
          if (abortedNow) throw abortedNow
          if (result && result.code === 0) {
            downloaded = true
            break outer
          }
          lastFailure = describeFailure(result)
        }
      }
    }

    if (!downloaded) {
      throw new EngineError(
        'ENGINE_DOWNLOAD_FAILED',
        `下载失败：${name}（${lastFailure || '未知错误'}）。可检查网络/代理，或手动将文件放到下载缓存目录后重试。`,
        { asset: name, attempts: attempt + 1, lastError: lastFailure },
      )
    }

    const gotSize = await statSize(part)
    if (gotSize !== size) {
      lastFailure = `文件大小不符（期望 ${size} 字节，实际 ${gotSize < 0 ? 0 : gotSize} 字节）`
      await fsp.rm(part, { force: true }).catch(() => {})
      if (attempt < retries) continue
      throw new EngineError(
        'ENGINE_ARCHIVE_SIZE_MISMATCH',
        `校验失败：${name} 大小不匹配（期望 ${size} 字节，实际 ${gotSize < 0 ? 0 : gotSize} 字节）`,
        { asset: name, expected: size, got: gotSize },
      )
    }

    let digest = ''
    try { digest = await sha256File(part) } catch { digest = '' }
    if (digest !== sha256) {
      lastFailure = `sha256 不匹配（期望 ${sha256.slice(0, 12)}…，实际 ${digest ? `${digest.slice(0, 12)}…` : '<读取失败>'}）`
      await fsp.rm(part, { force: true }).catch(() => {})
      if (attempt < retries) continue
      throw new EngineError(
        'ENGINE_ARCHIVE_HASH_MISMATCH',
        `校验失败：${name} 的 sha256 不匹配（期望 ${sha256.slice(0, 12)}…，实际 ${digest ? `${digest.slice(0, 12)}…` : '<读取失败>'}）；已删除坏文件，请重试`,
        { asset: name, expected: sha256, got: digest },
      )
    }

    await fsp.rm(final, { force: true }).catch(() => {})
    await fsp.rename(part, final)
    emit({ phase: 'verified', asset: name, received: size, total: size, resumed: false, cached: false, sha256: digest, percent: 100 })
    return { file: final, size, sha256: digest, cached: false }
  }

  // 理论上到不了（循环内都会 continue 或 throw）。
  throw new EngineError('ENGINE_DOWNLOAD_FAILED', `下载失败：${name}${lastFailure ? `（${lastFailure}）` : ''}`, { asset: name, lastError: lastFailure })
}
