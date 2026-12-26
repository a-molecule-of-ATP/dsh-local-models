import test from 'node:test'
import assert from 'node:assert/strict'
import {
  buildCompactionPolicies,
  buildLocalPresetDefinition,
  compactionPolicyFor,
  LOCAL_PRESET_DESCRIPTION,
  LOCAL_PRESET_ID,
  LOCAL_PRESET_NAME,
  LOCAL_PRESET_ORDER,
} from '../lib/local-preset.js'

function flatten(entries, out = []) {
  for (const entry of entries || []) {
    out.push(entry)
    if (Array.isArray(entry.config)) flatten(entry.config, out)
  }
  return out
}

function findEntry(entries, id) {
  return flatten(entries).find((entry) => entry.id === id)
}

test('compactionPolicyFor：按模型 maxTokens 生成，封顶窗口的 1/4，非法输入返回 null', () => {
  assert.deepEqual(compactionPolicyFor({ id: 'deepseek-r1-8b', contextWindow: 20480, maxTokens: 4096 }), {
    provider: 'local-native',
    model: 'deepseek-r1-8b',
    headroomTokens: 4096,
    maxTokens: 4096,
  })
  // 窗口 8K 时 maxTokens 被压到 2048（窗口 1/4），避免 headroom 挤掉 pressure 预算
  assert.deepEqual(compactionPolicyFor({ id: 'tiny', contextWindow: 8192, maxTokens: 4096 }), {
    provider: 'local-native',
    model: 'tiny',
    headroomTokens: 2048,
    maxTokens: 2048,
  })
  // maxTokens 缺省时取 4096，再受窗口上限约束
  assert.equal(compactionPolicyFor({ id: 'defaulted', contextWindow: 32768 }).maxTokens, 4096)
  assert.equal(compactionPolicyFor({ id: 'big', contextWindow: 262144, maxTokens: 16384 }).maxTokens, 8192)
  assert.equal(compactionPolicyFor({ id: 'low', contextWindow: 32768, maxTokens: 256 }).maxTokens, 512)
  assert.equal(compactionPolicyFor({ id: '', contextWindow: 32768 }), null)
  assert.equal(compactionPolicyFor({ id: 'x', contextWindow: 1024 }), null)
  assert.equal(compactionPolicyFor(null), null)
})

test('buildCompactionPolicies：只收合法模型、按 id 去重、保持顺序', () => {
  const policies = buildCompactionPolicies([
    { id: 'qwen3.5-4b', contextWindow: 32768, maxTokens: 4096 },
    { id: 'deepseek-r1-8b', contextWindow: 20480, maxTokens: 3072 },
    { id: 'qwen3.5-4b', contextWindow: 32768, maxTokens: 4096 },
    { id: 'bad', contextWindow: 1024 },
    null,
  ])
  assert.deepEqual(policies.map((policy) => policy.model), ['qwen3.5-4b', 'deepseek-r1-8b'])
  assert.equal(policies[1].maxTokens, 3072)
  assert.deepEqual(buildCompactionPolicies([]), [])
  assert.deepEqual(buildCompactionPolicies(null), [])
})

test('buildLocalPresetDefinition：注册定义含元信息、完整插件集与 compaction 策略', () => {
  const definition = buildLocalPresetDefinition([
    { id: 'qwen3.5-4b', contextWindow: 32768, maxTokens: 4096 },
    { id: 'deepseek-r1-8b', contextWindow: 20480, maxTokens: 3072 },
  ])
  assert.equal(definition.id, LOCAL_PRESET_ID)
  assert.equal(definition.name, LOCAL_PRESET_NAME)
  assert.equal(definition.description, LOCAL_PRESET_DESCRIPTION)
  assert.equal(definition.order, LOCAL_PRESET_ORDER)
  assert.ok(Array.isArray(definition.plugins))

  const all = flatten(definition.plugins)
  // 每个插件都有 id 与 name，且 id 在整棵插件树内唯一
  const ids = all.map((entry) => entry.id)
  assert.equal(ids.every((id) => typeof id === 'string' && id.length > 0), true)
  assert.equal(all.every((entry) => typeof entry.name === 'string' && entry.name.length > 0), true)
  assert.equal(new Set(ids).size, ids.length, '插件 id 不可重复')

  // 对齐内置 ptc 的关键能力：工具、分组、压缩、委托
  for (const required of ['persona', 'agent-instructions', 'time-context', 'compaction', 'planning', 'delegation', 'tool-web', 'present']) {
    assert.ok(ids.includes(required), `缺少必需插件：${required}`)
  }
  const compaction = findEntry(definition.plugins, 'compaction')
  assert.equal(compaction.group, true)
  assert.equal(compaction.config.length, 3)
  const basic = findEntry(definition.plugins, 'compaction-basic')
  assert.deepEqual(basic.config.modelPolicies, [
    { provider: 'local-native', model: 'qwen3.5-4b', headroomTokens: 4096, maxTokens: 4096 },
    { provider: 'local-native', model: 'deepseek-r1-8b', headroomTokens: 3072, maxTokens: 3072 },
  ])
  // 平台相关插件在运行时求值成布尔值，不带 YAML 表达式对象
  assert.equal(findEntry(definition.plugins, 'tool-bash').disabled, process.platform === 'win32')
  assert.equal(findEntry(definition.plugins, 'tool-pwsh').disabled, process.platform !== 'win32')

  // 没有本地模型时不写 modelPolicies（让 compaction-basic 用默认配置）
  const empty = buildLocalPresetDefinition([])
  const emptyBasic = findEntry(empty.plugins, 'compaction-basic')
  assert.equal(emptyBasic.config, undefined)
})

test('buildCompactionPolicies：按配置动态生成，任意模型 id/数量都适用，不依赖内置三模型', () => {
  const policies = buildCompactionPolicies([
    { id: 'llama-3.3-70b', contextWindow: 131072, maxTokens: 2048 },
    { id: 'gemma-3-12b', contextWindow: 65536, maxTokens: 6000 },
    { id: 'mini-4k', contextWindow: 4096, maxTokens: 4096 },
  ])
  assert.deepEqual(policies, [
    { provider: 'local-native', model: 'llama-3.3-70b', headroomTokens: 2048, maxTokens: 2048 },
    { provider: 'local-native', model: 'gemma-3-12b', headroomTokens: 6000, maxTokens: 6000 },
    { provider: 'local-native', model: 'mini-4k', headroomTokens: 1024, maxTokens: 1024 },
  ])
})

test('buildLocalPresetDefinition：每次调用返回独立对象，互不共享引用', () => {
  const models = [{ id: 'qwen3.5-4b', contextWindow: 32768, maxTokens: 4096 }]
  const first = buildLocalPresetDefinition(models)
  const second = buildLocalPresetDefinition(models)
  assert.notEqual(first, second)
  first.plugins[0].config.prefix = 'mutated'
  const firstBasic = findEntry(first.plugins, 'compaction-basic')
  firstBasic.config.modelPolicies[0].maxTokens = 1
  assert.match(second.plugins[0].config.prefix, /coding agent powered by/)
  assert.equal(findEntry(second.plugins, 'compaction-basic').config.modelPolicies[0].maxTokens, 4096)
})
