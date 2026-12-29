// Validation and persistence tests for lib/store.js (validateModel / loadConfig / saveConfig).
// All persistence happens in a per-test temp directory via DSH_LOCAL_MODELS_STATE_DIR.
import test, { beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { loadLib, makeTempDir, removeDir } from './helpers.mjs'

const {
  validateModel,
  loadConfig,
  saveConfig,
  normalizeToolProfiles,
  normalizeToolPresets,
  normalizeSectionPresets,
} = await loadLib('store.js')

let previousStateDir
let tempStateDir

beforeEach(() => {
  previousStateDir = process.env.DSH_LOCAL_MODELS_STATE_DIR
  tempStateDir = makeTempDir('dsh-local-models-store-')
  process.env.DSH_LOCAL_MODELS_STATE_DIR = tempStateDir
})

afterEach(() => {
  if (previousStateDir === undefined) delete process.env.DSH_LOCAL_MODELS_STATE_DIR
  else process.env.DSH_LOCAL_MODELS_STATE_DIR = previousStateDir
  if (tempStateDir) removeDir(tempStateDir)
})

const validModel = {
  id: 'qwen3.5-4b',
  name: 'Qwen3.5 4B 视觉',
  gguf: 'C:/models/qwen3.5-4b.gguf',
  mmproj: 'C:/models/qwen3.5-4b-mmproj.gguf',
  contextWindow: 32768,
  maxTokens: 4096,
  vision: true,
  thinking: 'toggle',
  profileId: 'vision-ocr',
  ngl: 80,
  fit: false,
  flashAttention: 'on',
  kvType: 'q8_0',
  parallel: 1,
  imageMinTokens: null,
  imageMaxTokens: null,
  extraArgs: ['--no-mmap', '--flash-attn'],
}

function expectThrows(input, pattern, label) {
  assert.throws(() => validateModel(input), (error) => error instanceof Error && error.message.length > 0, label)
  if (pattern) {
    assert.throws(() => validateModel(input), pattern, label)
  }
}

test('validateModel：完整合法模型规范化并保留全部字段', () => {
  const model = validateModel({ ...validModel, gguf: `  ${validModel.gguf}  ` })
  assert.deepEqual(model, { ...validModel, gguf: validModel.gguf })
})

test('validateModel：最小模型补全默认值', () => {
  const model = validateModel({ id: 'mini', gguf: 'C:/models/mini.gguf' })
  assert.equal(model.id, 'mini')
  assert.equal(model.name, 'mini')
  assert.equal(model.gguf, 'C:/models/mini.gguf')
  assert.equal(model.mmproj, null)
  assert.equal(model.vision, false)
  assert.equal(model.thinking, 'toggle')
  assert.equal(model.profileId, 'text-code')
  assert.equal(model.ngl, 99)
  assert.equal(model.fit, false)
  assert.equal(model.flashAttention, 'on')
  assert.equal(model.kvType, 'q8_0')
  assert.equal(model.parallel, 1)
  assert.equal(model.imageMinTokens, null)
  assert.equal(model.imageMaxTokens, null)
  assert.deepEqual(model.extraArgs, [])
  assert.ok(Number.isInteger(model.contextWindow) && model.contextWindow > 0)
  assert.ok(Number.isInteger(model.maxTokens) && model.maxTokens > 0)
  assert.ok(model.maxTokens <= model.contextWindow)
})

test('validateModel：mmproj 为空串/空白/省略都归一为 null', () => {
  for (const mmproj of [undefined, null, '', '   ']) {
    const model = validateModel({ id: 'm1', gguf: 'C:/m/1.gguf', mmproj })
    assert.equal(model.mmproj, null, `mmproj=${JSON.stringify(mmproj)}`)
  }
  assert.equal(validateModel({ id: 'm1', gguf: 'C:/m/1.gguf', mmproj: ' C:/m/p.gguf ' }).mmproj, 'C:/m/p.gguf')
})

test('validateModel：合法 id 边界（1 字符、64 字符、点/下划线/短横线）', () => {
  for (const id of ['a', 'A', '0', '0start', 'qwen3.5-4b', 'A_1.b-c', 'a'.repeat(64)]) {
    assert.equal(validateModel({ id, gguf: 'C:/m/x.gguf' }).id, id)
  }
})

test('validateModel：拒绝非法 id', () => {
  const badIds = ['', '   ', 'bad id', '-leading', '.leading', '_leading', 'a/b', 'a\\b', 'a:b', 'a b', '模型', 'a'.repeat(65), 'CON', 'con', 'NUL', 'COM1', 'LPT9', 'CON.txt', 'foo.', 'a..']
  for (const id of badIds) {
    expectThrows({ id, gguf: 'C:/m/x.gguf' }, undefined, `id=${JSON.stringify(id)}`)
  }
  expectThrows({ gguf: 'C:/m/x.gguf' }, undefined, '缺少 id')
  expectThrows(null, undefined, 'null 输入')
  expectThrows([], undefined, '数组输入')
  expectThrows('model', undefined, '字符串输入')
})

test('validateModel：拒绝非法 thinking，接受 toggle/always/none', () => {
  for (const thinking of ['toggle', 'always', 'none']) {
    assert.equal(validateModel({ id: 'm1', gguf: 'C:/m/1.gguf', thinking }).thinking, thinking)
  }
  for (const thinking of ['auto', 'TOGGLE', 'Always', 'off', 'true', '', 'null']) {
    expectThrows({ id: 'm1', gguf: 'C:/m/1.gguf', thinking }, undefined, `thinking=${JSON.stringify(thinking)}`)
  }
})

test('validateModel：拒绝空 gguf / 缺失 gguf / 非对象', () => {
  for (const gguf of [undefined, null, '', '   ']) {
    expectThrows({ id: 'm1', gguf }, undefined, `gguf=${JSON.stringify(gguf)}`)
  }
  expectThrows({ id: 'm1' }, undefined, '缺 gguf')
})

test('validateModel：extraArgs 只接受数组且每个参数以 - 开头', () => {
  assert.deepEqual(validateModel({ id: 'm1', gguf: 'C:/m/1.gguf', extraArgs: ['--no-mmap'] }).extraArgs, ['--no-mmap'])
  assert.deepEqual(validateModel({ id: 'm1', gguf: 'C:/m/1.gguf', extraArgs: ['--no-mmap', '', '   '] }).extraArgs, ['--no-mmap'])
  expectThrows({ id: 'm1', gguf: 'C:/m/1.gguf', extraArgs: '--no-mmap' }, undefined, 'extraArgs 非数组')
  expectThrows({ id: 'm1', gguf: 'C:/m/1.gguf', extraArgs: ['threads'] }, undefined, '不以 - 开头的值')
  expectThrows({ id: 'm1', gguf: 'C:/m/1.gguf', extraArgs: [8] }, undefined, '数字参数')
})

test('validateModel：拒绝非正的 contextWindow / maxTokens', () => {
  for (const contextWindow of [0, -1, -32768]) {
    expectThrows({ id: 'm1', gguf: 'C:/m/1.gguf', contextWindow }, undefined, `contextWindow=${contextWindow}`)
  }
  for (const maxTokens of [0, -1, -4096]) {
    expectThrows({ id: 'm1', gguf: 'C:/m/1.gguf', maxTokens }, undefined, `maxTokens=${maxTokens}`)
  }
})

test('loadConfig：目录/文件不存在时返回默认配置', () => {
  const config = loadConfig()
  assert.deepEqual(config, {
    version: 1,
    enginePath: '',
    idleMinutes: 10,
    autoStartOnRequest: true,
    prewarmEngine: true,
    models: [],
    toolProfiles: {},
    toolPresets: [],
    sectionPresets: [],
  })
})

test('saveConfig/loadConfig：临时目录往返一致，写入 <stateDir>/config.json 且无临时文件残留', () => {
  const config = {
    version: 1,
    enginePath: 'D:/llama-poc/engine/llama-server.exe',
    idleMinutes: 15,
    autoStartOnRequest: false,
    prewarmEngine: true,
    models: [
      validModel,
      {
        id: 'text-7b',
        name: 'Text 7B',
        gguf: 'C:/models/text-7b.gguf',
        mmproj: null,
        contextWindow: 8192,
        maxTokens: 2048,
        vision: false,
        thinking: 'always',
        profileId: 'text-code',
        ngl: 99,
        fit: false,
        flashAttention: 'on',
        kvType: 'q8_0',
        parallel: 1,
        imageMinTokens: null,
        imageMaxTokens: null,
        extraArgs: [],
      },
    ],
    toolProfiles: {},
    toolPresets: [],
    sectionPresets: [],
  }
  const saved = saveConfig(config)
  assert.deepEqual(saved, config)

  const file = path.join(tempStateDir, 'config.json')
  assert.equal(fs.existsSync(file), true, 'config.json 应写入 DSH_LOCAL_MODELS_STATE_DIR')
  const onDisk = JSON.parse(fs.readFileSync(file, 'utf8'))
  assert.deepEqual(onDisk, config)

  const leftovers = fs.readdirSync(tempStateDir).filter((name) => name !== 'config.json')
  assert.deepEqual(leftovers, [], '原子写不应留下临时文件')

  const loaded = loadConfig()
  assert.deepEqual(loaded, config)
})

test('saveConfig 覆盖旧配置：第二次保存后只保留新内容', () => {
  saveConfig({
    version: 1,
    enginePath: 'D:/a/llama-server.exe',
    idleMinutes: 10,
    autoStartOnRequest: true,
    models: [validModel, { ...validModel, id: 'second-model' }],
  })
  const next = saveConfig({ version: 1, enginePath: 'D:/b/llama-server.exe', idleMinutes: 0, autoStartOnRequest: false, models: [] })
  assert.deepEqual(loadConfig(), next)
  assert.equal(loadConfig().models.length, 0)
  assert.equal(loadConfig().enginePath, 'D:/b/llama-server.exe')
  assert.deepEqual(fs.readdirSync(tempStateDir).filter((name) => name !== 'config.json'), [])
})

test('loadConfig：config.json 损坏时安全退回默认配置而不抛异常', () => {
  fs.writeFileSync(path.join(tempStateDir, 'config.json'), '{ this is not json', 'utf8')
  const config = loadConfig()
  assert.equal(config.version, 1)
  assert.deepEqual(config.models, [])
})

test('loadConfig：磁盘上的非法模型条目被跳过，合法条目保留', () => {
  const onDisk = {
    version: 1,
    enginePath: 'D:/engine/llama-server.exe',
    idleMinutes: 5,
    autoStartOnRequest: false,
    models: [validModel, { id: 'bad id', gguf: 'C:/m/x.gguf' }, { id: 'ok-2', gguf: 'C:/m/2.gguf', thinking: 'none' }],
  }
  fs.writeFileSync(path.join(tempStateDir, 'config.json'), JSON.stringify(onDisk), 'utf8')
  const config = loadConfig()
  assert.deepEqual(config.models.map((m) => m.id), [validModel.id, 'ok-2'])
  assert.equal(config.enginePath, 'D:/engine/llama-server.exe')
  assert.equal(config.idleMinutes, 5)
  assert.equal(config.autoStartOnRequest, false)
})

test('normalizeToolProfiles：接受任意合法工具名（不再限定 9 项）；空 allow 丢弃；支持显式空 keepMeta', () => {
  const out = normalizeToolProfiles({
    'deepseek-r1-8b': {
      allow: ['read', 'web_fetch', 'read', 'bash', 'cua_run_code', '', 'bad name', 'glob'],
      keepMeta: ['context:file-reference', 'BAD NAME', 'context:file-reference'],
    },
    'qwen3.5-4b': { allow: [], keepMeta: ['context:file-reference'] },
    'qwen3.5-9b': { allow: ['skill', 'dsh_browser_click', 'mcp__github__search'], keepMeta: [] },
    'unknown-model': { allow: ['read'] },
  })
  assert.deepEqual(out, {
    'deepseek-r1-8b': {
      allow: ['read', 'web_fetch', 'bash', 'cua_run_code', 'glob'],
      keepMeta: ['context:file-reference'],
    },
    'qwen3.5-9b': {
      allow: ['skill', 'dsh_browser_click', 'mcp__github__search'],
      keepMeta: [],
    },
    'unknown-model': { allow: ['read'] },
  })
  // 传入已配置 id 白名单时，未配置模型的覆盖丢弃；非法 id 始终丢弃
  assert.deepEqual(normalizeToolProfiles({
    'qwen3.5-4b': { allow: ['read'] },
    'custom-model': { allow: ['grep'] },
    'bad id': { allow: ['grep'] },
  }, new Set(['qwen3.5-4b', 'custom-model'])), {
    'qwen3.5-4b': { allow: ['read'] },
    'custom-model': { allow: ['grep'] },
  })
  // 非数组 keepMeta 表示没有覆盖，不写入该字段
  assert.deepEqual(normalizeToolProfiles({ 'qwen3.5-9b': { allow: ['read'], keepMeta: 'nope' } }), {
    'qwen3.5-9b': { allow: ['read'] },
  })
})

test('normalizeToolProfiles：工具数量上限 300 且去重', () => {
  const many = Array.from({ length: 400 }, (_, index) => `tool_${index}`)
  const out = normalizeToolProfiles({ 'qwen3.5-4b': { allow: many } })
  assert.equal(out['qwen3.5-4b'].allow.length, 300)
  assert.equal(out['qwen3.5-4b'].allow[0], 'tool_0')
  assert.equal(out['qwen3.5-4b'].allow[299], 'tool_299')
})

test('normalizeToolPresets / normalizeSectionPresets：校验、同名覆盖、无效项丢弃、补齐 id', () => {
  const tools = normalizeToolPresets([
    { id: 'tp-a', name: '  代码审查  ', tools: ['read', 'grep', 'read', 'bad name'] },
    { id: 'tp-b', name: '代码审查', tools: ['read', 'glob'] }, // 同名覆盖，后者生效
    { id: 'tp-c', name: '空工具', tools: [] },
    { id: '', name: '无 id', tools: ['read'] },
    { id: 'bad id!', name: '坏 id', tools: ['bash'] },
    { id: 'tp-e', name: 'x'.repeat(33), tools: ['read'] },
    null,
    { id: 'tp-f', name: '   ', tools: ['read'] },
  ])
  assert.equal(tools.length, 3)
  assert.deepEqual(tools[0], { id: 'tp-b', name: '代码审查', tools: ['read', 'glob'] })
  assert.match(tools[1].id, /^tp-[0-9a-z]+$/)
  assert.deepEqual({ ...tools[1], id: '' }, { id: '', name: '无 id', tools: ['read'] })
  assert.match(tools[2].id, /^tp-[0-9a-z]+$/)
  assert.deepEqual({ ...tools[2], id: '' }, { id: '', name: '坏 id', tools: ['bash'] })
  assert.notEqual(tools[1].id, tools[2].id)

  const sections = normalizeSectionPresets([
    { id: 'sp-1', name: '轻量', sections: ['context:file-reference', 'tool:goal', 'tool:goal', 'BAD'] },
    { id: 'sp-2', name: '全部撤回', sections: [] },
  ])
  assert.deepEqual(sections, [
    { id: 'sp-1', name: '轻量', sections: ['context:file-reference', 'tool:goal'] },
  ])
  assert.deepEqual(normalizeToolPresets('nope'), [])
  assert.deepEqual(normalizeSectionPresets(null), [])
})

test('saveConfig/loadConfig：toolProfiles 往返一致', () => {
  const toolProfiles = { 'deepseek-r1-8b': { allow: ['read', 'grep'] } }
  saveConfig({ ...loadConfig(), toolProfiles })
  assert.deepEqual(loadConfig().toolProfiles, toolProfiles)
})


test('validateModel：profileId 已知映射、自定义默认推导与非法值拒绝', () => {
  assert.equal(validateModel({ id: 'deepseek-r1-8b', gguf: 'C:/m/r1.gguf' }).profileId, 'long-reason')
  assert.equal(validateModel({ id: 'qwen3.5-4b', gguf: 'C:/m/4b.gguf', vision: true, mmproj: 'C:/m/p.gguf' }).profileId, 'vision-ocr')
  assert.equal(validateModel({ id: 'qwen3.5-9b', gguf: 'C:/m/9b.gguf' }).profileId, 'text-code')
  assert.equal(validateModel({ id: 'custom-a', gguf: 'C:/m/a.gguf' }).profileId, 'text-code')
  assert.equal(validateModel({ id: 'custom-v', gguf: 'C:/m/v.gguf', vision: true, mmproj: 'C:/m/p.gguf' }).profileId, 'vision-ocr')
  assert.equal(validateModel({ id: 'custom-x', gguf: 'C:/m/x.gguf', profileId: 'long-reason' }).profileId, 'long-reason')
  assert.equal(validateModel({ id: 'custom-x', gguf: 'C:/m/x.gguf', profileId: '' }).profileId, 'text-code')
  assert.equal(validateModel({ id: 'custom-x', gguf: 'C:/m/x.gguf', profileId: ' vision-ocr ' }).profileId, 'vision-ocr')
  for (const profileId of ['bad', 'VISION-OCR', 1, true]) {
    assert.throws(() => validateModel({ id: 'custom-x', gguf: 'C:/m/x.gguf', profileId }), /profileId 只能是/, String(profileId))
  }
})

test('validateModel：baseUrl 外部模型允许空 gguf，规范地址并保留 remoteModel', () => {
  const ext = validateModel({ id: 'ext-1', baseUrl: '  http://127.0.0.1:8080/v1/  ', remoteModel: '  qwen3  ', contextWindow: 16384 })
  assert.equal(ext.gguf, '')
  assert.equal(ext.baseUrl, 'http://127.0.0.1:8080')
  assert.equal(ext.remoteModel, 'qwen3')
  assert.equal(ext.contextWindow, 16384)
  assert.equal(validateModel({ id: 'ext-2', baseUrl: 'https://example.com/api/v1' }).baseUrl, 'https://example.com/api')
  assert.equal(validateModel({ id: 'ext-3', baseUrl: 'http://127.0.0.1:8080', remoteModel: '   ' }).remoteModel, undefined)
  // 外部模型可不带 mmproj 启用视觉
  assert.equal(validateModel({ id: 'ext-v', baseUrl: 'http://127.0.0.1:8080', vision: true }).vision, true)
  // 托管模型仍要求 gguf 且不带 baseUrl/remoteModel 字段
  for (const gguf of [undefined, null, '', '   ']) {
    expectThrows({ id: 'm1', gguf })
  }
  const managed = validateModel({ id: 'm1', gguf: 'C:/m/1.gguf', baseUrl: '   ', remoteModel: 'ignored' })
  assert.equal('baseUrl' in managed, false)
  assert.equal('remoteModel' in managed, false)
  for (const baseUrl of ['ftp://127.0.0.1:8080', 'not-a-url', 'http://u:p@127.0.0.1:8080', 'http://127.0.0.1:8080?x=1']) {
    assert.throws(() => validateModel({ id: 'ext', baseUrl }), /baseUrl/, baseUrl)
  }
})

test('validateModel：一等语义化高级参数（MoE / 投机解码 / cache-ram / ctx-checkpoints）', () => {
  // 默认不写回配置，保持旧模型形状
  const plain = validateModel({ id: 'plain', gguf: 'C:/m/plain.gguf' })
  for (const key of ['cpuMoe', 'nCpuMoe', 'moeCacheMiB', 'moeCacheCpuShare', 'specType', 'specDraftModel', 'specDraftMax', 'specDraftMin', 'specDraftNgl', 'specDraftUbatch', 'specDraftCpuMoe', 'cacheRamMiB', 'ctxCheckpoints']) {
    assert.equal(key in plain, false, `默认不应写入 ${key}`)
  }

  const moe = validateModel({
    id: 'moe', gguf: 'C:/m/moe.gguf',
    nCpuMoe: 4, moeCacheMiB: 2048, moeCacheCpuShare: 0.25,
  })
  assert.equal(moe.nCpuMoe, 4)
  assert.equal(moe.moeCacheMiB, 2048)
  assert.equal(moe.moeCacheCpuShare, 0.25)
  assert.equal(moe.cpuMoe, undefined)

  const allCpu = validateModel({ id: 'moe2', gguf: 'C:/m/moe.gguf', cpuMoe: true })
  assert.equal(allCpu.cpuMoe, true)
  assert.throws(() => validateModel({ id: 'moe3', gguf: 'C:/m/moe.gguf', cpuMoe: true, nCpuMoe: 2 }), /不能同时启用/)

  const dflash = validateModel({
    id: 'spec', gguf: 'C:/m/main.gguf',
    specType: 'draft-dflash', specDraftModel: 'C:/m/dflash.gguf',
    specDraftMax: 7, specDraftMin: 1, specDraftNgl: 0, specDraftUbatch: 256, specDraftCpuMoe: true,
    cacheRamMiB: 4096, ctxCheckpoints: 16,
  })
  assert.equal(dflash.specType, 'draft-dflash')
  assert.equal(dflash.specDraftModel, 'C:/m/dflash.gguf')
  assert.equal(dflash.specDraftMax, 7)
  assert.equal(dflash.specDraftMin, 1)
  assert.equal(dflash.specDraftNgl, 0)
  assert.equal(dflash.specDraftUbatch, 256)
  assert.equal(dflash.specDraftCpuMoe, true)
  assert.equal(dflash.cacheRamMiB, 4096)
  assert.equal(dflash.ctxCheckpoints, 16)

  // MTP 可不用额外草稿模型；组合类型保留并去重
  const mtp = validateModel({ id: 'mtp', gguf: 'C:/m/main.gguf', specType: 'draft-mtp, ngram-mod,draft-mtp' })
  assert.equal(mtp.specType, 'draft-mtp,ngram-mod')
  assert.equal(validateModel({ id: 'none', gguf: 'C:/m/main.gguf', specType: 'none' }).specType, undefined)

  // 需要草稿模型的类型缺 specDraftModel 直接拦截；非法值拦截
  assert.throws(() => validateModel({ id: 'bad', gguf: 'C:/m/main.gguf', specType: 'draft-dflash' }), /需要配置草稿模型路径/)
  assert.throws(() => validateModel({ id: 'bad', gguf: 'C:/m/main.gguf', specType: 'bogus' }), /不支持的 specType/)
  assert.throws(() => validateModel({ id: 'bad', gguf: 'C:/m/main.gguf', specType: 'none,ngram-mod' }), /不能再与其它/)
  assert.throws(() => validateModel({ id: 'bad', gguf: 'C:/m/main.gguf', moeCacheCpuShare: 0.2 }), /需要配合 moeCacheMiB/)
  assert.throws(() => validateModel({ id: 'bad', gguf: 'C:/m/main.gguf', moeCacheCpuShare: 1.5 }), /0–1/)
  assert.throws(() => validateModel({ id: 'bad', gguf: 'C:/m/main.gguf', nCpuMoe: -1 }), /nCpuMoe/)
  assert.throws(() => validateModel({ id: 'bad', gguf: 'C:/m/main.gguf', specDraftMax: 2, specDraftMin: 5 }), /不能小于/)
  assert.throws(() => validateModel({ id: 'bad', gguf: 'C:/m/main.gguf', cacheRamMiB: -2 }), /cacheRamMiB/)
  assert.throws(() => validateModel({ id: 'bad', gguf: 'C:/m/main.gguf', ctxCheckpoints: -1 }), /ctxCheckpoints/)

  // 0 / -1 / 0 是有效“关闭/不限”语义，要写回配置
  const off = validateModel({ id: 'off', gguf: 'C:/m/main.gguf', cacheRamMiB: 0, ctxCheckpoints: 0, moeCacheMiB: 0 })
  assert.equal(off.cacheRamMiB, 0)
  assert.equal(off.ctxCheckpoints, 0)
  assert.equal('moeCacheMiB' in off, false)
  assert.equal(validateModel({ id: 'unlimited', gguf: 'C:/m/main.gguf', cacheRamMiB: -1 }).cacheRamMiB, -1)
})
