import test from 'node:test'
import assert from 'node:assert/strict'
import { PROBE_TIERS } from '../lib/context-probe.js'
import {
  normalizeProbePoints,
  fitContextCurve,
  snapTier,
  isCurveUsable,
  predictMaxContext,
  predictContextMiB,
  buildProbeResult,
} from '../lib/probe-results.js'

// 理想线性点：intercept=5000 MiB，斜率=36.875 MiB/1024 token（≈36 KiB/token，q8_0 多 KV 层）。
const IDEAL = [
  { context: 16384, totalMiB: 5590 },
  { context: 32768, totalMiB: 6180 },
  { context: 65536, totalMiB: 7360 },
]

test('normalizeProbePoints：去重、升序、过滤非法项', () => {
  const out = normalizeProbePoints([
    { context: 32768, totalMiB: 6180 },
    { context: 16384, totalMiB: 5590 },
    { context: 16384, totalMiB: 9999 }, // 同档后者覆盖
    { context: 0, totalMiB: 5000 }, // 非法上下文
    { context: 8192, totalMiB: -1 }, // 非法显存
    { context: 'bad', totalMiB: 5000 },
    null,
  ])
  assert.deepEqual(out.map((p) => p.context), [16384, 32768])
  assert.equal(out[0].totalMiB, 9999)
})

test('fitContextCurve：理想点拟合成线性曲线，R²=1', () => {
  const c = fitContextCurve(IDEAL)
  assert.equal(c.kind, 'linear')
  assert.equal(c.pointCount, 3)
  assert.equal(c.maxFeasibleContext, 65536)
  assert.ok(Math.abs(c.interceptMiB - 5000) < 1, `intercept≈5000，实际 ${c.interceptMiB}`)
  assert.ok(Math.abs(c.slopeMiBPer1k - 36.875) < 0.1, `slope≈36.875，实际 ${c.slopeMiBPer1k}`)
  assert.ok(c.r2 >= 0.999, `R² 接近 1，实际 ${c.r2}`)
})

test('fitContextCurve：少于两点退化为 single', () => {
  const c = fitContextCurve([{ context: 32768, totalMiB: 6000 }])
  assert.equal(c.kind, 'single')
  assert.equal(c.anchorContext, 32768)
  assert.equal(c.anchorMiB, 6000)
  assert.equal(c.slopeMiBPer1k, null)
})

test('fitContextCurve：斜率非正退化为 single', () => {
  // 上下文更大反而占用更少（数据异常），斜率≤0，不可外推。
  const c = fitContextCurve([
    { context: 16384, totalMiB: 6000 },
    { context: 65536, totalMiB: 6000 },
  ])
  assert.equal(c.kind, 'single')
})

test('fitContextCurve：空表返回 null', () => {
  assert.equal(fitContextCurve([]), null)
})

test('snapTier：吸附到不超过上限的最大档', () => {
  assert.equal(snapTier(PROBE_TIERS, 55538), 49152)
  assert.equal(snapTier(PROBE_TIERS, 4096), 4096)
  assert.equal(snapTier(PROBE_TIERS, 100), null)
  assert.equal(snapTier([], 1000), null)
})

test('isCurveUsable：nativeContext 变化即过期，未知则不判过期', () => {
  const entry = { nativeContext: 81920, curve: fitContextCurve(IDEAL) }
  assert.equal(isCurveUsable(entry, { nativeContext: 131072 }).valid, false)
  assert.equal(isCurveUsable(entry, { nativeContext: 131072 }).reason, 'native-changed')
  assert.equal(isCurveUsable(entry, { nativeContext: 81920 }).valid, true)
  const unknown = { nativeContext: null, curve: fitContextCurve(IDEAL) }
  assert.equal(isCurveUsable(unknown, { nativeContext: 131072 }).valid, true)
  assert.equal(isCurveUsable(null, { nativeContext: 81920 }).valid, false)
  assert.equal(isCurveUsable({ nativeContext: 81920 }, {}).valid, false)
})

test('predictMaxContext：空闲越大推荐越高，且永不超过已实测最高档', () => {
  const c = fitContextCurve(IDEAL)
  assert.equal(predictMaxContext(c, 6500, PROBE_TIERS), 40960)
  assert.equal(predictMaxContext(c, 7000, PROBE_TIERS), 49152)
  // 显存充裕时外推被封顶到实测可行最高档 65536，绝不凭空推荐没测过的大上下文。
  assert.equal(predictMaxContext(c, 20000, PROBE_TIERS), 65536)
  // 预留安全显存后推荐下调。
  assert.equal(predictMaxContext(c, 7000, PROBE_TIERS, { reserveMiB: 1000 }), 24576)
  assert.equal(predictMaxContext(c, 5000, PROBE_TIERS), null) // 连固定开销都盖不住
  assert.equal(predictMaxContext(c, null, PROBE_TIERS), null)
})

test('predictMaxContext：single 退化只认已实测可行档', () => {
  const c = fitContextCurve([{ context: 32768, totalMiB: 6000 }])
  assert.equal(predictMaxContext(c, 7000, PROBE_TIERS), 32768)
  // 空闲比采集时更紧张，保守退到下一候选档。
  assert.equal(predictMaxContext(c, 5000, PROBE_TIERS), 24576)
})

test('predictContextMiB：预测任意档实测占用（用于预算展示校准）', () => {
  const c = fitContextCurve(IDEAL)
  assert.equal(predictContextMiB(c, 32768), 6180)
  assert.equal(predictContextMiB(fitContextCurve([{ context: 1, totalMiB: 2 }]), 32768), null)
})

test('buildProbeResult：组装落盘记录', () => {
  const rec = buildProbeResult({
    modelId: 'qwen3.5-9b',
    signature: 'ctx...|kvq8_0|np1',
    points: IDEAL,
    nativeContext: 131072,
    gpuTotalMiB: 8188,
    maxFeasibleContext: 49152,
    minInfeasibleContext: 65536,
    now: () => new Date('2026-12-29T00:00:00.000Z'),
  })
  assert.equal(rec.modelId, 'qwen3.5-9b')
  assert.equal(rec.curve.kind, 'linear')
  assert.equal(rec.maxFeasibleContext, 49152)
  assert.equal(rec.minInfeasibleContext, 65536)
  assert.equal(rec.nativeContext, 131072)
  assert.equal(rec.gpuTotalMiB, 8188)
  assert.equal(rec.updatedAt, '2026-12-29T00:00:00.000Z')
})

test('buildProbeResult：无有效点返回 null', () => {
  assert.equal(buildProbeResult({ modelId: 'x', points: [] }), null)
})
