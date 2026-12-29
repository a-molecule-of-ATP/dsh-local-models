// supervisor 生命周期事件：started / stopped / crashed / start-failed 与 probe/recordHistory 标记。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { loadLib, makeTempDir, removeDir, delay } from './helpers.mjs'

const { createSupervisor, buildLaunchArgs } = await loadLib('supervisor.js')

function setup(t) {
  const dir = makeTempDir('dsh-lm-supervisor-')
  process.env.DSH_LOCAL_MODELS_STATE_DIR = dir
  t.after(() => {
    if (process.env.DSH_LOCAL_MODELS_STATE_DIR === dir) delete process.env.DSH_LOCAL_MODELS_STATE_DIR
    removeDir(dir)
  })
  const engine = path.join(dir, 'llama-server.exe')
  fs.writeFileSync(engine, 'fake', 'utf8')
  const gguf = path.join(dir, 'model.gguf')
  fs.writeFileSync(gguf, 'fake gguf', 'utf8')
  const model = {
    id: 'm1', name: 'Model 1', gguf, mmproj: null, contextWindow: 4096, maxTokens: 1024,
    vision: false, thinking: 'none', kvType: 'q8_0', parallel: 1, flashAttention: 'on', ngl: 99, extraArgs: [],
  }
  const events = []
  const children = []
  const servers = []
  const spawnImpl = (exe, args) => {
    const portIndex = args.indexOf('--port')
    const port = Number(args[portIndex + 1])
    const child = new EventEmitter()
    child.pid = null
    child.exitCode = null
    child.stdout = new PassThrough()
    child.stderr = new PassThrough()
    const server = http.createServer((req, res) => {
      if (req.url === '/v1/models') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ data: [{ id: 'm1' }] }))
        return
      }
      res.writeHead(404)
      res.end()
    })
    server.listen(port, '127.0.0.1')
    servers.push(server)
    child._server = server
    child._args = args
    child._exe = exe
    children.push(child)
    return child
  }
  t.after(async () => {
    for (const server of servers) {
      try { server.closeAllConnections?.() } catch { /* ignore */ }
      await new Promise((resolve) => server.close(() => resolve()))
    }
  })
  const supervisor = createSupervisor({
    getEnginePath: () => engine,
    onCalibration: null,
    onLifecycle: (event) => events.push(event),
    spawnImpl,
  })
  return { dir, engine, model, events, children, supervisor }
}

test('supervisor：启动成功后发 started，正常停止发 stopped 且只发一次', async (t) => {
  const env = setup(t)
  const rt = await env.supervisor.start(env.model, { origin: 'manual' })
  assert.equal(rt.state, 'running')
  assert.equal(env.events.length, 1)
  const started = env.events[0]
  assert.equal(started.type, 'started')
  assert.equal(started.modelId, 'm1')
  assert.equal(started.origin, 'manual')
  assert.equal(started.recordHistory, true)
  assert.equal(typeof started.at, 'number')
  assert.equal(started.peakVramMiB, null)
  assert.equal(started.model.contextWindow, 4096)

  await env.supervisor.stop('m1', 'idle')
  assert.deepEqual(env.events.map((e) => e.type), ['started', 'stopped'])
  assert.equal(env.events[1].reason, 'idle')
  assert.equal(env.events[1].modelId, 'm1')
  // 重复停止不应重复发事件
  await env.supervisor.stop('m1', 'user')
  assert.equal(env.events.filter((e) => e.type === 'stopped').length, 1)
})

test('supervisor：运行中进程意外退出发 crashed（带 code/signal/error）；其后 stop 不再补发 stopped', async (t) => {
  const env = setup(t)
  await env.supervisor.start(env.model)
  const child = env.children[0]
  child.exitCode = 137
  child.emit('exit', 137, null)
  const crashed = env.events.find((e) => e.type === 'crashed')
  assert.ok(crashed, '应发出 crashed 事件')
  assert.equal(crashed.modelId, 'm1')
  assert.equal(crashed.code, 137)
  assert.equal(crashed.signal, null)
  assert.match(crashed.error, /意外退出/)
  assert.match(crashed.error, /code=137/)
  assert.equal(env.supervisor.snapshot('m1').state, 'error')

  await env.supervisor.stop('m1', 'user')
  assert.equal(env.events.filter((e) => e.type === 'stopped').length, 0, '崩溃后 stop 不应补发 stopped')
})

test('supervisor：启动失败发 start-failed（引擎缺失/模型缺失）；probe 运行 recordHistory=false', async (t) => {
  const env = setup(t)
  await assert.rejects(
    () => env.supervisor.start({ ...env.model, id: 'nofile', gguf: path.join(env.dir, 'missing.gguf') }),
    /找不到模型文件/,
  )
  assert.equal(env.events.length, 1)
  assert.equal(env.events[0].type, 'start-failed')
  assert.equal(env.events[0].modelId, 'nofile')
  assert.equal(env.events[0].recordHistory, true)
  assert.match(env.events[0].error, /找不到模型文件/)

  // probe：不写性能历史
  await assert.rejects(
    () => env.supervisor.start({ ...env.model, id: 'probe-bad', gguf: path.join(env.dir, 'missing2.gguf') }, { origin: 'probe' }),
    /找不到模型文件/,
  )
  const probeFail = env.events.at(-1)
  assert.equal(probeFail.type, 'start-failed')
  assert.equal(probeFail.origin, 'probe')
  assert.equal(probeFail.recordHistory, false)

  const ok = await env.supervisor.start({ ...env.model, id: 'probe-ok' }, { origin: 'probe' })
  assert.equal(ok.state, 'running')
  const probeStarted = env.events.at(-1)
  assert.equal(probeStarted.type, 'started')
  assert.equal(probeStarted.origin, 'probe')
  assert.equal(probeStarted.recordHistory, false)
  await env.supervisor.stop('probe-ok', 'probe')
  const probeStopped = env.events.at(-1)
  assert.equal(probeStopped.type, 'stopped')
  assert.equal(probeStopped.reason, 'probe')
  assert.equal(probeStopped.recordHistory, false)
})

test('supervisor：stopAll 透传 reason 并逐个收尾；launch args 中的端口与模型/上下文正确', async (t) => {
  const env = setup(t)
  assert.ok(buildLaunchArgs({ ...env.model, extraArgs: ['--no-mmap'] }, 18080).includes('--no-mmap'))
  await env.supervisor.start({ ...env.model, id: 'a' })
  await env.supervisor.start({ ...env.model, id: 'b' })
  const args = env.children[0]._args
  const portIndex = args.indexOf('--port')
  assert.equal(args[args.indexOf('-m') + 1], env.model.gguf)
  assert.equal(args[args.indexOf('-c') + 1], '4096')
  assert.ok(Number(args[portIndex + 1]) > 0)
  await env.supervisor.stopAll('shutdown')
  const stopped = env.events.filter((e) => e.type === 'stopped')
  assert.equal(stopped.length, 2)
  assert.ok(stopped.every((e) => e.reason === 'shutdown'))
  assert.deepEqual(env.supervisor.listRuntime().a.state, 'stopped')
  assert.deepEqual(env.supervisor.listRuntime().b.state, 'stopped')
})