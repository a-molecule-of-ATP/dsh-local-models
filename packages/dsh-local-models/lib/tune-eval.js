/**
 * 自动调参评测循环：对多个候选参数组合逐一启动模型、发送固定基准提示、收集速度/TTFT/显存，
 * 汇总排序并输出报告。真正的启动/请求由 manager 注入的 runCandidate 完成，便于单测。
 */
export function normalizeEvalCandidates(candidates, fallback = []) {
  const list = Array.isArray(candidates) && candidates.length > 0 ? candidates : fallback
  const out = []
  for (const item of Array.isArray(list) ? list : []) {
    if (!item || typeof item !== 'object') continue
    const preset = typeof item.preset === 'string' && item.preset.trim() ? item.preset.trim() : undefined
    const params = item.params && typeof item.params === 'object' && !Array.isArray(item.params) ? { ...item.params } : undefined
    if (!preset && !params) continue
    out.push({
      label: typeof item.label === 'string' && item.label.trim() ? item.label.trim() : (preset || 'custom') + (params && Object.keys(params).length > 0 ? '+params' : ''),
      preset,
      params,
    })
  }
  return out.slice(0, 8)
}

export function aggregateEvalRuns(runs) {
  const list = Array.isArray(runs) ? runs : []
  const ok = list.filter((run) => run && run.ok === true)
  const values = (key) => ok.map((run) => Number(run[key])).filter((v) => Number.isFinite(v) && v >= 0)
  const avg = (arr) => (arr.length > 0 ? Math.round((arr.reduce((a, b) => a + b, 0) / arr.length) * 100) / 100 : null)
  const max = (arr) => (arr.length > 0 ? Math.round(Math.max(...arr) * 10) / 10 : null)
  const speeds = values('tokensPerSec')
  const ttfts = values('ttftMs')
  const vrams = values('peakVramMiB')
  return {
    runs: list.length,
    okRuns: ok.length,
    successRate: list.length > 0 ? Math.round((ok.length / list.length) * 100) / 100 : 0,
    avgTokensPerSec: avg(speeds),
    avgTtftMs: avg(ttfts),
    peakVramMiB: max(vrams),
    errors: list.filter((run) => run && run.ok !== true).map((run) => String(run?.error ?? '未知错误')),
  }
}

export async function runTuneEvaluation({ modelId, candidates, runs = 2, prompt, maxTokens = 128, runCandidate, saveReport }) {
  if (typeof runCandidate !== 'function') throw new Error('缺少 runCandidate 评测执行器')
  const totalRuns = Math.min(5, Math.max(1, Math.trunc(Number(runs) || 2)))
  const benchPrompt = typeof prompt === 'string' && prompt.trim() ? prompt.trim() : '用三句话解释什么是本地大模型。'
  const report = {
    modelId,
    startedAt: new Date().toISOString(),
    finishedAt: null,
    runsPerCandidate: totalRuns,
    prompt: benchPrompt,
    candidates: [],
  }
  for (const candidate of candidates) {
    const sampleRuns = []
    let feasible = true
    let reason = null
    let params = candidate.params || null
    for (let i = 0; i < totalRuns; i++) {
      try {
        const result = await runCandidate({ ...candidate, runIndex: i, prompt: benchPrompt, maxTokens })
        if (result?.params) params = result.params
        if (result?.infeasible) {
          feasible = false
          reason = result.reason || '显存预算不可行'
          break
        }
        sampleRuns.push({
          ok: result?.ok === true,
          tokensPerSec: result?.tokensPerSec ?? null,
          ttftMs: result?.ttftMs ?? null,
          peakVramMiB: result?.peakVramMiB ?? null,
          elapsedMs: result?.elapsedMs ?? null,
          error: result?.error ?? null,
        })
      } catch (error) {
        sampleRuns.push({ ok: false, error: String(error?.message ?? error) })
      }
    }
    const agg = aggregateEvalRuns(sampleRuns)
    report.candidates.push({ label: candidate.label, preset: candidate.preset || null, params, feasible, reason, ...agg })
  }
  // 排序：可行且成功率高的优先，其次平均速度高、显存峰值低。
  const feasible = report.candidates.filter((item) => item.feasible)
  feasible.sort((a, b) => {
    if (b.successRate !== a.successRate) return b.successRate - a.successRate
    const speedA = a.avgTokensPerSec ?? -1
    const speedB = b.avgTokensPerSec ?? -1
    if (speedB !== speedA) return speedB - speedA
    return (a.peakVramMiB ?? Infinity) - (b.peakVramMiB ?? Infinity)
  })
  report.best = feasible[0] || null
  report.finishedAt = new Date().toISOString()
  if (typeof saveReport === 'function') {
    try { await saveReport(report) } catch { /* 报告落盘失败不影响本次结果 */ }
  }
  return report
}

export function evalReportText(report) {
  const lines = [`自动调参评测报告（模型 ${report?.modelId || '?'}，每个候选 ${report?.runsPerCandidate ?? '?'} 次）`]
  const candidates = Array.isArray(report?.candidates) ? report.candidates : []
  if (candidates.length === 0) lines.push('- 没有可评测的候选参数组合')
  candidates.forEach((item, index) => {
    const status = item.feasible === false ? `不可行：${item.reason || '预算不足'}` : `成功率 ${Math.round((item.successRate ?? 0) * 100)}%`
    lines.push(`${index + 1}. ${item.label} — ${status}；平均速度 ${item.avgTokensPerSec ?? '未知'} tok/s；TTFT ${item.avgTtftMs ?? '未知'} ms；显存峰值 ${item.peakVramMiB ?? '未知'} MiB`)
    if (item.errors && item.errors.length > 0) lines.push(`   错误：${item.errors.join('；').slice(0, 300)}`)
  })
  if (report?.best) lines.push(`推荐：${report.best.label}（平均速度 ${report.best.avgTokensPerSec ?? '未知'} tok/s）`)
  else lines.push('推荐：无（没有成功完成的候选）')
  return lines.join('\n')
}