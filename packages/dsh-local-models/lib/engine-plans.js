import { EngineError } from './engine-errors.js'

/**
 * llama.cpp 引擎静态版本表（不运行时访问 GitHub API 取表）。
 * 资产元数据来自 release `b13526` 的 assets[].digest（2026-12-24 复核），
 * 详细目录方案见 archive/research/03-engine-model-spec.md §1。
 */
export const ENGINE_VERSION = 'b13526'
export const ENGINE_RELEASE_BASE = 'https://github.com/ggml-org/llama.cpp/releases/download/b13526/'
export const ENGINE_API_ASSET_BASE = 'https://api.github.com/repos/ggml-org/llama.cpp/releases/assets/'

const WORKSPACE_NOTES = '仅托管 llama.cpp Windows x64 资产；升级 = 追加新版本表项，旧目录保留'

function asset(name, id, size, sha256) {
  return {
    name,
    id,
    size,
    sha256,
    // 浏览器下载地址（官方资产名带 -bin-）
    url: `${ENGINE_RELEASE_BASE}${name}`,
    // GitHub API 资产端点：Accept: application/octet-stream 时 302 到 release-assets；
    // 本机代理可能只放行 api.github.com / release-assets.githubusercontent.com，作为首选通道。
    apiUrl: `${ENGINE_API_ASSET_BASE}${id}`,
  }
}

// 各后端启动 llama-server 的最小文件集（CPU / Vulkan 已用实际 zip 列表核对；
// CUDA 13.5 主包按 research 03 §1.3 清单 + 实测目录）。
const COMMON_REQUIRED = [
  'llama-server.exe',
  'llama-server-impl.dll',
  'llama-common.dll',
  'llama.dll',
  'ggml.dll',
  'ggml-base.dll',
  'ggml-cpu-x64.dll',
  'mtmd.dll',
  'libomp.dll',
]

const CUDA_MAIN = asset(
  'llama-b13526-bin-win-cuda-13.5-x64.zip',
  908023691,
  240449213,
  'f17f1a78b7d9599442726ccdaccf19397043a444fafa2c4236dd0e8117fe6ea3',
)
const CUDA_CUDART = asset(
  'cudart-llama-bin-win-cuda-13.5-x64.zip',
  908018365,
  426314199,
  'c2bf4cc202bfbaaa7a0b75f5082457c3811326947bb216059b72839d844e9cba',
)
const VULKAN_MAIN = asset(
  'llama-b13526-bin-win-vulkan-x64.zip',
  908025868,
  31107162,
  'c33bd0cfc352f926aed876feee6648c48e95ca96c06e4bf4a2d8024ff1ceeb61',
)
const CPU_MAIN = asset(
  'llama-b13526-bin-win-cpu-x64.zip',
  908022378,
  27726376,
  '143ba3c139075cff930f65b2a8a042e4fdfbb1494df7d594e785d2d8a5477be2',
)

export const ENGINE_PLANS = {
  b13526: {
    version: 'b13526',
    releaseBase: ENGINE_RELEASE_BASE,
    notes: WORKSPACE_NOTES,
    backends: {
      'cuda13.5': {
        id: 'cuda13.5',
        label: 'CUDA 13.5（推荐，NVIDIA 显卡）',
        dirName: 'b13526-cuda13.5-x64',
        recommended: true,
        note: '需 NVIDIA 驱动支持 CUDA 13；下载约 636 MiB，解压约 817 MiB',
        assets: [CUDA_MAIN, CUDA_CUDART],
        requiredFiles: [...COMMON_REQUIRED, 'ggml-cuda.dll', 'cublas64_13.dll', 'cublasLt64_13.dll', 'cudart64_13.dll'],
        // 实测解压后总大小（来自 research 03 §1.3 的 .install.json 示例）
        unpackedBytes: 856821248,
      },
      vulkan: {
        id: 'vulkan',
        label: 'Vulkan（兜底，跨厂商显卡）',
        dirName: 'b13526-vulkan-x64',
        recommended: false,
        note: '约 30 MiB；性能未实测，CUDA 预检失败时可选用',
        assets: [VULKAN_MAIN],
        requiredFiles: [...COMMON_REQUIRED, 'ggml-vulkan.dll'],
      },
      cpu: {
        id: 'cpu',
        label: 'CPU（应急，速度很慢）',
        dirName: 'b13526-cpu-x64',
        recommended: false,
        note: '约 26 MiB；仅无可用 GPU / 应急使用',
        assets: [CPU_MAIN],
        requiredFiles: [...COMMON_REQUIRED],
      },
    },
  },
}

const BACKEND_ORDER = ['cuda13.5', 'vulkan', 'cpu']

export function listEngineVersions() {
  return Object.keys(ENGINE_PLANS)
}

export function getEnginePlan(version = ENGINE_VERSION) {
  const plan = ENGINE_PLANS[String(version ?? '')]
  if (!plan) {
    throw new EngineError('ENGINE_VERSION_UNKNOWN', `未知的引擎版本：${String(version ?? '')}`)
  }
  return plan
}

export function getEngineBackend(backendId, version = ENGINE_VERSION) {
  const plan = getEnginePlan(version)
  const backend = plan.backends[String(backendId ?? '')]
  if (!backend) {
    throw new EngineError('ENGINE_BACKEND_UNKNOWN', `未知的引擎后端：${String(backendId ?? '')}`)
  }
  return backend
}

export function downloadBytesOf(backend) {
  return backend.assets.reduce((sum, item) => sum + item.size, 0)
}

/** 解压后体积（缺省按压缩包 1.5 倍估算，再加 512 MiB 余量给临时解压与解压器）。 */
export function unpackedBytesOf(backend) {
  const explicit = Number(backend.unpackedBytes)
  if (Number.isFinite(explicit) && explicit > 0) return explicit
  return Math.ceil(downloadBytesOf(backend) * 1.5)
}

export function requiredFreeBytes(backend) {
  return unpackedBytesOf(backend) + 512 * 1024 * 1024
}

/** 供 getState / 面板展示的纯数据摘要（不含内部函数）。 */
export function listEngineBackends(version = ENGINE_VERSION) {
  const plan = getEnginePlan(version)
  const ids = BACKEND_ORDER.filter((id) => plan.backends[id])
  for (const id of Object.keys(plan.backends)) if (!ids.includes(id)) ids.push(id)
  return ids.map((id) => {
    const backend = plan.backends[id]
    return {
      id: backend.id,
      label: backend.label,
      dirName: backend.dirName,
      recommended: backend.recommended === true,
      note: backend.note,
      downloadBytes: downloadBytesOf(backend),
      requiredFreeBytes: requiredFreeBytes(backend),
      assets: backend.assets.map((item) => ({
        name: item.name,
        id: item.id,
        size: item.size,
        sha256: item.sha256,
      })),
    }
  })
}
