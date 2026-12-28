// Opt-in chat template override: builtin R1 tool-calls patch, launch args, capability detection.
import test, { beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import {
  BUILTIN_CHAT_TEMPLATES,
  assertChatTemplateFile,
  builtinTemplatePath,
  chatTemplateFileExists,
  resolveChatTemplateFile,
} from '../lib/chat-template.js'
import { deriveGgufCapabilities } from '../lib/gguf.js'
import { buildLaunchArgs, createSupervisor } from '../lib/supervisor.js'
import { validateModel } from '../lib/store.js'
import { makeTempDir, removeDir } from './helpers.mjs'

const BUILTIN_ID = 'builtin:r1-tool-calls'
let previousStateDir
let tempDir

beforeEach(() => {
  previousStateDir = process.env.DSH_LOCAL_MODELS_STATE_DIR
  tempDir = makeTempDir('dsh-local-models-template-')
  process.env.DSH_LOCAL_MODELS_STATE_DIR = tempDir
})

afterEach(() => {
  if (previousStateDir === undefined) delete process.env.DSH_LOCAL_MODELS_STATE_DIR
  else process.env.DSH_LOCAL_MODELS_STATE_DIR = previousStateDir
  if (tempDir) removeDir(tempDir)
})

const baseModel = {
  id: 'deepseek-r1-8b',
  name: 'R1-8B',
  gguf: 'C:/models/deepseek-r1-8b.gguf',
  contextWindow: 20480,
  maxTokens: 4096,
  thinking: 'always',
}

test('内置 R1 工具模板随包存在，含 {% if tools %} 声明块与原生工具 token', () => {
  const file = builtinTemplatePath(BUILTIN_ID)
  assert.ok(file && path.isAbsolute(file))
  assert.equal(fs.existsSync(file), true, `内置模板应存在：${file}`)
  const text = fs.readFileSync(file, 'utf8')
  assert.match(text, /\{%-?\s*if\s+tools\b/)
  assert.match(text, /tool▁calls▁begin/)
  assert.match(text, /tool▁call▁begin/)
  assert.match(text, /tool▁sep/)
  assert.equal(BUILTIN_CHAT_TEMPLATES[BUILTIN_ID].label, 'R1 工具调用模板补丁')
})

test('resolveChatTemplateFile：空值不启用；builtin:* 解析到包内；未知 builtin 报错；自定义路径原样解析', () => {
  for (const value of [undefined, null, '', '   ']) {
    assert.equal(resolveChatTemplateFile(value), null, `value=${String(value)}`)
  }
  const builtin = resolveChatTemplateFile('  ' + BUILTIN_ID + '  ')
  assert.equal(builtin, builtinTemplatePath(BUILTIN_ID))
  assert.equal(assertChatTemplateFile(BUILTIN_ID), builtin)
  assert.equal(chatTemplateFileExists(BUILTIN_ID), true)
  assert.throws(() => resolveChatTemplateFile('builtin:not-a-real-template'), /未知的内置聊天模板/)
  assert.throws(() => resolveChatTemplateFile('builtin:../../etc/passwd'), /未知的内置聊天模板/)

  const custom = path.join(tempDir, 'custom.jinja')
  fs.writeFileSync(custom, '{{ bos_token }}', 'utf8')
  assert.equal(resolveChatTemplateFile(custom), path.resolve(custom))
  assert.equal(chatTemplateFileExists(custom), true)
  assert.equal(assertChatTemplateFile(custom), path.resolve(custom))
})

test('assertChatTemplateFile / chatTemplateFileExists：自定义路径文件缺失时报错，不静默忽略', () => {
  const missing = path.join(tempDir, 'missing.jinja')
  assert.equal(chatTemplateFileExists(missing), false)
  assert.throws(() => assertChatTemplateFile(missing), /找不到聊天模板文件/)
  assert.equal(chatTemplateFileExists('builtin:nope'), false)
})

test('validateModel：chatTemplateFile 为 opt-in，空白/省略不写入配置；超长路径拒绝', () => {
  assert.equal('chatTemplateFile' in validateModel(baseModel), false)
  assert.equal('chatTemplateFile' in validateModel({ ...baseModel, chatTemplateFile: '' }), false)
  assert.equal('chatTemplateFile' in validateModel({ ...baseModel, chatTemplateFile: null }), false)
  assert.equal(validateModel({ ...baseModel, chatTemplateFile: '  ' + BUILTIN_ID + ' ' }).chatTemplateFile, BUILTIN_ID)
  assert.throws(() => validateModel({ ...baseModel, chatTemplateFile: 'x'.repeat(1025) }), /chatTemplateFile 路径最长 1024 字符/)
})

test('buildLaunchArgs：仅在配置 chatTemplateFile 时于 --jinja 后追加 --chat-template-file', () => {
  const plain = buildLaunchArgs(validateModel(baseModel), 18080)
  assert.ok(plain.includes('--jinja'))
  assert.equal(plain.includes('--chat-template-file'), false)

  const patched = buildLaunchArgs(validateModel({ ...baseModel, chatTemplateFile: BUILTIN_ID }), 18081)
  const index = patched.indexOf('--chat-template-file')
  assert.ok(index > 0, '应追加 --chat-template-file')
  assert.equal(patched[index - 1], '--jinja', '应紧跟在 --jinja 之后')
  assert.equal(patched[index + 1], builtinTemplatePath(BUILTIN_ID))

  const custom = path.join(tempDir, 'my.jinja')
  const customArgs = buildLaunchArgs(validateModel({ ...baseModel, chatTemplateFile: custom }), 18082)
  assert.equal(customArgs[customArgs.indexOf('--chat-template-file') + 1], path.resolve(custom))
})

test('supervisor.start：模板文件缺失时在 spawn 前失败并说明原因', async () => {
  const enginePath = path.join(tempDir, 'llama-server.exe')
  const gguf = path.join(tempDir, 'r1.gguf')
  fs.writeFileSync(enginePath, 'fake', 'utf8')
  fs.writeFileSync(gguf, 'fake', 'utf8')
  const supervisor = createSupervisor({ getEnginePath: () => enginePath })
  const model = validateModel({ ...baseModel, gguf, chatTemplateFile: path.join(tempDir, 'missing.jinja') })
  await assert.rejects(() => supervisor.start(model), /找不到聊天模板文件/)
  assert.equal(supervisor.snapshot(model.id).state, 'stopped')
})

test('deriveGgufCapabilities.nativeToolTemplate：原 R1 模板缺 tools 声明，补丁模板声明完整', () => {
  const r1Like = '{{ bos_token }}{{ ns.system_prompt }}{%- if message["tool_calls"] %}<｜tool▁calls▁begin｜>{% endif %}'
  const plain = deriveGgufCapabilities({ architecture: 'qwen3', raw: { 'tokenizer.chat_template': r1Like } })
  assert.equal(plain.toolCall, true, '原模板含 tool_calls 输出格式，但不会描述 tools')
  assert.equal(plain.nativeToolTemplate, false)

  const patchedText = fs.readFileSync(builtinTemplatePath(BUILTIN_ID), 'utf8')
  const patched = deriveGgufCapabilities({ architecture: 'qwen3', raw: { 'tokenizer.chat_template': patchedText } })
  assert.equal(patched.toolCall, true)
  assert.equal(patched.nativeToolTemplate, true)
  // 紧凑中文格式头：保留调用标记与工具 JSON 渲染，不再叠加英文长协议（避免与宿主协议重复引发长思考）。
  assert.match(patchedText, /工具调用格式：/)
  assert.match(patchedText, /<｜tool▁calls▁begin｜><｜tool▁call▁begin｜>function<｜tool▁sep｜>/)
  assert.match(patchedText, /tool \| tojson/)
  assert.equal(patchedText.includes('You are a helpful assistant with tool calling capabilities'), false)

  const noTool = deriveGgufCapabilities({ architecture: 'llama', raw: {} })
  assert.equal(noTool.nativeToolTemplate, false)
})
