import test from 'node:test'
import assert from 'node:assert/strict'
import {
  detectQuant,
  parseHfSearch,
  parseHfTree,
  parseModelScopeSearch,
  parseModelScopeTree,
  searchModels,
} from '../lib/model-search.js'

function fakeResponse({ status = 200, json = null }) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => null },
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