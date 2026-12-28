import test from 'node:test'
import assert from 'node:assert/strict'
import { createProbeManager } from '../lib/probe-manager.js'

function fakeClock() {
  let t = Date.parse('2026-01-01T00:00:00.000Z')
  return { now: () => ({ toISOString: () => new Date(t).toISOString() }) }
}

test('probe start：立即返回 probing 快照，异步二分后回填可行最大档并落 saveContext', async () => {
  const clock = fakeClock()
  const saved = []
  let resolveRun
  const done = new Promise((r) => { resolveRun = r })
  const probeManager = createProbeManager({
    now: clock.now,
    findModel: () => ({ id: 'r1', contextWindow: 20480, nativeContextLength: 131072 }),
    saveContext: async (m) => { saved.push(m) },
    // 65536 及以上不可行；探测异步让 start 先返回
    probe: async (_model, ctx) => { await done; return ctx <= 49152 },
  })
  const snap = probeManager.start({ id: 'r1' })
  assert.equal(snap.state, 'probing')
  assert.ok(Array.isArray(snap.tiers) && snap.tiers.length > 0)
  resolveRun()
  // 等后台 run 结束
  for (let i = 0; i < 50 && probeManager.isActive(); i++) await new Promise((r) => setImmediate(r))
  const end = probeManager.snapshot()
  assert.equal(end.state, 'done')
  assert.equal(end.bestContext, 49152, '二分出可行最大档')
  assert.deepEqual(saved, [{ id: 'r1', contextWindow: 49152 }], '测成后回填该档并保存')
  assert.equal(end.error, null)
})

test('probe cancel：取消中止，状态置 canceled，已探明最优保留', async () => {
  const clock = fakeClock()
  let gate
  const blocker = new Promise((r) => { gate = r })
  const probeManager = createProbeManager({
    now: clock.now,
    findModel: () => ({ id: 'r1', contextWindow: 20480 }),
    probe: async () => { await blocker; return true },
  })
  probeManager.start({ id: 'r1' })
  assert.equal(probeManager.isActive(), true)
  assert.equal(probeManager.cancel(), true)
  gate()
  for (let i = 0; i < 50 && probeManager.isActive(); i++) await new Promise((r) => setImmediate(r))
  assert.equal(probeManager.snapshot().state, 'canceled')
})

test('probe 无可行档：最低档都装不下 → done + 提示，不保存', async () => {
  const clock = fakeClock()
  const saved = []
  const probeManager = createProbeManager({
    now: clock.now,
    findModel: () => ({ id: 'r1', contextWindow: 20480 }),
    saveContext: async (m) => { saved.push(m) },
    probe: async () => false,
  })
  probeManager.start({ id: 'r1' })
  for (let i = 0; i < 50 && probeManager.isActive(); i++) await new Promise((r) => setImmediate(r))
  const end = probeManager.snapshot()
  assert.equal(end.state, 'done')
  assert.equal(end.bestContext, null)
  assert.match(end.error.message, /装不下/)
  assert.equal(saved.length, 0, '无可行档不应回填')
})

test('probe 并发：已有任务时 start 抛错', async () => {
  const clock = fakeClock()
  let gate
  const blocker = new Promise((r) => { gate = r })
  const probeManager = createProbeManager({
    now: clock.now,
    findModel: () => ({ id: 'r1', contextWindow: 20480 }),
    probe: async () => { await blocker; return true },
  })
  probeManager.start({ id: 'r1' })
  assert.throws(() => probeManager.start({ id: 'r1' }), /进行中/)
  gate()
})
