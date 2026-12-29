/**
 * 视觉模型图像预处理：把 WebP/GIF/动图统一转成 RGB PNG（白底），并限制分辨率与帧数。
 *
 * - 静态 PNG/JPEG 且未超长边：原样直通，避免无谓重编码（已确认可用，防止回归）。
 * - 静态 WebP/GIF：解码 -> 白底合成 -> RGB -> 缩放 -> PNG。
 * - 动图 GIF/WebP（以及 APNG）：均匀抽取关键帧（默认最多 6 帧，硬上限 16 帧），逐帧转 PNG。
 * - 任何超过长边限制的图片都会等比缩小；动图帧使用更保守的长边上限以控制视觉 token。
 */
import { execFile } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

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

/** 解析 PNG 二进制头的 IHDR 宽高；非 PNG 返回 null。 */
export function parsePngDimensions(buffer) {
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer)
  if (buf.length < 24) return null
  const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]
  if (!signature.every((byte, index) => buf[index] === byte)) return null
  const width = buf.readUInt32BE(16)
  const height = buf.readUInt32BE(20)
  return width > 0 && height > 0 ? { width, height } : null
}

/** 解析常见图片头宽高（PNG/JPEG/GIF），只够判断是否可直通；未知返回 null。 */
export function sniffImageDimensions(buffer) {
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer)
  const png = parsePngDimensions(buf)
  if (png) return { ...png, format: 'png', pages: 1 }
  if (buf.length >= 10 && buf.subarray(0, 3).toString('ascii') === 'GIF') {
    return { width: buf.readUInt16LE(6), height: buf.readUInt16LE(8), format: 'gif', pages: 1 }
  }
  if (buf.length > 4 && buf[0] === 0xff && buf[1] === 0xd8) {
    let offset = 2
    while (offset + 8 < buf.length) {
      if (buf[offset] !== 0xff) { offset += 1; continue }
      const marker = buf[offset + 1]
      if (marker >= 0xc0 && marker <= 0xc3) {
        return { width: buf.readUInt16BE(offset + 7), height: buf.readUInt16BE(offset + 5), format: 'jpeg', pages: 1 }
      }
      const length = buf.readUInt16BE(offset + 2)
      if (!Number.isFinite(length) || length < 2) break
      offset += 2 + length
    }
  }
  return null
}

export function cliProviderOrder(platform = process.platform) {
  if (platform === 'darwin') return ['sips', 'magick', 'ffmpeg', 'convert']
  if (platform === 'win32') return ['magick', 'ffmpeg', 'convert']
  return ['magick', 'convert', 'ffmpeg']
}

function defaultRunCommand(file, args) {
  return new Promise((resolve, reject) => {
    execFile(file, args, { windowsHide: true, timeout: 20000, maxBuffer: 64 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) {
        error.stderr = String(stderr ?? '')
        reject(error)
        return
      }
      resolve({ stdout: Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout ?? ''), stderr: String(stderr ?? '') })
    })
  })
}

/** sharp 不可用时的跨平台外部转码：ImageMagick（magick/convert）、macOS sips、ffmpeg。 */
export async function prepareImagesWithCli(bytes, mediaType, options = {}) {
  const input = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes)
  const sourceType = typeof mediaType === 'string' && mediaType.length > 0 ? mediaType : 'application/octet-stream'
  const maxEdge = clampInt(options.maxEdge, 256, 4096, DEFAULT_MAX_EDGE)
  const animatedMaxEdge = clampInt(options.animatedMaxEdge, 256, 4096, DEFAULT_ANIMATED_MAX_EDGE)
  const maxFrames = clampInt(options.maxFrames, 1, HARD_MAX_FRAMES, DEFAULT_MAX_FRAMES)
  const runImpl = typeof options.run === 'function' ? options.run : defaultRunCommand
  const platform = options.platform || process.platform
  const tempDir = fs.mkdtempSync(path.join(options.tempRoot || os.tmpdir(), 'dsh-lm-img-'))
  const ext = sourceType === 'image/webp' ? '.webp' : sourceType === 'image/gif' ? '.gif' : sourceType === 'image/jpeg' ? '.jpg' : '.png'
  const inputPath = path.join(tempDir, `input${ext}`)
  fs.writeFileSync(inputPath, input)
  const errors = []
  try {
    for (const provider of cliProviderOrder(platform)) {
      const outDir = path.join(tempDir, provider)
      fs.mkdirSync(outDir, { recursive: true })
      const singleOut = path.join(outDir, 'out.png')
      const pattern = path.join(outDir, 'frame-%03d.png')
      let args
      if (provider === 'sips') {
        args = ['-Z', String(maxEdge), '-s', 'format', 'png', inputPath, '--out', singleOut]
      } else if (provider === 'magick' || provider === 'convert') {
        args = [inputPath, '-coalesce', '-resize', `${maxEdge}x${maxEdge}>`, '-background', 'white', '-alpha', 'remove', '-alpha', 'off', pattern]
      } else {
        args = ['-v', 'error', '-y', '-i', inputPath, '-vf', `scale='min(${maxEdge},iw)':'min(${maxEdge},ih)':force_original_aspect_ratio=decrease`, '-fps_mode', 'passthrough', pattern]
      }
      try {
        await runImpl(provider, args, { timeout: 20000 })
      } catch (error) {
        errors.push(`${provider}: ${error?.code || error?.message || error}`)
        continue
      }
      let files = []
      try {
        files = fs.readdirSync(outDir).filter((name) => /\.png$/i.test(name)).sort().map((name) => path.join(outDir, name))
      } catch {
        files = []
      }
      if (files.length === 0) {
        errors.push(`${provider}: 未产生 PNG 输出`)
        continue
      }
      const animated = files.length > 1
      const selected = animated ? pickFrameIndices(files.length, maxFrames).map((idx) => files[Math.min(idx, files.length - 1)]) : [files[0]]
      const edgeLimit = animated ? animatedMaxEdge : maxEdge
      const images = []
      const warnings = []
      for (const file of selected) {
        const data = fs.readFileSync(file)
        const dims = parsePngDimensions(data)
        if (!dims) {
          warnings.push(`${path.basename(file)}: 输出不是合法 PNG`)
          continue
        }
        const frameIndex = files.indexOf(file)
        images.push({
          mediaType: 'image/png',
          data,
          width: dims.width,
          height: dims.height,
          frameIndex,
          frameCount: selected.length,
          passthrough: false,
        })
      }
      if (images.length === 0) {
        errors.push(`${provider}: ${warnings.join('; ') || '没有可用帧'}`)
        continue
      }
      const first = images[0]
      const source = {
        mediaType: sourceType,
        format: provider === 'sips' ? (ext.slice(1) || 'unknown') : (sourceType.split('/')[1] || 'unknown'),
        width: first.width,
        height: first.height,
        pages: files.length,
        pageHeight: first.height,
        animated,
        hasAlpha: false,
      }
      const isLegacy = sourceType === 'image/webp' || sourceType === 'image/gif'
      const mode = animated ? 'animated-frames' : (isLegacy ? (sourceType === 'image/webp' ? 'webp-to-png' : 'gif-to-png') : 'resized-to-png')
      void edgeLimit
      return { source, mode, images, warnings, transcoder: provider }
    }
    throw new Error(errors.join('；') || '没有可用的外部图片转码工具（请安装 ImageMagick 或 ffmpeg）')
  } finally {
    try { fs.rmSync(tempDir, { recursive: true, force: true }) } catch { /* ignore */ }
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

  let sharp
  try {
    sharp = await loadSharp()
  } catch (sharpError) {
    // 非 win32-x64 或 sharp 不可用：尝试平台外部转码工具；连小 PNG/JPEG 直通也只在尺寸已知时走回退。
    const sniff = sniffImageDimensions(input)
    if (!sniff) {
      try {
        return await prepareImagesWithCli(input, sourceType, { maxEdge, animatedMaxEdge, maxFrames })
      } catch (cliError) {
        throw new Error(`图片转码不可用：${sharpError instanceof Error ? sharpError.message : String(sharpError)}；外部回退失败：${cliError instanceof Error ? cliError.message : String(cliError)}`)
      }
    }
    if (sniff.width <= 0 || sniff.height <= 0) throw new Error(`图片尺寸无效（${sniff.width}x${sniff.height}）`)
    if ((sourceType === 'image/png' || sourceType === 'image/jpeg') && Math.max(sniff.width, sniff.height) <= maxEdge) {
      const source = { mediaType: sourceType, format: sniff.format, width: sniff.width, height: sniff.height, pages: 1, pageHeight: sniff.height, animated: false, hasAlpha: false }
      return { source, mode: 'passthrough', images: [{ mediaType: sourceType, data: input, width: sniff.width, height: sniff.height, frameIndex: 0, passthrough: true }] }
    }
    try {
      return await prepareImagesWithCli(input, sourceType, { maxEdge, animatedMaxEdge, maxFrames })
    } catch (cliError) {
      throw new Error(`图片转码不可用：${sharpError instanceof Error ? sharpError.message : String(sharpError)}；外部回退失败：${cliError instanceof Error ? cliError.message : String(cliError)}`)
    }
  }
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
