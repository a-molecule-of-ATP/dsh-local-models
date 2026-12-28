import test from 'node:test'
import assert from 'node:assert/strict'
import { candidateTiers, PROBE_TIERS, searchMaxFittingContext } from '../lib/context-probe.js'

test('candidateTiers：按原生上限过滤档位，超上限不入选', () => {
  assert.deepEqual(candidateTiers(20480), [4096, 8192, 12288, 16384, 20480])
  assert.deepEqual(candidateTiers(null), PROBE_TIERS, '无原生上限视为不限')
  assert.deepEqual(candidateTiers(0), PROBE_TIERS)
  // 原生上限低于最低档：退化为原生上限本身（且不低于 2048）
  assert.deepEqual(candidateTiers(3000), [3000])
  assert.deepEqual(candidateTiers(1024), [2048])
})

// 13 档（原生 131072 过滤掉 147456），下标 0..12
const TIERS = [4096, 8192, 12288, 16384, 20480, 24576, 32768, 40960, 49152, 65536, 81920, 98304, 131072]

test('searchMaxFittingContext：保守锚点=严格低于估算值的最高档，真值贴锚点时探测次数很少', async () => {
  const maxFits = 24576
  const tested = []
  const result = await searchMaxFittingContext(TIERS, async (ctx) => {
    tested.push(ctx)
    return ctx <= maxFits
  }, { seedContext: 24576 })
  assert.equal(result.context, 24576)
  assert.equal(result.error, null)
  // 锚点应取严格低于 seed(24576) 的最高档 20480，而非 24576 本身
  assert.equal(tested[0], 20480, '第一次测的是保守低一档')
  // 锚点成功→上探一档命中真值→失败档确定区间，全程 ≤4 次，体现"快且精确"
  assert.ok(result.steps <= 4, `贴近锚点应收敛很快，实际 ${result.steps} 次`)
})

test('searchMaxFittingContext：锚点成功后激进上探，逐档可行直到表尾取最高档', async () => {
  const result = await searchMaxFittingContext(TIERS, async () => true, { seedContext: 20480 })
  assert.equal(result.context, 131072, '全可行应取最高档')
  assert.equal(result.error, null)
})

test('searchMaxFittingContext：真值在锚点之上多档时，上探+窄区间二分仍能正确定位', async () => {
  const maxFits = 49152
  const result = await searchMaxFittingContext(TIERS, async (ctx) => ctx <= maxFits, { seedContext: 24576 })
  assert.equal(result.context, 49152)
  assert.equal(result.error, null)
  // 朴素二分从最低档起步至少 log2(13)+1 次；这里锚点更高，steps 不应失控
  assert.ok(result.steps <= 8, `steps 应在合理上界，实际 ${result.steps}`)
})

test('searchMaxFittingContext：锚点失败说明估算过乐观，向下收敛求最大可行档', async () => {
  const maxFits = 12288
  const tested = []
  const result = await searchMaxFittingContext(TIERS, async (ctx) => {
    tested.push(ctx)
    return ctx <= maxFits
  }, { seedContext: 24576 })
  assert.equal(tested[0], 20480, '先测保守锚点')
  assert.equal(result.context, 12288, '锚点失败后向下收敛得到真值')
  assert.equal(result.error, null)
})

test('searchMaxFittingContext：无估算值时退化为从最低档起，仍正确', async () => {
  const maxFits = 32768
  const result = await searchMaxFittingContext(TIERS, async (ctx) => ctx <= maxFits, {})
  assert.equal(result.context, 32768)
})

test('searchMaxFittingContext：连最低档都不可行时返回 null', async () => {
  const result = await searchMaxFittingContext([16384, 20480, 24576], async () => false, {})
  assert.equal(result.context, null)
  assert.equal(result.steps, 1, '首档失败即止损')
  assert.equal(result.error, null)
})

test('searchMaxFittingContext：取消与 probe 异常都能安全带回当前已确认最优', async () => {
  // 取消：锚点成功一次后，第二次探测前命中取消，带回锚点值
  let budget = 1
  const canceled = await searchMaxFittingContext(
    TIERS,
    async (ctx) => ctx <= 49152,
    { seedContext: 24576, isCancelled: () => budget <= 0, onStep: () => { budget -= 1 } },
  )
  assert.equal(canceled.canceled, true)
  assert.equal(canceled.context, 20480, '取消带回锚点已确认可行值')

  // 异常：锚点成功后下一档抛错，仅保留此前已确认可行的锚点
  const broken = await searchMaxFittingContext(TIERS, async (ctx) => {
    if (ctx > 20480) throw new Error('llama-server 提前退出')
    return true
  }, { seedContext: 24576 })
  assert.equal(broken.context, 20480, '异常时保留已确认可行的锚点档')
  assert.match(broken.error, /提前退出/)
})

test('searchMaxFittingContext：空档位返回错误，单档位正常工作', async () => {
  const empty = await searchMaxFittingContext([], async () => true)
  assert.equal(empty.context, null)
  assert.match(empty.error, /无候选档位/)
  const single = await searchMaxFittingContext([20480], async () => true)
  assert.equal(single.context, 20480)
  assert.equal(single.steps, 1, '单档只需探一次')
})
