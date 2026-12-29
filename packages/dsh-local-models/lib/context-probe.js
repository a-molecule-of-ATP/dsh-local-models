/**
 * 一键实测求推荐上下文：估算锚点 + 指数探界 + 窄区间二分收敛。
 *
 * 为什么不用朴素二分：显存充足时真值往往贴着模型原生上限，中点起刀会先撞
 * 98304/131072 这类"估算说装得下、真起却超时"的高档，每撞一次白等一个就绪超时。
 * 这里改为先用一个保守锚点拿到「高可行下界」，再向上一路激进探到第一个失败点，
 * 真值必然夹在「最后一个成功档」与「第一个失败档」之间，区间已很窄，二分 1~2 刀即收敛。
 *
 * 判定根基（来自 supervisor）：llama.cpp 的 KV 在启动时按 -c 一次性预分配，
 * 进程能起来并打到 /v1/models 就绪，本身就等价于「该 ctx 装得下」；起不来/提前退出/超时即「装不下」。
 * 本模块只做选档与收敛，真实起停由调用方注入 probe 回调，便于单测与取消。
 */

// 与前端滑轨档位对齐的候选上下文（token 数），升序；超出模型原生上限的档位由调用方过滤。
export const PROBE_TIERS = [
  4096, 8192, 12288, 16384, 20480, 24576, 32768, 40960, 49152,
  65536, 81920, 98304, 131072, 147456,
]

/**
 * 生成候选档位序列：仅保留不超过 nativeContext 的档位（nativeContext 为空/0 视为不限），
 * 至少保留一档；若最低档超过原生上限，则兜底为 [2048]（配置文件对 contextWindow 的下限是 2048，
 * 低于它的 native 即使探测成功也无法保存，因此以 2048 作为最低探测档）。
 */
export function candidateTiers(nativeContext) {
  const native = Number.isFinite(Number(nativeContext)) && Number(nativeContext) > 0 ? Number(nativeContext) : Infinity
  const within = PROBE_TIERS.filter((tier) => tier <= native)
  if (within.length > 0) return within
  return Number.isFinite(native) ? [Math.max(2048, Math.floor(native))] : [PROBE_TIERS[0]]
}

/**
 * 在有序候选档上探出「probe 返回可行」的最大档位。
 * 单调假设：显存占用随上下文单调增，故可行档是候选表前缀，二分/探界成立。
 *
 * 取点策略（对应"保守起、激进探、按成败定向上或收敛"）：
 *  1. 锚点：取严格小于 seedContext 的最高档（"估算能装时的低一档"）；无 seed 或 seed≤最低档则退化为首档，
 *     seed>最高档则取最高档。锚点探测若成功即拿到高下界；若失败说明估算过乐观，向下收敛。
 *  2. 激进上探：自下界起按指数步长（下界+1、+2、+4…）向上测，直到某档失败或越界，
 *     得到「最后一个成功档 sIdx」与「第一个失败档 fIdx」（或到达表尾）。
 *  3. 收敛：真值夹在 (sIdx, fIdx) 之间，区间内二分吸附档位。
 * 探测顺序保证任意中间结果 best 恒为已确认可行的最大档，取消/异常都能安全带回。
 *
 * @param {number[]} tiers 升序候选档
 * @param {(ctx:number)=>Promise<boolean>} probe 真起停服务判定该档是否可行
 * @param {object} [options]
 * @param {number|null} [options.seedContext] 估算/上次可行上下文，用于选取保守锚点（缺省则从最低档起）
 * @param {(info:{tested:number,total:number,context:number,fits:boolean})=>void} [options.onStep] 每测一档回调
 * @param {()=>boolean} [options.isCancelled] 取消检查，返回 true 立即中止
 * @returns {Promise<{context:number|null,steps:number,canceled:boolean,error:string|null}>}
 */
export async function searchMaxFittingContext(tiers, probe, options = {}) {
  const list = Array.isArray(tiers) ? [...tiers] : []
  const onStep = typeof options.onStep === 'function' ? options.onStep : () => {}
  const isCancelled = typeof options.isCancelled === 'function' ? options.isCancelled : () => false
  if (list.length === 0) return { context: null, steps: 0, canceled: false, error: '无候选档位' }
  const n = list.length
  let steps = 0
  let best = null
  let error = null

  const probeIdx = async (i) => {
    if (isCancelled()) return { canceled: true }
    steps += 1
    try {
      const fits = await probe(list[i])
      onStep({ tested: steps, total: n, context: list[i], fits })
      return { fits }
    } catch (err) {
      error = String(err && err.message ? err.message : err)
      return { error: true }
    }
  }

  // 选保守锚点下标
  let anchor = 0
  const seed = Number(options.seedContext)
  if (Number.isFinite(seed) && seed > 0) {
    let idx = 0
    for (let i = 0; i < n; i += 1) {
      if (list[i] < seed) idx = i
      else break
    }
    anchor = idx
  }

  // 1) 保守锚点探测
  const a = await probeIdx(anchor)
  if (a.canceled) return { context: best, steps, canceled: true, error }
  if (a.error) return { context: best, steps, canceled: false, error }
  let sIdx
  let fIdx
  if (a.fits) {
    best = list[anchor]
    sIdx = anchor
    // 2) 激进上探：指数步长，直到失败或越界
    let step = 1
    let hi = anchor + step
    let hitEnd = false
    for (;;) {
      if (hi >= n) { hitEnd = true; break }
      const r = await probeIdx(hi)
      if (r.canceled) return { context: best, steps, canceled: true, error }
      if (r.error) return { context: best, steps, canceled: false, error }
      if (r.fits) {
        best = list[hi]
        sIdx = hi
        step *= 2
        hi = anchor + step
      } else {
        fIdx = hi
        break
      }
    }
    if (hitEnd) {
      // 上探越界前最高档均可行：若已达表尾且表尾档已测过则直接返回；否则把表尾当作收敛上界补测。
      if (sIdx < n - 1) {
        const r = await probeIdx(n - 1)
        if (r.canceled) return { context: best, steps, canceled: true, error }
        if (r.error) return { context: best, steps, canceled: false, error }
        if (r.fits) return { context: list[n - 1], steps, canceled: false, error: null }
        fIdx = n - 1
      } else {
        return { context: list[n - 1], steps, canceled: false, error: null }
      }
    }
  } else {
    // 锚点失败：估算过乐观，向下收敛到 [0, anchor)
    fIdx = anchor
    sIdx = -1
    best = null
  }

  // 3) 窄区间二分收敛：真值夹在 (sIdx, fIdx) 之间
  let lo = sIdx + 1
  let hi = fIdx - 1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    const r = await probeIdx(mid)
    if (r.canceled) return { context: best, steps, canceled: true, error }
    if (r.error) return { context: best, steps, canceled: false, error }
    if (r.fits) {
      best = list[mid]
      lo = mid + 1
    } else {
      hi = mid - 1
    }
  }
  return { context: best, steps, canceled: false, error }
}
