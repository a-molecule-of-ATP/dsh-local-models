import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import {
  downloadBytesOf,
  ENGINE_VERSION,
  getEngineBackend,
  getEnginePlan,
  listEngineBackends,
  requiredFreeBytes,
} from '../lib/engine-plans.js'
import { assetUrls, buildCurlArgs, downloadAsset } from '../lib/engine-download.js'
import {
  checkZipListing,
  extractZip,
  findLinkEntries,
  freeBytes,
  installEngine,
  isValidInstall,
  spaceCheck,
} from '../lib/engine-install.js'

async function tmpDir(t) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'dsh-lm-engine-'))
  t.after(() => fsp.rm(dir, { recursive: true, force: true }))
  return dir
}

function sha256Of(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex')
}

function argValue(args, flag) {
  const index = args.indexOf(flag)
  return index >= 0 ? args[index + 1] : null
}

function demoAsset(content, extra = {}) {
  return {
    name: 'demo-asset.zip',
    size: content.length,
    sha256: sha256Of(content),
    apiUrl: 'https://api.example.test/assets/1',
    url: 'https://example.test/download/demo-asset.zip',
    ...extra,
  }
}

test('engine-plans：资产表、sha256、必需文件与后端摘要', () => {
  const ids = listEngineBackends().map((item) => item.id)
  assert.deepEqual(ids, ['cuda13.5', 'vulkan', 'cpu'])
  assert.equal(listEngineBackends()[0].recommended, true)
  assert.equal(ENGINE_VERSION, 'b13526')

  const cuda = getEngineBackend('cuda13.5')
  assert.equal(cuda.dirName, 'b13526-cuda13.5-x64')
  assert.equal(cuda.assets.length, 2)
  assert.equal(downloadBytesOf(cuda), 240449213 + 426314199)
  assert.ok(cuda.requiredFiles.includes('cublas64_13.dll'))
  assert.ok(cuda.requiredFiles.includes('cudart64_13.dll'))
  assert.ok(!cuda.requiredFiles.includes('ggml-vulkan.dll'))

  for (const backend of Object.values(getEnginePlan().backends)) {
    for (const item of backend.assets) {
      assert.match(item.sha256, /^[0-9a-f]{64}$/)
      assert.ok(Number.isInteger(item.size) && item.size > 0, '资产大小应为正整数')
      assert.ok(item.name.includes('-bin-'), '官方资产名带 -bin-')
      assert.equal(item.url.startsWith('https://github.com/ggml-org/llama.cpp/releases/download/b13526/'), true)
      assert.equal(item.url.endsWith(item.name), true)
      assert.equal(item.apiUrl, `https://api.github.com/repos/ggml-org/llama.cpp/releases/assets/${item.id}`)
    }
    assert.ok(backend.requiredFiles.includes('llama-server.exe'))
    assert.ok(backend.requiredFiles.includes('ggml-cpu-x64.dll'))
    assert.ok(requiredFreeBytes(backend) > downloadBytesOf(backend))
  }
  assert.ok(getEngineBackend('vulkan').requiredFiles.includes('ggml-vulkan.dll'))
  assert.ok(!getEngineBackend('cpu').requiredFiles.includes('ggml-cuda.dll'))
  assert.ok(listEngineBackends()[0].assets.every((item) => typeof item.sha256 === 'string'))

  assert.throws(() => getEngineBackend('rocm'), (error) => error.code === 'ENGINE_BACKEND_UNKNOWN')
  assert.throws(() => getEnginePlan('b99999'), (error) => error.code === 'ENGINE_VERSION_UNKNOWN')
})

test('engine-download：curl 参数与候选地址顺序', () => {
  const asset = demoAsset(Buffer.from('abc'))
  const fresh = buildCurlArgs(asset, 'C:/tmp/a.zip.part', asset.apiUrl)
  assert.ok(fresh.includes('-L') && fresh.includes('--fail'))
  assert.equal(argValue(fresh, '-o'), 'C:/tmp/a.zip.part')
  assert.equal(argValue(fresh, '--url'), asset.apiUrl)
  assert.equal(argValue(fresh, '-A'), 'dsh-local-models-engine/0.1')
  assert.equal(argValue(fresh, '-H'), 'Accept: application/octet-stream')
  assert.equal(argValue(fresh, '--max-filesize'), String(asset.size))
  assert.equal(fresh.includes('-C'), false, '新下载不带续传参数')
  assert.equal(fresh.includes('--noproxy'), false)

  const resumed = buildCurlArgs(asset, 'C:/tmp/a.zip.part', asset.url, { resume: true, direct: true })
  assert.equal(resumed.slice(resumed.indexOf('-C'), resumed.indexOf('-C') + 2).join(' '), '-C -')
  assert.equal(argValue(resumed, '--noproxy'), '*')

  assert.deepEqual(assetUrls(asset), [
    { url: asset.apiUrl, via: 'api' },
    { url: asset.url, via: 'browser' },
  ])
  assert.deepEqual(assetUrls({ url: asset.url }), [{ url: asset.url, via: 'browser' }])
})

test('engine-download：成功下载、进度事件与缓存复用', async (t) => {
  const dir = await tmpDir(t)
  const content = Buffer.from('engine-asset-content-for-test-0123456789')
  const asset = demoAsset(content)
  const calls = []
  const runCurl = async (args) => {
    calls.push(args)
    const out = argValue(args, '-o')
    const resume = args.includes('-C')
    const start = resume && fs.existsSync(out) ? fs.statSync(out).size : 0
    if (resume) fs.appendFileSync(out, content.subarray(start))
    else {
      fs.writeFileSync(out, content.subarray(0, 9))
      await new Promise((resolve) => setTimeout(resolve, 50))
      fs.appendFileSync(out, content.subarray(9))
    }
    return { code: 0, stderr: '' }
  }
  const events = []
  const result = await downloadAsset(asset, {
    destDir: dir,
    runCurl,
    pollMs: 10,
    onProgress: (event) => events.push(event),
  })
  assert.equal(result.size, content.length)
  assert.equal(result.sha256, asset.sha256)
  assert.equal(result.cached, false)
  assert.equal(calls.length, 1)
  assert.equal(argValue(calls[0], '--url'), asset.apiUrl)
  assert.equal(fs.readFileSync(result.file).equals(content), true)
  assert.equal(fs.existsSync(`${result.file}.part`), false)
  assert.ok(events.some((event) => event.phase === 'downloading' && event.received > 0 && event.received <= content.length))
  assert.equal(events.at(-1).phase, 'verified')
  assert.equal(events.at(-1).received, content.length)

  const replay = await downloadAsset(asset, {
    destDir: dir,
    runCurl: async () => { throw new Error('不应联网') },
  })
  assert.equal(replay.cached, true)
  assert.equal(replay.file, result.file)
})

test('engine-download：失败回退候选地址并在 .part 上续传', async (t) => {
  const dir = await tmpDir(t)
  const content = Buffer.from('resume-me-resume-me-resume-me')
  const asset = demoAsset(content)
  const part = path.join(dir, `${asset.name}.part`)
  fs.writeFileSync(part, content.subarray(0, 7))
  const calls = []
  const runCurl = async (args) => {
    calls.push(args)
    if (argValue(args, '--url') === asset.apiUrl) return { code: 56, stderr: 'CONNECT tunnel failed, response 502' }
    const out = argValue(args, '-o')
    assert.equal(args.includes('-C'), true, '已有 .part 时应带 -C -')
    fs.appendFileSync(out, content.subarray(fs.statSync(out).size))
    return { code: 0, stderr: '' }
  }
  const result = await downloadAsset(asset, { destDir: dir, runCurl })
  assert.equal(result.size, content.length)
  assert.equal(calls.length, 2)
  assert.equal(argValue(calls[0], '--url'), asset.apiUrl)
  assert.equal(argValue(calls[1], '--url'), asset.url)
  assert.equal(fs.readFileSync(result.file).equals(content), true)
})

test('engine-download：带代理环境全部失败后，直连（--noproxy）重试', async (t) => {
  const dir = await tmpDir(t)
  const content = Buffer.from('direct-mode-fallback-content')
  const asset = demoAsset(content)
  const saved = {}
  const keys = ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy']
  for (const key of keys) {
    saved[key] = process.env[key]
    delete process.env[key]
  }
  process.env.HTTPS_PROXY = 'http://127.0.0.1:10092'
  t.after(() => {
    for (const key of keys) {
      if (saved[key] === undefined) delete process.env[key]
      else process.env[key] = saved[key]
    }
  })
  const calls = []
  const runCurl = async (args) => {
    calls.push(args)
    if (!args.includes('--noproxy')) return { code: 56, stderr: 'proxy blocked' }
    fs.writeFileSync(argValue(args, '-o'), content)
    return { code: 0, stderr: '' }
  }
  const result = await downloadAsset(asset, { destDir: dir, runCurl })
  assert.equal(result.size, content.length)
  assert.equal(calls.length, 3, '两次代理地址失败 + 一次直连成功')
  assert.equal(calls[2].includes('--noproxy'), true)
  assert.equal(argValue(calls[2], '--noproxy'), '*')
  assert.equal(calls[2].includes('-C'), false, '前两次失败未创建 .part，不续传')
})

test('engine-download：哈希不匹配/大小不符会删坏文件并重试一次', async (t) => {
  const dir = await tmpDir(t)
  const content = Buffer.from('corrupted-body')

  const wrongHash = demoAsset(content, { sha256: '0'.repeat(64) })
  const hashCalls = []
  await assert.rejects(
    downloadAsset(wrongHash, {
      destDir: dir,
      runCurl: async (args) => {
        hashCalls.push(args)
        fs.writeFileSync(argValue(args, '-o'), content)
        return { code: 0, stderr: '' }
      },
    }),
    (error) => error.code === 'ENGINE_ARCHIVE_HASH_MISMATCH' && error.info.expected === wrongHash.sha256,
  )
  assert.equal(hashCalls.length, 2, '默认重试 1 次 = 下载两轮')
  assert.equal(fs.existsSync(path.join(dir, wrongHash.name)), false)
  assert.equal(fs.existsSync(path.join(dir, `${wrongHash.name}.part`)), false)

  const wrongSize = demoAsset(content, { size: content.length + 5 })
  const sizeCalls = []
  await assert.rejects(
    downloadAsset(wrongSize, {
      destDir: dir,
      runCurl: async (args) => {
        sizeCalls.push(args)
        fs.writeFileSync(argValue(args, '-o'), content)
        return { code: 0, stderr: '' }
      },
    }),
    (error) => error.code === 'ENGINE_ARCHIVE_SIZE_MISMATCH',
  )
  assert.equal(sizeCalls.length, 2)
  assert.equal(fs.existsSync(path.join(dir, wrongSize.name)), false)
})

test('engine-download：取消保留 .part 并报 ENGINE_DOWNLOAD_CANCELED', async (t) => {
  const dir = await tmpDir(t)
  const content = Buffer.from('cancel-partial-data')
  const asset = demoAsset(content)
  const part = path.join(dir, `${asset.name}.part`)
  const controller = new AbortController()
  let signalStarted
  const started = new Promise((resolve) => { signalStarted = resolve })
  const runCurl = (args, { signal }) => new Promise((resolve) => {
    fs.writeFileSync(argValue(args, '-o'), content.subarray(0, 4))
    signalStarted()
    if (signal.aborted) return resolve({ code: null, stderr: 'aborted' })
    signal.addEventListener('abort', () => resolve({ code: null, stderr: 'aborted' }), { once: true })
  })
  const pending = downloadAsset(asset, { destDir: dir, runCurl, signal: controller.signal })
  await started
  controller.abort()
  await assert.rejects(pending, (error) => error.code === 'ENGINE_DOWNLOAD_CANCELED')
  assert.equal(fs.existsSync(part), true)
  assert.equal(fs.statSync(part).size, 4)
})

test('engine-download：非法资产描述被拒绝', async () => {
  await assert.rejects(downloadAsset({ name: '../x.zip', size: 1, sha256: 'a'.repeat(64), url: 'https://example.test/x' }, { destDir: os.tmpdir() }),
    (error) => error.code === 'ENGINE_ASSET_INVALID')
  await assert.rejects(downloadAsset({ name: 'x.zip', size: 1, sha256: 'xyz', url: 'https://example.test/x' }, { destDir: os.tmpdir() }),
    (error) => error.code === 'ENGINE_ASSET_INVALID')
  await assert.rejects(downloadAsset({ name: 'x.zip', size: 0, sha256: 'a'.repeat(64), url: 'https://example.test/x' }, { destDir: os.tmpdir() }),
    (error) => error.code === 'ENGINE_ASSET_INVALID')
})

test('engine-install：zip 列表安全校验与链接条目检测', () => {
  const ok = checkZipListing('llama-server.exe\r\nsub/\r\nsub/readme.txt\r\n')
  assert.equal(ok.ok, true)
  assert.equal(ok.count, 3)
  assert.equal(ok.entries[0], 'llama-server.exe')

  for (const bad of ['../escape.txt', '/abs.txt', '\\abs.txt', 'C:/win.txt', 'a\\b.txt', 'a/../../b.txt', '../x']) {
    const checked = checkZipListing(bad)
    assert.equal(checked.ok, false, `应拒绝：${bad}`)
    assert.ok(checked.unsafe.length > 0)
  }
  const lines = findLinkEntries('lrwxrwxrwx 0 0 0 0 Jan 1 1980 link -> /etc/passwd\r\n-rw-r--r-- 0 0 0 2 Jan 1 1980 a.txt\r\n')
  assert.equal(lines.length, 1)
  assert.match(lines[0], /^lrwxrwxrwx/)
  assert.equal(findLinkEntries('-rw-r--r-- x\r\ndrwxr-xr-x y\r\n').length, 0)
})

test('engine-install：extractZip 顺序执行并拦截不安全包', async (t) => {
  const dir = await tmpDir(t)
  const zipFile = path.join(dir, 'x.zip')
  fs.writeFileSync(zipFile, 'zip')
  const calls = []
  const runTarFn = async (args) => {
    calls.push(args)
    if (args[0] === '-tf') return { stdout: 'llama-server.exe\r\nsub/a.dll\r\n', stderr: '' }
    if (args[0] === '-tvf') return { stdout: '-rw-r--r-- 0 0 0 1 Jan 1 1980 llama-server.exe\r\n', stderr: '' }
    return { stdout: '', stderr: '' }
  }
  const result = await extractZip(zipFile, dir, { runTarFn })
  assert.equal(result.entries, 2)
  assert.deepEqual(calls.map((args) => args[0]), ['-tf', '-tvf', '-xf'])
  assert.equal(calls[2][1], zipFile)
  assert.equal(calls[2][3], dir)

  const unsafeCalls = []
  await assert.rejects(
    extractZip(zipFile, dir, {
      runTarFn: async (args) => {
        unsafeCalls.push(args)
        return { stdout: 'ok.txt\r\n../evil.txt\r\n', stderr: '' }
      },
    }),
    (error) => error.code === 'ENGINE_ARCHIVE_UNSAFE',
  )
  assert.deepEqual(unsafeCalls.map((args) => args[0]), ['-tf'], '发现不安全路径后不再调用后续 tar')

  const linkCalls = []
  await assert.rejects(
    extractZip(zipFile, dir, {
      runTarFn: async (args) => {
        linkCalls.push(args)
        if (args[0] === '-tf') return { stdout: 'a.txt\r\n', stderr: '' }
        return { stdout: 'lrwxrwxrwx 0 0 0 0 Jan 1 1980 a.txt -> /etc/passwd\r\n', stderr: '' }
      },
    }),
    (error) => error.code === 'ENGINE_ARCHIVE_UNSAFE',
  )
  assert.deepEqual(linkCalls.map((args) => args[0]), ['-tf', '-tvf'])
})

test('engine-install：空间判定与可用空间读取', async (t) => {
  const backend = getEngineBackend('cpu')
  const required = requiredFreeBytes(backend)
  assert.equal(spaceCheck(backend, null).ok, true)
  assert.equal(spaceCheck(backend, required - 1).ok, false)
  assert.equal(spaceCheck(backend, required).ok, true)
  const dir = await tmpDir(t)
  const free = freeBytes(dir)
  assert.ok(free === null || (typeof free === 'number' && free >= 0), '可用空间读取应返回数字或 null')
})

test('engine-install：托管安装、标记、进度、复用与替换无效目录', async (t) => {
  const root = path.join(await tmpDir(t), 'runtime')
  const backend = getEngineBackend('cpu')
  const downloads = []
  const events = []
  let extractCount = 0
  const deps = {
    freeBytes: () => 10 * 1024 * 1024 * 1024,
    now: () => new Date('2026-12-24T00:00:00.000Z'),
    downloadAsset: async (asset, { destDir, onProgress }) => {
      downloads.push(asset.name)
      await fsp.mkdir(destDir, { recursive: true })
      await fsp.writeFile(path.join(destDir, asset.name), 'fake-zip')
      onProgress?.({ phase: 'downloading', received: asset.size, total: asset.size, resumed: false, via: 'api' })
      return { file: path.join(destDir, asset.name), size: asset.size, sha256: asset.sha256 }
    },
    extractZip: async (zipFile, tempDir) => {
      extractCount += 1
      assert.equal(path.basename(zipFile), backend.assets[0].name)
      for (const rel of backend.requiredFiles) {
        await fsp.mkdir(path.dirname(path.join(tempDir, rel)), { recursive: true })
        await fsp.writeFile(path.join(tempDir, rel), 'x')
      }
      return { entries: 3 }
    },
  }

  // 预先放一个无效旧目录，应被替换（非原地覆盖）
  const dir = path.join(root, backend.dirName)
  await fsp.mkdir(dir, { recursive: true })
  await fsp.writeFile(path.join(dir, 'stale.txt'), 'old')

  const result = await installEngine({ backend: 'cpu', root, deps, onProgress: (event) => events.push(event) })
  assert.equal(result.alreadyValid, false)
  assert.equal(result.dir, dir)
  assert.equal(result.exePath, path.join(dir, 'llama-server.exe'))
  assert.equal(fs.existsSync(result.exePath), true)
  assert.equal(fs.existsSync(path.join(dir, 'stale.txt')), false, '无效旧目录应被替换')
  assert.deepEqual(downloads, [backend.assets[0].name])
  assert.equal(extractCount, 1)
  assert.equal(events[0].phase, 'checking')
  assert.ok(events.some((event) => event.phase === 'downloading' && event.completedBytes === backend.assets[0].size))
  assert.ok(events.some((event) => event.phase === 'extracting'))
  assert.equal(events.at(-1).phase, 'done')
  assert.equal(events.at(-1).percent, 100)
  const dirEntries = fs.readdirSync(root).sort()
  assert.deepEqual(dirEntries, ['.downloads', backend.dirName], '临时目录应清理，下载缓存保留')
  const marker = JSON.parse(fs.readFileSync(path.join(dir, '.install.json'), 'utf8'))
  assert.equal(marker.schemaVersion, 1)
  assert.equal(marker.version, 'b13526')
  assert.equal(marker.backend, 'cpu')
  assert.equal(marker.installedAt, '2026-12-24T00:00:00.000Z')
  assert.deepEqual(marker.assets, [{ name: backend.assets[0].name, sha256: backend.assets[0].sha256, size: backend.assets[0].size }])
  assert.equal(isValidInstall(dir, backend, 'b13526'), true)

  // 有效安装：直接复用，不下载不解压
  const replay = await installEngine({
    backend: 'cpu',
    root,
    deps: {
      ...deps,
      downloadAsset: async () => { throw new Error('不应重新下载') },
      extractZip: async () => { throw new Error('不应重新解压') },
    },
  })
  assert.equal(replay.alreadyValid, true)
  assert.equal(replay.info.installedAt, '2026-12-24T00:00:00.000Z')

  // 篡改标记或删除必需文件 → 失效
  const tampered = JSON.parse(fs.readFileSync(path.join(dir, '.install.json'), 'utf8'))
  tampered.assets[0].sha256 = '0'.repeat(64)
  fs.writeFileSync(path.join(dir, '.install.json'), JSON.stringify(tampered))
  assert.equal(isValidInstall(dir, backend, 'b13526'), false)
  fs.writeFileSync(path.join(dir, '.install.json'), JSON.stringify(marker))
  assert.equal(isValidInstall(dir, backend, 'b13526'), true)
  fs.rmSync(result.exePath)
  assert.equal(isValidInstall(dir, backend, 'b13526'), false)
})

test('engine-install：空间不足、缺文件、解压失败都会清理临时目录', async (t) => {
  const root = path.join(await tmpDir(t), 'runtime')
  const backend = getEngineBackend('cpu')
  const baseDeps = {
    now: () => new Date('2026-12-24T00:00:00.000Z'),
    downloadAsset: async (asset, { destDir }) => {
      await fsp.mkdir(destDir, { recursive: true })
      await fsp.writeFile(path.join(destDir, asset.name), 'fake-zip')
      return { file: path.join(destDir, asset.name), size: asset.size, sha256: asset.sha256 }
    },
  }
  let downloaded = 0
  await assert.rejects(
    installEngine({
      backend: 'cpu',
      root,
      deps: {
        ...baseDeps,
        freeBytes: () => 1024,
        downloadAsset: async () => { downloaded += 1 },
      },
    }),
    (error) => error.code === 'ENGINE_DISK_FULL' && /磁盘空间不足/.test(error.message),
  )
  assert.equal(downloaded, 0, '空间不足不应开始下载')
  assert.equal(fs.existsSync(path.join(root, backend.dirName)), false)

  await assert.rejects(
    installEngine({
      backend: 'cpu',
      root,
      deps: {
        ...baseDeps,
        freeBytes: () => 10 * 1024 * 1024 * 1024,
        extractZip: async (zipFile, tempDir) => {
          await fsp.writeFile(path.join(tempDir, 'llama-server.exe'), 'x')
          return { entries: 1 }
        },
      },
    }),
    (error) => error.code === 'ENGINE_INSTALL_INCOMPLETE' && error.info.missing.includes('ggml.dll'),
  )
  assert.equal(fs.existsSync(path.join(root, backend.dirName)), false)
  assert.deepEqual(fs.readdirSync(root).filter((name) => name.startsWith('.tmp-')), [])

  await assert.rejects(
    installEngine({
      backend: 'cpu',
      root,
      deps: {
        ...baseDeps,
        freeBytes: () => 10 * 1024 * 1024 * 1024,
        extractZip: async () => { throw new Error('boom') },
      },
    }),
    /boom/,
  )
  assert.deepEqual(fs.readdirSync(root).filter((name) => name.startsWith('.tmp-')), [])

  // 已取消：下载开始前即中止
  const controller = new AbortController()
  controller.abort()
  await assert.rejects(
    installEngine({ backend: 'cpu', root, signal: controller.signal, deps: { ...baseDeps, freeBytes: () => 10 * 1024 * 1024 * 1024 } }),
    (error) => error.code === 'ENGINE_INSTALL_CANCELED',
  )
})
