/**
 * 一键实测成果固化：把逐档实测采到的 (上下文 → 该档真实显存 MiB) 点，
 * 拟合成一条线性曲线 MiB = intercept(固定开销) + slope(每 token 的 KV 成本) × 上下文。
 *
 * 为什么能「换显存也不用重测」：
 *  - 全量 offload（ngl=99）下，模型权重 + 驱动 + 计算缓冲基本是常数（= intercept），与剩多少显存无关；
 *  - KV 随上下文线性增长，每 token 成本只由模型架构 + kvType/parallel 等参数决定（= slope），也与显存无关。
 *  于是「可用显存变了」只是把新的 free 代进同一条直线：ctx_max = (free - intercept) / slope。
 *  只有当模型文件、分桶策略、GPU 后端等改变（曲线签名或 nativeContext 变化）时才需要重新实测。
 *
 * 为什么推荐值不再「说装得下、真用又超」：
 *  - 静态估算的固定开销与 KV 每 token 成本都是拍脑袋的近似；实测曲线直接采自 llama-server 真实起停，
 *    用它反推的最大档比静态 fitContextWindow 更贴近真实。
 *
 * 本模块只做数据拟合与预测的纯函数，落盘与接线由 probe-manager / index 负责，便于单测。
 */
import { candidateTiers } from './context-probe.js'
import { calibrationSignature } from './vram-budget.js'

/**
 * 曲线记录键：与 calibrationKey 不同，这里刻意剔除 ctx 段——一键实测跨多档采样，
 * 拟合出的是一条曲线（多点对应同一条记录），故按「模型 id + 去 ctx 的参数签名」归并。
 * 改上下文不产生新键（复用同曲线重算）；改 kvType/parallel/后端等参数才换键、触发重测。
 */
export function probeResultsKey(model) {
  const id = model?.id ?? model?.gguf ?? 'model'
  const sig = calibrationSignature(model).replace(/^ctx\d+\|/, '')
  return `${id}@${sig}`
}

const MIB = 1024 * 1024

/**
 * 归一化实测点：只保留 context>0 且 totalMiB>0 的整数点，按 context 升序去重（同档后者覆盖前者）。
 * @param {Array<{context:number,totalMiB:number}>} points
 */
export function normalizeProbePoints(points) {
  const arr = Array.isArray(points) ? points : []
  const byContext = new Map()
  for (const p of arr) {
    const context = Math.trunc(Number(p?.context))
    const totalMiB = Number(p?.totalMiB)
    if (!Number.isFinite(context) || context <= 0) continue
    if (!Number.isFinite(totalMiB) || totalMiB <= 0) continue
    const point = { context, totalMiB }
    // 透传该档实测吞吐（token/s），作为"能起但慢到不可用"的固化证据，供后续复用与展示。
    const tps = Number(p?.tokensPerSec)
    if (Number.isFinite(tps) && tps > 0) point.tokensPerSec = tps
    byContext.set(context, point)
  }
  return [...byContext.values()].sort((a, b) => a.context - b.context)
}

/**
 * 最小二乘拟合实测点为线性曲线。
 * @returns {null | {kind:'linear'|'single', pointCount:number, maxFeasibleContext:number,
 *   anchorContext:number, anchorMiB:number, slopeMiBPer1k:number|null, interceptMiB:number|null,
 *   r2:number|null, points:Array}}
 *  - 少于 2 个有效点，或拟合出的斜率/截距不合法（≤0）时，退化为 kind:'single'（只能取已实测可行上界）。
 */
export function fitContextCurve(points) {
  const pts = normalizeProbePoints(points)
  if (pts.length === 0) return null
  const top = pts[pts.length - 1]
  const single = {
    kind: 'single',
    pointCount: pts.length,
    maxFeasibleContext: top.context,
    anchorContext: top.context,
    anchorMiB: top.totalMiB,
    slopeMiBPer1k: null,
    interceptMiB: null,
    r2: null,
    points: pts,
  }
  if (pts.length < 2) return single

  const n = pts.length
  let sx = 0
  let sy = 0
  let sxy = 0
  let sxx = 0
  for (const p of pts) {
    sx += p.context
    sy += p.totalMiB
    sxy += p.context * p.totalMiB
    sxx += p.context * p.context
  }
  const denom = n * sxx - sx * sx
  if (denom === 0) return single
  const slope = (n * sxy - sx * sy) / denom // MiB per token
  const intercept = (sy - slope * sx) / n // MiB 固定开销
  if (!(slope > 0) || !(intercept > 0)) return single

  // 拟合优度 R²：供调用方判断这条曲线值不值得信任（点越少/越散，R² 越低）。
  const meanY = sy / n
  let ssTot = 0
  let ssRes = 0
  for (const p of pts) {
    const pred = intercept + slope * p.context
    ssRes += (p.totalMiB - pred) * (p.totalMiB - pred)
    ssTot += (p.totalMiB - meanY) * (p.totalMiB - meanY)
  }
  const r2 = ssTot > 0 ? Math.round((1 - ssRes / ssTot) * 10000) / 10000 : 1

  return {
    kind: 'linear',
    pointCount: pts.length,
    maxFeasibleContext: top.context,
    anchorContext: top.context,
    anchorMiB: top.totalMiB,
    slopeMiBPer1k: Math.round(slope * 1024 * 1000) / 1000,
    interceptMiB: Math.round(intercept * 100) / 100,
    r2,
    points: pts,
  }
}

/**
 * 把候选档位吸附到「不超过 maxTokens 的最大档」；无满足项时取最低候选档兜底。
 * @param {number[]} tiers 升序候选档
 * @param {number} maxTokens 计算得到的上限 token
 */
export function snapTier(tiers, maxTokens) {
  const list = Array.isArray(tiers) ? tiers.filter((t) => Number.isFinite(t) && t > 0).sort((a, b) => a - b) : []
  if (list.length === 0) return null
  if (!(maxTokens > 0)) return null
  let best = null
  for (const t of list) {
    if (t <= maxTokens) best = t
    else break
  }
  return best
}

/**
 * 判断该固化成果对「当前模型 + 当前空闲显存 + 当前候选档」是否可直接复用（免重测）。
 * @param {object|null} entry probe-results.json 里的一条记录
 * @param {object} options { nativeContext, candidate, freeMiB, minContext }
 *   - nativeContext：当前解析出的模型原生上限，与记录采集时不同则视为过期；
 *   - candidate：当前想用的上下文；
 *   - freeMiB / minContext：候选档位表（由调用方按 candidateTiers 生成后传入首档）。
 * @returns {{valid:boolean, reason?:string, curve:object|null}}
 */
export function isCurveUsable(entry, options = {}) {
  if (!entry || typeof entry !== 'object') return { valid: false, reason: 'missing', curve: null }
  const curve = entry.curve
  if (!curve || typeof curve !== 'object') return { valid: false, reason: 'no-curve', curve: null }
  const rawRecorded = Number(entry.nativeContext)
  const recordedNative = Number.isFinite(rawRecorded) && rawRecorded > 0 ? rawRecorded : null
  const rawNow = Number(options.nativeContext)
  const nowNative = Number.isFinite(rawNow) && rawNow > 0 ? rawNow : null
  // nativeContext 采集时未知（null/0）则不因该字段判过期；两侧都已知且不同才失效。
  if (recordedNative !== null && nowNative !== null && recordedNative !== nowNative) {
    return { valid: false, reason: 'native-changed', curve }
  }
  return { valid: true, curve }
}

/**
 * 用固化曲线 + 实时空闲显存，预测「按候选档吸附」的最大可行上下文。
 * @param {object} curve fitContextCurve 的输出
 * @param {number} freeMiB 当前实时空闲显存
 * @param {number[]} tiers 候选档位（一般由 candidateTiers(native) 得到）
 * @param {object} [options] { reserveMiB?:number, safetyFactor?:number }
 * @returns {number|null} 预测可安全使用的最大档；无法预测返回 null
 */
export function predictMaxContext(curve, freeMiB, tiers, options = {}) {
  if (!curve) return null
  const free = Number(freeMiB)
  if (!Number.isFinite(free) || free <= 0) return null
  const reserve = Number.isFinite(Number(options.reserveMiB)) && Number(options.reserveMiB) > 0 ? Number(options.reserveMiB) : 0
  const usable = free - reserve
  if (usable <= 0) return null

  const list = Array.isArray(tiers) ? tiers : candidateTiers(null)

  // 单点退化：没有斜率，无法外推，只认「已实测可行的最高档」，且必须它当时的占用 <= 现在的空闲。
  if (curve.kind !== 'linear') {
    if (Number.isFinite(curve.anchorMiB) && curve.anchorMiB <= usable) {
      // 空闲比采集时更紧张时不能保证仍可行，保守吸附到 <= anchorContext 的档
      return snapTier(list, curve.anchorContext)
    }
    // anchorMiB 未知或已超空闲：退到 anchorContext 之下、最接近的可行候选
    return snapTier(list, Math.max(0, curve.anchorContext - (list.length > 1 ? list[1] - list[0] : 0)))
  }

  const slopePerToken = curve.slopeMiBPer1k / 1024
  if (!(slopePerToken > 0)) return snapTier(list, curve.anchorContext)
  const rawTokens = Math.floor((usable - curve.interceptMiB) / slopePerToken)
  if (!Number.isFinite(rawTokens) || rawTokens <= 0) return null
  // 永不超过「已实测确认可行」的最高档（曲线是外推，超出实测范围不再保证）。
  const cap = Number.isFinite(curve.maxFeasibleContext) && curve.maxFeasibleContext > 0
    ? curve.maxFeasibleContext
    : rawTokens
  return snapTier(list, Math.min(rawTokens, cap))
}

/**
 * 用曲线预测某具体 ctx 的实测显存占用（供预算展示校准）。
 * @returns {number|null} MiB
 */
export function predictContextMiB(curve, ctx) {
  if (!curve || curve.kind !== 'linear') return null
  const tokens = Number(ctx)
  if (!Number.isFinite(tokens) || tokens <= 0) return null
  const value = curve.interceptMiB + (curve.slopeMiBPer1k / 1024) * tokens
  return Number.isFinite(value) && value > 0 ? Math.round(value * 100) / 100 : null
}

/**
 * 便捷入口：给定已固化的曲线记录 + 当前空闲显存 + 当前原生上限，直接算出可安全使用的最大档。
 * 记录不存在/过期/无曲线，或空闲未知时返回 null（调用方回落到静态估算）。
 * @param {object|null} record probe-results.json 里的一条记录
 * @param {{nativeContext?:number|null, freeMiB?:number|null, reserveMiB?:number}} options
 */
export function predictForModel(record, options = {}) {
  if (!record) return null
  const check = isCurveUsable(record, { nativeContext: options.nativeContext })
  if (!check.valid || !check.curve) return null
  const native = Number.isFinite(Number(options.nativeContext)) && Number(options.nativeContext) > 0 ? Number(options.nativeContext) : null
  return predictMaxContext(check.curve, options.freeMiB, candidateTiers(native), { reserveMiB: options.reserveMiB })
}

/**
 * 组装一条可写入 probe-results.json 的记录。
 * @param {object} options { modelId, signature, points, nativeContext, gpuTotalMiB, maxFeasibleContext, minInfeasibleContext, now }
 */
export function buildProbeResult(options = {}) {
  const points = normalizeProbePoints(options.points)
  const curve = fitContextCurve(points)
  if (!curve) return null
  const nowIso = typeof options.now === 'function' ? options.now().toISOString() : new Date().toISOString()
  return {
    modelId: String(options.modelId ?? ''),
    signature: String(options.signature ?? ''),
    curve,
    maxFeasibleContext: Number(options.maxFeasibleContext) > 0 ? Math.trunc(Number(options.maxFeasibleContext)) : curve.maxFeasibleContext,
    minInfeasibleContext: Number.isFinite(Number(options.minInfeasibleContext)) && Number(options.minInfeasibleContext) > 0
      ? Math.trunc(Number(options.minInfeasibleContext))
      : null,
    nativeContext: Number.isFinite(Number(options.nativeContext)) && Number(options.nativeContext) > 0 ? Math.trunc(Number(options.nativeContext)) : null,
    gpuTotalMiB: Number.isFinite(Number(options.gpuTotalMiB)) && Number(options.gpuTotalMiB) > 0 ? Math.round(Number(options.gpuTotalMiB)) : null,
    pointCount: curve.pointCount,
    updatedAt: nowIso,
  }
}
