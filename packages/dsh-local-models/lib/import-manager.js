// 模型导入的单任务控制器（只允许一个 job 并发；状态由 getState().importJob 轮询）。
// 照搬 engine-manager.js 的 job / snapshot / AbortController 结构：
// start(payload) 立即返回初始快照并后台搬运，cancel() 中止，snapshot() 供面板每 2 秒轮询。
// 进度来自 transferFile → copyWithProgress 的 onProgress（phase:'copying'），
// 支持硬链接（瞬时，无进度事件）与跨盘流式复制（逐块上报），多分片按 asset 聚合字节。
import {
  importLocalGguf,
  importOllamaModel,
  isLibraryModelDir,
  removeLibraryModel,
  scanOllamaModels,
} from './model-library.js'
import { MODEL_ID_RE } from './store.js'

/**
 * 创建导入单任务管理器。
 * @param {object} options
 * @param {() => object} options.getConfig 读取当前配置（含 models 数组，用于 takenIds）
 * @param {(model: object) => Promise<any>} options.saveModel 入库并写盘（由 manager.saveModel 提供）
 * @param {(line: string) => void} options.log 日志
 * @param {() => object} options.importLocalGguf / options.importOllamaModel 注入以便单测替换
 * @param {() => object} options.scanOllamaModels 注入 Ollama 扫描（缺 entry 时按 id 定位）
 */
export function createImportManager(options = {}) {
  const getConfig = typeof options.getConfig === 'function' ? options.getConfig : () => ({ models: [] })
  const saveModel = typeof options.saveModel === 'function' ? options.saveModel : async () => {}
  const log = typeof options.log === 'function' ? options.log : () => {}
  const importGguf = typeof options.importLocalGguf === 'function' ? options.importLocalGguf : importLocalGguf
  const importOllama = typeof options.importOllamaModel === 'function' ? options.importOllamaModel : importOllamaModel
  const scanOllama = typeof options.scanOllamaModels === 'function' ? options.scanOllamaModels : scanOllamaModels
  const now = typeof options.now === 'function' ? options.now : () => new Date()

  let job = null
  let controller = null
  let runSeq = 0

  const TERMINAL = new Set(['done', 'error', 'canceled'])
  const isActive = () => job !== null && !TERMINAL.has(job.state)
  const snapshot = () => (job === null ? null : { ...job, error: job.error ? { ...job.error } : null })

  function setJob(patch) {
    if (!job) return
    job = { ...job, ...patch }
  }

  function normalizeTransfer(input) {
    const raw = input.copy !== undefined ? input.copy : input.transfer
    if (raw === true || raw === 'copy') return 'copy'
    if (raw === 'link') return 'link'
    return 'auto'
  }

  function start(payload = {}) {
    const input = payload && typeof payload === 'object' ? payload : {}
    if (isActive()) {
      throw new Error('已有模型导入任务进行中，请等待完成或先取消')
    }
    const kind = input.kind === 'ollama' ? 'ollama' : 'gguf'
    const cfg = getConfig()
    const takenIds = Array.isArray(cfg.models) ? cfg.models.map((model) => model.id) : []
    const transfer = normalizeTransfer(input)

    const idText = typeof input.id === 'string' ? input.id.trim() : ''
    const nameText = typeof input.name === 'string' ? input.name.trim() : ''
    const profileId = input.profileId
    // 以下同步校验：缺参在建立 job 之前抛错，manager.importModel 的 async 包装会转成 rejected。
    if (idText.length > 0 && !MODEL_ID_RE.test(idText)) throw new Error('模型 id 不合法')
    let entry = null
    let modelPath = null
    let mmprojPath = null
    let autoDetectMmproj = true
    if (kind === 'ollama') {
      entry = input.entry && typeof input.entry === 'object' ? input.entry : null
      if (!entry && typeof input.manifestPath === 'string' && input.manifestPath.trim()) {
        entry = { manifestPath: input.manifestPath.trim() }
      }
      if (!entry) {
        const hit = scanOllama().models.find((item) => item.id === idText)
        if (hit) entry = hit
      }
      if (!entry) throw new Error('缺少 Ollama 模型条目（先扫描并选择要导入的模型）')
    } else {
      modelPath = input.path ?? input.modelPath
      if (typeof modelPath !== 'string' || modelPath.trim().length === 0) throw new Error('缺少 GGUF 文件路径')
      modelPath = modelPath.trim()
      mmprojPath = input.mmprojPath ?? input.mmproj ?? null
      autoDetectMmproj = input.autoDetectMmproj !== false
    }

    const seq = ++runSeq
    const startedAt = now().toISOString()
    job = {
      id: seq,
      seq,
      state: 'preparing',
      kind,
      modelId: idText,
      name: nameText,
      asset: null,
      received: 0,
      total: 0,
      completedBytes: 0,
      totalBytes: 0,
      percent: 0,
      copied: null,
      dir: null,
      result: null,
      error: null,
      startedAt,
      finishedAt: null,
    }
    controller = new AbortController()
    const signal = controller.signal

    // 多分片按 asset 聚合字节：totals 记录每个文件总字节，done 记录已复制完成的文件。
    const totals = new Map()
    const done = new Set()
    const onProgress = (event) => {
      if (!job || job.id !== seq || !event || typeof event !== 'object') return
      if (event.phase !== 'copying') return
      const patch = { state: 'copying' }
      const asset = typeof event.asset === 'string' && event.asset.length > 0 ? event.asset : null
      if (asset) {
        patch.asset = asset
        if (Number.isFinite(event.total) && event.total >= 0) totals.set(asset, Math.trunc(event.total))
        if (Number.isFinite(event.received) && event.received >= 0) patch.received = Math.trunc(event.received)
        if (Number.isFinite(event.total) && event.total >= 0) patch.total = Math.trunc(event.total)
        if (Number.isFinite(event.received) && Number.isFinite(event.total) && event.total > 0 && event.received >= event.total) {
          done.add(asset)
        }
      }
      if (Number.isFinite(event.percent)) patch.percent = Math.min(100, Math.max(0, Math.trunc(event.percent)))
      let totalBytes = 0
      for (const value of totals.values()) totalBytes += value
      let completedBytes = 0
      for (const [name, value] of totals) {
        if (done.has(name)) completedBytes += value
      }
      if (asset && !done.has(asset) && Number.isFinite(event.received) && event.received >= 0) {
        completedBytes += Math.trunc(event.received)
      }
      patch.completedBytes = completedBytes
      patch.totalBytes = totalBytes
      setJob(patch)
    }

    const run = async () => {
      const common = { id: idText.length > 0 ? idText : undefined, name: nameText.length > 0 ? nameText : undefined, profileId, transfer, takenIds, signal, onProgress }
      try {
        setJob({ state: 'copying' })
        let result
        if (kind === 'ollama') {
          result = await importOllama(entry, common)
        } else {
          result = await importGguf({ modelPath, mmprojPath, autoDetectMmproj }, common)
        }
        if (!job || job.id !== seq) return
        setJob({ state: 'saving', percent: 100 })
        try {
          await saveModel(result.model)
        } catch (error) {
          try {
            if (isLibraryModelDir(result.model.gguf, result.id)) removeLibraryModel(result.id)
          } catch {
            /* best-effort rollback */
          }
          throw error
        }
        if (!job || job.id !== seq) return
        setJob({
          state: 'done',
          percent: 100,
          copied: result.copied === true,
          dir: String(result.dir ?? ''),
          result: {
            id: result.id,
            dir: result.dir,
            copied: result.copied === true,
            kind,
            name: result.model.name,
            model: result.model,
          },
          error: null,
          finishedAt: now().toISOString(),
        })
        log(`model imported: ${result.id} (${kind}, copied=${result.copied === true})`)
      } catch (error) {
        if (!job || job.id !== seq) return
        const code = typeof error?.code === 'string' ? error.code : null
        const isCanceled = signal.aborted || code === 'IMPORT_CANCELED'
        setJob({
          state: isCanceled ? 'canceled' : 'error',
          error: { code, message: String(error?.message ?? error) },
          finishedAt: now().toISOString(),
        })
        log(`model import ${isCanceled ? 'canceled' : 'failed'}: ${code ?? ''} ${error?.message ?? error}`)
      }
    }
    void run()
    return snapshot()
  }

  function cancel() {
    if (!isActive()) return false
    try {
      controller?.abort()
    } catch {
      /* ignore */
    }
    return true
  }

  function dispose() {
    try {
      controller?.abort()
    } catch {
      /* ignore */
    }
  }

  return { start, cancel, dispose, snapshot, isActive }
}
