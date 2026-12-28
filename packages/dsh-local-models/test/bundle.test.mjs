// Bundle composition tests: one package exposes two cordis components via cordis.patch.yml.
// - local-models  → package entry (lib/index.js), runtime + panel bridge host
// - local-profile → subpath export dsh-local-models/profile (lib/profile/index.js), slimming layer
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadLib } from './helpers.mjs'

const PKG_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const pkg = JSON.parse(fs.readFileSync(path.join(PKG_DIR, 'package.json'), 'utf8'))
const patch = fs.readFileSync(path.join(PKG_DIR, 'cordis.patch.yml'), 'utf8')

test('单包双组件：package.json 暴露 ./profile 子路径入口，files 含 presets/', () => {
  assert.equal(pkg.exports['.'], './lib/index.js')
  assert.equal(pkg.exports['./profile'], './lib/profile/index.js')
  assert.ok(pkg.files.includes('presets/'))
  assert.ok(fs.existsSync(path.join(PKG_DIR, 'lib', 'profile', 'index.js')))
  assert.ok(fs.existsSync(path.join(PKG_DIR, 'lib', 'profile', 'owner-discovery.js')))
})

test('cordis.patch.yml：cordis:group 聚合 local-models 与 local-profile 两个组件', () => {
  assert.match(patch, /^\s*-\s+id:\s*local-models-bundle\s*$/m)
  assert.match(patch, /^\s*name:\s*cordis:group\s*$/m)
  assert.match(patch, /^\s*group:\s*true\s*$/m)
  assert.match(patch, /^\s*-\s+id:\s*local-models\s*\n\s*name:\s*dsh-local-models\s*$/m)
  assert.match(patch, /^\s*-\s+id:\s*local-profile\s*\n\s*name:\s*dsh-local-models\/profile\s*$/m)
})

test('package.json 在顶层 engines.dsh 声明 DSH 兼容范围（0.3 / 0.4），不放在 dsh.engines', () => {
  assert.equal(typeof pkg.engines?.dsh, 'string')
  assert.match(pkg.engines.dsh, />=0\.3\.0-rc\.1/)
  assert.match(pkg.engines.dsh, /<0\.5\.0-0/)
  assert.equal(pkg.dsh?.engines, undefined)
  assert.equal(typeof pkg.engines?.node, 'string')
})

test('两个组件入口各自导出 name / inject / apply，且互不覆盖', async () => {
  const runtime = await loadLib('index.js')
  const profile = await loadLib('profile/index.js')
  assert.equal(runtime.name, 'dsh-local-models')
  assert.deepEqual([...runtime.inject], ['llm'])
  assert.equal(typeof runtime.apply, 'function')
  assert.equal(profile.name, 'local-profile')
  assert.deepEqual([...profile.inject], ['tools', 'systemPrompt', 'agents'])
  assert.equal(typeof profile.apply, 'function')
})
