// 独立单测 lib/manager.js：不经过 apply() / bridge，直接验证 manager 契约与副作用。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { loadLib, makeTempDir, removeDir } from './helpers.mjs'

const { createManager } = await loadLib('manager.js')
const { ERROR_CODES } = await loadLib('error-codes.js')
const { logPath, loadConfig } = await loadLib('store.js')

function setup(fixture = {}) {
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

test('createManager：start 切换模型时先停其它运行中的模型，再启动目标模型', async () => {
  const m1 = { id: 'm1', name: 'Model 1', gguf: 'C:/fake/m1.gguf', contextWindow: 8192, maxTokens: 2048, vision: false, thinking: 'toggle', extraArgs: [] }
  const m2 = { ...m1, id: 'm2', name: 'Model 2', gguf: 'C:/fake/m2.gguf' }
  const env = setup({ models: [m1, m2] })
  try {
    env.runtimes.m1 = { state: 'running', pid: 4242, port: 18080, contextWindow: 8192 }
    const rt = await env.manager.start('m2')
    assert.equal(rt.state, 'running')
    assert.equal(env.runtimes.m1.state, 'stopped')
    assert.deepEqual(env.events.filter((e) => e[0] === 'stop' || e[0] === 'start'), [
      ['stop', 'm1'],
      ['start', 'm2'],
    ])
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
