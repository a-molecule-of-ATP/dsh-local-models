// Cross-package consistency: panel-facing defaults (whitelist.js) must match
// dsh-local-profile's DEFAULT_PROFILES so the two independent plugins never drift.
import test from 'node:test'
import assert from 'node:assert/strict'
import { DEFAULT_PROFILES } from '../../dsh-local-profile/lib/index.js'
import {
  buildWhitelistModels,
  classifySection,
  classifyTool,
  DEFAULT_KEEP_META_SECTIONS,
  isAutoToolSection,
  normalizeToolPresets,
  normalizeToolProfiles,
  SECTION_NAME_RE,
  TOOL_NAME_RE,
  whitelistDefaults,
  WHITELIST_MODELS,
} from '../lib/whitelist.js'

test('跨包默认值一致：WHITELIST_MODELS 与 dsh-local-profile DEFAULT_PROFILES 对齐', () => {
  for (const model of WHITELIST_MODELS) {
    const profile = DEFAULT_PROFILES.find((item) =>
      item.match.provider === 'local-native' && item.match.model.replace(/\*$/, '') === model.id)
    assert.ok(profile, `profile 缺少 ${model.id}`)
    assert.deepEqual(profile.tools.allow, model.defaultAllow, `${model.id} allow`)
    assert.deepEqual(model.defaultKeepMeta, DEFAULT_KEEP_META_SECTIONS, `${model.id} keepMeta`)
    assert.equal(profile.agentInstructions?.mode, 'hide', `${model.id} 默认不注入工作区指令`)
  }
  const defaults = whitelistDefaults()
  assert.deepEqual(defaults['qwen3.5-4b'], {
    allow: ['read_image', 'read', 'grep', 'glob'],
    keepMeta: ['context:file-reference'],
  })
  assert.deepEqual(defaults['deepseek-r1-8b'].allow, ['read', 'grep', 'glob', 'web_fetch'])
  assert.deepEqual(defaults['qwen3.5-9b'].allow, ['read', 'grep', 'glob', 'web_fetch'])
})

test('来源/中文标注：原生、插件、未归类与工具段自动跟随判定', () => {
  const read = classifyTool('read')
  assert.equal(read.sourceId, 'DSH 核心')
  assert.equal(read.kind, 'native')
  assert.equal(read.zh, '读取文件内容')

  const browser = classifyTool('dsh_browser_click')
  assert.equal(browser.sourceId, 'dsh-builtin-browser')
  assert.equal(browser.kind, 'plugin')
  assert.equal(browser.zh, '点击页面元素')

  // 词典未收录的新工具按前缀归类；再未命中归入「其他」
  assert.equal(classifyTool('dsh_browser_future_action').sourceId, 'dsh-builtin-browser')
  assert.equal(classifyTool('dsh_browser_future_action').zh, '')
  const unknown = classifyTool('brand_new_tool')
  assert.deepEqual(unknown, { sourceId: '其他', sourceLabel: '未归类', kind: 'plugin', zh: '' })

  // 2026-12-27 维护者批量补录：小窝论坛 / 搜索聚合 file_search / DSH 核心 workflow
  assert.equal(classifyTool('forum_post').sourceId, 'dsh-whale-home')
  assert.equal(classifyTool('forum_post').zh, '在小窝论坛发帖')
  assert.equal(classifyTool('forum_whoami').sourceId, 'dsh-whale-home')
  assert.equal(classifyTool('file_search').sourceId, 'dsh-free-search')
  assert.equal(classifyTool('workflow').sourceId, 'DSH 核心')
  assert.equal(classifyTool('workflow').kind, 'native')

  const ref = classifySection('context:file-reference')
  assert.equal(ref.zh, '文件引用元信息（@ 路径说明）')
  assert.deepEqual(classifySection('new:section'), { sourceId: '其他', sourceLabel: '未归类', kind: 'plugin', zh: '' })

  // 2026-12-23 复核：DSH 官方包（app.asar 内）的工具与说明段必须是 native，不能算第三方或未归类
  for (const name of ['cua_run_code', 'team_task_create', 'team_task_get', 'enter_worktree', 'exit_worktree', 'timeline_read', 'timeline_tree']) {
    assert.equal(classifyTool(name).sourceId, 'DSH 核心', name)
    assert.equal(classifyTool(name).kind, 'native', name)
  }
  assert.equal(classifyTool('apk_vm').sourceId, 'dsh-apk-vm')
  assert.equal(classifyTool('qqbot_send_file').sourceId, '@tencent-connect/dsh-qqbot')
  for (const name of ['extract_archive', 'create_archive', 'check_archive', 'diff_archive', 'compress_file', 'detect_format']) {
    assert.equal(classifyTool(name).sourceId, '@local/bandizip', name)
  }
  for (const name of ['computer-use:dsh-cua', 'deployment:persona-suffix']) {
    assert.equal(classifySection(name).sourceId, 'DSH 核心', name)
    assert.equal(classifySection(name).kind, 'native', name)
  }
  // tool:* 说明段全部由工具勾选自动跟随（isAutoToolSection），不出现在说明段清单，
  // 因此词典与 classifySection 不再保留 tool:* 条目；非 tool:* 的未知段仍落「未归类」。
  assert.deepEqual(classifySection('tool:brand_new_tool'), { sourceId: '其他', sourceLabel: '未归类', kind: 'plugin', zh: '' })

  assert.equal(isAutoToolSection('tool:read'), true)
  assert.equal(isAutoToolSection('tool:read', new Set(['read'])), true)
  // 已知工具名的 tool:<name> 段即使本次工具清单里没同名工具也跟随工具（不单独列出）
  assert.equal(isAutoToolSection('tool:read', new Set(['grep'])), true)
  assert.equal(isAutoToolSection('tool:write', new Set()), true)
  assert.equal(isAutoToolSection('tool:subagent', new Set(['read'])), true)
  assert.equal(isAutoToolSection('tool:web_search', new Set(['read'])), true)
  // 全部 tool:* 说明段（含多工具共享段）都跟随工具勾选自动保留/撤回，不在说明段卡片里单独列开关
  for (const name of ['tool:dsh-builtin-browser', 'tool:goal', 'tool:schedule', 'tool:jobs', 'tool:pty', 'tool:pty-panel', 'tool:workflow']) {
    assert.equal(isAutoToolSection(name, new Set(['read'])), true, name)
  }
  assert.equal(isAutoToolSection('context:file-reference', new Set(['read'])), false)
})

test('名称正则：工具/说明段/预设名约束', () => {
  for (const name of ['read', 'read_image', 'dsh_browser_click', 'mcp__github__search', 'tool.v2:run']) {
    assert.ok(TOOL_NAME_RE.test(name), name)
  }
  for (const name of ['', '1read', 'has space', 'a/b', 'x'.repeat(81)]) {
    assert.equal(TOOL_NAME_RE.test(name), false, name)
  }
  for (const name of ['context:file-reference', 'tool:pwsh-runtime', 'harness:identity', 'mcp:github']) {
    assert.ok(SECTION_NAME_RE.test(name), name)
  }
  for (const name of ['', 'Context:File', 'has space', 'x'.repeat(81)]) {
    assert.equal(SECTION_NAME_RE.test(name), false, name)
  }
  // 预设最多 30 条
  const many = Array.from({ length: 40 }, (_, index) => ({ id: `tp-${index}`, name: `p${index}`, tools: ['read'] }))
  assert.equal(normalizeToolPresets(many).length, 30)
})


test('buildWhitelistModels：内置默认不变；自定义模型按 profileId / vision 取默认集；空配置回退内置 3 项', () => {
  const builtins = buildWhitelistModels([
    { id: 'qwen3.5-4b', name: 'Qwen3.5 4B 视觉', vision: true },
    { id: 'deepseek-r1-8b', name: 'DeepSeek R1', vision: false },
  ])
  assert.deepEqual(builtins.map((m) => m.id), ['qwen3.5-4b', 'deepseek-r1-8b'])
  assert.equal(builtins[0].label, '4B 视觉 OCR')
  assert.equal(builtins[1].profileId, 'long-reason')
  assert.deepEqual(builtins[1].defaultAllow, ['read', 'grep', 'glob', 'web_fetch'])

  const custom = buildWhitelistModels([
    { id: 'my-qwen-v', name: '我的视觉', vision: true, profileId: 'vision-ocr' },
    { id: 'my-r1', name: '', vision: false, thinking: 'always', profileId: 'long-reason' },
    { id: 'my-plain', vision: false },
    { id: 'bad id', vision: true },
    { id: 'my-plain', name: 'dup' },
  ])
  assert.deepEqual(custom.map((m) => m.id), ['my-qwen-v', 'my-r1', 'my-plain'])
  assert.equal(custom[0].label, '我的视觉')
  assert.equal(custom[0].defaultAllow[0], 'read_image')
  assert.equal(custom[1].label, 'my-r1')
  assert.equal(custom[1].defaultAllow.includes('web_fetch'), true)
  assert.equal(custom[1].defaultKeepMeta[0], 'context:file-reference')
  assert.equal(custom[2].profileId, 'text-code')
  assert.equal(custom[2].defaultAllow.includes('web_fetch'), true)

  const empty = buildWhitelistModels([])
  assert.deepEqual(empty.map((m) => m.id), ['qwen3.5-4b', 'deepseek-r1-8b', 'qwen3.5-9b'])
  // 内置模型的用途字段与精简层 DEFAULT_PROFILES 的 id 对齐
  for (const item of empty) {
    const profile = DEFAULT_PROFILES.find((p) => p.id === item.profileId)
    assert.ok(profile, item.id)
    assert.deepEqual(profile.tools.allow, item.defaultAllow, item.id)
  }
})

test('normalizeToolProfiles：保留可选 agentInstructions（仅 keep/hide），非法值丢弃', () => {
  const out = normalizeToolProfiles({
    'qwen3.5-4b': { allow: ['read'], keepMeta: [], agentInstructions: 'keep' },
    'qwen3.5-9b': { allow: ['read'], agentInstructions: 'hide' },
    'deepseek-r1-8b': { allow: ['read'], agentInstructions: 'maybe' },
  })
  assert.equal(out['qwen3.5-4b'].agentInstructions, 'keep')
  assert.equal(out['qwen3.5-9b'].agentInstructions, 'hide')
  assert.equal('agentInstructions' in out['deepseek-r1-8b'], false)
})
