import fsp from 'node:fs/promises'
import path from 'node:path'

const MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/

function normalizeEndpoint(value, fallback) {
  return String(value || fallback).replace(/\/+$/, '')
}

export function normalizeDownloadSource(source) {
  const value = String(source ?? '').trim().toLowerCase()
  if (value === 'hf' || value === 'huggingface') return 'huggingface'
  if (value === 'ms' || value === 'modelscope') return 'modelscope'
  throw new Error(`不支持的下载源：${source || '(空)'}（支持 huggingface / modelscope）`)
}

export function suggestedModelId(repo) {
  const base = String(repo ?? '').split('/').filter(Boolean).pop() || 'model'
  const slug = base
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[^a-z0-9]+/, '')
    .replace(/[-._]+$/, '')
    .slice(0, 64)
  return MODEL_ID_RE.test(slug) ? slug : 'model'
}

/** 生成单个文件的官方下载 URL（HF resolve/main 或 ModelScope repo 接口）。 */
export function resolveDownloadUrl({ source, repo, path: filePath, url }, options = {}) {
  if (typeof url === 'string' && /^https?:\/\//i.test(url)) return url
  const normalizedSource = normalizeDownloadSource(source)
  const repoName = String(repo ?? '').trim()
  if (!repoName || repoName.includes('..')) throw new Error(`仓库名不合法：${repo || '(空)'}`)
  const cleanPath = String(filePath ?? '').replace(/\\/g, '/').replace(/^\/+/, '')
  if (!cleanPath || cleanPath.split('/').includes('..')) throw new Error(`文件路径不合法：${filePath || '(空)'}`)
  if (normalizedSource === 'huggingface') {
    const endpoint = normalizeEndpoint(options.hfEndpoint || process.env.HF_ENDPOINT, 'https://huggingface.co')
    const encodedRepo = repoName.split('/').map(encodeURIComponent).join('/')
    const encodedPath = cleanPath.split('/').map(encodeURIComponent).join('/')
    return `${endpoint}/${encodedRepo}/resolve/main/${encodedPath}`
  }
  const endpoint = normalizeEndpoint(options.modelscopeEndpoint || process.env.MODELSCOPE_ENDPOINT, 'https://modelscope.cn')
  return `${endpoint}/api/v1/models/${repoName}/repo?Revision=master&FilePath=${encodeURIComponent(cleanPath)}`
}

function isShardName(name) {
  return /-\d{5}-of-\d{5}\.gguf$/i.test(name)
}

/** 根据模型库约定决定落盘文件名：单个主模型 model.gguf；分片保留原名；mmproj -> mmproj.gguf。 */
export function destinationFileName(filePath, { mmproj = false, totalMainFiles = 1 } = {}) {
  const name = path.basename(String(filePath ?? ''))
  if (!/\.gguf$/i.test(name)) throw new Error(`仅支持 .gguf 文件：${filePath}`)
  if (mmproj || /mmproj/i.test(name)) return 'mmproj.gguf'
  if (isShardName(name) || totalMainFiles > 1) return name
  return 'model.gguf'
}

/** 规范化文件列表：支持字符串路径或 {path,url,sizeBytes}。 */
export function normalizeDownloadFiles(payload) {
  const rawFiles = Array.isArray(payload?.files) ? payload.files : []
  const files = []
  for (const item of rawFiles) {
    if (typeof item === 'string') {
      if (item.trim()) files.push({ path: item.trim(), url: null, sizeBytes: null })
    } else if (item && typeof item === 'object') {
      const filePath = String(item.path ?? item.name ?? '').trim()
      if (!filePath) continue
      files.push({
        path: filePath,
        url: typeof item.url === 'string' ? item.url : null,
        sizeBytes: Number.isFinite(Number(item.sizeBytes)) && Number(item.sizeBytes) > 0 ? Number(item.sizeBytes) : null,
      })
    }
  }
  const rawMmproj = payload?.mmproj
  if (typeof rawMmproj === 'string' && rawMmproj.trim()) {
    const existing = files.find((file) => file.path === rawMmproj.trim())
    if (existing) existing.isMmproj = true
    else files.push({ path: rawMmproj.trim(), url: null, sizeBytes: null, isMmproj: true })
  } else if (rawMmproj && typeof rawMmproj === 'object' && (rawMmproj.path || rawMmproj.name)) {
    const filePath = String(rawMmproj.path ?? rawMmproj.name).trim()
    const existing = files.find((file) => file.path === filePath)
    if (existing) existing.isMmproj = true
    else files.push({ path: filePath, url: rawMmproj.url ?? null, sizeBytes: rawMmproj.sizeBytes ?? null, isMmproj: true })
  }
  if (files.length === 0) throw new Error('缺少要下载的文件列表 files（至少一个 .gguf 文件）')
  const mainFiles = files.filter((file) => !(file.isMmproj || /mmproj/i.test(path.basename(file.path))))
  if (mainFiles.length === 0) throw new Error('文件列表里没有主模型 .gguf 文件')
  return { files, totalMainFiles: mainFiles.length }
}

async function fileSizeIfExists(filePath) {
  try {
    const stat = await fsp.stat(filePath)
    return stat.isFile() ? stat.size : 0
  } catch {
    return 0
  }
}

async function downloadOneFile({ url, targetPath, expectedBytes, onProgress, signal, fetchImpl }) {
  const partPath = `${targetPath}.part`
  const partBytes = await fileSizeIfExists(partPath)
  const headers = { 'User-Agent': 'dsh-local-models' }
  if (partBytes > 0) headers.Range = `bytes=${partBytes}-`
  const response = await fetchImpl(url, { headers, signal })
  if (!response || !response.ok) {
    if (response?.status === 416 && partBytes > 0) {
      if (!expectedBytes || partBytes === expectedBytes) {
        await fsp.rename(partPath, targetPath)
        return { received: partBytes, total: expectedBytes ?? partBytes }
      }
    }
    throw new Error(`下载失败（HTTP ${response?.status ?? 'unknown'}）：${url}`)
  }
  const status = Number(response.status)
  const contentLength = Number(response.headers?.get?.('content-length') ?? NaN)
  const total = expectedBytes || (Number.isFinite(contentLength) ? contentLength + (status === 206 ? partBytes : 0) : null)
  const append = status === 206 && partBytes > 0
  let received = append ? partBytes : 0
  if (!append) await fsp.rm(partPath, { force: true })
  const handle = await fsp.open(partPath, append ? 'a' : 'w')
  try {
    const body = response.body
    if (body && typeof body[Symbol.asyncIterator] === 'function') {
      for await (const chunk of body) {
        if (signal?.aborted) throw new DOMException('下载已取消', 'AbortError')
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
        await handle.write(buffer)
        received += buffer.length
        onProgress?.(received, total)
      }
    } else if (typeof response.arrayBuffer === 'function') {
      if (signal?.aborted) throw new DOMException('下载已取消', 'AbortError')
      const buffer = Buffer.from(await response.arrayBuffer())
      await handle.write(buffer)
      received += buffer.length
      onProgress?.(received, total)
    } else {
      throw new Error('下载响应没有可读 body')
    }
  } finally {
    await handle.close()
  }
  if (expectedBytes && received !== expectedBytes) {
    throw new Error(`文件大小不一致：期望 ${expectedBytes} 字节，实际 ${received} 字节`)
  }
  if (signal?.aborted) throw new DOMException('下载已取消', 'AbortError')
  await fsp.rename(partPath, targetPath)
  return { received, total: total ?? received }
}

/**
 * 创建模型下载任务管理器（内存状态，后台执行，支持断点 .part、取消与进度查询）。
 * 下载逻辑与工具解耦，便于 CLI/测试复用。
 */
export function createModelDownloader(options = {}) {
  const fetchImpl = typeof options.fetchImpl === 'function' ? options.fetchImpl : fetch
  const log = typeof options.log === 'function' ? options.log : () => {}
  const jobs = new Map()
  let seq = 0

  function snapshot(job) {
    const received = job.files.reduce((sum, file) => sum + (file.received || 0), 0)
    const total = job.files.reduce((sum, file) => sum + (file.total || 0), 0)
    return {
      id: job.id,
      state: job.state,
      source: job.source,
      repo: job.repo,
      modelId: job.modelId,
      dest: job.dest,
      files: job.files.map((file) => ({
        path: file.path,
        url: file.url,
        fileName: file.fileName,
        targetPath: file.targetPath,
        state: file.state,
        received: file.received,
        total: file.total,
        error: file.error,
      })),
      received,
      total: total > 0 ? total : null,
      percent: total > 0 ? Math.min(100, Math.round((received / total) * 100)) : null,
      startedAt: job.startedAt,
      finishedAt: job.finishedAt,
      error: job.error,
    }
  }

  function start(payload = {}) {
    const input = payload && typeof payload === 'object' ? payload : {}
    const source = normalizeDownloadSource(input.source ?? 'modelscope')
    const repo = String(input.repo ?? '').trim()
    if (!repo) throw new Error('缺少模型仓库 repo（例如 "Qwen/Qwen3-4B-GGUF"）')
    const { files: normalized, totalMainFiles } = normalizeDownloadFiles(input)
    const modelId = String(input.modelId ?? '').trim() || suggestedModelId(repo)
    if (!MODEL_ID_RE.test(modelId)) throw new Error(`模型 id 不合法：${modelId}`)
    const defaultRoot = options.modelsRoot ? options.modelsRoot() : null
    const destRaw = String(input.dest ?? '').trim()
    const dest = destRaw ? path.resolve(destRaw) : (defaultRoot ? path.join(defaultRoot, modelId) : null)
    if (!dest) throw new Error('缺少下载目标目录 dest')
    const jobId = `dl-${Date.now()}-${++seq}`
    const controller = new AbortController()
    const job = {
      id: jobId,
      state: 'preparing',
      source,
      repo,
      modelId,
      dest,
      files: [],
      controller,
      startedAt: new Date().toISOString(),
      finishedAt: null,
      error: null,
    }
    for (const file of normalized) {
      const mmproj = file.isMmproj || /mmproj/i.test(path.basename(file.path))
      const fileName = destinationFileName(file.path, { mmproj, totalMainFiles })
      const url = resolveDownloadUrl({ source, repo, path: file.path, url: file.url }, options)
      job.files.push({
        path: file.path,
        url,
        fileName,
        targetPath: path.join(dest, fileName),
        state: 'pending',
        received: 0,
        total: file.sizeBytes ?? null,
        error: null,
      })
    }
    jobs.set(jobId, job)

    void (async () => {
      try {
        await fsp.mkdir(dest, { recursive: true })
        job.state = 'downloading'
        for (const file of job.files) {
          if (job.state === 'canceled' || controller.signal.aborted) throw new DOMException('下载已取消', 'AbortError')
          file.state = 'downloading'
          log(`model download start: ${repo} ${file.path} -> ${file.targetPath}`)
          const result = await downloadOneFile({
            url: file.url,
            targetPath: file.targetPath,
            expectedBytes: file.total,
            onProgress: (received, total) => {
              file.received = received
              if (total) file.total = total
            },
            signal: controller.signal,
            fetchImpl,
          })
          file.received = result.received
          file.total = result.total
          file.state = 'done'
          log(`model download done: ${file.targetPath}`)
        }
        if (job.state !== 'canceled') {
          job.state = 'done'
          job.finishedAt = new Date().toISOString()
        }
      } catch (error) {
        if (job.state === 'canceled' || error?.name === 'AbortError') {
          job.state = 'canceled'
          job.finishedAt = new Date().toISOString()
          for (const file of job.files) if (file.state === 'downloading') file.state = 'canceled'
        } else {
          job.state = 'error'
          job.error = String(error?.message ?? error)
          job.finishedAt = new Date().toISOString()
          const active = job.files.find((file) => file.state === 'downloading')
          if (active) {
            active.state = 'error'
            active.error = job.error
          }
          log(`model download failed: ${job.error}`)
        }
      }
    })()
    return snapshot(job)
  }

  function status(payload = {}) {
    const id = String(payload?.jobId ?? payload?.id ?? '').trim()
    if (id) {
      const job = jobs.get(id)
      if (!job) throw new Error(`没有这个下载任务：${id}`)
      return { job: snapshot(job) }
    }
    const list = [...jobs.values()].map(snapshot).reverse()
    return { jobs: list, job: list[0] ?? null }
  }

  function cancel(payload = {}) {
    const id = String(payload?.jobId ?? payload?.id ?? '').trim()
    const job = id ? jobs.get(id) : [...jobs.values()].reverse().find((item) => item.state === 'preparing' || item.state === 'downloading')
    if (!job) throw new Error(id ? `没有这个下载任务：${id}` : '没有进行中的下载任务')
    if (job.state === 'preparing' || job.state === 'downloading') {
      job.state = 'canceled'
      job.controller.abort()
      for (const file of job.files) if (file.state === 'downloading' || file.state === 'pending') file.state = 'canceled'
    }
    return { job: snapshot(job) }
  }

  return { start, status, cancel, snapshot }
}