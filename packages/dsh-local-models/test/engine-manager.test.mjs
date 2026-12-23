import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createEngineManager } from '../lib/engine-manager.js'
import { EngineError } from '../lib/engine-errors.js'
import { getEngineBackend, getEnginePlan } from '../lib/engine-plans.js'

async function tmpDir(t) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'dsh-lm-em-'))
  t.after(() => fsp.rm(dir, { recursive: true, force: true }))
  return dir
}

function deferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

async function waitTick() {
  await new Promise((resolve) => setImmediate(resolve))
  await new Promise((resolve) => setImmediate(resolve))
}

function makeMarker(backend, version = 'b13526') {
  return {
    schemaVersion: 1,
    version,
    backend: backend.id,
    dirName: backend.dirName,
    assets: backend.assets.map((a) => ({ name: a.name, sha256: a.sha256, size: a.size })),
    requiredFiles: [...backend.requiredFiles],
    installedAt: '2026-12-24T00:00:00.000Z',
    totalBytes: backend.assets.reduce((sum, a) => sum + a.size, 0),
  }
}

async function makeManagedDir(root, backend) {
  const dir = path.join(root, backend.dirName)
  await fsp.mkdir(dir, { recursive: true })
  for (const rel of backend.requiredFiles) {
    await fsp.mkdir(path.dirname(path.join(dir, rel)), { recursive: true })
    await fsp.writeFile(path.join(dir, rel), 'x')
  }
  await fsp.writeFile(path.join(dir, '.install.json'), JSON.stringify(makeMarker(backend), null, 2))
  return dir
}

test('engine-manager：start 需确认、单任务互斥、进度映射与完成后写 enginePath', async (t) => {
  const root = await tmpDir(t)
  const calls = []
  const d = deferred()
  let captured = null
  let savedPath = null
  const mgr = createEngineManager({
    root,
    getConfig: () => ({ enginePath: '' }),
    saveEnginePath: (p) => { savedPath = p },
    log: (line) => calls.push(['log', line]),
    install: (options) => { captured = options; calls.push(['install', options.backend, options.version]); return d.promise },
    now: () => new Date('2026-12-24T01:02:03.000Z'),
  })

  assert.throws(() => mgr.start({ backend: 'cpu' }), /需要用户确认/)
  assert.throws(() => mgr.start({ backend: 'cpu', confirm: 'yes' }), /需要用户确认/)
  assert.throws(() => mgr.start({ backend: 'nope', confirm: true }), (error) => error.code === 'ENGINE_BACKEND_UNKNOWN')
  assert.equal(mgr.snapshot(), null)
  assert.equal(mgr.isActive(), false)

  const initial = mgr.start({ backend: 'cpu', confirm: true })
  assert.equal(initial.state, 'checking')
  assert.equal(initial.backend, 'cpu')
  assert.equal(initial.version, 'b13526')
  assert.equal(initial.totalBytes, getEngineBackend('cpu').assets[0].size)
  assert.equal(initial.startedAt, '2026-12-24T01:02:03.000Z')
  assert.equal(mgr.isActive(), true)
  assert.deepEqual(calls[0], ['install', 'cpu', 'b13526'])
  assert.equal(typeof captured.onProgress, 'function')

  assert.throws(() => mgr.start({ backend: 'cpu', confirm: true }), /进行中/)

  captured.onProgress({
    phase: 'downloading',
    asset: 'llama-b13526-bin-win-cpu-x64.zip',
    received: 123,
    total: 456,
    completedBytes: 123,
    totalBytes: 456,
    percent: 27,
    resumed: true,
    direct: false,
    via: 'api',
  })
  let snap = mgr.snapshot()
  assert.equal(snap.state, 'downloading')
  assert.equal(snap.percent, 27)
  assert.equal(snap.received, 123)
  assert.equal(snap.asset, 'llama-b13526-bin-win-cpu-x64.zip')
  assert.equal(snap.resumed, true)
  assert.equal(snap.via, 'api')

  captured.onProgress({ phase: 'extracting', completedBytes: 456, totalBytes: 456 })
  snap = mgr.snapshot()
  assert.equal(snap.state, 'extracting')
  assert.equal(snap.percent, 100)

  const exePath = path.join(root, 'b13526-cpu-x64', 'llama-server.exe')
  d.resolve({ dir: path.join(root, 'b13526-cpu-x64'), exePath, alreadyValid: false })
  await waitTick()
  snap = mgr.snapshot()
  assert.equal(snap.state, 'done')
  assert.equal(snap.exePath, exePath)
  assert.equal(snap.enginePath, exePath)
  assert.equal(snap.alreadyValid, false)
  assert.equal(snap.finishedAt, '2026-12-24T01:02:03.000Z')
  assert.equal(savedPath, exePath)
  assert.equal(mgr.isActive(), false)
})

test('engine-manager：已有有效 enginePath 时安装成功不覆盖', async (t) => {
  const root = await tmpDir(t)
  const existing = path.join(root, 'manual-llama', 'llama-server.exe')
  await fsp.mkdir(path.dirname(existing), { recursive: true })
  await fsp.writeFile(existing, 'exe')
  let saved = 0
  const mgr = createEngineManager({
    root,
    getConfig: () => ({ enginePath: existing }),
    saveEnginePath: () => { saved += 1 },
    install: async () => ({ dir: path.join(root, 'b13526-cpu-x64'), exePath: path.join(root, 'b13526-cpu-x64', 'llama-server.exe'), alreadyValid: true }),
  })
  mgr.start({ backend: 'cpu', confirm: true })
  await waitTick()
  await waitTick()
  const snap = mgr.snapshot()
  assert.equal(snap.state, 'done')
  assert.equal(snap.enginePath, null)
  assert.equal(snap.alreadyValid, true)
  assert.equal(saved, 0, '不应覆盖用户已有有效引擎路径')
})

test('engine-manager：失败记录 code/message；取消由 AbortSignal 触发并置 canceled', async (t) => {
  const root = await tmpDir(t)
  const mgr = createEngineManager({
    root,
    getConfig: () => ({ enginePath: '' }),
    install: async () => { throw new EngineError('ENGINE_ARCHIVE_HASH_MISMATCH', '校验失败：demo 的 sha256 不匹配') },
  })
  mgr.start({ backend: 'cpu', confirm: true })
  await waitTick()
  await waitTick()
  const failed = mgr.snapshot()
  assert.equal(failed.state, 'error')
  assert.equal(failed.error.code, 'ENGINE_ARCHIVE_HASH_MISMATCH')
  assert.match(failed.error.message, /sha256 不匹配/)
  assert.equal(typeof failed.finishedAt, 'string')

  const mgr2 = createEngineManager({
    root,
    getConfig: () => ({ enginePath: '' }),
    install: (options) => new Promise((resolve, reject) => {
      if (options.signal.aborted) {
        reject(new EngineError('ENGINE_DOWNLOAD_CANCELED', '下载已取消'))
        return
      }
      options.signal.addEventListener('abort', () => {
        reject(new EngineError('ENGINE_DOWNLOAD_CANCELED', '下载已取消（已保留 .part，可继续续传）'))
      }, { once: true })
    }),
  })
  mgr2.start({ backend: 'cpu', confirm: true })
  assert.equal(mgr2.isActive(), true)
  assert.equal(mgr2.cancel(), true)
  await waitTick()
  await waitTick()
  const canceled = mgr2.snapshot()
  assert.equal(canceled.state, 'canceled')
  assert.equal(canceled.error.code, 'ENGINE_DOWNLOAD_CANCELED')
  assert.equal(mgr2.cancel(), false, '非活动任务取消为 false')
})

test('engine-manager：managed 列出托管目录（有效/损坏）', async (t) => {
  const root = await tmpDir(t)
  const plan = getEnginePlan()
  const cpu = getEngineBackend('cpu')
  const vulkan = getEngineBackend('vulkan')
  const cpuDir = await makeManagedDir(root, cpu)
  const brokenDir = path.join(root, vulkan.dirName)
  await fsp.mkdir(brokenDir, { recursive: true })
  await fsp.writeFile(path.join(brokenDir, 'junk.txt'), 'x')

  const mgr = createEngineManager({ root, install: async () => ({}) })
  const list = mgr.managed()
  assert.equal(list.length, 2)
  const cpuItem = list.find((item) => item.backend === 'cpu')
  assert.equal(cpuItem.valid, true)
  assert.equal(cpuItem.dir, cpuDir)
  assert.equal(cpuItem.exePath, path.join(cpuDir, 'llama-server.exe'))
  assert.equal(cpuItem.installedAt, '2026-12-24T00:00:00.000Z')
  const vkItem = list.find((item) => item.backend === 'vulkan')
  assert.equal(vkItem.valid, false)
  assert.equal(vkItem.installedAt, null)
  assert.equal(list.some((item) => item.backend === 'cuda13.5'), false)
  assert.equal(list.every((item) => item.version === plan.version), true)
})

test('engine-manager：dispose 会中止进行中的安装', async (t) => {
  const root = await tmpDir(t)
  let aborted = false
  const mgr = createEngineManager({
    root,
    getConfig: () => ({ enginePath: '' }),
    install: (options) => new Promise((resolve, reject) => {
      options.signal.addEventListener('abort', () => {
        aborted = true
        reject(new EngineError('ENGINE_INSTALL_CANCELED', '安装已取消'))
      }, { once: true })
    }),
  })
  mgr.start({ backend: 'cpu', confirm: true })
  mgr.dispose()
  await waitTick()
  assert.equal(aborted, true)
  assert.equal(mgr.snapshot().state, 'canceled')
})
