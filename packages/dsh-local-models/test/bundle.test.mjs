// Bundle composition tests: one package exposes three cordis components via cordis.patch.yml.
// - local-models  → package entry (lib/index.js), runtime + panel bridge host
// - local-profile → subpath export dsh-local-models/profile (lib/profile/index.js), slimming layer
// - local-tune    → subpath export dsh-local-models/tune (lib/tune/index.js), agent tools
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadLib } from './helpers.mjs'

const PKG_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const pkg = JSON.parse(fs.readFileSync(path.join(PKG_DIR, 'package.json'), 'utf8'))
const patch = fs.readFileSync(path.join(PKG_DIR, 'cordis.patch.yml'), 'utf8')

test('单包三组件：package.json 暴露 ./profile 与 ./tune 子路径入口，files 含 presets/', () => {
  assert.equal(pkg.exports['.'], './lib/index.js')
  assert.equal(pkg.exports['./profile'], './lib/profile/index.js')
  assert.equal(pkg.exports['./tune'], './lib/tune/index.js')
  assert.equal(pkg.exports['./profile/locale/*.json'], './locale/profile/*.json')
  assert.equal(pkg.exports['./tune/locale/*.json'], './locale/tune/*.json')
  assert.ok(pkg.files.includes('presets/'))
  assert.ok(fs.existsSync(path.join(PKG_DIR, 'lib', 'profile', 'index.js')))
  assert.ok(fs.existsSync(path.join(PKG_DIR, 'lib', 'profile', 'owner-discovery.js')))
  assert.ok(fs.existsSync(path.join(PKG_DIR, 'lib', 'tune', 'index.js')))
})

test('子路径组件自带中英文 locale 标题与描述（插件管理页组件行读取 ./<subpath>/locale/*.json）', () => {
  for (const subpath of ['profile', 'tune']) {
    for (const lang of ['zh', 'en']) {
      const file = path.join(PKG_DIR, 'locale', subpath, `${lang}.json`)
      assert.ok(fs.existsSync(file), `${subpath}/${lang}.json 应存在`)
      const json = JSON.parse(fs.readFileSync(file, 'utf8'))
      assert.ok(typeof json.meta?.title === 'string' && json.meta.title.trim().length > 0, `${subpath}/${lang} 缺少 meta.title`)
      assert.ok(typeof json.meta?.description === 'string' && json.meta.description.trim().length > 0, `${subpath}/${lang} 缺少 meta.description`)
    }
  }
  const zhTune = JSON.parse(fs.readFileSync(path.join(PKG_DIR, 'locale', 'tune', 'zh.json'), 'utf8'))
  assert.equal(zhTune.meta.title, '本地模型调优工具')
  const zhProfile = JSON.parse(fs.readFileSync(path.join(PKG_DIR, 'locale', 'profile', 'zh.json'), 'utf8'))
  assert.equal(zhProfile.meta.title, '本地模型精简层')
})

test('三个组件各自带自有图标：根 / profile / tune 的 icon 导出都指向包内 SVG', () => {
  assert.equal(pkg.exports['./icon'], './icon.svg')
  assert.equal(pkg.exports['./profile/icon'], './lib/profile/icon.svg')
  assert.equal(pkg.exports['./tune/icon'], './lib/tune/icon.svg')
  for (const rel of ['icon.svg', 'lib/profile/icon.svg', 'lib/tune/icon.svg']) {
    const text = fs.readFileSync(path.join(PKG_DIR, rel), 'utf8')
    assert.match(text, /^<svg[\s>]/, `${rel} 应为 SVG`)
    assert.match(text, /viewBox="0 0 64 64"/, `${rel} 应使用 64×64 画布`)
  }
})

test('package.json 顶层 dsh.tools 声明 7 个本地模型 Agent 工具（标题/用途/模型说明）', () => {
  const tools = pkg.dsh?.tools
  assert.ok(Array.isArray(tools), 'dsh.tools 应为数组')
  assert.deepEqual(tools.map((item) => item.name), [
    'local_model_status',
    'local_model_diagnose',
    'local_model_logs',
    'local_model_history',
    'local_model_tune',
    'local_model_search',
    'local_model_eval',
  ])
  for (const item of tools) {
    assert.equal(typeof item.title?.zh, 'string')
    assert.equal(typeof item.title?.en, 'string')
    assert.equal(typeof item.userDescription, 'string')
    assert.equal(typeof item.modelDescription, 'string')
  }
})

test('cordis.patch.yml：cordis:group 聚合 local-models、local-profile 与 local-tune 三个组件', () => {
  assert.match(patch, /^\s*-\s+id:\s*local-models-bundle\s*$/m)
  assert.match(patch, /^\s*name:\s*cordis:group\s*$/m)
  assert.match(patch, /^\s*group:\s*true\s*$/m)
  assert.match(patch, /^\s*-\s+id:\s*local-models\s*\n\s*name:\s*dsh-local-models\s*$/m)
  assert.match(patch, /^\s*-\s+id:\s*local-profile\s*\n\s*name:\s*dsh-local-models\/profile\s*$/m)
  assert.match(patch, /^\s*-\s+id:\s*local-tune\s*\n\s*name:\s*dsh-local-models\/tune\s*$/m)
})

test('package.json 在顶层 engines.dsh 声明 DSH 兼容范围（0.3 / 0.4），不放在 dsh.engines', () => {
  assert.equal(typeof pkg.engines?.dsh, 'string')
  assert.match(pkg.engines.dsh, />=0\.3\.0-rc\.1/)
  assert.match(pkg.engines.dsh, /<0\.4\.0-0/)
  assert.match(pkg.engines.dsh, /\^0\.4\.0-rc\.1/)
  assert.equal(pkg.dsh?.engines, undefined)
  assert.equal(typeof pkg.engines?.node, 'string')
})

test('三个组件入口各自导出 name / inject / apply，且互不覆盖', async () => {
  const runtime = await loadLib('index.js')
  const profile = await loadLib('profile/index.js')
  const tune = await loadLib('tune/index.js')
  assert.equal(runtime.name, 'dsh-local-models')
  assert.deepEqual([...runtime.inject], ['llm'])
  assert.equal(typeof runtime.apply, 'function')
  assert.equal(profile.name, 'local-profile')
  assert.deepEqual([...profile.inject], ['tools', 'systemPrompt', 'agents'])
  assert.equal(typeof profile.apply, 'function')
  assert.equal(tune.name, 'local-tune')
  assert.deepEqual([...tune.inject], ['tools', 'localModelsTuner'])
  assert.equal(typeof tune.apply, 'function')
})