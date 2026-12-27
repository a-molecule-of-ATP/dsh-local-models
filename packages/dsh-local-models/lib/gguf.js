// 门面模块：gguf 相关能力拆为 gguf-parse / server-log / vram-budget 三个子模块，
// 本文件只做统一转出，现有 import 路径保持不变。
export {
  IMPORT_MIN_CONTEXT,
  IMPORT_MAX_CONTEXT,
  readGgufMetadata,
  deriveGgufCapabilities,
  suggestImportContextWindow,
  ggufCacheStats,
} from './gguf-parse.js'
export { parseLlamaServerLog, parseLlamaServerRuntime } from './server-log.js'
export {
  inferGpuBackend,
  wddmSafetyMiB,
  toleranceMiB,
  extraArgNumber,
  computeOverheadMiB,
  visionOverheadMiB,
  fixedOverhead,
  calibrationSignature,
  calibrationKey,
  budgetBasis,
  estimateModelVram,
} from './vram-budget.js'
