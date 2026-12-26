/**
 * 视觉模型图像预处理：把 WebP/GIF/动图统一转成 RGB PNG（白底），并限制分辨率与帧数。
 *
 * - 静态 PNG/JPEG 且未超长边：原样直通，避免无谓重编码（已确认可用，防止回归）。
 * - 静态 WebP/GIF：解码 -> 白底合成 -> RGB -> 缩放 -> PNG。
 * - 动图 GIF/WebP（以及 APNG）：均匀抽取关键帧（默认最多 6 帧，硬上限 16 帧），逐帧转 PNG。
 * - 任何超过长边限制的图片都会等比缩小；动图帧使用更保守的长边上限以控制视觉 token。
 */
export const DEFAULT_MAX_EDGE = 1536
export const DEFAULT_ANIMATED_MAX_EDGE = 1024
export const DEFAULT_MAX_FRAMES = 6
export const HARD_MAX_FRAMES = 16

const INPUT_OPTIONS = { failOn: 'none', limitInputPixels: 64_000_000 }
const WHITE = { r: 255, g: 255, b: 255, alpha: 1 }

let sharpPromise

/**
 * 动态加载随包内嵌的 sharp（win32-x64）；非该平台或二进制缺失时抛出明确错误，
 * 由 adapter 捕获后降级为「图片未附带」占位文本，不导致插件加载失败。
 */
async function loadSharp() {
  if (sharpPromise === undefined) {
    sharpPromise = import('sharp').catch((error) => {
      sharpPromise = undefined
      throw new Error(`无法加载 sharp 图片转码组件：${error instanceof Error ? error.message : String(error)}`)
    })
  }
  const mod = await sharpPromise
  const sharp = mod?.default ?? mod
  if (typeof sharp !== 'function') throw new Error('sharp 图片转码组件不可用')
  return sharp
}

function clampInt(value, min, max, fallback) {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, Math.trunc(n)))
}

/** 均匀挑选关键帧下标：帧数不超过上限时全取，否则包含首尾帧等距抽样。 */
export function pickFrameIndices(totalPages, maxFrames) {
  const pages = Math.max(1, Math.trunc(Number(totalPages) || 1))
  const limit = clampInt(maxFrames, 1, HARD_MAX_FRAMES, DEFAULT_MAX_FRAMES)
  if (pages <= limit) return Array.from({ length: pages }, (_, i) => i)
  const indices = []
  for (let i = 0; i < limit; i++) {
    const idx = Math.round((i * (pages - 1)) / (limit - 1))
    if (indices[indices.length - 1] !== idx) indices.push(idx)
  }
  return indices
}

function describeSource(meta, mediaType) {
  const width = Number(meta.width) || 0
  const height = Number(meta.height) || 0
  const pages = Math.max(1, Number(meta.pages) || 1)
  const pageHeight = Number(meta.pageHeight) || (pages > 1 ? Math.floor(height / pages) : height)
  return {
    mediaType,
    format: meta.format || 'unknown',
    width,
    height,
    pages,
    pageHeight,
    animated: pages > 1,
    hasAlpha: Boolean(meta.hasAlpha),
  }
}

async function encodeFrame(input, frameIndex, maxEdge) {
  const sharp = await loadSharp()
  const base = sharp(input, { ...INPUT_OPTIONS, page: frameIndex, pages: 1 })
  const { data, info } = await base
    .rotate()
    .resize({ width: maxEdge, height: maxEdge, fit: 'inside', withoutEnlargement: true })
    .flatten({ background: WHITE })
    .removeAlpha()
    .toColourspace('srgb')
    .png({ compressionLevel: 6, palette: false, adaptiveFiltering: true })
    .toBuffer({ resolveWithObject: true })
  return {
    mediaType: 'image/png',
    data,
    width: info.width,
    height: info.height,
    frameIndex,
    passthrough: false,
  }
}

/**
 * 把任意受支持的图片字节转换为可送入 llama-server 视觉通道的帧列表。
 * @param {Uint8Array|Buffer} bytes 原始字节
 * @param {string} mediaType 嗅探得到的源 MIME（image/webp、image/gif、image/png、image/jpeg 等）
 * @param {{maxEdge?: number, animatedMaxEdge?: number, maxFrames?: number}} [options]
 */
export async function prepareImagesForVision(bytes, mediaType, options = {}) {
  const input = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes)
  const sourceType = typeof mediaType === 'string' && mediaType.length > 0 ? mediaType : 'application/octet-stream'
  const maxEdge = clampInt(options.maxEdge, 256, 4096, DEFAULT_MAX_EDGE)
  const animatedMaxEdge = clampInt(options.animatedMaxEdge, 256, 4096, DEFAULT_ANIMATED_MAX_EDGE)
  const maxFrames = clampInt(options.maxFrames, 1, HARD_MAX_FRAMES, DEFAULT_MAX_FRAMES)

  const sharp = await loadSharp()
  const probe = sharp(input, { ...INPUT_OPTIONS, animated: true })
  const meta = await probe.metadata()
  const source = describeSource(meta, sourceType)
  if (source.width <= 0 || source.height <= 0) {
    throw new Error(`图片尺寸无效（${source.width}x${source.height}）`)
  }

  // 已确认可用的静态 PNG/JPEG：未超长边时原样直通，零重编码。
  if (!source.animated && (sourceType === 'image/png' || sourceType === 'image/jpeg') && Math.max(source.width, source.height) <= maxEdge) {
    return {
      source,
      mode: 'passthrough',
      images: [{ mediaType: sourceType, data: input, width: source.width, height: source.height, frameIndex: 0, passthrough: true }],
    }
  }

  const frameIndices = source.animated ? pickFrameIndices(source.pages, maxFrames) : [0]
  const perFrameMaxEdge = source.animated ? animatedMaxEdge : maxEdge
  const images = []
  const warnings = []
  for (const frameIndex of frameIndices) {
    try {
      const frame = await encodeFrame(input, frameIndex, perFrameMaxEdge)
      frame.frameCount = frameIndices.length
      images.push(frame)
    } catch (error) {
      warnings.push(`frame ${frameIndex}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  if (images.length === 0) {
    throw new Error(`转码失败：${warnings.join('; ') || '没有可用帧'}`)
  }
  const isLegacy = sourceType === 'image/webp' || sourceType === 'image/gif'
  const mode = source.animated ? 'animated-frames' : (isLegacy ? (sourceType === 'image/webp' ? 'webp-to-png' : 'gif-to-png') : 'resized-to-png')
  return { source, mode, images, warnings }
}

/** 单帧/多帧摘要，用于日志。 */
export function summarizePrepared(prepared) {
  const s = prepared.source
  const frames = prepared.images
  const out = frames.map((img) => `${img.width}x${img.height}@${img.frameIndex}${img.passthrough ? '(passthrough)' : ''}:${img.data.length}B`).join(',')
  return `mode=${prepared.mode} source=${s.mediaType}(${s.format} ${s.width}x${s.height} pages=${s.pages}${s.animated ? ' animated' : ''}${s.hasAlpha ? ' alpha' : ''}) frames=${frames.length} -> ${frames[0]?.mediaType ?? 'none'} [${out}]${prepared.warnings?.length ? ` warnings=${prepared.warnings.join('; ')}` : ''}`
}
