// Unit tests for lib/image-transcode.js — WebP/GIF/动图/长边限制/PNG-JPG 直通。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import sharp from 'sharp'
import { parsePngDimensions, prepareImagesForVision, prepareImagesWithCli, pickFrameIndices, sniffImageDimensions, summarizePrepared } from '../lib/image-transcode.js'

async function solidPng(color, width = 16, height = 8) {
  return sharp({ create: { width, height, channels: 3, background: color } }).png().toBuffer()
}

async function pixelsOf(pngBuffer) {
  const { data, info } = await sharp(pngBuffer).raw().toBuffer({ resolveWithObject: true })
  return { data, info }
}

test('pickFrameIndices：全取/等距首尾/硬上限 16 帧', () => {
  assert.deepEqual(pickFrameIndices(1, 6), [0])
  assert.deepEqual(pickFrameIndices(4, 6), [0, 1, 2, 3])
  assert.deepEqual(pickFrameIndices(100, 6), [0, 20, 40, 59, 79, 99])
  assert.equal(pickFrameIndices(1000, 100).length, 16)
})

test('静态 WebP 转 RGB PNG，带透明通道合成白底', async () => {
  const transparent = await sharp({ create: { width: 8, height: 8, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } })
    .webp({ alphaQuality: 100 })
    .toBuffer()
  const prepared = await prepareImagesForVision(transparent, 'image/webp')
  assert.equal(prepared.mode, 'webp-to-png')
  assert.equal(prepared.images.length, 1)
  const img = prepared.images[0]
  assert.equal(img.mediaType, 'image/png')
  assert.equal(img.passthrough, false)
  const { data, info } = await pixelsOf(img.data)
  assert.equal(info.channels, 3, '输出必须为 RGB 三通道')
  assert.deepEqual([...data.subarray(0, 3)], [255, 255, 255], '透明像素应合成为白底')
})

test('动图 WebP 与 GIF 抽帧：每帧独立为 RGB PNG，不含整条长图', async () => {
  const colors = [
    { r: 255, g: 0, b: 0 },
    { r: 0, g: 255, b: 0 },
    { r: 0, g: 0, b: 255 },
    { r: 255, g: 255, b: 0 },
  ]
  const frames = []
  for (const color of colors) frames.push(await solidPng(color))
  const cases = [
    ['image/gif', await sharp(frames, { join: { animated: true } }).gif({ delay: [100, 100, 100, 100] }).toBuffer()],
    ['image/webp', await sharp(frames, { join: { animated: true } }).webp({ delay: [100, 100, 100, 100] }).toBuffer()],
  ]
  for (const [mediaType, bytes] of cases) {
    const prepared = await prepareImagesForVision(bytes, mediaType, { maxFrames: 4 })
    assert.equal(prepared.mode, 'animated-frames')
    assert.equal(prepared.source.animated, true)
    assert.equal(prepared.images.length, 4)
    assert.deepEqual(prepared.images.map((img) => img.frameIndex), [0, 1, 2, 3])
    for (let i = 0; i < 4; i++) {
      const img = prepared.images[i]
      assert.equal(img.mediaType, 'image/png')
      assert.equal(img.width, 16)
      assert.equal(img.height, 8, '每帧高度应为单帧高度而非叠加高度')
      const { data, info } = await pixelsOf(img.data)
      assert.equal(info.channels, 3)
      const got = [...data.subarray(0, 3)]
      const want = [colors[i].r, colors[i].g, colors[i].b]
      assert.ok(got.every((v, c) => Math.abs(v - want[c]) <= 4), `帧内容/顺序应正确：期望 ${want}，实际 ${got}`)
    }
    assert.ok(summarizePrepared(prepared).includes('frames=4'))
  }
})

test('动图超过 maxFrames 时均匀抽帧并包含首尾帧', async () => {
  const frames = []
  for (let i = 0; i < 20; i++) frames.push(await solidPng({ r: i * 10, g: 0, b: 0 }, 8, 8))
  const gif = await sharp(frames, { join: { animated: true } }).gif({ delay: Array(20).fill(50) }).toBuffer()
  const prepared = await prepareImagesForVision(gif, 'image/gif', { maxFrames: 6 })
  assert.equal(prepared.images.length, 6)
  assert.deepEqual(prepared.images.map((img) => img.frameIndex), [0, 4, 8, 11, 15, 19])
})

test('超长边 PNG 等比缩小到 1536 以内并转 RGB；小图 PNG/JPG 原样直通', async () => {
  const big = await sharp({ create: { width: 3000, height: 1500, channels: 3, background: { r: 10, g: 20, b: 30 } } }).png().toBuffer()
  const resized = await prepareImagesForVision(big, 'image/png')
  assert.equal(resized.mode, 'resized-to-png')
  assert.equal(resized.images[0].width, 1536)
  assert.equal(resized.images[0].height, 768)
  const { info } = await pixelsOf(resized.images[0].data)
  assert.equal(info.channels, 3)

  const smallPng = await solidPng({ r: 1, g: 2, b: 3 })
  const pngOut = await prepareImagesForVision(smallPng, 'image/png')
  assert.equal(pngOut.mode, 'passthrough')
  assert.equal(pngOut.images[0].data, smallPng, '静态小 PNG 应原样直通')

  const smallJpg = await sharp({ create: { width: 32, height: 24, channels: 3, background: { r: 4, g: 5, b: 6 } } }).jpeg().toBuffer()
  const jpgOut = await prepareImagesForVision(smallJpg, 'image/jpeg')
  assert.equal(jpgOut.mode, 'passthrough')
  assert.equal(jpgOut.images[0].mediaType, 'image/jpeg')
  assert.equal(jpgOut.images[0].data, smallJpg)
})

test('损坏/非图片字节给出明确错误而不是静默返回空', async () => {
  await assert.rejects(() => prepareImagesForVision(Buffer.from([1, 2, 3, 4]), 'image/png'), /图片|Input|unsupported/i)
})

test('跨平台回退：sharp 不可用时通过 ImageMagick/sips/ffmpeg 输出 PNG 帧', async () => {
  const png = await solidPng({ r: 10, g: 20, b: 30 }, 12, 6)
  assert.deepEqual(parsePngDimensions(png), { width: 12, height: 6 })
  assert.equal(sniffImageDimensions(png).width, 12)

  const calls = []
  const fakeMagick = async (file, args) => {
    calls.push([file, args])
    const pattern = args[args.length - 1]
    fs.writeFileSync(pattern.replace('%03d', '001'), png)
  }
  const out = await prepareImagesWithCli(Buffer.from('fake-webp'), 'image/webp', { platform: 'linux', run: fakeMagick })
  assert.equal(out.transcoder, 'magick')
  assert.equal(out.mode, 'webp-to-png')
  assert.equal(out.images.length, 1)
  assert.equal(out.images[0].width, 12)
  assert.equal(calls[0][0], 'magick')
  assert.ok(calls[0][1].includes('-alpha'))

  let sipsArgs = null
  const fakeSips = async (file, args) => {
    sipsArgs = [file, args]
    const outPath = args[args.indexOf('--out') + 1]
    fs.writeFileSync(outPath, png)
  }
  const mac = await prepareImagesWithCli(Buffer.from('fake-gif'), 'image/gif', { platform: 'darwin', run: fakeSips })
  assert.equal(mac.transcoder, 'sips')
  assert.equal(mac.images[0].width, 12)
  assert.equal(sipsArgs[0], 'sips')
})
