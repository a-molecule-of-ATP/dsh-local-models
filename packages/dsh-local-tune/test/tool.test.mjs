// dsh-local-tune：工具注册、参数转发、输出渲染与错误路径（不依赖 DSH 运行时）。
import test from 'node:test'
import assert from 'node:assert/strict'
import * as plugin from '../lib/index.js'
import { PRESET_IDS, TOOL_NAME, TOOL_DESCRIPTION, TOOL_PARAMETERS, TOOL_OUTPUT_SCHEMA } from '../lib/index.js'

function makeHost(tuner) {
  const tools = []
  const ctx = {
    localModelsTuner: tuner,
    tools: {
      register(tool) {
        tools.push(tool)
        return () => {}
      },
    },
  }
  return { ctx, tools }
}

function makeTuner(overrides = {}) {
  const calls = []
  return {
    calls,
    list: async (payload) => { calls.push(['list', payload]); return { gpu: { name: 'Fake GPU', totalMiB: 16384, freeMiB: 14000 }, presets: [], models: [] } },
    preview: async (payload) => { calls.push(['preview', payload]); return { model: { id: 'm1', name: 'Model 1' }, gpu: {}, plan: {}, presets: [] } },
    apply: async (payload) => { calls.push(['apply', payload]); return { applied: true, dryRun: payload.dryRun === true, preset: payload.preset } },
    ...overrides,
  }
}

test('lib/index.js 导出契约：name / inject / 工具 schema', () => {
  assert.equal(plugin.name, 'local-tune')
  assert.deepEqual(plugin.inject, ['tools', 'localModelsTuner'])
  assert.equal(TOOL_NAME, 'local_model_tune')
  assert.deepEqual(PRESET_IDS, ['low-vram', 'balanced', 'long-context'])
  assert.match(TOOL_DESCRIPTION, /local_model_tune|low-vram/)
  assert.equal(TOOL_PARAMETERS.type, 'object')
  assert.equal(TOOL_PARAMETERS.additionalProperties, false)
  assert.deepEqual(TOOL_PARAMETERS.required, ['action'])
  assert.deepEqual(TOOL_PARAMETERS.properties.action.enum, ['list', 'preview', 'apply'])
  assert.deepEqual(TOOL_PARAMETERS.properties.preset.enum, PRESET_IDS)
  assert.equal(TOOL_OUTPUT_SCHEMA.type, 'object')
  assert.deepEqual(TOOL_OUTPUT_SCHEMA.required, ['ok', 'action', 'data'])
})

test('apply：注册 local_model_tune，list/preview/apply 转发参数并透传结果', async () => {
  const tuner = makeTuner()
  const host = makeHost(tuner)
  plugin.apply(host.ctx, {})

  assert.equal(host.tools.length, 1)
  const tool = host.tools[0]
  assert.equal(tool.name, TOOL_NAME)
  assert.equal(tool.description, TOOL_DESCRIPTION)
  assert.equal(typeof tool.execute, 'function')
  assert.equal(typeof tool.output.render, 'function')
  assert.equal(typeof tool.presentCall, 'function')
  const card = tool.presentCall({ action: 'preview', modelId: 'm1', preset: 'balanced' })
  assert.equal(card.card, 'generic')
  assert.match(card.title, /preview/)
  assert.match(card.title, /m1/)
  assert.match(card.title, /balanced/)

  const listed = await tool.execute({ action: 'list' }, {})
  assert.equal(listed.ok, true)
  assert.equal(listed.action, 'list')
  assert.deepEqual(tuner.calls.at(-1), ['list', { modelId: undefined }])

  const previewed = await tool.execute({
    action: 'preview',
    modelId: 'm1',
    preset: 'balanced',
    contextWindow: 16384,
    maxTokens: 1024,
  }, {})
  assert.equal(previewed.ok, true)
  assert.equal(previewed.action, 'preview')
  assert.deepEqual(tuner.calls.at(-1), ['preview', {
    modelId: 'm1',
    preset: 'balanced',
    contextWindow: 16384,
    maxTokens: 1024,
  }])

  const applied = await tool.execute({ action: 'apply', modelId: 'm1', preset: 'low-vram', dryRun: true }, {})
  assert.equal(applied.ok, true)
  assert.equal(applied.action, 'apply')
  assert.equal(applied.data.dryRun, true)
  assert.deepEqual(tuner.calls.at(-1), ['apply', {
    modelId: 'm1',
    preset: 'low-vram',
    contextWindow: undefined,
    maxTokens: undefined,
    dryRun: true,
  }])

  await assert.rejects(() => tool.execute({ action: 'preview' }, {}), /需要 modelId/)
  await assert.rejects(() => tool.execute({ action: 'apply', modelId: 'm1' }, {}), /需要 preset/)
  await assert.rejects(() => tool.execute({ action: 'apply', preset: 'balanced' }, {}), /需要 modelId/)
  await assert.rejects(() => tool.execute({ action: 'unknown' }, {}), /未知 action/)
  await assert.rejects(() => tool.execute({}, {}), /未知 action/)
})

test('apply：服务缺失或方法不全时明确报错；enabled:false 不注册', () => {
  assert.throws(() => plugin.apply({ tools: { register() {} } }, {}), /localModelsTuner 服务不可用/)
  assert.throws(
    () => plugin.apply({ localModelsTuner: { list() {} }, tools: { register() {} } }, {}),
    /localModelsTuner 服务不可用/,
  )
  const tools = []
  plugin.apply({ localModelsTuner: makeTuner(), tools: { register(tool) { tools.push(tool) } } }, { enabled: false })
  assert.equal(tools.length, 0)
})

test('输出渲染：list/preview/apply 的关键信息可读且不丢字段', async () => {
  const plan = {
    preset: 'low-vram',
    presetName: '省显存',
    feasible: true,
    reason: null,
    recommendedContextWindow: 8192,
    maxFitContextWindow: 61440,
    params: { contextWindow: 8192, maxTokens: 2048, kvType: 'q8_0', flashAttention: 'on', parallel: 1 },
    changes: {
      contextWindow: { from: 32768, to: 8192 },
      kvType: { from: 'f16', to: 'q8_0' },
      flashAttention: { from: 'off', to: 'on' },
      parallel: { from: 4, to: 1 },
    },
    budget: {
      estimatedMiB: 2800,
      freeMiB: 14000,
      totalMiB: 16384,
      fits: true,
      headroomMiB: 11200,
      fitContextWindow: 61440,
      calibrated: true,
      measuredByCurve: false,
      note: null,
    },
  }
  const badPlan = {
    ...plan,
    preset: 'long-context',
    presetName: '长上下文优先',
    feasible: false,
    reason: '按预算评估超出空闲显存：预计需要 20000 MiB，空闲 14000 MiB',
    recommendedContextWindow: null,
    budget: { ...plan.budget, fits: false, estimatedMiB: 20000, note: '预计超出空闲显存 6000 MiB' },
  }
  const tuner = makeTuner({
    list: async () => ({
      gpu: { name: 'Fake GPU', backend: 'cuda', totalMiB: 16384, freeMiB: 14000 },
      presets: [
        { id: 'low-vram', name: '省显存', description: '省显存描述', params: {} },
        { id: 'balanced', name: '均衡', description: '均衡描述', params: {} },
      ],
      models: [
        {
          id: 'm1',
          name: 'Model 1',
          running: false,
          runtimeState: 'stopped',
          nativeContextLength: 65536,
          params: { contextWindow: 32768, maxTokens: 4096, kvType: 'f16', flashAttention: 'off', parallel: 4 },
          budget: { estimatedMiB: 5200, freeMiB: 14000, fits: true, headroomMiB: 8800, fitContextWindow: 61440 },
        },
      ],
    }),
    preview: async () => ({
      model: { id: 'm1', name: 'Model 1', running: false, nativeContextLength: 65536, params: { contextWindow: 32768, maxTokens: 4096, kvType: 'f16', flashAttention: 'off', parallel: 4 } },
      gpu: { name: 'Fake GPU', totalMiB: 16384, freeMiB: 14000 },
      plan,
      presets: [plan, badPlan],
    }),
    apply: async ({ dryRun }) => ({
      applied: dryRun !== true,
      dryRun: dryRun === true,
      wasRunning: true,
      preset: 'low-vram',
      presetName: '省显存',
      model: { id: 'm1', name: 'Model 1', running: false, runtimeState: 'stopped' },
      params: plan.params,
      changes: plan.changes,
      budget: plan.budget,
    }),
  })
  const host = makeHost(tuner)
  plugin.apply(host.ctx, {})
  const tool = host.tools[0]

  const render = (args, value) => tool.output.render(args, value)[0].text

  const listText = render({ action: 'list' }, await tool.execute({ action: 'list' }, {}))
  assert.match(listText, /本地模型调优/)
  assert.match(listText, /Fake GPU/)
  assert.match(listText, /low-vram（省显存）/)
  assert.match(listText, /m1（Model 1，已停止）/)
  assert.match(listText, /当前参数：ctx 32K \/ maxTokens 4096 \/ kv f16 \/ FA off \/ parallel 4/)
  assert.match(listText, /原生上限 64K/)
  assert.match(listText, /预估占用 5200 MiB/)
  assert.match(listText, /推荐最大 60K/)

  const previewText = render({ action: 'preview', modelId: 'm1' }, await tool.execute({ action: 'preview', modelId: 'm1' }, {}))
  assert.match(previewText, /本地模型调优预览（未修改配置）/)
  assert.match(previewText, /1\. low-vram（省显存）— 可行/)
  assert.match(previewText, /推荐上下文 8K/)
  assert.match(previewText, /contextWindow: 32K → 8K/)
  assert.match(previewText, /kvType: f16 → q8_0/)
  assert.match(previewText, /2\. long-context（长上下文优先）— 不可行：按预算评估超出空闲显存/)
  assert.match(previewText, /超出空闲显存/)
  assert.match(previewText, /已按实测校准/)

  const applyText = render({ action: 'apply', modelId: 'm1', preset: 'low-vram' }, await tool.execute({ action: 'apply', modelId: 'm1', preset: 'low-vram' }, {}))
  assert.match(applyText, /已应用预设 low-vram（省显存）到模型 m1/)
  assert.match(applyText, /已先停止/)
  assert.match(applyText, /ctx 8K \/ maxTokens 2048 \/ kv q8_0 \/ FA on \/ parallel 1/)

  const dryText = render({ action: 'apply', modelId: 'm1', preset: 'low-vram', dryRun: true }, await tool.execute({ action: 'apply', modelId: 'm1', preset: 'low-vram', dryRun: true }, {}))
  assert.match(dryText, /dryRun 预览：未写配置、未停止模型/)
})