/**
 * 一键实测二分求推荐上下文。
 *
 * 思路：不再靠"两套估算口径凑推荐值"（选 20K 却推荐 31K、真用了又报超预算的根源），
 * 而是真实以候选 n_ctx 起 llama-server，观察是否 fit 失败 / 提前退出 / 就绪超时，
 * 用二分在有序档位里探出「真用了绝不超」的最大上下文。
 *
 * 本模块只负责纯二分逻辑与档位选择，真实起停由调用方注入 probe 回调，便于单测与取消。
 */

// 与前端滑轨档位对齐的候选上下文（token 数），升序；超出模型原生上限的档位由调用方过滤。
export const PROBE_TIERS = [
  4096, 8192, 12288, 16384, 20480, 24576, 32768, 40960, 49152,
  65536, 81920, 98304, 131072, 147456,
]

/**
 * 生成候选档位序列：仅保留不超过 nativeContext 的档位（nativeContext 为空/0 视为不限），
 * 至少保留一档；若最低档都超过原生上限，则退化为原生上限本身。
 */
export function candidateTiers(nativeContext) {
  const native = Number.isFinite(Number(nativeContext)) && Number(nativeContext) > 0 ? Number(nativeContext) : Infinity
  const within = PROBE_TIERS.filter((tier) => tier <= native)
  if (within.length > 0) return within
  return Number.isFinite(native) ? [Math.max(2048, Math.floor(native))] : [PROBE_TIERS[0]]
}

/**
 * 在有序候选档上做二分，找「probe 返回可行」的最大档位。
 * 单调假设：若某档可行，比它小的档位也应可行（显存占用随上下文单调增）。
 *
 * @param {number[]} tiers 升序候选档
 * @param {(ctx:number)=>Promise<boolean>} probe 起停真实服务判定该档是否可行
 * @param {object} [options]
 * @param {(info:{tested:number,total:number,context:number,fits:boolean})=>void} [options.onStep] 每测一档回调
 * @param {()=>boolean} [options.isCancelled] 取消检查，返回 true 立即中止
 * @returns {Promise<{context:number|null,steps:number,canceled:boolean,error:string|null}>}
 */
export async function searchMaxFittingContext(tiers, probe, options = {}) {
  const list = Array.isArray(tiers) ? [...tiers] : []
  const onStep = typeof options.onStep === 'function' ? options.onStep : () => {}
  const isCancelled = typeof options.isCancelled === 'function' ? options.isCancelled : () => false
  if (list.length === 0) return { context: null, steps: 0, canceled: false, error: '无候选档位' }

  let lo = 1
  let hi = list.length - 1
  let best = null
  let steps = 0
  let error = null

  // 先探最低档：连最低档都不行，说明当前显存装不下（例如已有别的模型占用），直接返回 null。
  if (isCancelled()) return { context: null, steps: 0, canceled: true, error: null }
  steps += 1
  const lowest = await probe(list[lo - 1])
  onStep({ tested: steps, total: list.length, context: list[lo - 1], fits: lowest })
  if (!lowest) {
    // 最低档都不可行，不继续二分（再大只会更不可行）。
    return { context: null, steps, canceled: false, error: null }
  }
  best = list[lo - 1]

  while (lo <= hi) {
    if (isCancelled()) return { context: best, steps, canceled: true, error: null }
    const mid = (lo + hi) >> 1
    steps += 1
    let fits
    try {
      fits = await probe(list[mid])
    } catch (err) {
      error = String(err?.message ?? err)
      return { context: best, steps, canceled: false, error }
    }
    onStep({ tested: steps, total: list.length, context: list[mid], fits })
    if (fits) {
      best = list[mid]
      lo = mid + 1
    } else {
      hi = mid - 1
    }
  }
  return { context: best, steps, canceled: false, error }
}
