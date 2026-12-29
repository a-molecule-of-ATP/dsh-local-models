import test from 'node:test'
import assert from 'node:assert/strict'
import { createProbeManager } from '../lib/probe-manager.js'
import { calibrationKey } from '../lib/vram-budget.js'
import { candidateTiers } from '../lib/context-probe.js'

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

// 每成功一档，supervisor 会写一条含 ctx 的 calibration；这里用假 readCalibration 按 ctx 返回 totalMiB，
// 让收尾能把逐档点拟合成曲线并落盘。
function calByCtx(ctx) {
  return { totalMiB: 5000 + Math.round((ctx / 1024) * 36.875) }
}

test('probe 成功：采集逐档实测显存点并落盘拟合曲线', async () => {
  const clock = fakeClock()
  const results = []
  const probeManager = createProbeManager({
    now: clock.now,
    findModel: () => ({ id: 'r1', contextWindow: 20480, nativeContextLength: 131072 }),
    saveContext: async () => {},
    // 注入判定：<=49152 可行；同时模拟 supervisor 为该 ctx 写了 calibration
    readCalibration: () => {
      const all = {}
      for (const c of [16384, 20480, 24576, 32768, 40960, 49152]) {
        all[`r1@ctx${c}|kvq8_0|np1|faon|vis0|fit0|ngl99|b2048|ub512`] = calByCtx(c)
      }
      return all
    },
    saveProbeResult: async (rec) => { results.push(rec) },
    probe: async (_model, ctx) => ctx <= 49152,
  })
  probeManager.start({ id: 'r1' })
  for (let i = 0; i < 80 && probeManager.isActive(); i++) await new Promise((r) => setImmediate(r))
  const end = probeManager.snapshot()
  assert.equal(end.state, 'done')
  assert.equal(results.length, 1, '收尾落盘一条曲线成果')
  const rec = results[0]
  assert.equal(rec.modelId, 'r1')
  assert.ok(rec.curve.pointCount >= 2, `至少两点才能拟合，实际 ${rec.curve.pointCount}`)
  assert.equal(rec.curve.kind, 'linear')
  assert.equal(rec.maxFeasibleContext, 49152)
  assert.equal(rec.minInfeasibleContext, 65536, '首个失败档记为不可行下界')
  assert.ok(end.curve, '快照带回曲线供前端即时展示')
})

test('probe 取消：已采到的点也固化，避免白测', async () => {
  const clock = fakeClock()
  const results = []
  let count = 0
  let requestCancel
  const cancelGate = new Promise((r) => { requestCancel = r })
  const probeManager = createProbeManager({
    now: clock.now,
    findModel: () => ({ id: 'r1', contextWindow: 20480 }),
    readCalibration: () => ({ 'r1@ctx16384|kvq8_0|np1|faon|vis0|fit0|ngl99|b2048|ub512': calByCtx(16384) }),
    saveProbeResult: async (rec) => { results.push(rec) },
    probe: async (_model, ctx) => {
      count += 1
      if (count === 1) { await cancelGate; return true } // 锚点挂起，等外部请求取消后成功返回并采到一点
      return true
    },
  })
  probeManager.start({ id: 'r1' })
  // 等锚点探测真正开始（currentContext 被赋值），复现"起服务耗时数秒期间用户点取消"的真实时序
  for (let i = 0; i < 50 && probeManager.snapshot().currentContext === null; i++) await new Promise((r) => setImmediate(r))
  assert.equal(probeManager.cancel(), true)
  requestCancel() // 放行锚点，下一档进入即命中 isCancelled → PROBE_CANCELED
  for (let i = 0; i < 80 && probeManager.isActive(); i++) await new Promise((r) => setImmediate(r))
  const end = probeManager.snapshot()
  assert.equal(end.state, 'canceled')
  assert.equal(end.bestContext, 16384, '已探明的锚点保留')
  assert.equal(results.length, 1, '取消时单点也退化为 single 曲线落盘')
  assert.equal(results[0].curve.kind, 'single')
  assert.equal(results[0].curve.anchorContext, 16384)
})

// 关键回归：显存不够时 llama-server 会溢出到 CPU 内存继续跑（进程照样 ready）。
// 实测不能只认「进程起来」，否则会把 CPU 兜底的档位误判为可行，token 效率归零。
test('probe 真 defaultProbe：溢出到 CPU 的档判为不可行，推荐只取真正驻留显存的最大档', async () => {
  const clock = fakeClock()
  const results = []
  const model = { id: 'r1', contextWindow: 20480, nativeContextLength: 131072, kvType: 'q8_0', parallel: 1, flashAttn: 'on', vision: 0, fitting: 0, ngl: 99, batchSize: 2048, ubatchSize: 512 }
  const TRUELY_FITS_MAX = 24576 // 该档及以下全进显存；再大 llama-server 溢出到 CPU 但仍能 ready
  const calTable = {}
  for (const ctx of candidateTiers(131072)) {
    const key = calibrationKey({ ...model, contextWindow: ctx })
    if (ctx <= TRUELY_FITS_MAX) calTable[key] = { totalMiB: calByCtx(ctx).totalMiB, offloadedLayers: 35, totalLayers: 35 }
    else calTable[key] = { totalMiB: calByCtx(ctx).totalMiB, fitFailed: true, offloadedLayers: 20, totalLayers: 35 }
  }
  const probeManager = createProbeManager({
    now: clock.now,
    findModel: () => model,
    saveContext: async () => {},
    readCalibration: () => calTable,
    saveProbeResult: async (rec) => { results.push(rec) },
    stopOtherModels: async () => {},
    stopModel: async () => {},
    // 假 supervisor：所有档进程都能起来（模拟 ready），但不写任何判定——判定由 defaultProbe 读 calTable 的溢出证据完成
    supervisor: { start: async () => {}, stop: async () => {} },
  })
  probeManager.start({ id: 'r1' })
  for (let i = 0; i < 120 && probeManager.isActive(); i++) await new Promise((r) => setImmediate(r))
  const end = probeManager.snapshot()
  assert.equal(end.state, 'done')
  assert.equal(end.bestContext, TRUELY_FITS_MAX, '推荐停在真正全进显存的最大档，而非能起进程的最大档')
  assert.equal(results[0].minInfeasibleContext > TRUELY_FITS_MAX, true, '溢出档记为不可行下界')
  // 溢出档不得进入曲线点：曲线只由真正驻留显存的档拟合，换显存预测才不偏乐观
  const pts = results[0].curve.points.map((p) => p.context)
  assert.ok(pts.every((c) => c <= TRUELY_FITS_MAX), `曲线点全为真驻显存档，实际 ${pts.join(',')}`)
})

// 关键回归 2：本机构建（强制 -ngl 99）每次启动都打 fitFailed=true 但层其实全进 GPU。
// 判据绝不能再看 fitFailed，否则连最小档都被误杀、bestContext 归零、进度条跑一下就消失。
test('probe 真 defaultProbe：fitFailed 恒真但层全驻 GPU 时仍判可行，正常收敛', async () => {
  const clock = fakeClock()
  const results = []
  const model = { id: 'r1', contextWindow: 20480, nativeContextLength: 131072, kvType: 'q8_0', parallel: 1, flashAttn: 'on', vision: 0, fitting: 0, ngl: 99, batchSize: 2048, ubatchSize: 512 }
  const calTable = {}
  for (const ctx of candidateTiers(131072)) {
    // 全部档都带 fitFailed:true（复现本机噪声），但 offloaded=total=35 表示没溢出；仅 >=98304 真溢出
    const spilledNow = ctx >= 98304
    calTable[calibrationKey({ ...model, contextWindow: ctx })] = {
      totalMiB: calByCtx(ctx).totalMiB,
      fitFailed: true,
      offloadedLayers: spilledNow ? 20 : 35,
      totalLayers: 35,
    }
  }
  const probeManager = createProbeManager({
    now: clock.now,
    findModel: () => model,
    saveContext: async () => {},
    readCalibration: () => calTable,
    saveProbeResult: async (rec) => { results.push(rec) },
    stopOtherModels: async () => {},
    stopModel: async () => {},
    supervisor: { start: async () => {}, stop: async () => {} },
  })
  probeManager.start({ id: 'r1' })
  for (let i = 0; i < 120 && probeManager.isActive(); i++) await new Promise((r) => setImmediate(r))
  const end = probeManager.snapshot()
  assert.equal(end.state, 'done')
  assert.equal(end.bestContext, 81920, 'fitFailed 不得作为判据；81920 仍全驻 GPU 应为最高可行档')
  assert.ok(results[0].curve.pointCount >= 4, '未溢出的低档正常进曲线')
})

// 关键回归 3：进程能起、显存没封顶、无 offload 行，但实测吞吐低于可用线（真机 24K 仅 5 token/s）。
// 唯一能抓出这种"能起但慢到不可用"的判据是真发请求测 token/s，低于线即判不可行。
test('probe 真 defaultProbe：吞吐低于可用线判不可行，推荐停在够快的最大档', async () => {
  const clock = fakeClock()
  const results = []
  const model = { id: 'r1', contextWindow: 20480, nativeContextLength: 131072, kvType: 'q8_0', parallel: 1, flashAttn: 'on', vision: 0, fitting: 0, ngl: 99, batchSize: 2048, ubatchSize: 512 }
  const FAST_MAX = 16384 // 该档及以下够快；再大虽能起但 token/s 掉到可用线以下
  const calTable = {}
  for (const ctx of candidateTiers(131072)) {
    // 全档都"看起来正常"：fitFailed 噪声、层全驻 GPU、无 offload——只有测速能区分快慢
    calTable[calibrationKey({ ...model, contextWindow: ctx })] = {
      totalMiB: calByCtx(ctx).totalMiB,
      fitFailed: true,
      offloadedLayers: 35,
      totalLayers: 35,
    }
  }
  const probeManager = createProbeManager({
    now: clock.now,
    findModel: () => model,
    saveContext: async () => {},
    readCalibration: () => calTable,
    saveProbeResult: async (rec) => { results.push(rec) },
    stopOtherModels: async () => {},
    stopModel: async () => {},
    minTokensPerSec: 10,
    // 假 supervisor 暴露端口，测速按 ctx 返回：<=16384 给 28 token/s，更大给 5 token/s
    supervisor: { start: async () => {}, stop: async () => {}, snapshot: () => ({ port: 9999 }) },
    measureTokensPerSec: async (_port, ctx) => (ctx <= FAST_MAX ? 28 : 5),
  })
  probeManager.start({ id: 'r1' })
  for (let i = 0; i < 160 && probeManager.isActive(); i++) await new Promise((r) => setImmediate(r))
  const end = probeManager.snapshot()
  assert.equal(end.state, 'done')
  assert.equal(end.bestContext, FAST_MAX, '慢档不得进推荐，停在够快的最大档')
  assert.equal(results[0].minInfeasibleContext > FAST_MAX, true, '慢档记为不可行下界')
  const pts = results[0].curve.points
  assert.ok(pts.every((p) => p.context <= FAST_MAX), `曲线只含够快档，实际 ${pts.map((p) => p.context).join(',')}`)
  assert.ok(pts.some((p) => p.tokensPerSec === 28), '够快档固化实测 token/s')
})

// 关键回归 4：某档测速没过线、层却没溢出，且起服瞬间空闲显存明显低于该档外推需求 →
// 判为环境被抢（WDDM 把 KV 挤进内存塌速），收尾挂 envWarning 提示用户关占用程序后重测，避免误杀。
function envModel() {
  return { id: 'r1', contextWindow: 20480, nativeContextLength: 131072, kvType: 'q8_0', parallel: 1, flashAttn: 'on', vision: 0, fitting: 0, ngl: 99, batchSize: 2048, ubatchSize: 512 }
}
function envCalTable(model) {
  const t = {}
  for (const ctx of candidateTiers(131072)) {
    t[calibrationKey({ ...model, contextWindow: ctx })] = { totalMiB: calByCtx(ctx).totalMiB, fitFailed: true, offloadedLayers: 35, totalLayers: 35 }
  }
  return t
}

test('probe 真 defaultProbe：失败档起服瞬间空闲被抢 → 收尾挂 envWarning（区分环境抖动与档位真不行）', async () => {
  const clock = fakeClock()
  const model = envModel()
  const probeManager = createProbeManager({
    now: clock.now,
    findModel: () => model,
    saveContext: async () => {},
    readCalibration: () => envCalTable(model),
    saveProbeResult: async () => {},
    stopOtherModels: async () => {},
    stopModel: async () => {},
    minTokensPerSec: 10,
    supervisor: { start: async () => {}, stop: async () => {}, snapshot: () => ({ port: 9999 }) },
    measureTokensPerSec: async (_port, ctx) => (ctx <= 20480 ? 28 : 5),
    // 起服瞬间空闲显存被压到 5000 MiB，明显低于高档外推需求（约 5890/6190）→ 命中环境提示
    readFreeMiB: async () => 5000,
  })
  probeManager.start({ id: 'r1' })
  for (let i = 0; i < 160 && probeManager.isActive(); i++) await new Promise((r) => setImmediate(r))
  const end = probeManager.snapshot()
  assert.equal(end.state, 'done')
  assert.equal(end.bestContext, 20480, '够快档仍为推荐最大')
  assert.ok(end.envWarning && /占用/.test(end.envWarning), '疑似被占用时挂环境提示，提示关占用程序后重测')
})

test('probe 真 defaultProbe：空闲充足时纯慢档不误报 envWarning', async () => {
  const clock = fakeClock()
  const model = envModel()
  const probeManager = createProbeManager({
    now: clock.now,
    findModel: () => model,
    saveContext: async () => {},
    readCalibration: () => envCalTable(model),
    saveProbeResult: async () => {},
    stopOtherModels: async () => {},
    stopModel: async () => {},
    minTokensPerSec: 10,
    supervisor: { start: async () => {}, stop: async () => {}, snapshot: () => ({ port: 9999 }) },
    measureTokensPerSec: async (_port, ctx) => (ctx <= 20480 ? 28 : 5),
    // 空闲显存充足（99999 MiB），失败档是档位真慢而非环境被抢 → 不该挂 envWarning
    readFreeMiB: async () => 99999,
  })
  probeManager.start({ id: 'r1' })
  for (let i = 0; i < 160 && probeManager.isActive(); i++) await new Promise((r) => setImmediate(r))
  const end = probeManager.snapshot()
  assert.equal(end.state, 'done')
  assert.equal(end.bestContext, 20480)
  assert.equal(end.envWarning, null, '空闲充足时纯慢档不误报环境提示')
})

test('probe 真 defaultProbe：readFreeMiB 取不到（null/undefined）不得被当成 0 MiB 而误报 envWarning', async () => {
  for (const unavailable of [null, undefined, '']) {
    const clock = fakeClock()
    const model = envModel()
    const probeManager = createProbeManager({
      now: clock.now,
      findModel: () => model,
      saveContext: async () => {},
      readCalibration: () => envCalTable(model),
      saveProbeResult: async () => {},
      stopOtherModels: async () => {},
      stopModel: async () => {},
      minTokensPerSec: 10,
      supervisor: { start: async () => {}, stop: async () => {}, snapshot: () => ({ port: 9999 }) },
      measureTokensPerSec: async (_port, ctx) => (ctx <= 20480 ? 28 : 5),
      // 取不到空闲显存（nvidia-smi 不可用等）：Number(null) === 0 不能据此判环境被抢
      readFreeMiB: async () => unavailable,
    })
    probeManager.start({ id: 'r1' })
    for (let i = 0; i < 160 && probeManager.isActive(); i++) await new Promise((r) => setImmediate(r))
    const end = probeManager.snapshot()
    assert.equal(end.state, 'done')
    assert.equal(end.bestContext, 20480)
    assert.equal(end.envWarning, null, `空闲值 ${String(unavailable)} 取不到时不应误报环境提示`)
  }
})
