// Cross-package consistency: panel-facing defaults (whitelist.js) must match
// dsh-local-profile's DEFAULT_PROFILES so the two independent plugins never drift.
import test from 'node:test'
import assert from 'node:assert/strict'
import { DEFAULT_PROFILES } from '../../dsh-local-profile/lib/index.js'
import {
  classifySection,
  classifyTool,
  DEFAULT_KEEP_META_SECTIONS,
  isAutoToolSection,
  normalizeToolPresets,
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
  }
  const defaults = whitelistDefaults()
  assert.deepEqual(defaults['qwen3.5-4b'], {
    allow: ['read_image', 'read', 'grep', 'glob', 'im_read', 'im_history'],
    keepMeta: ['context:file-reference'],
  })
  assert.deepEqual(defaults['deepseek-r1-8b'].allow, ['read', 'grep', 'glob', 'im_read', 'im_history', 'web_fetch', 'read_mcp_resource'])
  assert.deepEqual(defaults['qwen3.5-9b'].allow, ['read', 'grep', 'glob', 'im_read', 'im_history', 'web_fetch', 'read_mcp_resource', 'skill'])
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

  const ref = classifySection('context:file-reference')
  assert.equal(ref.zh, '文件引用元信息（@ 路径说明）')
  assert.deepEqual(classifySection('new:section'), { sourceId: '其他', sourceLabel: '未归类', kind: 'plugin', zh: '' })

  assert.equal(isAutoToolSection('tool:read'), true)
  assert.equal(isAutoToolSection('tool:read', new Set(['read'])), true)
  assert.equal(isAutoToolSection('tool:read', new Set(['grep'])), false)
  assert.equal(isAutoToolSection('tool:dsh-builtin-browser', new Set(['read'])), false)
  assert.equal(isAutoToolSection('tool:pwsh-runtime', new Set(['read'])), false)
  assert.equal(isAutoToolSection('tool:goal', new Set(['read'])), false)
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
