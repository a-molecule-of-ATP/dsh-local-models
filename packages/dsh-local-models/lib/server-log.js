// llama-server 启动日志解析：实测显存分配与进程运行时信息（供预算校准用）。

/**
 * 解析 llama-server 启动日志里的实测显存分配：
 *   model buffer size = 4096.00 MiB / model size = ...
 *   KV buffer size = 512.00 MiB / KV cache size = ...
 *   compute buffer size = 300.00 MiB
 * 多卡时同类行按设备出现多次，求和；同一类优先取更精确的 buffer 行，避免重复计数。
 */
export function parseLlamaServerLog(text) {
  const source = String(text ?? '')
  if (source.length === 0) return null
  const collect = (regex) => {
    let sum = 0
    let count = 0
    for (const match of source.matchAll(regex)) {
      const value = Number(match[1])
      if (Number.isFinite(value) && value > 0 && value < 1024 * 1024) {
        sum += value
        count += 1
      }
    }
    return count > 0 ? Math.round(sum * 100) / 100 : null
  }
  const weights = collect(/model buffer size\s*[=:]\s*([\d.]+)\s*(?:MiB|MB)/gi) ??
    collect(/model size\s*[=:]\s*([\d.]+)\s*(?:MiB|MB)/gi)
  const kv = collect(/(?:KV buffer size|KV cache buffer size)\s*[=:]\s*([\d.]+)\s*(?:MiB|MB)/gi) ??
    collect(/KV cache size\s*[=:]\s*([\d.]+)\s*(?:MiB|MB)/gi)
  const compute = collect(/compute buffer size\s*[=:]\s*([\d.]+)\s*(?:MiB|MB)/gi)
  const out = {}
  if (weights !== null) out.weightsMiB = weights
  if (kv !== null) out.kvMiB = kv
  if (compute !== null) out.computeMiB = compute
  return Object.keys(out).length > 0 ? out : null
}

/**
 * 解析 llama-server 运行态标记（b13526 等新构建默认不打印 model/KV/compute buffer 行）：
 *   srv load_model: initializing, n_slots = 1, n_ctx_slot = 20480, kv_unified = 'false'
 *   common_fit_params: failed to fit params to free device memory: n_gpu_layers already set by user to 99, abort
 *   offloaded 12/36 layers to GPU
 * 用于识别实际上下文、是否部分 offload，配合 nvidia-smi 进程显存做实测校准。
 */
export function parseLlamaServerRuntime(text) {
  const source = String(text ?? '')
  if (source.length === 0) return null
  const out = {}
  const slots = source.match(/n_slots\s*=\s*(\d+)/i)
  const ctxSlot = source.match(/n_ctx_slot\s*=\s*(\d+)/i)
  if (slots) out.nSlots = Number(slots[1])
  if (ctxSlot) out.nCtxSlot = Number(ctxSlot[1])
  if (/failed to fit params to free device memory/i.test(source)) out.fitFailed = true
  const offloaded = source.match(/offloaded\s+(\d+)\s*\/\s*(\d+)\s+layers\s+to\s+GPU/i)
  if (offloaded) {
    out.offloadedLayers = Number(offloaded[1])
    out.totalLayers = Number(offloaded[2])
  }
  return Object.keys(out).length > 0 ? out : null
}

