// 独立单测 lib/manager.js：不经过 apply() / bridge，直接验证 manager 契约与副作用。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { loadLib, makeTempDir, removeDir, startFakeServer } from './helpers.mjs'

const { createManager, probeBudgetOverlay } = await loadLib('manager.js')
const { probeResultsKey } = await loadLib('probe-results.js')
const { ERROR_CODES } = await loadLib('error-codes.js')
const { logPath, loadConfig } = await loadLib('store.js')

function setup(fixture = {}, deps = {}) {
  const dir = makeTempDir('dsh-local-models-manager-')
  process.env.DSH_LOCAL_MODELS_STATE_DIR = dir
  const cfg = {
    enginePath: '',
    idleMinutes: 10,
    autoStartOnRequest: true,
    models: [
      {
        id: 'm1',
        name: 'Model 1',
        gguf: 'C:/fake/m1.gguf',
        mmproj: null,
        contextWindow: 8192,
        maxTokens: 2048,
        vision: false,
        thinking: 'toggle',
        extraArgs: [],
      },
    ],
    ...fixture,
  }
  const events = []
  const runtimes = {}
  const supervisor = {
    listRuntime: () => runtimes,
    snapshot: (id) => runtimes[id] ?? { state: 'stopped', pid: null, port: null, contextWindow: null },
    async start(model) {
      events.push(['start', model.id])
      runtimes[model.id] = { state: 'running', pid: 1234, port: 18080, contextWindow: model.contextWindow }
      return runtimes[model.id]
    },
    async stop(id) {
      events.push(['stop', id])
      runtimes[id] = { state: 'stopped', pid: null, port: null, contextWindow: null }
    },
    async stopAll() {
      for (const id of Object.keys(runtimes)) await this.stop(id)
    },
  }
  const engineManager = {
    managed: () => [],
    snapshot: () => null,
    start(args) { events.push(['engine-start', args]) },
    cancel() { events.push(['engine-cancel']) },
    dispose() {},
  }
  const preset = { id: 'local-models', name: '本地模型', registered: true, error: null }
  const manager = createManager({
    ctx: { emit(name, payload) { events.push(['emit', name, payload]) } },
    getConfig: () => cfg,
    log() {},
    supervisor,
    engineManager,
    presetView: () => preset,
    refreshPreset: () => { events.push(['refresh-preset']) },
    notifyModelsUpdated: () => { events.push(['notify-models-updated']) },
    readCalibration: () => ({}),
    ...deps,
  })
  return {
    dir,
    cfg,
    events,
    runtimes,
    supervisor,
    engineManager,
    manager,
    cleanup() {
      if (process.env.DSH_LOCAL_MODELS_STATE_DIR === dir) delete process.env.DSH_LOCAL_MODELS_STATE_DIR
      removeDir(dir)
    },
  }
}

test('createManager：getState 装配状态字段，运行中模型跳过静态预算并显示实测占用', async () => {
  const env = setup()
  try {
    env.runtimes.m1 = { state: 'running', pid: 4242, port: 18080, contextWindow: 8192, startedAt: 1 }
    const state = await env.manager.getState()
    assert.equal(state.version, 1)
    assert.equal(state.engine.runningModelId, 'm1')
    assert.equal(state.preset.id, 'local-models')
    assert.equal(state.models.length, 1)
    assert.equal(state.models[0].mmprojExists, null)
    assert.equal(state.models[0].budget.running, true)
    assert.equal(state.models[0].budget.estimatedMiB, null)
    assert.equal(state.models[0].budget.fits, null)
    assert.ok('measuredTotalMiB' in state.models[0].budget)
  } finally {
    env.cleanup()
  }
})

test('createManager：saveModel 写盘并通知 preset/宿主；失效 mmproj 拒绝保存', async () => {
  const env = setup()
  try {
    env.runtimes.m1 = { state: 'running', pid: 4242, port: 18080, contextWindow: 8192 }
    const saved = await env.manager.saveModel({ ...env.cfg.models[0], name: 'Renamed', contextWindow: 16384 })
    assert.equal(saved.ok !== false, true)
    assert.deepEqual(env.events.filter((e) => e[0] === 'stop').map((e) => e[1]), ['m1'])
    assert.ok(env.events.some((e) => e[0] === 'notify-models-updated'))
    assert.ok(env.events.some((e) => e[0] === 'refresh-preset'))
    assert.equal(loadConfig().models[0].name, 'Renamed')
    await assert.rejects(
      () => env.manager.saveModel({ ...env.cfg.models[0], vision: true, mmproj: `${env.dir}/missing.gguf` }),
      (error) => error?.code === ERROR_CODES.MMPROJ_MISSING,
    )
  } finally {
    env.cleanup()
  }
})

test('createManager：deleteModel 仅删配置与外部文件无关，非法 id 拒绝', async () => {
  const env = setup()
  try {
    const external = path.join(env.dir, 'external.gguf')
    fs.writeFileSync(external, 'keep-me', 'utf8')
    env.cfg.models[0].gguf = external
    await env.manager.deleteModel('m1', { removeFiles: true })
    assert.equal(loadConfig().models.length, 0)
    assert.equal(fs.existsSync(external), true, '外部 GGUF 永不删除')
    assert.ok(env.events.some((e) => e[0] === 'refresh-preset'))
    await assert.rejects(() => env.manager.deleteModel('bad/id'))
  } finally {
    env.cleanup()
  }
})

test('createManager：saveSettings 归一化 toolProfiles / 预设，非法输入拒绝', async () => {
  const env = setup()
  try {
    await env.manager.saveSettings({
      toolProfiles: { m1: { allow: ['read', 'grep'], keepMeta: [] } },
      toolPresets: [{ id: 'tp-1', name: '审查', tools: ['read'] }],
    })
    const cfg = loadConfig()
    assert.deepEqual(cfg.toolProfiles.m1, { allow: ['read', 'grep'], keepMeta: [] })
    assert.equal(cfg.toolPresets.length, 1)
    await env.manager.saveSettings({ toolProfiles: { m1: null } })
    assert.deepEqual(loadConfig().toolProfiles, {})
    await assert.rejects(() => env.manager.saveSettings({ toolPresets: 'bad' }))
    await assert.rejects(() => env.manager.saveSettings({ toolProfiles: { unknown: { allow: ['read'] } } }))
  } finally {
    env.cleanup()
  }
})

test('createManager：start 前置校验缺失 mmproj 与未知 id；logTail 读取尾部日志', async () => {
  const env = setup()
  try {
    await assert.rejects(() => env.manager.start('unknown'))
    env.cfg.models[0].vision = true
    env.cfg.models[0].mmproj = `${env.dir}/missing-mmproj.gguf`
    await assert.rejects(
      () => env.manager.start('m1'),
      (error) => error?.code === ERROR_CODES.MMPROJ_MISSING,
    )
    const file = logPath('m1')
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, 'a'.repeat(200) + 'TAIL', 'utf8')
    assert.equal(await env.manager.logTail('m1', 4), 'TAIL')
    await assert.rejects(() => env.manager.logTail('bad/id', 4))
  } finally {
    env.cleanup()
  }
})

test('createManager：start 在显存允许时保留其它运行中的模型（多模型并行驻留）', async () => {
  const m1 = { id: 'm1', name: 'Model 1', gguf: 'C:/fake/m1.gguf', contextWindow: 8192, maxTokens: 2048, vision: false, thinking: 'toggle', extraArgs: [] }
  const m2 = { ...m1, id: 'm2', name: 'Model 2', gguf: 'C:/fake/m2.gguf' }
  const env = setup({ models: [m1, m2] })
  try {
    env.runtimes.m1 = { state: 'running', pid: 4242, port: 18080, contextWindow: 8192 }
    const rt = await env.manager.start('m2')
    assert.equal(rt.state, 'running')
    assert.equal(env.runtimes.m1.state, 'running', '显存足够时不应停掉旧模型')
    assert.deepEqual(env.events.filter((e) => e[0] === 'stop' || e[0] === 'start'), [
      ['start', 'm2'],
    ])
    const state = await env.manager.getState()
    assert.deepEqual(state.engine.runningModelIds, ['m1', 'm2'])
    assert.equal(state.engine.runningModelId, 'm1')
  } finally {
    env.cleanup()
  }
})

test('createManager：多模型并行时 getState 逐个给出运行状态与实测预算', async () => {
  const m1 = { id: 'm1', name: 'Model 1', gguf: 'C:/fake/m1.gguf', contextWindow: 8192, maxTokens: 2048, vision: false, thinking: 'toggle', extraArgs: [] }
  const m2 = { ...m1, id: 'm2', name: 'Model 2', gguf: 'C:/fake/m2.gguf' }
  const env = setup({ models: [m1, m2] })
  try {
    env.runtimes.m1 = { state: 'running', pid: 4242, port: 18080, contextWindow: 8192, startedAt: 1 }
    env.runtimes.m2 = { state: 'running', pid: 4343, port: 18081, contextWindow: 8192, startedAt: 2 }
    const state = await env.manager.getState()
    assert.deepEqual(state.engine.runningModelIds, ['m1', 'm2'])
    for (const model of state.models) {
      assert.equal(model.runtime.state, 'running')
      assert.equal(model.budget.running, true, `${model.id} 应按运行中分支展示`)
    }
  } finally {
    env.cleanup()
  }
})

test('createManager：引擎任务、stop、inspect/import 前置校验均走注入依赖', async () => {
  const env = setup()
  try {
    await env.manager.startEngineInstall({ version: 'b13526', backend: 'cpu', confirm: true })
    assert.deepEqual(env.events.find((e) => e[0] === 'engine-start')[1], { version: 'b13526', backend: 'cpu', confirm: true })
    await env.manager.cancelEngineInstall()
    assert.ok(env.events.some((e) => e[0] === 'engine-cancel'))
    env.runtimes.m1 = { state: 'running', pid: 1, port: 1, contextWindow: 8192 }
    await env.manager.stop()
    assert.deepEqual(env.events.filter((e) => e[0] === 'stop').map((e) => e[1]), ['m1'])
    await assert.rejects(() => env.manager.inspectModel({}), /缺少 GGUF 文件路径/)
    await assert.rejects(() => env.manager.importModel({}), /缺少 GGUF 文件路径/)
  } finally {
    env.cleanup()
  }
})

// 曲线口径覆盖：预算条在有实测曲线时改用曲线预测，消除「推荐能用却报超预算」的自相矛盾。
test('probeBudgetOverlay：曲线预测装得下时预算条走曲线口径、不再误报超预算', () => {
  const model = { id: 'm1', gguf: 'C:/fake/m1.gguf', contextWindow: 32768, kvType: 'q8_0', parallel: 1, flashAttention: 'on', fit: false, ngl: 99, extraArgs: [] }
  // 线性曲线：MiB = 5000 + 70/1k × ctx。32768 档预测 = 5000 + 70×32 = 7240 MiB。
  const curve = { kind: 'linear', pointCount: 4, maxFeasibleContext: 32768, anchorContext: 32768, anchorMiB: 7240, interceptMiB: 5000, slopeMiBPer1k: 70, r2: 0.99, points: [] }
  const record = { curve, nativeContext: null, maxFeasibleContext: 32768, updatedAt: '2026-12-29T00:00:00.000Z' }
  const probeResults = { [probeResultsKey(model)]: record }
  const caps = { nativeContextLength: 131072 }
  const base = { weightsMiB: 4315, runtimeMiB: 709, safetyMiB: 652, kvMiB: 2304, estimatedMiB: 7980, fits: false, suggestedContextWindow: 24576 }
  // 空闲 7899：静态估算 7980 会误报超 81 MiB；曲线口径 7240 应判可容纳。
  const overlay = probeBudgetOverlay(model, probeResults, caps, { basisFreeMiB: 7899 }, base)
  assert.equal(overlay.measuredByCurve, true)
  assert.equal(overlay.estimatedMiB, 7240)
  assert.equal(overlay.kvMiB, 1564, 'KV 用曲线残差反推，分段之和等于曲线总值')
  assert.equal(overlay.fits, true)
  assert.equal(overlay.strictFits, true)
  assert.equal(overlay.headroomMiB, 659)
  assert.equal(overlay.note, undefined, '曲线判定装得下时不再显示超预算红字')
  assert.equal(overlay.suggestedContextWindow, null)
  assert.equal(overlay.curveInterceptMiB, 5000)
  assert.equal(overlay.curveSlopeMiBPer1k, 70)
  assert.equal(overlay.fitContextWindow, 32768, '推荐最大档取曲线外推与实测上界的较小者')
})

test('probeBudgetOverlay：曲线预测仍超空闲时按曲线红字提示', () => {
  const model = { id: 'm1', gguf: 'C:/fake/m1.gguf', contextWindow: 32768, kvType: 'q8_0', parallel: 1, flashAttention: 'on', fit: false, ngl: 99, extraArgs: [] }
  const curve = { kind: 'linear', pointCount: 4, maxFeasibleContext: 32768, anchorContext: 32768, anchorMiB: 7240, interceptMiB: 5000, slopeMiBPer1k: 70, r2: 0.99, points: [] }
  const record = { curve, nativeContext: null, maxFeasibleContext: 32768, updatedAt: '2026-12-29T00:00:00.000Z' }
  const probeResults = { [probeResultsKey(model)]: record }
  const caps = { nativeContextLength: 131072 }
  const base = { weightsMiB: 4315, runtimeMiB: 709, safetyMiB: 652, kvMiB: 2304, estimatedMiB: 7980, fits: false, suggestedContextWindow: 24576 }
  // 空闲降到 7000：曲线口径 7240 仍超 240 MiB，应给出曲线红字。
  const overlay = probeBudgetOverlay(model, probeResults, caps, { basisFreeMiB: 7000 }, base)
  assert.equal(overlay.measuredByCurve, true)
  assert.equal(overlay.estimatedMiB, 7240)
  assert.equal(overlay.fits, false)
  assert.equal(overlay.headroomMiB, -240)
  assert.match(overlay.note, /预计超出空闲显存 240 MiB（按实测曲线）/)
})

test('probeBudgetOverlay：无曲线记录时返回空覆盖，预算完全走静态估算', () => {
  const model = { id: 'm1', gguf: 'C:/fake/m1.gguf', contextWindow: 32768 }
  const overlay = probeBudgetOverlay(model, {}, { nativeContextLength: 131072 }, { basisFreeMiB: 7899 }, { weightsMiB: 4315, runtimeMiB: 709, safetyMiB: 652 })
  assert.deepEqual(overlay, {})
})

test('probeBudgetOverlay：空闲未知（null/空串）不预测上下文，也不误判超出空闲显存', () => {
  const model = { id: 'm1', gguf: 'C:/fake/m1.gguf', contextWindow: 32768, kvType: 'q8_0', parallel: 1, flashAttention: 'on', fit: false, ngl: 99, extraArgs: [] }
  const curve = { kind: 'linear', pointCount: 4, maxFeasibleContext: 32768, anchorContext: 32768, anchorMiB: 7240, interceptMiB: 5000, slopeMiBPer1k: 70, r2: 0.99, points: [] }
  const record = { curve, nativeContext: null, maxFeasibleContext: 32768, updatedAt: '2026-12-29T00:00:00.000Z' }
  const probeResults = { [probeResultsKey(model)]: record }
  const base = { weightsMiB: 4315, runtimeMiB: 709, safetyMiB: 652, kvMiB: 2304, estimatedMiB: 7980, fits: null, suggestedContextWindow: null }
  for (const basis of [{ basisFreeMiB: null }, { basisFreeMiB: '' }, { basisFreeMiB: undefined }, null]) {
    const overlay = probeBudgetOverlay(model, probeResults, { nativeContextLength: 131072 }, basis, base)
    assert.equal(overlay.predictedMaxContext, null)
    assert.equal(overlay.fitContextWindow, undefined)
    assert.equal(overlay.estimatedMiB, undefined, '空闲未知时不覆盖静态预算结论')
    assert.equal(overlay.fits, undefined, '空闲未知时不能判成超预算')
    assert.equal(overlay.suggestedContextWindow, undefined)
  }
})

test('createManager：baseUrl 外部模型直连外部进程（不启动/不停止外部进程，不校验显存预算）', async (t) => {
  const server = await startFakeServer((req, res) => {
    if (req.url === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ object: 'list', data: [{ id: 'remote-qwen' }] }))
      return
    }
    res.writeHead(404)
    res.end()
  })
  t.after(() => server.close())
  const external = {
    id: 'ext',
    name: 'External',
    gguf: '',
    baseUrl: `http://127.0.0.1:${server.port}/v1`,
    contextWindow: 16384,
    maxTokens: 2048,
    vision: false,
    thinking: 'toggle',
    extraArgs: [],
  }
  const env = setup({ models: [external] })
  try {
    // 默认已视为接入，不用手动启动，可直接被 ensureRunning 路由到外部端点
    const target = await env.manager.ensureRunning('ext')
    assert.deepEqual(target, { baseUrl: `http://127.0.0.1:${server.port}/v1`, contextWindow: 16384 })
    let state = await env.manager.getState()
    assert.equal(state.models[0].external, true)
    assert.equal(state.models[0].runtime.external, true)
    assert.equal(state.models[0].runtime.state, 'running')
    assert.equal(state.models[0].budget.external, true)
    assert.equal(state.models[0].budget.fits, null)
    assert.equal(state.models[0].inLibrary, false)
    assert.deepEqual(state.engine.runningModelIds, ['ext'])

    // 停止只解除本插件接入，不调用 supervisor.stop，不再让 ensureRunning 路由
    await env.manager.stop('ext')
    assert.equal(env.events.some((e) => e[0] === 'stop'), false, '不得停止外部进程')
    await assert.rejects(() => env.manager.ensureRunning('ext'), /外部模型已在插件中停用/)
    state = await env.manager.getState()
    assert.equal(state.models[0].runtime.state, 'stopped')

    // 启动 = 探测 /v1/models 可达后重新接入，不拉起任何子进程
    const started = await env.manager.start('ext')
    assert.equal(started.state, 'running')
    assert.equal(started.external, true)
    assert.equal(env.events.some((e) => e[0] === 'start'), false, '不得启动 llama-server')
    assert.equal(server.requests.some((r) => r.method === 'GET' && r.url === '/v1/models'), true)

    // 保存外部配置不停止/不重启外部进程
    const saved = await env.manager.saveModel({ ...external, name: 'External Renamed' })
    assert.equal(saved.models[0].name, 'External Renamed')
    assert.equal(env.events.some((e) => e[0] === 'start' || e[0] === 'stop'), false)
    assert.equal(loadConfig().models[0].baseUrl, `http://127.0.0.1:${server.port}`)

    // 一键实测/移入模型库对外部模型明确拒绝
    await assert.rejects(() => env.manager.startProbe({ id: 'ext' }), /不支持一键实测/)
    await assert.rejects(() => env.manager.adoptModelToLibrary({ id: 'ext' }), /无需移入模型库/)

    // 删除外部模型只删配置
    await env.manager.deleteModel('ext', { removeFiles: true })
    assert.equal(loadConfig().models.length, 0)
    assert.equal(env.events.some((e) => e[0] === 'stop'), false)
  } finally {
    env.cleanup()
  }
})

test('createManager：外部端点不可达时 start 报错并标记错误，不影响其它外部模型', async () => {
  const external = {
    id: 'ext-dead',
    name: 'Dead External',
    gguf: '',
    baseUrl: 'http://127.0.0.1:1',
    contextWindow: 8192,
    maxTokens: 2048,
    vision: false,
    thinking: 'toggle',
    extraArgs: [],
  }
  const env = setup({ models: [external] })
  try {
    await assert.rejects(() => env.manager.start('ext-dead'), /无法连接外部服务/)
    const state = await env.manager.getState()
    assert.equal(state.models[0].runtime.state, 'error')
    assert.match(state.models[0].runtime.lastError, /无法连接外部服务/)
    await assert.rejects(() => env.manager.ensureRunning('ext-dead'), /外部模型已在插件中停用/)
    await assert.rejects(() => env.manager.tuneApply({ modelId: 'ext-dead', params: { contextWindow: 8192 } }), /外部模型/)
    const diagnosed = await env.manager.tuneDiagnose({ modelId: 'ext-dead' })
    assert.ok(diagnosed.signals.some((line) => line.includes('外部模型')))
  } finally {
    env.cleanup()
  }
})

test('probeBudgetOverlay：曲线口径下空闲连截距都不够时不沿用静态 2048 假建议，预测出的可行档才作建议', () => {
  const model = { id: 'm1', gguf: 'C:/fake/m1.gguf', contextWindow: 24576, kvType: 'q8_0', parallel: 1, flashAttention: 'on', fit: false, ngl: 99, extraArgs: [] }
  const curve = { kind: 'linear', pointCount: 4, maxFeasibleContext: 24576, anchorContext: 24576, anchorMiB: 6753, interceptMiB: 5073, slopeMiBPer1k: 70, r2: 0.99, points: [] }
  const record = { curve, nativeContext: null, maxFeasibleContext: 24576, updatedAt: '2026-12-29T00:00:00.000Z' }
  const probeResults = { [probeResultsKey(model)]: record }
  const caps = { nativeContextLength: 131072 }
  const base = { weightsMiB: 4315, runtimeMiB: 709, safetyMiB: 652, kvMiB: 1077, estimatedMiB: 6753, fits: false, suggestedContextWindow: 2048 }
  // 空闲 1148 < 截距 5073：曲线预测不出任何可行档 → 建议必须为 null（不能把静态 2048 端出去，前端最小档是 4K）
  const low = probeBudgetOverlay(model, probeResults, caps, { basisFreeMiB: 1148 }, base)
  assert.equal(low.fits, false)
  assert.equal(low.suggestedContextWindow, null)
  // 空闲 6500：曲线预测 (6500-5073)/70*1024≈20884 → 吸附候选档 20480，建议应走曲线口径而非静态 2048
  const mid = probeBudgetOverlay(model, probeResults, caps, { basisFreeMiB: 6500 }, base)
  assert.equal(mid.fits, false)
  assert.equal(mid.suggestedContextWindow, 20480)
})
