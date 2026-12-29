import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  detectQuant,
  parseHfSearch,
  parseHfTree,
  parseModelScopeSearch,
  parseModelScopeTree,
  searchModels,
} from '../lib/model-search.js'
import {
  createModelDownloader,
  destinationFileName,
  resolveDownloadUrl,
  suggestedModelId,
} from '../lib/model-download.js'

function waitFor(predicate, timeoutMs = 3000) {
  return new Promise((resolve, reject) => {
    const started = Date.now()
    const timer = setInterval(() => {
      try {
        const value = predicate()
        if (value) {
          clearInterval(timer)
          resolve(value)
          return
        }
      } catch (error) {
        clearInterval(timer)
        reject(error)
        return
      }
      if (Date.now() - started > timeoutMs) {
        clearInterval(timer)
        reject(new Error('waitFor timeout'))
      }
    }, 10)
  })
}

function fakeResponse({ status = 200, chunks = [], headers = {}, json = null }) {
  const body = (async function* () {
    for (const chunk of chunks) yield Buffer.from(chunk)
  })()
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name) => headers[name.toLowerCase()] ?? headers[name] ?? null },
    body,
    json: async () => json,
  }
}

test('模型搜索解析：HF/ModelScope 候选、量化档位、分片与 mmproj', () => {
  assert.equal(detectQuant('Qwen3-4B-Q4_K_M.gguf'), 'Q4_K_M')
  assert.equal(detectQuant('model-Q8_0.gguf'), 'Q8_0')
  assert.equal(detectQuant('model-f16.gguf'), 'F16')
  assert.equal(detectQuant('model.gguf'), '未知')

  const hf = parseHfSearch([{ id: 'Qwen/Qwen3-4B-GGUF', downloads: 1200, likes: 30 }])
  assert.equal(hf[0].source, 'huggingface')
  assert.equal(hf[0].repo, 'Qwen/Qwen3-4B-GGUF')

  const hfFiles = parseHfTree([
    { path: 'Qwen3-4B-Q4_K_M.gguf', size: 4 * 1024 * 1024 },
    { path: 'mmproj-F16.gguf', size: 512 * 1024 },
    { path: 'README.md', size: 100 },
  ], 'Qwen/Qwen3-4B-GGUF')
  assert.equal(hfFiles.length, 2)
  assert.equal(hfFiles[0].kind, 'model')
  assert.equal(hfFiles[0].quant, 'Q4_K_M')
  assert.equal(hfFiles[0].url, 'https://huggingface.co/Qwen/Qwen3-4B-GGUF/resolve/main/Qwen3-4B-Q4_K_M.gguf')
  assert.equal(hfFiles[1].kind, 'mmproj')

  const ms = parseModelScopeSearch({ data: { models: [{ id: 'Qwen/Qwen3-4B-GGUF', downloads: 88, likes: 5 }] } })
  assert.equal(ms[0].source, 'modelscope')
  assert.equal(ms[0].repo, 'Qwen/Qwen3-4B-GGUF')
  assert.equal(ms[0].downloads, 88)
  const msFiles = parseModelScopeTree({ Data: { Files: [
    { Path: 'model-Q4_K_M.gguf', Size: 1024 },
    { Path: 'mmproj.gguf', Size: 10 },
  ] } }, 'Qwen/Qwen3-4B-GGUF')
  assert.equal(msFiles[0].url, 'https://modelscope.cn/api/v1/models/Qwen/Qwen3-4B-GGUF/repo?Revision=master&FilePath=model-Q4_K_M.gguf')
})

test('searchModels：聚合来源并生成量化选项；单来源失败只记 warning', async () => {
  const calls = []
  const fetchImpl = async (url) => {
    calls.push(url)
    if (url.includes('/api/models?')) {
      return fakeResponse({ json: [{ id: 'Qwen/Qwen3-4B-GGUF', downloads: 10, likes: 2 }] })
    }
    if (url.includes('/tree/main')) {
      return fakeResponse({ json: [
        { path: 'Qwen3-4B-Q4_K_M.gguf', size: 4 * 1024 * 1024 },
        { path: 'Qwen3-4B-Q8_0.gguf', size: 8 * 1024 * 1024 },
        { path: 'mmproj-F16.gguf', size: 512 * 1024 },
      ] })
    }
    return fakeResponse({ status: 500, json: null })
  }
  const result = await searchModels({ query: 'Qwen3 4B', source: 'all', limit: 3 }, { fetchImpl })
  assert.equal(result.count, 1)
  assert.equal(result.candidates[0].repo, 'Qwen/Qwen3-4B-GGUF')
  assert.deepEqual(result.candidates[0].quants, ['Q4_K_M', 'Q8_0'])
  assert.deepEqual(result.candidates[0].options[0].files, ['Qwen3-4B-Q4_K_M.gguf'])
  assert.deepEqual(result.candidates[0].mmprojFiles, ['mmproj-F16.gguf'])
  assert.ok(result.warnings.some((item) => item.includes('modelscope 搜索失败')))
  await assert.rejects(() => searchModels({ query: '' }, { fetchImpl }), /缺少搜索关键词/)
})

test('下载工具函数：目标文件名、URL 与默认 id', () => {
  assert.equal(destinationFileName('sub/Qwen3-Q4_K_M.gguf'), 'model.gguf')
  assert.equal(destinationFileName('mmproj-F16.gguf'), 'mmproj.gguf')
  assert.equal(destinationFileName('x-00001-of-00002.gguf'), 'x-00001-of-00002.gguf')
  assert.equal(destinationFileName('a.gguf', { totalMainFiles: 2 }), 'a.gguf')
  assert.equal(suggestedModelId('Qwen/Qwen3-4B-GGUF'), 'qwen3-4b-gguf')
  assert.equal(resolveDownloadUrl({ source: 'huggingface', repo: 'A/B', path: 'dir/m.gguf' }), 'https://huggingface.co/A/B/resolve/main/dir/m.gguf')
})

test('createModelDownloader：后台下载主模型与 mmproj，落盘约定文件名', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-dl-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const requests = []
  const fetchImpl = async (url, init) => {
    requests.push({ url, headers: init.headers })
    if (url.includes('mmproj')) return fakeResponse({ status: 200, headers: { 'content-length': '3' }, chunks: ['MMP'] })
    return fakeResponse({ status: 200, headers: { 'content-length': '6' }, chunks: ['abc', 'def'] })
  }
  const downloader = createModelDownloader({ fetchImpl, modelsRoot: () => dir })
  const started = downloader.start({
    source: 'huggingface',
    repo: 'Qwen/Qwen3-4B-GGUF',
    files: ['Qwen3-4B-Q4_K_M.gguf'],
    mmproj: 'mmproj-F16.gguf',
    modelId: 'qwen3-test',
  })
  assert.equal(started.dest, path.join(dir, 'qwen3-test'))
  const done = await waitFor(() => {
    const snap = downloader.status({ jobId: started.id }).job
    return snap.state === 'done' ? snap : null
  })
  assert.equal(done.percent, 100)
  assert.equal(fs.readFileSync(path.join(dir, 'qwen3-test', 'model.gguf'), 'utf8'), 'abcdef')
  assert.equal(fs.readFileSync(path.join(dir, 'qwen3-test', 'mmproj.gguf'), 'utf8'), 'MMP')
  assert.equal(fs.existsSync(path.join(dir, 'qwen3-test', 'model.gguf.part')), false)
  assert.equal(requests.length, 2)
})

test('createModelDownloader：已有 .part 时带 Range 续传并校验大小', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-dl-resume-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  fs.mkdirSync(path.join(dir, 'm'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'm', 'model.gguf.part'), 'abc')
  let seenRange = null
  const fetchImpl = async (_url, init) => {
    seenRange = init.headers.Range
    return fakeResponse({ status: 206, headers: { 'content-length': '3' }, chunks: ['def'] })
  }
  const downloader = createModelDownloader({ fetchImpl, modelsRoot: () => dir })
  const started = downloader.start({
    source: 'modelscope',
    repo: 'Qwen/Qwen3-4B-GGUF',
    files: [{ path: 'Qwen3-Q4_K_M.gguf', sizeBytes: 6 }],
    modelId: 'm',
  })
  const done = await waitFor(() => {
    const snap = downloader.status({ jobId: started.id }).job
    return snap.state === 'done' ? snap : null
  })
  assert.equal(seenRange, 'bytes=3-')
  assert.equal(done.received, 6)
  assert.equal(fs.readFileSync(path.join(dir, 'm', 'model.gguf'), 'utf8'), 'abcdef')
})