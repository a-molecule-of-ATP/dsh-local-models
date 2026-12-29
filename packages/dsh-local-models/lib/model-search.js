import path from 'node:path'

const DEFAULT_HF_ENDPOINT = process.env.HF_ENDPOINT || 'https://huggingface.co'
const DEFAULT_MODELSCOPE_ENDPOINT = process.env.MODELSCOPE_ENDPOINT || 'https://modelscope.cn'

/** 从 GGUF 文件名识别量化档位（用于候选分组展示，不改变原文件名）。 */
export function detectQuant(name) {
  const base = path.basename(String(name ?? ''))
  const match = base.match(/(?:^|[-_.])(IQ\d+_[A-Z]+|Q\d+_K_[SML]|Q\d+_K|Q\d+_\d+|Q\d+|MXFP4|BF16|F16|F32)(?=[-_.]|$)/i)
  return match ? match[1].toUpperCase() : '未知'
}

export function isMmprojFile(name) {
  return /mmproj/i.test(path.basename(String(name ?? '')))
}

export function isGgufFile(name) {
  return /\.gguf$/i.test(String(name ?? ''))
}

function normalizeHfEndpoint(options) {
  return String(options?.hfEndpoint || DEFAULT_HF_ENDPOINT).replace(/\/+$/, '')
}

function normalizeModelScopeEndpoint(options) {
  return String(options?.modelscopeEndpoint || DEFAULT_MODELSCOPE_ENDPOINT).replace(/\/+$/, '')
}

function hfResolveUrl(repo, filePath, options) {
  const encodedPath = String(filePath).split('/').map(encodeURIComponent).join('/')
  return `${normalizeHfEndpoint(options)}/${repo}/resolve/main/${encodedPath}`
}

function modelscopeResolveUrl(repo, filePath, options) {
  return `${normalizeModelScopeEndpoint(options)}/api/v1/models/${repo}/repo?Revision=master&FilePath=${encodeURIComponent(filePath)}`
}

function asArray(value) {
  return Array.isArray(value) ? value : []
}

/** 解析 HuggingFace /api/models 搜索结果，兼容直接数组或对象包裹。 */
export function parseHfSearch(raw) {
  const list = Array.isArray(raw) ? raw : asArray(raw?.models)
  return list
    .map((item) => {
      const repo = String(item?.id ?? item?.modelId ?? item?.name ?? '').trim()
      if (!repo) return null
      return {
        source: 'huggingface',
        repo,
        name: repo,
        downloads: Number(item?.downloads) || 0,
        likes: Number(item?.likes) || 0,
        updatedAt: item?.lastModified || item?.updatedAt || null,
      }
    })
    .filter(Boolean)
}

/** 解析 HuggingFace /api/models/{repo}/tree/main?recursive=true。 */
export function parseHfTree(raw, repo, options = {}) {
  const list = asArray(raw?.siblings ? raw.siblings : raw)
  const files = []
  for (const entry of list) {
    const filePath = String(entry?.path ?? entry?.rfilename ?? '')
    if (!isGgufFile(filePath)) continue
    const sizeBytes = Number(entry?.size ?? entry?.lfs?.size ?? 0)
    const mmproj = isMmprojFile(filePath)
    files.push({
      path: filePath,
      name: path.basename(filePath),
      sizeBytes: Number.isFinite(sizeBytes) && sizeBytes > 0 ? sizeBytes : null,
      sizeMiB: Number.isFinite(sizeBytes) && sizeBytes > 0 ? Math.round((sizeBytes / (1024 * 1024)) * 10) / 10 : null,
      quant: mmproj ? 'mmproj' : detectQuant(filePath),
      kind: mmproj ? 'mmproj' : 'model',
      source: 'huggingface',
      repo,
      url: entry?.type === 'directory' ? null : hfResolveUrl(repo, filePath, options),
    })
  }
  return files
}

/** 解析 ModelScope OpenAPI 搜索响应（兼容 /openapi/v1/models 的 data.models 与旧版包裹形状）。 */
export function parseModelScopeSearch(raw) {
  const data = raw?.Data ?? raw?.data ?? raw
  const list = asArray(data?.Models ?? data?.models ?? data?.Model?.Models ?? raw?.Models ?? raw?.models)
  return list
    .map((item) => {
      const directId = String(item?.id ?? item?.Id ?? item?.ModelId ?? item?.modelId ?? '').trim()
      const pathName = String(item?.Path ?? item?.path ?? item?.Name ?? item?.name ?? '').trim()
      const owner = String(item?.Name ?? item?.namespace ?? '').trim()
      const repo = directId
        ? directId
        : (pathName.includes('/') || !owner)
          ? pathName
          : `${owner}/${pathName}`
      if (!repo) return null
      return {
        source: 'modelscope',
        repo,
        name: String(item?.display_name ?? item?.DisplayName ?? repo),
        downloads: Number(item?.Downloads ?? item?.downloads) || 0,
        likes: Number(item?.Likes ?? item?.likes ?? item?.Stars ?? item?.stars) || 0,
        updatedAt: item?.last_modified ?? item?.LastUpdatedTime ?? item?.lastUpdatedTime ?? item?.UpdatedAt ?? item?.updatedAt ?? null,
      }
    })
    .filter(Boolean)
}

/** 解析 ModelScope repo/files 响应，兼容 Files/FilesList 等字段。 */
export function parseModelScopeTree(raw, repo, options = {}) {
  const data = raw?.Data ?? raw?.data ?? raw
  const list = asArray(data?.Files ?? data?.files ?? data?.FilesList ?? data?.filesList ?? raw?.Files ?? raw?.files)
  const files = []
  for (const entry of list) {
    const filePath = String(entry?.Path ?? entry?.path ?? entry?.FilePath ?? entry?.filePath ?? entry?.Name ?? entry?.name ?? '')
    if (!isGgufFile(filePath)) continue
    const sizeBytes = Number(entry?.Size ?? entry?.size ?? entry?.FileSize ?? entry?.fileSize ?? 0)
    const mmproj = isMmprojFile(filePath)
    files.push({
      path: filePath,
      name: path.basename(filePath),
      sizeBytes: Number.isFinite(sizeBytes) && sizeBytes > 0 ? sizeBytes : null,
      sizeMiB: Number.isFinite(sizeBytes) && sizeBytes > 0 ? Math.round((sizeBytes / (1024 * 1024)) * 10) / 10 : null,
      quant: mmproj ? 'mmproj' : detectQuant(filePath),
      kind: mmproj ? 'mmproj' : 'model',
      source: 'modelscope',
      repo,
      url: modelscopeResolveUrl(repo, filePath, options),
    })
  }
  return files
}

/** 将文件列表整理为候选摘要（含可选量化、mmproj、主文件/分片）。 */
export function summarizeCandidate(candidate, files) {
  const modelFiles = files.filter((file) => file.kind === 'model')
  const mmprojFiles = files.filter((file) => file.kind === 'mmproj')
  const quants = [...new Set(modelFiles.map((file) => file.quant))]
  const totalBytes = files.reduce((sum, file) => sum + (Number(file.sizeBytes) || 0), 0)
  const grouped = quants.map((quant) => {
    const matching = modelFiles.filter((file) => file.quant === quant)
    const shards = matching.filter((file) => /-\d{5}-of-\d{5}\.gguf$/i.test(file.path))
    const mainFile = matching[0] || null
    const listedBytes = matching.reduce((sum, file) => sum + (Number(file.sizeBytes) || 0), 0)
    return {
      quant,
      files: matching.map((file) => file.path),
      sharded: shards.length > 0,
      sizeBytes: listedBytes > 0 ? listedBytes : null,
      sizeMiB: listedBytes > 0 ? Math.round((listedBytes / (1024 * 1024)) * 10) / 10 : null,
      mainFile: mainFile?.path || null,
    }
  })
  return {
    ...candidate,
    files,
    mmprojFiles: mmprojFiles.map((file) => file.path),
    quants,
    options: grouped,
    totalSizeMiB: totalBytes > 0 ? Math.round((totalBytes / (1024 * 1024)) * 10) / 10 : null,
  }
}

function safeUrlPart(repo) {
  return String(repo).split('/').map(encodeURIComponent).join('/')
}

async function fetchJson(fetchImpl, url, options = {}) {
  const response = await fetchImpl(url, { headers: { Accept: 'application/json', 'User-Agent': 'dsh-local-models' }, signal: options.signal })
  if (!response || !response.ok) {
    const status = response?.status ?? 'unknown'
    throw new Error(`HTTP ${status}`)
  }
  return response.json()
}

async function searchHf(query, limit, fetchImpl, options) {
  const endpoint = normalizeHfEndpoint(options)
  const url = `${endpoint}/api/models?search=${encodeURIComponent(query)}&filter=gguf&limit=${limit}&sort=downloads&direction=-1`
  const raw = await fetchJson(fetchImpl, url)
  return parseHfSearch(raw).slice(0, limit)
}

async function searchModelScope(query, limit, fetchImpl, options) {
  const endpoint = normalizeModelScopeEndpoint(options)
  const url = `${endpoint}/openapi/v1/models?page_size=${limit}&search=${encodeURIComponent(query)}`
  const raw = await fetchJson(fetchImpl, url)
  return parseModelScopeSearch(raw).slice(0, limit)
}

async function treeHf(repo, fetchImpl, options) {
  const endpoint = normalizeHfEndpoint(options)
  const url = `${endpoint}/api/models/${safeUrlPart(repo)}/tree/main?recursive=true`
  const raw = await fetchJson(fetchImpl, url)
  return parseHfTree(raw, repo, options)
}

async function treeModelScope(repo, fetchImpl, options) {
  const endpoint = normalizeModelScopeEndpoint(options)
  const url = `${endpoint}/api/v1/models/${safeUrlPart(repo)}/repo/files?Revision=master&Recursive=true`
  const raw = await fetchJson(fetchImpl, url)
  return parseModelScopeTree(raw, repo, options)
}

/**
 * 搜索 HuggingFace / ModelScope 的 GGUF 仓库与文件列表。
 * 不自动下载；返回候选与量化选项，供模型调用 ask 让用户确认后再下载。
 */
export async function searchModels(payload = {}, options = {}) {
  const input = payload && typeof payload === 'object' ? payload : {}
  const query = String(input.query ?? input.q ?? '').trim()
  if (!query) throw new Error('缺少搜索关键词 query（例如 "Qwen3 4B GGUF"）')
  const limit = Math.min(10, Math.max(1, Math.trunc(Number(input.limit) || 5)))
  const sourceRaw = String(input.source ?? 'all').toLowerCase()
  const sources = sourceRaw === 'hf' || sourceRaw === 'huggingface'
    ? ['huggingface']
    : sourceRaw === 'modelscope' || sourceRaw === 'ms'
      ? ['modelscope']
      : ['modelscope', 'huggingface']
  const fetchImpl = typeof options.fetchImpl === 'function' ? options.fetchImpl : fetch
  const warnings = []
  const candidates = []
  for (const source of sources) {
    try {
      const found = source === 'huggingface'
        ? await searchHf(query, limit, fetchImpl, options)
        : await searchModelScope(query, limit, fetchImpl, options)
      for (const candidate of found) candidates.push(candidate)
    } catch (error) {
      warnings.push(`${source} 搜索失败：${error?.message ?? error}`)
    }
  }
  const top = candidates.slice(0, limit)
  const detailed = []
  for (const candidate of top) {
    try {
      const files = candidate.source === 'huggingface'
        ? await treeHf(candidate.repo, fetchImpl, options)
        : await treeModelScope(candidate.repo, fetchImpl, options)
      detailed.push(summarizeCandidate(candidate, files))
    } catch (error) {
      warnings.push(`${candidate.source}:${candidate.repo} 文件列表失败：${error?.message ?? error}`)
      detailed.push({ ...candidate, files: [], mmprojFiles: [], quants: [], options: [], totalSizeMiB: null })
    }
  }
  return { query, sources, count: detailed.length, candidates: detailed, warnings }
}