// Unit tests for lib/catalog.js: annotate raw catalog written by dsh-local-profile.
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

test('annotateCatalog：未收录的新工具按宿主 description / guidanceSection 动态归类与显示简述', () => {
  const out = annotateCatalog({
    updatedAt: '2026-12-27T00:00:00.000Z',
    tools: [
      { name: 'forum_post', installed: true, description: 'Post a message to a forum thread. Returns the new post id.', guidanceSection: 'dsh-forum:post' },
      { name: 'mcp__github__search', installed: true, description: 'Search GitHub repos.\nUse carefully.' },
      { name: 'plugin_only', installed: true, description: '', guidanceSection: 'plugin:dsh-foo:bar' },
      { name: 'forum_read', installed: true },
      { name: 'forum_reply', installed: true },
      { name: 'forum_rename', installed: true },
      { name: 'read', installed: true, description: '宿主英文描述不应覆盖静态中文词典' },
    ],
    sections: [],
  })
  const byName = Object.fromEntries(out.tools.map((tool) => [tool.name, tool]))
  assert.equal(byName.forum_post.sourceId, 'plugin:dsh-forum')
  assert.equal(byName.forum_post.sourceLabel, '插件 · dsh-forum')
  assert.equal(byName.forum_post.zh, 'Post a message to a forum thread.')
  assert.equal(byName.mcp__github__search.sourceId, 'mcp:github')
  assert.equal(byName.mcp__github__search.zh, 'Search GitHub repos.')
  assert.equal(byName.plugin_only.sourceId, 'plugin:dsh-foo')
  assert.equal(byName.plugin_only.zh, '')
  assert.equal(byName.forum_read.sourceId, 'prefix:forum', '无元数据时按同前缀 ≥3 个自动聚组')
  assert.equal(byName.forum_read.sourceLabel, '插件 · forum*')
  assert.equal(byName.read.zh, '读取文件内容', '静态中文词典优先')
  assert.equal(byName.read.sourceId, 'DSH 核心')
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
