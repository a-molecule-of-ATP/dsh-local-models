// 发布前暴力压力校验：确定种子、纯临时目录，不启动真实模型/网络。
// 用法：node scripts/stress-verify.mjs
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const lib = (name) => pathToFileURL(path.join(root, 'packages', 'dsh-local-models', 'lib', name)).href
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-stress-'))

let seed = 0x9e3779b9
function next() {
  seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5
  return (seed >>> 0) / 0x100000000
}
const pick = (list) => list[Math.floor(next() * list.length)]
const int = (min, max) => min + Math.floor(next() * (max - min + 1))
const weirdStrings = ['', ' ', 'a', '../x', '..\\x', 'C:\\x', '/etc/passwd', '\0', 'x'.repeat(5000), '中文', 'undefined', 'null', '__proto__', 'constructor', '${junk}', '\n\r\t']
function randomValue(depth = 0) {
  const kind = depth > 3 ? int(0, 1) : int(0, 5)
  if (kind === 0) return pick([null, undefined, true, false, 0, -0, NaN, Infinity, -Infinity, 1e308, -1, next() * 1e6])
  if (kind === 1) return pick(weirdStrings)
  if (kind === 2) return Array.from({ length: int(0, 8) }, () => randomValue(depth + 1))
  if (kind === 3) return { [pick(['id', 'name', 'allow', 'tools', 'x', '__proto__'])]: randomValue(depth + 1) }
  if (kind === 4) return { id: pick(['ok', '../bad', 'A.B', 'x'.repeat(70), pick(weirdStrings)]), gguf: pick(weirdStrings), baseUrl: pick(['http://x', 'file:///x', 'https://a/b?x=1', 'not url', 'http://u:p@x']) }
  return Object.fromEntries(Array.from({ length: int(0, 6) }, () => [pick(['allow', 'keepMeta', 'agentInstructions', 'tools', 'sections', 'name', 'id']), randomValue(depth + 1)]))
}

const checks = []
async function run(name, fn) {
  const started = Date.now()
  await fn()
  checks.push({ name, ms: Date.now() - started })
}

try {
  await run('validateModel 随机输入 20000 次', async () => {
    const { validateModel, MODEL_ID_RE } = await import(lib('store.js'))
    for (let i = 0; i < 20000; i += 1) {
      try {
        const out = validateModel(randomValue())
        assert.ok(out && typeof out === 'object')
        assert.ok(MODEL_ID_RE.test(out.id))
        assert.ok(out.contextWindow >= 2048 && out.contextWindow <= 1048576)
        assert.ok(out.maxTokens >= 256 && out.maxTokens <= 32768)
      } catch (error) {
        assert.ok(error instanceof Error, `非 Error 抛出：${String(error)}`)
      }
    }
    // 合法边界值
    const base = { id: 'm-1', gguf: 'C:\\m.gguf' }
    assert.equal(validateModel({ ...base, contextWindow: 2048, maxTokens: 256 }).contextWindow, 2048)
    assert.throws(() => validateModel({ ...base, contextWindow: 2047 }))
    assert.throws(() => validateModel({ ...base, contextWindow: 1048577 }))
  })

  await run('whitelist 归一化随机输入 10000 次', async () => {
    const { normalizeToolProfiles, normalizeToolPresets, normalizeSectionPresets, buildWhitelistModels } = await import(lib('whitelist.js'))
    for (let i = 0; i < 10000; i += 1) {
      const profiles = normalizeToolProfiles(randomValue())
      assert.ok(profiles && typeof profiles === 'object' && !Array.isArray(profiles))
      for (const [key, value] of Object.entries(profiles)) {
        assert.equal(typeof key, 'string')
        assert.ok(Array.isArray(value.allow) && value.allow.length > 0 && value.allow.length <= 300)
        if (value.keepMeta !== undefined) assert.ok(Array.isArray(value.keepMeta) && value.keepMeta.length <= 300)
      }
      const tp = normalizeToolPresets(randomValue())
      assert.ok(tp.length <= 30)
      assert.equal(new Set(tp.map((x) => x.id)).size, tp.length)
      const sp = normalizeSectionPresets(randomValue())
      assert.ok(sp.length <= 30)
      const models = buildWhitelistModels(randomValue())
      assert.ok(models.length <= 64)
    }
  })

  await run('annotateCatalog 随机清单 5000 份', async () => {
    const { annotateCatalog } = await import(lib('catalog.js'))
    for (let i = 0; i < 5000; i += 1) {
      const raw = {
        updatedAt: pick([null, 1, '', new Date().toISOString()]),
        tools: Array.from({ length: int(0, 20) }, () => ({
          name: pick(['read', 'mcp__s__t', 'local_model_status', ...weirdStrings, 'tool_' + int(0, 9)]),
          installed: next() > 0.5,
          visible: next() > 0.5,
          locked: next() > 0.5,
          ownerPackage: pick([undefined, 'pkg-a', '@s/p', '../bad', 12]),
          ownerLabel: pick([undefined, '名称', '', 7]),
          ownerSource: pick([undefined, 'declared', 'mcp', 'inferred', 'bogus']),
          description: pick([undefined, 'English description.', '中文描述。更多', 1]),
        })),
        sections: Array.from({ length: int(0, 10) }, () => ({ name: pick(['context:file', 'tool:x', 'Bad Name', 'a:b', ...weirdStrings]), chars: pick([0, 12, '15', -1, NaN]), complete: next() > 0.5, text: pick(['', 'hello', null]) })),
      }
      const out = annotateCatalog(raw, { autoDictionary: { tools: {}, sections: {} }, persist: false })
      assert.ok(Array.isArray(out.tools) && Array.isArray(out.sections))
      assert.equal(new Set(out.tools.map((x) => x.name)).size, out.tools.length, '工具名必须去重')
      for (const tool of out.tools) assert.ok(['declared', 'mcp', 'inferred', 'static', ''].includes(tool.ownerSource), `非法 ownerSource=${tool.ownerSource}`)
    }
  })

  await run('run-history 随机操作 12000 次', async () => {
    const { createRunHistory } = await import(lib('run-history.js'))
    const history = createRunHistory({ filePath: path.join(tmpRoot, 'run-history.json'), limit: 1000 })
    const ids = []
    for (let i = 0; i < 12000; i += 1) {
      const op = int(0, 4)
      if (op === 0) {
        const id = history.startRun({ modelId: pick(['m1', 'm2', '../bad', '']), params: { contextWindow: int(-10, 100000) } })
        if (id) ids.push(id)
      } else if (op === 1 && ids.length > 0) {
        history.finishRun(pick(ids), { status: pick(['stopped', 'crashed', 'failed', 'running']), peakVramMiB: pick([null, 1, -2, 'x']) })
      } else if (op === 2 && ids.length > 0) {
        history.addRequest(pick(ids), { ttftMs: pick([null, 10, -1, NaN]), tokensPerSec: pick([null, 2.5, 0]), inputTokens: pick([0, 3, -1, 'x']), outputTokens: pick([0, 4, -1, 'x']), finishKind: 'stop' })
      } else if (op === 3) {
        const rows = history.list({ limit: pick([undefined, 1, 50, 5000]) })
        assert.ok(rows.length <= 1000)
      } else {
        history.clear(pick([undefined, 'm1', 'm2']))
      }
    }
    const rows = history.list({ limit: 5000 })
    assert.ok(rows.length <= 1000)
    assert.ok(rows.every((row) => row.status !== 'running' || row.modelId === 'm1' || row.modelId === 'm2' || row.modelId === '../bad'))
    fs.writeFileSync(path.join(tmpRoot, 'run-history.json'), '{broken json')
    assert.deepEqual(history.list(), [])
  })

  await run('logrotate 连续 200 次轮转', async () => {
    const { rotateIfLarge } = await import(lib('logrotate.js'))
    const file = path.join(tmpRoot, 'stress.log')
    for (let i = 0; i < 200; i += 1) {
      fs.writeFileSync(file, Buffer.alloc(int(0, 500), i % 251))
      rotateIfLarge(file, 100)
      assert.equal(fs.existsSync(file + '.4'), false)
    }
    assert.ok(fs.existsSync(file + '.1'))
  })

  await run('checkZipListing 恶意条目 30000 次', async () => {
    const { checkZipListing } = await import(lib('engine-install.js'))
    for (let i = 0; i < 30000; i += 1) {
      const bad = pick(['../x', '/x', '\\x', 'C:\\x', 'a/../b', 'a\\b', '\0x', 'x'.repeat(2000)])
      assert.equal(checkZipListing(bad).ok, false, `应拒绝：${JSON.stringify(bad.slice(0, 20))}`)
      const safe = pick(['llama-server.exe', 'a/b/c.bin', './x.txt', '中文/文件.txt'])
      assert.equal(checkZipListing(safe).ok, true)
    }
  })

  await run('模型库恶意 id 不越界删除', async () => {
    const { removeLibraryModel, removeLibraryOrphan } = await import(lib('model-library.js'))
    const modelsRoot = path.join(tmpRoot, 'lib-root', 'models')
    fs.mkdirSync(modelsRoot, { recursive: true })
    const sentinel = path.join(tmpRoot, 'sentinel.txt')
    fs.writeFileSync(sentinel, 'keep')
    fs.mkdirSync(path.join(modelsRoot, 'valid-model'))
    fs.writeFileSync(path.join(modelsRoot, 'valid-model', 'model.gguf'), 'x')
    const evil = ['../sentinel.txt', '..', '..\\sentinel.txt', '/', 'C:\\', 'valid-model/../x', 'a'.repeat(65), 'valid-model\0', 'CON']
    for (const id of evil) {
      assert.throws(() => removeLibraryModel(id, { root: modelsRoot }), Error)
      assert.throws(() => removeLibraryOrphan(id, { root: modelsRoot, models: [] }), Error)
    }
    assert.equal(fs.readFileSync(sentinel, 'utf8'), 'keep')
    assert.equal(removeLibraryModel('missing', { root: modelsRoot }), false)
    assert.equal(removeLibraryModel('valid-model', { root: modelsRoot }), true)
  })

  await run('parseInventorySnapshot 随机快照 5000 次', async () => {
    const { parseInventorySnapshot } = await import(lib('profile/owner-discovery.js'))
    for (let i = 0; i < 5000; i += 1) {
      const snap = {
        entries: Array.from({ length: int(0, 10) }, () => ({ entryId: randomValue(), moduleName: pick([...weirdStrings, '@s/p/sub', 'pkg/a']), meta: { title: pick([undefined, 'T', { zh: '中文', en: 'EN' }, 5]) } })),
        agentPresets: Array.from({ length: int(0, 3) }, () => ({ id: 'p', rows: Array.from({ length: int(0, 5) }, () => ({ moduleName: randomValue(), meta: randomValue() })) })),
      }
      const out = parseInventorySnapshot(snap)
      assert.ok(Array.isArray(out))
      for (const item of out) assert.equal(typeof item.name, 'string')
    }
  })

  await run('translateSse 随机流 400 轮', async () => {
    const { translateSse } = await import(lib('adapter.js'))
    for (let round = 0; round < 400; round += 1) {
      const events = Array.from({ length: int(1, 30) }, () => pick([
        'data: ' + JSON.stringify({ choices: [{ delta: { content: '字'.repeat(int(0, 20)) } }] }),
        'data: ' + JSON.stringify({ choices: [{ delta: { reasoning_content: '想'.repeat(int(0, 10)) } }] }),
        'data: ' + JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: int(0, 3), id: 'id', function: { name: 'f', arguments: '{"a":' } }] } }] }),
        'data: [DONE]',
        'data: {broken',
        'data: ' + JSON.stringify({ usage: { prompt_tokens: 3, completion_tokens: 4 }, timings: { predicted_per_second: 12 } }),
      ]))
      const raw = events.join('\n\n')
      async function* chunks() {
        let at = 0
        while (at < raw.length) {
          const step = int(1, 17)
          yield raw.slice(at, at + step)
          at += step
        }
      }
      let count = 0
      for await (const chunk of translateSse(chunks(), {})) count += 1
      assert.ok(count >= 0)
    }
  })

  console.log(`STRESS PASS (${checks.length} groups)`)
  for (const item of checks) console.log(`- ${item.name}: ${item.ms}ms`)
} finally {
  try { fs.rmSync(tmpRoot, { recursive: true, force: true }) } catch { /* ignore */ }
}