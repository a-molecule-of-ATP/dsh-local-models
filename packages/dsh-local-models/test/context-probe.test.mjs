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

test('searchMaxFittingContext：二分找最大可行档，且探测次数远小于档位数', async () => {
  const tiers = [4096, 8192, 12288, 16384, 20480, 24576, 32768, 40960, 49152, 65536]
  const maxFits = 32768 // 40960 起超限
  const tested = []
  const result = await searchMaxFittingContext(tiers, async (ctx) => {
    tested.push(ctx)
    return ctx <= maxFits
  })
  assert.equal(result.context, 32768)
  assert.equal(result.error, null)
  assert.equal(result.canceled, false)
  assert.ok(result.steps <= 6, `二分应远小于 ${tiers.length} 档，实际 ${result.steps}`)
  // 全部可行
  const allOk = await searchMaxFittingContext(tiers, async () => true)
  assert.equal(allOk.context, 65536)
  // 仅最低档可行
  const onlyLowest = await searchMaxFittingContext(tiers, async (ctx) => ctx <= 4096)
  assert.equal(onlyLowest.context, 4096)
})

test('searchMaxFittingContext：最低档都不可行时返回 null，不再二分', async () => {
  const tiers = [16384, 20480, 24576]
  const tested = []
  const result = await searchMaxFittingContext(tiers, async (ctx) => {
    tested.push(ctx)
    return false
  })
  assert.equal(result.context, null)
  assert.equal(result.steps, 1, '最低档失败应立即止损')
  assert.equal(result.error, null)
})

test('searchMaxFittingContext：取消与 probe 异常都能带回当前最优', async () => {
  const tiers = [4096, 8192, 16384, 32768, 65536]
  let cancelAt = 2
  const result = await searchMaxFittingContext(
    tiers,
    async (ctx) => ctx <= 16384,
    { isCancelled: () => cancelAt <= 0, onStep: () => { cancelAt -= 1 } },
  )
  assert.equal(result.canceled, true, '仍有待探档位时命中取消检查')
  assert.ok(result.context === null || result.context <= 16384)

  const broken = await searchMaxFittingContext(tiers, async (ctx) => {
    if (ctx > 8192) throw new Error('llama-server 提前退出')
    return true
  })
  assert.equal(broken.context, 4096, '异常时仅保留此前已确认可行的档位')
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
