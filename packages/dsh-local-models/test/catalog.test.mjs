// Unit tests for lib/catalog.js: annotate raw catalog written by the local-profile component.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { annotateCatalog, catalogPath, readCatalog } from '../lib/catalog.js'
import { makeTempDir, removeDir } from './helpers.mjs'

test('annotateCatalog：来源/中文标注、locked 判定与排序；空输入降级', () => {
  const out = annotateCatalog({
    updatedAt: '2026-12-23T12:00:00.000Z',
    tools: [
      { name: 'read', installed: true, visible: true },
      { name: 'cua_run_code', installed: false, visible: true, locked: true },
      { name: 'cua_run_code', installed: false, visible: true }, // 重复
      { name: 'dsh_browser_click', installed: true, visible: false },
      { name: 'future_tool', installed: true, visible: true },
      { name: 'run_code', installed: true, visible: false }, // PTC 保留入口，不列出
      { name: 'bad name', installed: true, visible: true },
    ],
    sections: [
      { name: 'tool:read', chars: 100, complete: false }, // 工具说明段，一律不列出
      { name: 'tool:write', chars: 100, complete: false },
      { name: 'tool:schedule', chars: 60, complete: false }, // 共享工具说明段，同样由工具绑定控制
      { name: 'tool:dsh-builtin-browser', chars: 200, complete: false },
      { name: 'tool:pty', chars: 50, complete: false },
      { name: 'context:file-reference', chars: 30, complete: false, text: '@ ref preview' },
      { name: 'harness:identity', chars: 400, complete: true }, // complete 段跳过
      { name: 'soul:persona', chars: 80, complete: false },
      { name: 'unknown:section', chars: 12, complete: false },
      { name: 'BAD NAME', chars: 1, complete: false },
    ],
  })
  assert.equal(out.updatedAt, '2026-12-23T12:00:00.000Z')
  const byName = Object.fromEntries(out.tools.map((tool) => [tool.name, tool]))
  assert.deepEqual(out.tools.map((tool) => tool.name), ['cua_run_code', 'read', 'dsh_browser_click', 'future_tool'])
  assert.equal(byName.read.zh, '读取文件内容')
  assert.equal(byName.read.sourceId, 'DSH 核心')
  assert.equal(byName.read.kind, 'native')
  assert.equal(byName.read.locked, false)
  // root 未注册但本步可见 → 宿主 agent scope 自注册，不可移除
  assert.equal(byName.cua_run_code.locked, true)
  assert.equal(byName.dsh_browser_click.visible, false)
  assert.equal(byName.dsh_browser_click.sourceId, 'dsh-builtin-browser')
  assert.equal(byName.dsh_browser_click.kind, 'plugin')
  // 未命中词典也保留，降级为未归类、没有中文释义
  assert.equal(byName.future_tool.sourceId, '其他')
  assert.equal(byName.future_tool.zh, '')
  assert.equal(byName.future_tool.locked, false)
  // 旧 catalog 无 locked 字段：沿用 visible && !installed 兜底；显式 locked 优先
  const legacy = annotateCatalog({ tools: [{ name: 'glob', installed: false, visible: true }] })
  assert.equal(legacy.tools[0].locked, true)
  const explicit = annotateCatalog({ tools: [{ name: 'glob', installed: false, visible: true, locked: false }] })
  assert.equal(explicit.tools[0].locked, false)

  const sectionNames = out.sections.map((section) => section.name).sort()
  assert.deepEqual(sectionNames, [
    'context:file-reference',
    'soul:persona',
    'unknown:section',
  ].sort())
  const ref = out.sections.find((section) => section.name === 'context:file-reference')
  assert.equal(ref.zh, '文件引用元信息（@ 路径说明）')
  assert.equal(ref.chars, 30)
  assert.equal(ref.text, '@ ref preview')
  assert.equal(out.sections.find((s) => s.name === 'unknown:section').text, '')
  assert.equal(out.sections.find((s) => s.name === 'unknown:section').sourceId, '其他')

  assert.deepEqual(annotateCatalog(null), { updatedAt: null, tools: [], sections: [] })
  assert.deepEqual(annotateCatalog({ updatedAt: 123 }), { updatedAt: null, tools: [], sections: [] })
})

test('annotateCatalog：来源只认显式词典，不按工具名/guidanceSection 猜测；简述回退宿主 description', () => {
  const out = annotateCatalog({
    updatedAt: '2026-12-27T00:00:00.000Z',
    tools: [
      { name: 'mystery_post', installed: true, description: 'Post a message to a mystery thread. Returns the new post id.', guidanceSection: 'dsh-mystery:post' },
      { name: 'mcp__github__search', installed: true, description: 'Search GitHub repos.\nUse carefully.' },
      { name: 'plugin_like', installed: true, guidanceSection: 'plugin:dsh-foo:bar' },
      { name: 'mystery_read', installed: true, description: '读未知插件的帖子。' },
      { name: 'mystery_reply', installed: true },
      { name: 'mystery_rename', installed: true },
      { name: 'read', installed: true, description: '宿主英文描述不应覆盖静态中文词典', ownerPackage: 'some-other-pkg' },
      { name: 'auto_owned', installed: true, description: 'Auto-owned tool. Extra detail.', ownerPackage: 'dsh-world-core' },
      { name: 'bad_owner', installed: true, description: 'Bad owner field.', ownerPackage: '../evil' },
    ],
    sections: [],
  })
  const byName = Object.fromEntries(out.tools.map((tool) => [tool.name, tool]))
  assert.equal(byName.mystery_post.sourceId, '其他', '非 plugin: 的 guidanceSection 不猜测归属')
  assert.equal(byName.mystery_post.zh, 'Post a message to a mystery thread.')
  assert.equal(byName.mcp__github__search.sourceId, 'mcp:github', 'MCP 命名 mcp__server__tool 归属到对应 server')
  assert.equal(byName.mcp__github__search.sourceLabel, 'MCP · github')
  assert.equal(byName.mcp__github__search.zh, 'Search GitHub repos.')
  assert.equal(byName.plugin_like.sourceId, '其他', '宿主 guidanceSection 不参与来源判定（无真实产出）')
  assert.equal(byName.mystery_read.sourceId, '其他', '不按同前缀聚组伪造插件名')
  assert.equal(byName.mystery_read.zh, '读未知插件的帖子。')
  assert.equal(byName.read.zh, '读取文件内容', '静态中文词典优先')
  assert.equal(byName.read.sourceId, 'DSH 核心', '词典已收录的工具不被 ownerPackage 改写')
  assert.equal(byName.auto_owned.sourceId, 'dsh-world-core', '未收录工具用 profile 发现的 ownerPackage 归组')
  assert.equal(byName.auto_owned.sourceLabel, '插件 · dsh-world-core')
  assert.equal(byName.auto_owned.kind, 'plugin')
  assert.equal(byName.auto_owned.zh, 'Auto-owned tool.')
  assert.equal(byName.bad_owner.sourceId, '其他', '非法 ownerPackage 忽略')
})

test('自动学习词典：未收录工具在 catalog 刷新时立刻补中文释义与归属并落盘', () => {
  const previous = process.env.DSH_LOCAL_MODELS_STATE_DIR
  const dir = makeTempDir('dsh-local-models-autodict-')
  process.env.DSH_LOCAL_MODELS_STATE_DIR = dir
  try {
    const file = path.join(dir, 'catalog.json')
    fs.writeFileSync(file, JSON.stringify({
      updatedAt: '2026-12-29T10:00:00.000Z',
      tools: [{ name: 'new_widget_tool', installed: true, visible: true, ownerPackage: 'dsh-new-widget', description: '操作新插件小组件。其余说明。' }],
      sections: [],
    }), 'utf8')
    const out = readCatalog()
    const tool = out.tools.find((item) => item.name === 'new_widget_tool')
    assert.equal(tool.zh, '操作新插件小组件。')
    assert.equal(tool.sourceId, 'dsh-new-widget')
    assert.equal(tool.autoLearned, true)
    const auto = JSON.parse(fs.readFileSync(path.join(dir, 'tool-dictionary.auto.json'), 'utf8'))
    assert.equal(auto.tools.new_widget_tool.zh, '操作新插件小组件。')
    assert.equal(auto.tools.new_widget_tool.ownerPackage, 'dsh-new-widget')
  } finally {
    if (previous === undefined) delete process.env.DSH_LOCAL_MODELS_STATE_DIR
    else process.env.DSH_LOCAL_MODELS_STATE_DIR = previous
    removeDir(dir)
  }
})

test('归属来源分级：MCP 命名、manifest 声明、源码推断与词典静态命中', () => {
  const out = annotateCatalog({
    updatedAt: '2026-12-29T12:00:00.000Z',
    tools: [
      { name: 'mcp__weather__forecast', installed: true, visible: true },
      { name: 'declared_widget', installed: true, visible: true, ownerPackage: 'dsh-widget', ownerLabel: '小组件', ownerSource: 'declared', displayName: '声明工具' },
      { name: 'scanned_widget', installed: true, visible: true, ownerPackage: 'dsh-other', ownerLabel: '其他插件', ownerSource: 'inferred', description: '扫描归因工具。更多说明' },
      { name: 'read', installed: true, visible: true },
    ],
  })
  const byName = Object.fromEntries(out.tools.map((tool) => [tool.name, tool]))
  assert.equal(byName.mcp__weather__forecast.sourceId, 'mcp:weather')
  assert.equal(byName.mcp__weather__forecast.sourceLabel, 'MCP · weather')
  assert.equal(byName.mcp__weather__forecast.ownerSource, 'mcp')
  assert.equal(byName.declared_widget.ownerSource, 'declared')
  assert.equal(byName.declared_widget.zh, '声明工具')
  assert.equal(byName.scanned_widget.ownerSource, 'inferred')
  assert.equal(byName.scanned_widget.zh, '扫描归因工具。')
  assert.equal(byName.read.ownerSource, 'static')
})

test('readCatalog：读取 stateDir/catalog.json，文件缺失/损坏返回空清单，变化后重新加载', () => {
  const previous = process.env.DSH_LOCAL_MODELS_STATE_DIR
  const dir = makeTempDir('dsh-local-models-catalog-')
  process.env.DSH_LOCAL_MODELS_STATE_DIR = dir
  try {
    assert.equal(catalogPath(), path.join(dir, 'catalog.json'))
    assert.deepEqual(readCatalog(), { updatedAt: null, tools: [], sections: [] })

    const file = path.join(dir, 'catalog.json')
    fs.writeFileSync(file, JSON.stringify({
      updatedAt: '2026-12-23T12:00:00.000Z',
      tools: [{ name: 'read', installed: true, visible: true }],
      sections: [{ name: 'context:file-reference', chars: 30 }],
    }), 'utf8')
    const first = readCatalog()
    assert.equal(first.tools.length, 1)
    assert.equal(first.sections.length, 1)

    fs.writeFileSync(file, JSON.stringify({
      updatedAt: '2026-12-23T12:01:00.000Z',
      tools: [{ name: 'read', installed: true, visible: true }, { name: 'skill', installed: true, visible: false }],
      sections: [],
    }), 'utf8')
    const second = readCatalog()
    assert.equal(second.tools.length, 2)
    assert.equal(second.sections.length, 0)

    fs.writeFileSync(file, '{ broken json', 'utf8')
    assert.deepEqual(readCatalog(), { updatedAt: null, tools: [], sections: [] })
  } finally {
    if (previous === undefined) delete process.env.DSH_LOCAL_MODELS_STATE_DIR
    else process.env.DSH_LOCAL_MODELS_STATE_DIR = previous
    removeDir(dir)
  }
})
