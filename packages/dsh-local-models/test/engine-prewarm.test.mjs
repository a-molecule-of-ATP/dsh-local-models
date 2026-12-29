import test from 'node:test'
import assert from 'node:assert/strict'
import { prewarmEngine } from '../lib/engine-prewarm.js'

test('prewarmEngine：优先 --list-devices 预热后端；失败回退 --version；仅运行引擎不加载模型', async () => {
  const calls = []
  const ok = await prewarmEngine('C:/engine/llama-server.exe', {
    run: async (exe, args) => {
      calls.push([exe, args])
      return { error: null, stdout: 'CUDA0: NVIDIA', stderr: '' }
    },
  })
  assert.equal(ok.ok, true)
  assert.equal(ok.mode, 'list-devices')
  assert.deepEqual(calls, [['C:/engine/llama-server.exe', ['--list-devices']]])

  const fallbackCalls = []
  const fallback = await prewarmEngine('/opt/llama-server', {
    run: async (exe, args) => {
      fallbackCalls.push(args)
      if (args[0] === '--list-devices') return { error: new Error('unknown option') }
      return { error: null, stdout: 'version: 1.0', stderr: '' }
    },
  })
  assert.equal(fallback.ok, true)
  assert.equal(fallback.mode, 'version')
  assert.deepEqual(fallbackCalls, [['--list-devices'], ['--version']])

  const failed = await prewarmEngine('/missing/llama-server', {
    run: async () => ({ error: new Error('ENOENT') }),
  })
  assert.equal(failed.ok, false)
  assert.equal(failed.mode, 'version')
  assert.match(failed.error, /ENOENT/)
  assert.equal((await prewarmEngine('')).ok, false)
})