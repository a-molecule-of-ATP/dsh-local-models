import test from 'node:test'
import assert from 'node:assert/strict'
import * as plugin from '../lib/index.js'

function makeTuner() {
  const calls = []
  const base = {
    list: async () => ({}),
    diagnose: async () => ({}),
    logs: async () => ({}),
    history: async () => ({}),
    preview: async () => ({}),
    apply: async () => ({}),
    search: async (payload) => {
      calls.push(['search', payload])
      return {
        query: payload.query,
        sources: ['modelscope'],
        count: 1,
        warnings: [],
        candidates: [{
          source: 'modelscope',
          repo: 'Qwen/Qwen3-4B-GGUF',
          downloads: 5,
          likes: 2,
          options: [{ quant: 'Q4_K_M', files: ['Qwen3-4B-Q4_K_M.gguf'], sharded: false, sizeMiB: 4096 }],
          mmprojFiles: ['mmproj-F16.gguf'],
        }],
      }
    },
    download: async (payload) => {
      calls.push(['download', payload])
      return { job: { id: 'dl-1', state: 'downloading', source: payload.source, repo: payload.repo, dest: 'D:/models/qwen', files: [] } }
    },
    downloadStatus: async (payload) => {
      calls.push(['status', payload])
      return { job: { id: payload.jobId || 'dl-1', state: 'downloading', files: [] }, jobs: [] }
    },
    downloadCancel: async (payload) => {
      calls.push(['cancel', payload])
      return { job: { id: payload.jobId || 'dl-1', state: 'canceled', files: [] } }
    },
    defaultModelsDir: 'D:/models',
  }
  return { tuner: base, calls }
}

function mount(tuner) {
  const tools = []
  plugin.apply({
    localModelsTuner: tuner,
    tools: { register(tool) { tools.push(tool) } },
  }, {})
  return tools
}

test('在线模型工具：search 结果附带下载器检查、ask 要求与默认目录', async () => {
  const { tuner, calls } = makeTuner()
  const tools = mount(tuner)
  assert.deepEqual(tools.map((tool) => tool.name), [
    ...plugin.TOOL_NAMES,
    ...plugin.DISCOVERY_TOOL_NAMES,
  ])
  const searchTool = tools.find((tool) => tool.name === 'local_model_search')
  assert.ok(searchTool.description.includes('ask'))
  const result = await searchTool.execute({ query: 'Qwen3 4B', source: 'modelscope' })
  assert.equal(result.ok, true)
  assert.equal(result.data.requiresUserChoice, true)
  assert.match(result.data.instruction, /下载器类能力/)
  assert.match(result.data.instruction, /ask 工具/)
  assert.equal(result.data.destination.directory, 'D:/models/qwen3-4b-gguf/')
  assert.equal(result.data.destination.defaultModelId, 'qwen3-4b-gguf')
  assert.equal(result.data.ask.options[0].repo, 'Qwen/Qwen3-4B-GGUF')
  assert.equal(result.data.ask.options[0].mmproj, 'mmproj-F16.gguf')
  assert.equal(result.data.preDownloadCheck.ifMissing.includes('ask'), true)
  assert.deepEqual(calls[0], ['search', { query: 'Qwen3 4B', source: 'modelscope', limit: undefined }])
  const rendered = searchTool.output.render({}, result)[0].text
  assert.match(rendered, /必须.*检查.*下载器类能力/)
  assert.match(rendered, /默认下载目录：D:\/models\/qwen3-4b-gguf\//)
})

test('在线模型工具：download 必须 confirmed:true；状态与取消转发到服务', async () => {
  const { tuner, calls } = makeTuner()
  const tools = mount(tuner)
  const downloadTool = tools.find((tool) => tool.name === 'local_model_download')
  await assert.rejects(
    () => downloadTool.execute({ source: 'modelscope', repo: 'Qwen/Qwen3-4B-GGUF', files: ['m.gguf'] }),
    /confirmed:true/,
  )
  assert.equal(calls.length, 0)
  const result = await downloadTool.execute({
    source: 'modelscope',
    repo: 'Qwen/Qwen3-4B-GGUF',
    files: ['Qwen3-4B-Q4_K_M.gguf'],
    mmproj: 'mmproj-F16.gguf',
    confirmed: true,
  })
  assert.equal(result.data.job.id, 'dl-1')
  assert.equal(calls[0][0], 'download')
  assert.equal(calls[0][1].confirmed, true)
  assert.equal(calls[0][1].mmproj, 'mmproj-F16.gguf')

  const statusTool = tools.find((tool) => tool.name === 'local_model_download_status')
  const status = await statusTool.execute({ jobId: 'dl-1' })
  assert.equal(status.data.job.state, 'downloading')
  const cancelTool = tools.find((tool) => tool.name === 'local_model_download_cancel')
  const canceled = await cancelTool.execute({ jobId: 'dl-1' })
  assert.equal(canceled.data.job.state, 'canceled')
})