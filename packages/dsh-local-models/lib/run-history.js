// 运行性能历史：按「一次运行（一次 start→stop/crash）」记录启动参数、请求性能与显存峰值，
// 落盘 <stateDir>/run-history.json（最多保留 RUN_HISTORY_LIMIT 条，最新在后）。
// 纯逻辑 + 同步小文件写入，便于 manager/index 与单测直接注入。
import fs from 'node:fs'
import path from 'node:path'

export const RUN_HISTORY_LIMIT = 1000
const REQUESTS_PER_RUN_LIMIT = 30

function round1(value) {
  return typeof value === 'number' && Number.isFinite(value) ? Math.round(value * 10) / 10 : null
}

function finiteOrNull(value) {
  if (value === null || value === undefined || value === '') return null
  const num = Number(value)
  return Number.isFinite(num) ? num : null
}

function normalizeParams(raw) {
  const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const contextWindow = finiteOrNull(source.contextWindow)
  const parallel = finiteOrNull(source.parallel)
  const ngl = finiteOrNull(source.ngl)
  const maxTokens = finiteOrNull(source.maxTokens)
  const intOrNull = (value) => {
    const num = finiteOrNull(value)
    return num === null ? null : Math.trunc(num)
  }
  return {
    contextWindow: contextWindow === null ? null : Math.trunc(contextWindow),
    maxTokens: maxTokens === null ? null : Math.trunc(maxTokens),
    kvType: typeof source.kvType === 'string' ? source.kvType : '',
    parallel: parallel === null ? null : Math.trunc(parallel),
    flashAttention: typeof source.flashAttention === 'string' ? source.flashAttention : '',
    fit: source.fit === true,
    ngl: ngl === null ? null : Math.trunc(ngl),
    vision: source.vision === true,
    extraArgs: Array.isArray(source.extraArgs) ? source.extraArgs.map((item) => String(item)).slice(0, 32) : [],
    cpuMoe: source.cpuMoe === true,
    nCpuMoe: intOrNull(source.nCpuMoe),
    moeCacheMiB: intOrNull(source.moeCacheMiB),
    moeCacheCpuShare: finiteOrNull(source.moeCacheCpuShare),
    specType: typeof source.specType === 'string' ? source.specType : '',
    specDraftModel: typeof source.specDraftModel === 'string' ? source.specDraftModel : '',
    specDraftMax: intOrNull(source.specDraftMax),
    specDraftMin: intOrNull(source.specDraftMin),
    specDraftNgl: intOrNull(source.specDraftNgl),
    specDraftUbatch: intOrNull(source.specDraftUbatch),
    specDraftCpuMoe: source.specDraftCpuMoe === true,
    cacheRamMiB: intOrNull(source.cacheRamMiB),
    ctxCheckpoints: intOrNull(source.ctxCheckpoints),
  }
}

function normalizeRequest(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const finishKind = typeof raw.finishKind === 'string' && raw.finishKind ? raw.finishKind : ''
  return {
    at: typeof raw.at === 'string' ? raw.at : '',
    durationMs: finiteOrNull(raw.durationMs),
    ttftMs: finiteOrNull(raw.ttftMs),
    tokensPerSec: round1(finiteOrNull(raw.tokensPerSec)),
    inputTokens: finiteOrNull(raw.inputTokens) ?? 0,
    outputTokens: finiteOrNull(raw.outputTokens) ?? 0,
    finishKind,
    error: typeof raw.error === 'string' && raw.error ? raw.error.slice(0, 400) : null,
  }
}

function normalizeStats(raw, requests) {
  const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : null
  const storedTtftCount = finiteOrNull(source?.ttftCount)
  const storedTtftSum = finiteOrNull(source?.ttftSumMs)
  const storedTpsCount = finiteOrNull(source?.tpsCount)
  const storedTpsSum = finiteOrNull(source?.tpsSum)
  if (storedTtftCount !== null && storedTtftSum !== null && storedTpsCount !== null && storedTpsSum !== null && storedTtftCount >= 0 && storedTpsCount >= 0) {
    return { ttftCount: storedTtftCount, ttftSumMs: storedTtftSum, tpsCount: storedTpsCount, tpsSum: storedTpsSum }
  }
  // 兼容旧记录/缺少统计字段：从保留的请求明细重算累计和。
  let ttftCount = 0
  let ttftSumMs = 0
  let tpsCount = 0
  let tpsSum = 0
  for (const request of requests) {
    if (request.ttftMs !== null) { ttftCount += 1; ttftSumMs += request.ttftMs }
    if (request.tokensPerSec !== null) { tpsCount += 1; tpsSum += request.tokensPerSec }
  }
  return { ttftCount, ttftSumMs, tpsCount, tpsSum }
}

function normalizeRecord(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const id = typeof raw.id === 'string' ? raw.id : ''
  const modelId = typeof raw.modelId === 'string' ? raw.modelId : ''
  const status = ['running', 'stopped', 'crashed', 'failed'].includes(raw.status) ? raw.status : 'stopped'
  if (!id || !modelId) return null
  const requests = Array.isArray(raw.requests)
    ? raw.requests.map(normalizeRequest).filter(Boolean).slice(-REQUESTS_PER_RUN_LIMIT)
    : []
  return {
    id,
    modelId,
    modelName: typeof raw.modelName === 'string' && raw.modelName ? raw.modelName : modelId,
    origin: typeof raw.origin === 'string' && raw.origin ? raw.origin : 'manual',
    status,
    stopReason: typeof raw.stopReason === 'string' && raw.stopReason ? raw.stopReason : null,
    error: typeof raw.error === 'string' && raw.error ? raw.error.slice(0, 800) : null,
    startedAt: typeof raw.startedAt === 'string' ? raw.startedAt : '',
    endedAt: typeof raw.endedAt === 'string' && raw.endedAt ? raw.endedAt : null,
    durationMs: finiteOrNull(raw.durationMs),
    params: normalizeParams(raw.params),
    peakVramMiB: round1(finiteOrNull(raw.peakVramMiB)),
    requestCount: Math.max(0, Math.trunc(finiteOrNull(raw.requestCount) ?? 0)),
    ttftMs: finiteOrNull(raw.ttftMs),
    avgTtftMs: finiteOrNull(raw.avgTtftMs),
    tokensPerSec: round1(finiteOrNull(raw.tokensPerSec)),
    avgTokensPerSec: round1(finiteOrNull(raw.avgTokensPerSec)),
    inputTokens: Math.max(0, Math.trunc(finiteOrNull(raw.inputTokens) ?? 0)),
    outputTokens: Math.max(0, Math.trunc(finiteOrNull(raw.outputTokens) ?? 0)),
    totalTokens: Math.max(0, Math.trunc(finiteOrNull(raw.totalTokens) ?? 0)),
    lastRequestAt: typeof raw.lastRequestAt === 'string' && raw.lastRequestAt ? raw.lastRequestAt : null,
    stats: normalizeStats(raw.stats, requests),
    requests,
  }
}

export function createRunHistory(options = {}) {
  const filePath = typeof options.filePath === 'string' && options.filePath ? options.filePath : null
  const limit = Number.isFinite(options.limit) && options.limit > 0 ? Math.trunc(options.limit) : RUN_HISTORY_LIMIT
  const now = typeof options.now === 'function' ? options.now : () => new Date()
  const nowMs = () => {
    const value = now()
    if (value instanceof Date) return value.getTime()
    const num = Number(value)
    return Number.isFinite(num) ? num : Date.now()
  }
  const iso = (ms) => new Date(ms).toISOString()
  let seq = 0
  let memory = []
  const nextId = (ms) => {
    seq = (seq + 1) % 1000000
    return `run-${ms.toString(36)}-${seq.toString(36)}-${Math.random().toString(36).slice(2, 6)}`
  }

  function readAll() {
    if (!filePath) {
      return memory.map(normalizeRecord).filter(Boolean).slice(-limit)
    }
    try {
      const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'))
      const list = Array.isArray(raw) ? raw : (raw && Array.isArray(raw.runs) ? raw.runs : [])
      return list.map(normalizeRecord).filter(Boolean).slice(-limit)
    } catch {
      return []
    }
  }

  function writeAll(records) {
    if (!filePath) {
      memory = records.slice(-limit)
      return
    }
    try {
      fs.mkdirSync(path.dirname(filePath), { recursive: true })
      const tmp = `${filePath}.tmp-${process.pid}`
      fs.writeFileSync(tmp, JSON.stringify(records.slice(-limit), null, 2), 'utf8')
      try {
        fs.renameSync(tmp, filePath)
      } catch {
        try { fs.writeFileSync(filePath, JSON.stringify(records.slice(-limit), null, 2), 'utf8') } finally {
          try { fs.rmSync(tmp, { force: true }) } catch { /* ignore */ }
        }
      }
    } catch {
      /* 历史记录不能影响模型运行 */
    }
  }

  function list(opts = {}) {
    const modelId = typeof opts.modelId === 'string' && opts.modelId ? opts.modelId : null
    const max = Number.isFinite(opts.limit) && opts.limit > 0 ? Math.trunc(opts.limit) : 30
    const records = readAll().filter((record) => !modelId || record.modelId === modelId)
    return records.slice(-max).reverse().map((record) => {
      const { stats, ...pub } = record
      return { ...pub, params: { ...record.params }, requests: record.requests.map((item) => ({ ...item })) }
    })
  }

  function activeForModel(modelId, records = readAll()) {
    for (let i = records.length - 1; i >= 0; i -= 1) {
      if (records[i].modelId === modelId && records[i].status === 'running') return records[i]
    }
    return null
  }

  function startRun(meta = {}) {
    const modelId = typeof meta.modelId === 'string' ? meta.modelId : ''
    if (!modelId) return null
    const records = readAll()
    const ms = nowMs()
    // 同一模型若存在未收尾的旧 running（例如漏了事件），先标成 stopped，保证每条运行唯一。
    for (const record of records) {
      if (record.modelId === modelId && record.status === 'running') {
        record.status = 'stopped'
        record.stopReason = 'unknown'
        record.endedAt = iso(ms)
        record.durationMs = Math.max(0, ms - Date.parse(record.startedAt || iso(ms)))
      }
    }
    const record = normalizeRecord({
      id: nextId(ms),
      modelId,
      modelName: meta.modelName || modelId,
      origin: meta.origin || 'manual',
      status: 'running',
      startedAt: meta.startedAt || iso(ms),
      params: meta.params,
      peakVramMiB: meta.peakVramMiB,
      requestCount: 0,
      requests: [],
    })
    records.push(record)
    while (records.length > limit) records.shift()
    writeAll(records)
    return record.id
  }

  function finishRun(id, patch = {}) {
    if (typeof id !== 'string' || !id) return false
    const records = readAll()
    const record = records.find((item) => item.id === id)
    if (!record) return false
    const ms = nowMs()
    const endedAt = patch.endedAt || iso(ms)
    const startedMs = Date.parse(record.startedAt || endedAt)
    record.endedAt = endedAt
    record.durationMs = Number.isFinite(startedMs) ? Math.max(0, Date.parse(endedAt) - startedMs) : null
    if (['stopped', 'crashed', 'failed'].includes(patch.status)) record.status = patch.status
    if (patch.stopReason !== undefined) record.stopReason = patch.stopReason ? String(patch.stopReason) : null
    if (patch.error !== undefined) record.error = patch.error ? String(patch.error).slice(0, 800) : null
    if (patch.peakVramMiB !== undefined && finiteOrNull(patch.peakVramMiB) !== null) {
      const peak = round1(finiteOrNull(patch.peakVramMiB))
      record.peakVramMiB = record.peakVramMiB === null ? peak : Math.max(record.peakVramMiB, peak)
    }
    writeAll(records)
    return true
  }

  function finishForModel(modelId, patch = {}) {
    const records = readAll()
    const ids = records.filter((item) => item.modelId === modelId && item.status === 'running').map((item) => item.id)
    let changed = false
    for (const id of ids) changed = finishRun(id, patch) || changed
    return changed
  }

  function recordStartFailure(meta = {}) {
    const modelId = typeof meta.modelId === 'string' ? meta.modelId : ''
    if (!modelId) return null
    const records = readAll()
    const ms = nowMs()
    const startedAt = meta.startedAt || iso(ms)
    const id = nextId(ms)
    const record = normalizeRecord({
      id,
      modelId,
      modelName: meta.modelName || modelId,
      origin: meta.origin || 'manual',
      status: 'failed',
      stopReason: 'start-failed',
      error: meta.error || '启动失败',
      startedAt,
      endedAt: iso(ms),
      durationMs: 0,
      params: meta.params,
      requests: [],
    })
    records.push(record)
    while (records.length > limit) records.shift()
    writeAll(records)
    return id
  }

  function addRequest(id, metrics = {}) {
    if (typeof id !== 'string' || !id) return false
    const records = readAll()
    const record = records.find((item) => item.id === id)
    if (!record) return false
    const request = normalizeRequest({
      at: metrics.at || iso(nowMs()),
      durationMs: metrics.durationMs,
      ttftMs: metrics.ttftMs,
      tokensPerSec: metrics.tokensPerSec,
      inputTokens: metrics.inputTokens,
      outputTokens: metrics.outputTokens,
      finishKind: metrics.finishKind,
      error: metrics.error,
    })
    if (!request) return false
    record.requestCount += 1
    record.inputTokens += request.inputTokens
    record.outputTokens += request.outputTokens
    record.totalTokens = record.inputTokens + record.outputTokens
    record.lastRequestAt = request.at
    if (request.ttftMs !== null) {
      record.ttftMs = request.ttftMs
      record.stats.ttftCount += 1
      record.stats.ttftSumMs += request.ttftMs
      record.avgTtftMs = record.stats.ttftCount > 0 ? Math.round(record.stats.ttftSumMs / record.stats.ttftCount) : null
    }
    if (request.tokensPerSec !== null) {
      record.tokensPerSec = request.tokensPerSec
      record.stats.tpsCount += 1
      record.stats.tpsSum += request.tokensPerSec
      record.avgTokensPerSec = record.stats.tpsCount > 0 ? round1(record.stats.tpsSum / record.stats.tpsCount) : null
    }
    record.requests.push(request)
    if (record.requests.length > REQUESTS_PER_RUN_LIMIT) record.requests = record.requests.slice(-REQUESTS_PER_RUN_LIMIT)
    writeAll(records)
    return true
  }

  function noteVram(id, mib) {
    const value = finiteOrNull(mib)
    if (typeof id !== 'string' || !id || value === null) return false
    const records = readAll()
    const record = records.find((item) => item.id === id)
    if (!record) return false
    const peak = Math.max(0, round1(value))
    record.peakVramMiB = record.peakVramMiB === null ? peak : Math.max(record.peakVramMiB, peak)
    writeAll(records)
    return true
  }

  function clear(modelId) {
    const records = readAll()
    if (!modelId) {
      writeAll([])
      return records.length
    }
    const kept = records.filter((item) => item.modelId !== modelId)
    writeAll(kept)
    return records.length - kept.length
  }

  return { list, activeForModel, startRun, finishRun, finishForModel, recordStartFailure, addRequest, noteVram, clear, limit }
}

/** 从模型配置里摘出性能相关的启动参数快照（用于历史记录及参数对比）。 */
export function runParamsOf(model) {
  if (!model || typeof model !== 'object') {
    return normalizeParams({ kvType: 'q8_0', parallel: 1, flashAttention: 'on', fit: false, ngl: 99, vision: false, extraArgs: [] })
  }
  return normalizeParams({
    contextWindow: model.contextWindow,
    maxTokens: model.maxTokens,
    kvType: model.kvType ?? 'q8_0',
    parallel: model.parallel ?? 1,
    flashAttention: model.flashAttention ?? 'on',
    fit: model.fit === true,
    ngl: model.ngl ?? 99,
    vision: model.vision === true,
    extraArgs: model.extraArgs,
    cpuMoe: model.cpuMoe === true,
    nCpuMoe: model.nCpuMoe,
    moeCacheMiB: model.moeCacheMiB,
    moeCacheCpuShare: model.moeCacheCpuShare,
    specType: model.specType,
    specDraftModel: model.specDraftModel,
    specDraftMax: model.specDraftMax,
    specDraftMin: model.specDraftMin,
    specDraftNgl: model.specDraftNgl,
    specDraftUbatch: model.specDraftUbatch,
    specDraftCpuMoe: model.specDraftCpuMoe === true,
    cacheRamMiB: model.cacheRamMiB,
    ctxCheckpoints: model.ctxCheckpoints,
  })
}

export { normalizeParams }