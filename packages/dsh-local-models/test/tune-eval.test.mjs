import test from 'node:test'
import assert from 'node:assert/strict'
import { aggregateEvalRuns, evalReportText, normalizeEvalCandidates, runTuneEvaluation } from '../lib/tune-eval.js'

test('自动调参评测：候选规范化、聚合统计与排序推荐', async () => {
  assert.deepEqual(normalizeEvalCandidates([{ preset: 'low-vram' }, { params: { contextWindow: 8192 } }, {}]), [
    { label: 'low-vram', preset: 'low-vram', params: undefined },
    { label: 'custom+params', preset: undefined, params: { contextWindow: 8192 } },
  ])
  const agg = aggregateEvalRuns([{ ok: true, tokensPerSec: 40, ttftMs: 100, peakVramMiB: 5000 }, { ok: false, error: 'boom' }])
  assert.equal(agg.successRate, 0.5)
  assert.equal(agg.avgTokensPerSec, 40)
  assert.deepEqual(agg.errors, ['boom'])

  const saved = []
  const report = await runTuneEvaluation({
    modelId: 'm',
    candidates: [{ label: 'slow', preset: 'low-vram' }, { label: 'fast', preset: 'balanced' }, { label: 'bad', preset: 'long-context' }],
    runs: 2,
    runCandidate: async (candidate) => {
      if (candidate.label === 'bad') return { infeasible: true, reason: '显存不足' }
      return { ok: true, tokensPerSec: candidate.label === 'fast' ? 60 : 30, ttftMs: 50, peakVramMiB: 5000 }
    },
    saveReport: async (value) => saved.push(value),
  })
  assert.equal(report.candidates.length, 3)
  assert.equal(saved.length, 1)
  assert.equal(report.best.label, 'fast')
  assert.equal(report.best.avgTokensPerSec, 60)
  const text = evalReportText(report)
  assert.match(text, /自动调参评测报告/)
  assert.match(text, /推荐：fast/)
  assert.match(text, /不可行：显存不足/)
})