// dsh-local-tune：工具注册、参数转发、输出渲染与错误路径（不依赖 DSH 运行时）。
import test from 'node:test'
import assert from 'node:assert/strict'
import * as plugin from '../lib/index.js'
import { ACTION_IDS, PRESET_IDS, TUNABLE_FIELDS, TOOL_NAME, TOOL_DESCRIPTION, TOOL_PARAMETERS, TOOL_OUTPUT_SCHEMA } from '../lib/index.js'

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
    diagnose: async (payload) => { calls.push(['diagnose', payload]); return { model: { id: 'm1', name: 'Model 1', running: false, params: {} }, gpu: {}, budget: {}, signals: [], recentRuns: [], log: { text: '', lineCount: 0, errorLines: [], oomSuspected: false, empty: true } } },
    logs: async (payload) => { calls.push(['logs', payload]); return { modelId: 'm1', bytes: 8192, text: '', lineCount: 0, returnedLines: 0, truncated: false, grep: null, errorLines: [], oomSuspected: false, empty: true } },
    history: async (payload) => { calls.push(['history', payload]); return { modelId: 'm1', limit: 20, runs: [] } },
    preview: async (payload) => { calls.push(['preview', payload]); return { model: { id: 'm1', name: 'Model 1' }, gpu: {}, plan: {}, presets: [] } },
    apply: async (payload) => { calls.push(['apply', payload]); return { applied: true, dryRun: payload.dryRun === true, preset: payload.preset || 'custom' } },
    ...overrides,
  }
}

test('lib/index.js 导出契约：name / inject / 工具 schema', () => {
  assert.equal(plugin.name, 'local-tune')
  assert.deepEqual(plugin.inject, ['tools', 'localModelsTuner'])
  assert.equal(TOOL_NAME, 'local_model_tune')
  assert.deepEqual(PRESET_IDS, ['low-vram', 'balanced', 'long-context'])
  assert.deepEqual(ACTION_IDS, ['list', 'diagnose', 'logs', 'history', 'preview', 'apply'])
  assert.deepEqual(TUNABLE_FIELDS, ['contextWindow', 'maxTokens', 'kvType', 'flashAttention', 'parallel', 'ngl', 'fit', 'extraArgs'])
  assert.match(TOOL_DESCRIPTION, /local_model_tune|low-vram/)
  assert.match(TOOL_DESCRIPTION, /diagnose/)
  assert.match(TOOL_DESCRIPTION, /params/)
  assert.equal(TOOL_PARAMETERS.type, 'object')
  assert.equal(TOOL_PARAMETERS.additionalProperties, false)
  assert.deepEqual(TOOL_PARAMETERS.required, ['action'])
  assert.deepEqual(TOOL_PARAMETERS.properties.action.enum, ACTION_IDS)
  assert.deepEqual(TOOL_PARAMETERS.properties.preset.enum, PRESET_IDS)
  assert.equal(TOOL_PARAMETERS.properties.start.type, 'boolean')
  assert.equal(TOOL_PARAMETERS.properties.logBytes.maximum, 65536)
  assert.equal(TOOL_PARAMETERS.properties.historyLimit.maximum, 100)
  assert.deepEqual(Object.keys(TOOL_PARAMETERS.properties.params.properties), TUNABLE_FIELDS)
  assert.deepEqual(TOOL_PARAMETERS.properties.params.properties.kvType.enum, ['q8_0', 'f16'])
  assert.equal(TOOL_PARAMETERS.properties.params.additionalProperties, false)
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
    params: { contextWindow: 16384, kvType: 'q8_0' },
    contextWindow: 16384,
    maxTokens: 1024,
  }, {})
  assert.equal(previewed.ok, true)
  assert.equal(previewed.action, 'preview')
  assert.deepEqual(tuner.calls.at(-1), ['preview', {
    modelId: 'm1',
    preset: 'balanced',
    params: { contextWindow: 16384, kvType: 'q8_0' },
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
    params: undefined,
    contextWindow: undefined,
    maxTokens: undefined,
    dryRun: true,
    start: false,
  }])

  const customApplied = await tool.execute({
    action: 'apply',
    modelId: 'm1',
    params: { contextWindow: 12288, flashAttention: 'on' },
    start: true,
  }, {})
  assert.equal(customApplied.ok, true)
  assert.deepEqual(tuner.calls.at(-1), ['apply', {
    modelId: 'm1',
    preset: undefined,
    params: { contextWindow: 12288, flashAttention: 'on' },
    contextWindow: undefined,
    maxTokens: undefined,
    dryRun: false,
    start: true,
  }])

  const diagnosed = await tool.execute({ action: 'diagnose', modelId: 'm1', historyLimit: 5, logBytes: 4096 }, {})
  assert.equal(diagnosed.ok, true)
  assert.equal(diagnosed.action, 'diagnose')
  assert.deepEqual(tuner.calls.at(-1), ['diagnose', { modelId: 'm1', historyLimit: 5, logBytes: 4096 }])

  const logged = await tool.execute({ action: 'logs', modelId: 'm1', logBytes: 2048, logGrep: 'error|oom', logLines: 20 }, {})
  assert.equal(logged.ok, true)
  assert.equal(logged.action, 'logs')
  assert.deepEqual(tuner.calls.at(-1), ['logs', { modelId: 'm1', bytes: 2048, grep: 'error|oom', maxLines: 20 }])

  const history = await tool.execute({ action: 'history', modelId: 'm1', historyLimit: 7, requestLimit: 2 }, {})
  assert.equal(history.ok, true)
  assert.equal(history.action, 'history')
  assert.deepEqual(tuner.calls.at(-1), ['history', { modelId: 'm1', limit: 7, requestLimit: 2 }])

  await assert.rejects(() => tool.execute({ action: 'preview' }, {}), /需要 modelId/)
  await assert.rejects(() => tool.execute({ action: 'diagnose' }, {}), /需要 modelId/)
  await assert.rejects(() => tool.execute({ action: 'logs' }, {}), /需要 modelId/)
  await assert.rejects(() => tool.execute({ action: 'apply', modelId: 'm1' }, {}), /需要 preset.*params/)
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

test('输出渲染：diagnose / logs / history 与 apply 试启动结果', async () => {
  const run = {
    id: 'r1',
    status: 'crashed',
    stopReason: 'crashed',
    origin: 'request',
    error: 'CUDA error: out of memory',
    startedAt: '2026-12-29T10:00:00.000Z',
    endedAt: '2026-12-29T10:00:12.500Z',
    durationMs: 12500,
    params: { contextWindow: 16384, maxTokens: 2048, kvType: 'q8_0', flashAttention: 'on', parallel: 1, ngl: 99, fit: false, extraArgs: [] },
    peakVramMiB: 5120,
    requestCount: 2,
    avgTtftMs: 320,
    avgTokensPerSec: 38.5,
    inputTokens: 120,
    outputTokens: 80,
    recentRequests: [{ error: 'timeout' }],
  }
  const tuner = makeTuner({
    diagnose: async () => ({
      model: {
        id: 'm1',
        name: 'Model 1',
        running: false,
        nativeContextLength: 65536,
        params: { contextWindow: 16384, maxTokens: 2048, kvType: 'q8_0', flashAttention: 'on', parallel: 1, ngl: 99, fit: false, extraArgs: [] },
      },
      gpu: { name: 'Fake GPU', totalMiB: 16384, freeMiB: 14000 },
      budget: { estimatedMiB: 5000, freeMiB: 14000, fits: true, headroomMiB: 9000, fitContextWindow: 49152 },
      probeCurve: { maxFeasibleContext: 49152, pointCount: 5, r2: 0.982, updatedAt: '2026-12-29T09:00:00.000Z' },
      signals: ['日志中发现疑似 OOM / 显存分配失败关键词：优先降低 contextWindow', '最近一次启动失败（start-failed）：CUDA out of memory'],
      recentRuns: [run],
      log: {
        bytes: 4096,
        lineCount: 3,
        text: 'llama_model_loader: loaded\nCUDA error: out of memory\nfailed to allocate KV cache',
        errorLines: ['CUDA error: out of memory', 'failed to allocate KV cache'],
        oomSuspected: true,
        empty: false,
      },
      tunables: { contextWindow: '2048–1048576 的整数' },
    }),
    logs: async () => ({
      modelId: 'm1',
      bytes: 4096,
      text: 'CUDA error: out of memory\nfailed to allocate KV cache',
      lineCount: 5,
      returnedLines: 2,
      truncated: true,
      grep: 'error|oom',
      errorLines: ['CUDA error: out of memory', 'failed to allocate KV cache'],
      oomSuspected: true,
      empty: false,
    }),
    history: async () => ({ modelId: 'm1', limit: 10, runs: [run, { ...run, id: 'r0', status: 'stopped', stopReason: 'user', error: null, peakVramMiB: 4200, recentRequests: [] }] }),
  })
  const host = makeHost(tuner)
  plugin.apply(host.ctx, {})
  const tool = host.tools[0]
  const render = (args, value) => tool.output.render(args, value)[0].text

  const diagValue = await tool.execute({ action: 'diagnose', modelId: 'm1' }, {})
  const diagText = render({ action: 'diagnose' }, diagValue)
  assert.match(diagText, /本地模型诊断/)
  assert.match(diagText, /诊断信号（2）/)
  assert.match(diagText, /疑似 OOM \/ 显存分配失败/)
  assert.match(diagText, /最近一次启动失败（start-failed）：CUDA out of memory/)
  assert.match(diagText, /最近运行（1）/)
  assert.match(diagText, /crashed \/ crashed：CUDA error: out of memory/)
  assert.match(diagText, /平均速度 38\.5 tokens\/s|速度 38\.5 tokens\/s/)
  assert.match(diagText, /显存峰值 5120 MiB/)
  assert.match(diagText, /最近请求错误：timeout/)
  assert.match(diagText, /实测曲线：最大可行 48K，5 个实测点/)
  assert.match(diagText, /日志尾部（共 3 行，疑似 OOM\/显存分配失败）/)
  assert.match(diagText, /错误\/警告关键词行/)
  assert.match(diagText, /failed to allocate KV cache/)
  assert.match(diagText, /可调 params 字段：contextWindow \/ maxTokens/)
  assert.match(diagText, /action:"preview"/)

  const logsValue = await tool.execute({ action: 'logs', modelId: 'm1', logGrep: 'error|oom', logLines: 20 }, {})
  const logsText = render({ action: 'logs' }, logsValue)
  assert.match(logsText, /模型 m1 日志（读取 4096 字节，共 5 行）/)
  assert.match(logsText, /过滤正则：error\|oom（返回 2 行，已截断到最近 N 行）/)
  assert.match(logsText, /OOM\/显存分配失败关键词：发现/)
  assert.match(logsText, /CUDA error: out of memory/)

  const historyValue = await tool.execute({ action: 'history', modelId: 'm1' }, {})
  const historyText = render({ action: 'history' }, historyValue)
  assert.match(historyText, /运行性能历史（模型 m1，返回 2 条，最多 10 条）/)
  assert.match(historyText, /2\. stopped \/ user/)
  assert.match(historyText, /参数：ctx 16K \/ maxTokens 2048 \/ kv q8_0 \/ FA on \/ parallel 1 \/ ngl 99 \/ fit off/)
  assert.match(historyText, /速度 38\.5 tokens\/s/)
  assert.match(historyText, /最近请求错误：timeout/)

  // apply 试启动成功（自定义参数）
  tuner.apply = async () => ({
    applied: true,
    dryRun: false,
    wasRunning: false,
    model: { id: 'm1' },
    preset: 'custom',
    presetName: '自定义参数',
    params: { contextWindow: 16384, maxTokens: 2048, kvType: 'q8_0', flashAttention: 'on', parallel: 1, ngl: 60, fit: true, extraArgs: ['--flash-attn'] },
    changes: { ngl: { from: 99, to: 60 }, extraArgs: { from: [], to: ['--flash-attn'] } },
    budget: { estimatedMiB: 5600, freeMiB: 14000, fits: true, headroomMiB: 8400 },
    startRequested: true,
    started: true,
    runtime: { state: 'running', pid: 123, port: 18080 },
  })
  const startOkText = render({ action: 'apply' }, await tool.execute({ action: 'apply', modelId: 'm1', params: { ngl: 60 }, start: true }, {}))
  assert.match(startOkText, /已应用自定义参数到模型 m1/)
  assert.match(startOkText, /ngl 60 \/ fit on \/ extraArgs --flash-attn/)
  assert.match(startOkText, /ngl: 99 → 60；extraArgs: \[\] → --flash-attn/)
  assert.match(startOkText, /试启动成功：状态 running，PID 123，端口 18080/)
  assert.match(startOkText, /action:"diagnose"/)

  // apply 试启动失败
  tuner.apply = async () => ({
    applied: true,
    dryRun: false,
    wasRunning: true,
    model: { id: 'm1' },
    preset: 'custom',
    presetName: '自定义参数',
    params: { contextWindow: 8192, maxTokens: 1024, kvType: 'q8_0', flashAttention: 'on', parallel: 1 },
    changes: { contextWindow: { from: 16384, to: 8192 } },
    budget: { estimatedMiB: 3000, freeMiB: 14000, fits: true },
    startRequested: true,
    started: false,
    startError: 'CUDA out of memory',
    startupLog: 'CUDA error: out of memory during startup',
  })
  const startFailText = render({ action: 'apply' }, await tool.execute({ action: 'apply', modelId: 'm1', params: { contextWindow: 8192 }, start: true }, {}))
  assert.match(startFailText, /该模型原本在运行，已先停止/)
  assert.match(startFailText, /试启动失败：CUDA out of memory/)
  assert.match(startFailText, /启动日志尾部：\nCUDA error: out of memory during startup/)
  assert.match(startFailText, /配置已保存但未成功启动/)
})