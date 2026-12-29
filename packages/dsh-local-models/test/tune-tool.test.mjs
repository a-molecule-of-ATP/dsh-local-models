// dsh-local-tune：工具注册、参数转发、输出渲染与错误路径（不依赖 DSH 运行时）。
import test from 'node:test'
import assert from 'node:assert/strict'
import * as plugin from '../lib/tune/index.js'
import {
  PRESET_IDS,
  TUNABLE_FIELDS,
  TOOL_NAMES,
  TOOL_DESCRIPTIONS,
  TOOL_PARAMETERS,
  TOOL_OUTPUT_SCHEMA,
} from '../lib/tune/index.js'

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

function toolByName(host, name) {
  const tool = host.tools.find((item) => item.name === name)
  assert.ok(tool, `应注册工具 ${name}`)
  return tool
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
    apply: async (payload) => { calls.push(['apply', payload]); return { applied: payload.dryRun !== true, dryRun: payload.dryRun === true, preset: payload.preset || 'custom', model: { id: 'm1' } } },
    ...overrides,
  }
}

test('lib/index.js 导出契约：name / inject / 5 个工具的 schema', () => {
  assert.equal(plugin.name, 'local-tune')
  assert.deepEqual(plugin.inject, ['tools', 'localModelsTuner'])
  assert.deepEqual(TOOL_NAMES, [
    'local_model_status',
    'local_model_diagnose',
    'local_model_logs',
    'local_model_history',
    'local_model_tune',
  ])
  assert.deepEqual(PRESET_IDS, ['low-vram', 'balanced', 'long-context'])
  assert.deepEqual(TUNABLE_FIELDS, [
    'contextWindow', 'maxTokens', 'kvType', 'flashAttention', 'parallel', 'ngl', 'fit', 'extraArgs',
    'cpuMoe', 'nCpuMoe', 'moeCacheMiB', 'moeCacheCpuShare',
    'specType', 'specDraftModel', 'specDraftMax', 'specDraftMin', 'specDraftNgl', 'specDraftUbatch', 'specDraftCpuMoe',
    'cacheRamMiB', 'ctxCheckpoints',
  ])
  for (const key of ['status', 'diagnose', 'logs', 'history', 'tune']) {
    assert.equal(typeof TOOL_DESCRIPTIONS[key], 'string')
    assert.ok(TOOL_DESCRIPTIONS[key].length > 20)
  }
  assert.equal(TOOL_PARAMETERS.tune.type, 'object')
  assert.equal(TOOL_PARAMETERS.tune.additionalProperties, false)
  assert.deepEqual(TOOL_PARAMETERS.tune.required, ['modelId'])
  assert.deepEqual(TOOL_PARAMETERS.tune.properties.preset.enum, PRESET_IDS)
  assert.equal(TOOL_PARAMETERS.tune.properties.start.type, 'boolean')
  assert.equal(TOOL_PARAMETERS.tune.properties.dryRun.type, 'boolean')
  assert.deepEqual(Object.keys(TOOL_PARAMETERS.tune.properties.params.properties), TUNABLE_FIELDS)
  assert.deepEqual(TOOL_PARAMETERS.tune.properties.params.properties.kvType.enum, ['q8_0', 'f16'])
  assert.equal(TOOL_PARAMETERS.tune.properties.params.additionalProperties, false)
  assert.deepEqual(TOOL_PARAMETERS.diagnose.required, ['modelId'])
  assert.deepEqual(TOOL_PARAMETERS.logs.required, ['modelId'])
  assert.equal(TOOL_PARAMETERS.logs.properties.logBytes.maximum, 65536)
  assert.equal(TOOL_PARAMETERS.history.properties.historyLimit.maximum, 100)
  assert.deepEqual(TOOL_PARAMETERS.status.required, undefined)
  assert.equal(TOOL_OUTPUT_SCHEMA.type, 'object')
  assert.deepEqual(TOOL_OUTPUT_SCHEMA.required, ['ok', 'tool', 'data'])
})

test('apply：注册 5 个工具，各自参数转发并透传结果', async () => {
  const tuner = makeTuner()
  const host = makeHost(tuner)
  plugin.apply(host.ctx, {})

  assert.equal(host.tools.length, 5)
  assert.deepEqual(host.tools.map((tool) => tool.name), TOOL_NAMES)
  for (const tool of host.tools) {
    assert.equal(typeof tool.execute, 'function')
    assert.equal(typeof tool.output.render, 'function')
    assert.equal(typeof tool.presentCall, 'function')
    assert.equal(tool.description, TOOL_DESCRIPTIONS[{ local_model_status: 'status', local_model_diagnose: 'diagnose', local_model_logs: 'logs', local_model_history: 'history', local_model_tune: 'tune' }[tool.name]])
  }

  const status = toolByName(host, 'local_model_status')
  const statusCard = status.presentCall({ modelId: 'm1' })
  assert.equal(statusCard.card, 'generic')
  assert.match(statusCard.title, /本地模型状态/)
  assert.match(statusCard.title, /m1/)
  const listed = await status.execute({}, {})
  assert.equal(listed.ok, true)
  assert.equal(listed.tool, 'local_model_status')
  assert.deepEqual(tuner.calls.at(-1), ['list', { modelId: undefined }])
  await status.execute({ modelId: 'm1' }, {})
  assert.deepEqual(tuner.calls.at(-1), ['list', { modelId: 'm1' }])

  const diagnose = toolByName(host, 'local_model_diagnose')
  const diagnosed = await diagnose.execute({ modelId: 'm1', historyLimit: 5, logBytes: 4096 }, {})
  assert.equal(diagnosed.ok, true)
  assert.equal(diagnosed.tool, 'local_model_diagnose')
  assert.deepEqual(tuner.calls.at(-1), ['diagnose', { modelId: 'm1', historyLimit: 5, logBytes: 4096 }])

  const logs = toolByName(host, 'local_model_logs')
  const logged = await logs.execute({ modelId: 'm1', logBytes: 2048, logGrep: 'error|oom', logLines: 20 }, {})
  assert.equal(logged.ok, true)
  assert.equal(logged.tool, 'local_model_logs')
  assert.deepEqual(tuner.calls.at(-1), ['logs', { modelId: 'm1', bytes: 2048, grep: 'error|oom', maxLines: 20 }])

  const history = toolByName(host, 'local_model_history')
  const historyResult = await history.execute({ modelId: 'm1', historyLimit: 7, requestLimit: 2 }, {})
  assert.equal(historyResult.ok, true)
  assert.equal(historyResult.tool, 'local_model_history')
  assert.deepEqual(tuner.calls.at(-1), ['history', { modelId: 'm1', limit: 7, requestLimit: 2 }])
  await history.execute({}, {})
  assert.deepEqual(tuner.calls.at(-1), ['history', { modelId: undefined, limit: undefined, requestLimit: undefined }])

  const tune = toolByName(host, 'local_model_tune')
  const tunePreviewCard = tune.presentCall({ modelId: 'm1' })
  assert.match(tunePreviewCard.title, /调优预览/)
  const previewAll = await tune.execute({ modelId: 'm1' }, {})
  assert.equal(previewAll.ok, true)
  assert.equal(previewAll.tool, 'local_model_tune')
  assert.deepEqual(tuner.calls.at(-1), ['preview', { modelId: 'm1' }])

  const previewed = await tune.execute({
    modelId: 'm1',
    preset: 'balanced',
    params: { contextWindow: 16384, kvType: 'q8_0' },
    contextWindow: 16384,
    maxTokens: 1024,
    dryRun: true,
  }, {})
  assert.equal(previewed.ok, true)
  assert.equal(previewed.data.dryRun, true)
  assert.deepEqual(tuner.calls.at(-1), ['apply', {
    modelId: 'm1',
    preset: 'balanced',
    params: { contextWindow: 16384, kvType: 'q8_0' },
    contextWindow: 16384,
    maxTokens: 1024,
    dryRun: true,
    start: false,
  }])

  const customApplied = await tune.execute({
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

  await assert.rejects(() => tune.execute({}, {}), /需要 modelId/)
  await assert.rejects(() => tune.execute({ modelId: 'm1', dryRun: true }, {}), /预览指定方案需要 preset.*params/)
  await assert.rejects(() => diagnose.execute({}, {}), /需要 modelId/)
  await assert.rejects(() => logs.execute({}, {}), /需要 modelId/)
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

test('输出渲染：status / tune 预览与应用的关键信息可读且不丢字段', async () => {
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
  const status = toolByName(host, 'local_model_status')
  const tune = toolByName(host, 'local_model_tune')

  const listText = status.output.render({}, await status.execute({}, {}))[0].text
  assert.match(listText, /本地模型状态/)
  assert.match(listText, /Fake GPU/)
  assert.match(listText, /low-vram（省显存）/)
  assert.match(listText, /m1（Model 1，已停止）/)
  assert.match(listText, /当前参数：ctx 32K \/ maxTokens 4096 \/ kv f16 \/ FA off \/ parallel 4/)
  assert.match(listText, /原生上限 64K/)
  assert.match(listText, /预估占用 5200 MiB/)
  assert.match(listText, /推荐最大 60K/)

  const previewText = tune.output.render({ modelId: 'm1' }, await tune.execute({ modelId: 'm1' }, {}))[0].text
  assert.match(previewText, /本地模型调优预览（未修改配置）/)
  assert.match(previewText, /1\. low-vram（省显存）— 可行/)
  assert.match(previewText, /推荐上下文 8K/)
  assert.match(previewText, /contextWindow: 32K → 8K/)
  assert.match(previewText, /kvType: f16 → q8_0/)
  assert.match(previewText, /2\. long-context（长上下文优先）— 不可行：按预算评估超出空闲显存/)
  assert.match(previewText, /超出空闲显存/)
  assert.match(previewText, /已按实测校准/)

  const applyText = tune.output.render({ modelId: 'm1', preset: 'low-vram' }, await tune.execute({ modelId: 'm1', preset: 'low-vram' }, {}))[0].text
  assert.match(applyText, /已应用预设 low-vram（省显存）到模型 m1/)
  assert.match(applyText, /已先停止/)
  assert.match(applyText, /ctx 8K \/ maxTokens 2048 \/ kv q8_0 \/ FA on \/ parallel 1/)

  const dryText = tune.output.render({ modelId: 'm1', preset: 'low-vram', dryRun: true }, await tune.execute({ modelId: 'm1', preset: 'low-vram', dryRun: true }, {}))[0].text
  assert.match(dryText, /dryRun 预览：未写配置、未停止模型/)
})

test('输出渲染：diagnose / logs / history 与 tune 试启动结果', async () => {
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
  const diagnose = toolByName(host, 'local_model_diagnose')
  const logs = toolByName(host, 'local_model_logs')
  const history = toolByName(host, 'local_model_history')
  const tune = toolByName(host, 'local_model_tune')

  const diagText = diagnose.output.render({}, await diagnose.execute({ modelId: 'm1' }, {}))[0].text
  assert.match(diagText, /本地模型诊断/)
  assert.match(diagText, /诊断信号（2）/)
  assert.match(diagText, /疑似 OOM \/ 显存分配失败/)
  assert.match(diagText, /最近一次启动失败（start-failed）：CUDA out of memory/)
  assert.match(diagText, /最近运行（1）/)
  assert.match(diagText, /crashed \/ crashed：CUDA error: out of memory/)
  assert.match(diagText, /速度 38\.5 tokens\/s/)
  assert.match(diagText, /显存峰值 5120 MiB/)
  assert.match(diagText, /最近请求错误：timeout/)
  assert.match(diagText, /实测曲线：最大可行 48K，5 个实测点/)
  assert.match(diagText, /日志尾部（共 3 行，疑似 OOM\/显存分配失败）/)
  assert.match(diagText, /错误\/警告关键词行/)
  assert.match(diagText, /failed to allocate KV cache/)
  assert.match(diagText, /可调 params 字段：contextWindow \/ maxTokens/)
  assert.match(diagText, /local_model_tune/)

  const logsText = logs.output.render({}, await logs.execute({ modelId: 'm1', logGrep: 'error|oom', logLines: 20 }, {}))[0].text
  assert.match(logsText, /模型 m1 日志（读取 4096 字节，共 5 行）/)
  assert.match(logsText, /过滤正则：error\|oom（返回 2 行，已截断到最近 N 行）/)
  assert.match(logsText, /OOM\/显存分配失败关键词：发现/)
  assert.match(logsText, /CUDA error: out of memory/)

  const historyText = history.output.render({}, await history.execute({ modelId: 'm1' }, {}))[0].text
  assert.match(historyText, /运行性能历史（模型 m1，返回 2 条，最多 10 条）/)
  assert.match(historyText, /2\. stopped \/ user/)
  assert.match(historyText, /参数：ctx 16K \/ maxTokens 2048 \/ kv q8_0 \/ FA on \/ parallel 1 \/ ngl 99 \/ fit off/)
  assert.match(historyText, /速度 38\.5 tokens\/s/)
  assert.match(historyText, /最近请求错误：timeout/)

  // tune 试启动成功（自定义参数）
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
  const startOkText = tune.output.render({}, await tune.execute({ modelId: 'm1', params: { ngl: 60 }, start: true }, {}))[0].text
  assert.match(startOkText, /已应用自定义参数到模型 m1/)
  assert.match(startOkText, /ngl 60 \/ fit on \/ extraArgs --flash-attn/)
  assert.match(startOkText, /ngl: 99 → 60；extraArgs: \[\] → --flash-attn/)

  // 语义化高级参数（MoE / MTP-DFlash / cache-ram / checkpoints）在工具 schema 与输出里可读
  assert.equal(TOOL_PARAMETERS.tune.properties.params.properties.cpuMoe.type, 'boolean')
  assert.deepEqual(TOOL_PARAMETERS.tune.properties.params.properties.nCpuMoe.maximum, 999)
  assert.equal(TOOL_PARAMETERS.tune.properties.params.properties.specDraftModel.type, 'string')
  assert.deepEqual(TOOL_PARAMETERS.tune.properties.params.properties.cacheRamMiB.minimum, -1)
  assert.equal(TOOL_PARAMETERS.tune.properties.params.properties.ctxCheckpoints.maximum, 1024)
  const semanticText = tune.output.render({}, {
    ok: true,
    tool: 'local_model_tune',
    data: {
      dryRun: true,
      preset: 'custom',
      presetName: '自定义参数',
      feasible: true,
      model: { id: 'm1', name: 'Model 1', running: false, nativeContextLength: 65536 },
      gpu: { name: 'Fake GPU', totalMiB: 8192, freeMiB: 8192 },
      params: {
        contextWindow: 16384, maxTokens: 2048, kvType: 'q8_0', flashAttention: 'on', parallel: 1, ngl: 99, fit: false, extraArgs: [],
        cpuMoe: false, nCpuMoe: 4, moeCacheMiB: 2048, moeCacheCpuShare: 0.25,
        specType: 'draft-dflash', specDraftModel: 'C:/draft.gguf', specDraftMax: 7, specDraftMin: 1, specDraftNgl: 0, specDraftUbatch: 256, specDraftCpuMoe: true,
        cacheRamMiB: 4096, ctxCheckpoints: 16,
      },
      changes: {
        nCpuMoe: { from: null, to: 4 },
        moeCacheMiB: { from: null, to: 2048 },
        specType: { from: null, to: 'draft-dflash' },
        cacheRamMiB: { from: null, to: 4096 },
        ctxCheckpoints: { from: null, to: 16 },
      },
      budget: { estimatedMiB: 3000, freeMiB: 8192, fits: true, headroomMiB: 5192 },
    },
  })[0].text
  assert.match(semanticText, /nCpuMoe 4/)
  assert.match(semanticText, /moeCache 2048 MiB\(cpuShare 0\.25\)/)
  assert.match(semanticText, /spec draft-dflash\(C:\/draft\.gguf\) nMax 7 nMin 1 draftNgl 0 draftUbatch 256 draftCpuMoe on/)
  assert.match(semanticText, /cacheRam 4096 MiB/)
  assert.match(semanticText, /checkpoints 16/)
  assert.match(startOkText, /试启动成功：状态 running，PID 123，端口 18080/)
  assert.match(startOkText, /local_model_diagnose/)

  // tune 试启动失败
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
  const startFailText = tune.output.render({}, await tune.execute({ modelId: 'm1', params: { contextWindow: 8192 }, start: true }, {}))[0].text
  assert.match(startFailText, /该模型原本在运行，已先停止/)
  assert.match(startFailText, /试启动失败：CUDA out of memory/)
  assert.match(startFailText, /启动日志尾部：\nCUDA error: out of memory during startup/)
  assert.match(startFailText, /配置已保存但未成功启动/)
})