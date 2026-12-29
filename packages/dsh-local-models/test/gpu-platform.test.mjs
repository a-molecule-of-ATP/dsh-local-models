import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  adaptMacUnified,
  parseNvidiaGpu,
  parsePsRssMiB,
  parseRocmSmi,
  parseVmStat,
  readDrmSysfs,
} from '../lib/gpu.js'
import { signalProcessTree } from '../lib/supervisor.js'
import { wddmSafetyMiB } from '../lib/vram-budget.js'

test('parseNvidiaGpu / parseRocmSmi / readDrmSysfs：多平台显存输出归一化', () => {
  const nvidia = parseNvidiaGpu('NVIDIA RTX 4090, 24564, 18000\nNVIDIA RTX 4090, 24564, 16000\n')
  assert.equal(nvidia.vendor, 'nvidia')
  assert.equal(nvidia.backend, 'cuda')
  assert.equal(nvidia.deviceCount, 2)
  assert.equal(nvidia.multiDevice, true)
  assert.equal(nvidia.totalMiB, 49128)
  assert.equal(nvidia.freeMiB, 34000)

  const rocm = parseRocmSmi(JSON.stringify({
    card0: {
      'Card series': 'Radeon RX 7900 XTX',
      'VRAM Total Memory (B)': '25757220864',
      'VRAM Total Used Memory (B)': '1073741824',
    },
  }))
  assert.equal(rocm.vendor, 'amd')
  assert.equal(rocm.backend, 'rocm')
  assert.equal(rocm.deviceCount, 1)
  assert.ok(Math.abs(rocm.totalMiB - 24564) < 2)
  assert.ok(Math.abs(rocm.freeMiB - 23540) < 3)
  assert.equal(parseRocmSmi('not json'), null)

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-drm-'))
  try {
    const dev = path.join(root, 'card1', 'device')
    fs.mkdirSync(dev, { recursive: true })
    fs.writeFileSync(path.join(dev, 'vendor'), '0x1002\n')
    fs.writeFileSync(path.join(dev, 'mem_info_vram_total'), String(16 * 1024 ** 3))
    fs.writeFileSync(path.join(dev, 'mem_info_vram_used'), String(4 * 1024 ** 3))
    // card0 无 mem_info_vram_*（核显共享内存）应被跳过
    fs.mkdirSync(path.join(root, 'card0', 'device'), { recursive: true })
    const drm = readDrmSysfs(root)
    assert.equal(drm.vendor, 'amd')
    assert.equal(drm.deviceCount, 1)
    assert.equal(drm.totalMiB, 16384)
    assert.equal(drm.freeMiB, 12288)
    assert.equal(readDrmSysfs(path.join(root, 'missing')), null)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('macOS 统一内存：vm_stat 可用内存解析与 12% 安全余量', () => {
  const vm = [
    'Mach Virtual Memory Statistics: (page size of 16384 bytes)',
    'Pages free:                               10000.',
    'Pages active:                             50000.',
    'Pages inactive:                           20000.',
    'Pages speculative:                         5000.',
    'Pages wired down:                         10000.',
  ].join('\n')
  assert.equal(parseVmStat(vm), Math.round((10000 + 20000 + 5000) * 16384 / (1024 * 1024)))
  assert.equal(parseVmStat('garbage'), null)

  const gpu = adaptMacUnified({ totalBytes: 24 * 1024 ** 3, freeBytes: 12 * 1024 ** 3, name: 'Apple M4 Pro' })
  assert.equal(gpu.vendor, 'apple')
  assert.equal(gpu.backend, 'metal')
  assert.equal(gpu.unifiedMemory, true)
  assert.equal(gpu.totalMiB, 24576)
  assert.equal(gpu.freeMiB, 12288)
  assert.equal(gpu.name, 'Apple M4 Pro')
  // 统一内存安全余量：12% 总内存，最低 2048 MiB、最高 8192 MiB
  assert.equal(wddmSafetyMiB(gpu), Math.round(24576 * 0.12))
  assert.equal(wddmSafetyMiB({ totalMiB: 8192, unifiedMemory: true }), 2048)
  assert.equal(wddmSafetyMiB({ totalMiB: 131072, unifiedMemory: true }), 8192)
  assert.equal(wddmSafetyMiB({ totalMiB: 24576, unifiedMemory: false }), 800)
})

test('parsePsRssMiB：macOS 进程 RSS（KiB → MiB）解析', () => {
  assert.equal(parsePsRssMiB(' 2048000\n'), 2000)
  assert.equal(parsePsRssMiB(''), null)
  assert.equal(parsePsRssMiB('abc'), null)
})

test('signalProcessTree：POSIX 优先杀进程组，组不存在回落单 PID；Windows 走 taskkill /T /F', () => {
  const calls = []
  const ok = signalProcessTree(4321, 'SIGTERM', {
    platform: 'linux',
    sendSignal: (target, sig) => calls.push([target, sig]),
  })
  assert.equal(ok, true)
  assert.deepEqual(calls, [[-4321, 'SIGTERM']])

  const fallback = []
  signalProcessTree(4321, 'SIGKILL', {
    platform: 'darwin',
    sendSignal: (target, sig) => {
      fallback.push([target, sig])
      if (target < 0) throw new Error('ESRCH')
    },
  })
  assert.deepEqual(fallback, [[-4321, 'SIGKILL'], [4321, 'SIGKILL']])

  const spawned = []
  const win = signalProcessTree(9876, 'SIGTERM', {
    platform: 'win32',
    spawnSyncImpl: (exe, args, options) => spawned.push([exe, args, options]),
  })
  assert.equal(win, true)
  assert.equal(spawned[0][0], 'taskkill')
  assert.deepEqual(spawned[0][1], ['/PID', '9876', '/T', '/F'])
  assert.equal(signalProcessTree(null, 'SIGTERM', { platform: 'linux', sendSignal: () => {} }), false)
})