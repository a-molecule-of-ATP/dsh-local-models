// 插件工具归属发现：从已安装插件包源码的 `name: '<tool>'` 声明精确归属，歧义不猜。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { discoverDeclaredTools, discoverPluginLabels, discoverToolOwners, findProfileDirs, listPluginPackages, parseDeclaredTools, parseInventorySnapshot, readPluginIcon } from '../lib/profile/owner-discovery.js'

function makeProfile() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-owner-scan-'))
  const profile = path.join(home, 'profiles', 'desktop')
  const nm = path.join(profile, 'node_modules')
  fs.mkdirSync(path.join(nm, 'dsh-local-models'), { recursive: true })
  fs.writeFileSync(path.join(nm, 'dsh-local-models', 'package.json'), JSON.stringify({ name: 'dsh-local-models', dsh: {} }))
  const writePlugin = (name, files) => {
    const dir = path.join(nm, ...name.split('/'))
    fs.mkdirSync(path.join(dir, 'lib'), { recursive: true })
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name, version: '1.0.0', dsh: {} }))
    for (const [file, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, 'lib', file), text)
  }
  writePlugin('dsh-world-core', {
    'life.js': "defineTool({ name: 'cancel_alarm', description: 'x' })\nconst ALARM = ['plan_day']\n",
  })
  writePlugin('@scope/tools', {
    'a.js': "register({ name: 'own_tool' })\nconst shared = 'dual_tool'\nregister({ name: 'dual_tool' })\n",
  })
  writePlugin('other-plugin', {
    'b.js': "register({ name: 'dual_tool' })\n",
  })
  return { home, profile }
}

test('findProfileDirs 只认安装了 dsh-local-models 的 profile', () => {
  const { home } = makeProfile()
  const roots = findProfileDirs(path.join(home, 'profiles'))
  assert.equal(roots.length, 1)
  assert.match(roots[0], /desktop$/)
})

test('discoverToolOwners：唯一精确 name 声明归属，歧义与仅文本提及不归属', () => {
  const { home } = makeProfile()
  const cacheFile = path.join(home, 'owner-cache.json')
  const owners = discoverToolOwners({
    toolNames: ['cancel_alarm', 'plan_day', 'own_tool', 'dual_tool', 'ghost_tool'],
    roots: [path.join(home, 'profiles')],
    cacheFile,
  })
  assert.equal(owners.cancel_alarm, 'dsh-world-core', '精确 name 声明命中')
  assert.equal(owners.plan_day, undefined, '只在字符串数组里出现不算注册证据')
  assert.equal(owners.own_tool, '@scope/tools', 'scope 包同样识别')
  assert.equal(owners.dual_tool, undefined, '多个包都声明时不算唯一归属')
  assert.equal(owners.ghost_tool, undefined)
  assert.ok(fs.existsSync(cacheFile), '扫描结果写入缓存')
})

test('discoverToolOwners：签名不变时复用缓存，包变化后重扫', () => {
  const { home, profile } = makeProfile()
  const cacheFile = path.join(home, 'owner-cache.json')
  const roots = [path.join(home, 'profiles')]
  discoverToolOwners({ toolNames: ['cancel_alarm'], roots, cacheFile })
  const cached = JSON.parse(fs.readFileSync(cacheFile, 'utf8'))
  // 篡改缓存里的归属：若仍复用缓存，结果应体现篡改值，证明没重扫。
  cached.owners.cancel_alarm = ['cached-pkg']
  fs.writeFileSync(cacheFile, JSON.stringify(cached))
  assert.equal(discoverToolOwners({ toolNames: ['cancel_alarm'], roots, cacheFile }).cancel_alarm, 'cached-pkg')
  // 插件版本变化 → 签名变化 → 重扫得到真实包名。
  const pj = path.join(profile, 'node_modules', 'dsh-world-core', 'package.json')
  const pkg = JSON.parse(fs.readFileSync(pj, 'utf8'))
  pkg.version = '1.0.1'
  fs.writeFileSync(pj, JSON.stringify(pkg))
  assert.equal(discoverToolOwners({ toolNames: ['cancel_alarm'], roots, cacheFile }).cancel_alarm, 'dsh-world-core')
})

test('parseDeclaredTools / discoverDeclaredTools：manifest 显式声明优先，冲突不归属', () => {
  assert.deepEqual(parseDeclaredTools([
    'simple_tool',
    { name: 'rich_tool', title: { zh: '富工具', en: 'Rich Tool' }, userDescription: '给用户', modelDescription: '给模型' },
  ]), [
    { name: 'simple_tool' },
    { name: 'rich_tool', displayName: '富工具', displayNameEn: 'Rich Tool', userDescription: '给用户', modelDescription: '给模型' },
  ])
  assert.deepEqual(parseDeclaredTools('bad'), [])

  const { home, profile } = makeProfile()
  const nm = path.join(profile, 'node_modules')
  const patchPkg = (name, dsh) => {
    const pj = path.join(nm, ...name.split('/'), 'package.json')
    const pkg = JSON.parse(fs.readFileSync(pj, 'utf8'))
    pkg.dsh = { ...pkg.dsh, ...dsh }
    fs.writeFileSync(pj, JSON.stringify(pkg))
  }
  patchPkg('dsh-world-core', { tools: [{ name: 'declared_tool', title: { zh: '声明工具', en: 'Declared' } }] })
  fs.mkdirSync(path.join(nm, 'locale-pkg'), { recursive: true })
  fs.writeFileSync(path.join(nm, 'locale-pkg', 'package.json'), JSON.stringify({
    name: 'locale-pkg',
    dsh: { tools: [{ name: 'local_model_status', title: { zh: '本地模型状态', en: 'Status' } }] },
  }))
  const result = discoverDeclaredTools({ roots: [path.join(home, 'profiles')] })
  assert.equal(result.owners.declared_tool, 'dsh-world-core')
  assert.equal(result.owners.local_model_status, 'locale-pkg')
  assert.equal(result.tools.declared_tool.displayName, '声明工具')
  assert.equal(result.tools.declared_tool.displayNameEn, 'Declared')
})

test('readPluginIcon：运行时读取已安装插件自己的 icon，拒绝路径越界与非法包名', () => {
  const { home, profile } = makeProfile()
  const roots = [path.join(home, 'profiles')]
  const nm = path.join(profile, 'node_modules')
  const iconPkg = path.join(nm, 'icon-pkg')
  fs.mkdirSync(path.join(iconPkg, 'art'), { recursive: true })
  fs.writeFileSync(path.join(iconPkg, 'package.json'), JSON.stringify({ name: 'icon-pkg', exports: { './icon': './art/logo.svg' } }))
  fs.writeFileSync(path.join(iconPkg, 'art', 'logo.svg'), '<svg xmlns="http://www.w3.org/2000/svg"></svg>')
  const icon = readPluginIcon('icon-pkg', { roots })
  assert.match(icon, /^data:image\/svg\+xml;base64,/)
  assert.match(Buffer.from(icon.split(',')[1], 'base64').toString('utf8'), /<svg/)

  const evilPkg = path.join(nm, 'evil-pkg')
  fs.mkdirSync(evilPkg, { recursive: true })
  fs.writeFileSync(path.join(evilPkg, 'package.json'), JSON.stringify({ name: 'evil-pkg', icon: '../../outside.svg' }))
  fs.writeFileSync(path.join(profile, 'outside.svg'), '<svg/>')
  assert.equal(readPluginIcon('evil-pkg', { roots }), '', '不允许 ../ 越界读取')
  assert.equal(readPluginIcon('../outside', { roots }), '')
  assert.equal(readPluginIcon('missing-pkg', { roots }), '')
})

test('parseInventorySnapshot / Loader 清单：解析模块包名、双语标题，并用于标签覆盖与归属过滤', () => {
  const inventory = parseInventorySnapshot({
    entries: [
      { entryId: 'e1', moduleName: '@scope/dsh-demo/subpath', meta: { title: { zh: '演示插件', en: 'Demo Plugin' } }, enabled: true },
      { entryId: 'e2', moduleName: 'dsh-world-core', meta: { title: '世界核心' }, enabled: true },
      { entryId: 'e3', moduleName: './relative/ignored', meta: { title: '忽略' }, enabled: true },
    ],
    agentPresets: [
      { id: 'p1', rows: [{ entryId: 'r1', moduleName: 'dsh-local-tune', meta: { title: { en: 'Local Tune', zh: '本地调优' } }, enabled: 'conditional' }] },
    ],
  })
  const byName = Object.fromEntries(inventory.map((item) => [item.name, item]))
  assert.deepEqual(Object.keys(byName).sort(), ['@scope/dsh-demo', 'dsh-local-tune', 'dsh-world-core'])
  assert.equal(byName['@scope/dsh-demo'].displayName, '演示插件')
  assert.equal(byName['@scope/dsh-demo'].displayNameEn, 'Demo Plugin')
  assert.equal(byName['dsh-local-tune'].displayName, '本地调优')

  const { home, profile } = makeProfile()
  const patchPkg = (name, dsh) => {
    const pj = path.join(profile, 'node_modules', ...name.split('/'), 'package.json')
    const pkg = JSON.parse(fs.readFileSync(pj, 'utf8'))
    pkg.dsh = { ...pkg.dsh, ...dsh }
    fs.writeFileSync(pj, JSON.stringify(pkg))
  }
  patchPkg('dsh-world-core', { tools: ['declared_tool'] })
  fs.mkdirSync(path.join(profile, 'node_modules', 'unused-plugin'), { recursive: true })
  fs.writeFileSync(path.join(profile, 'node_modules', 'unused-plugin', 'package.json'), JSON.stringify({
    name: 'unused-plugin', dsh: { tools: ['unused_only'] },
  }))
  const roots = [path.join(home, 'profiles')]
  // Loader 只列出 dsh-world-core：unused-plugin 的声明应被过滤掉
  const declared = discoverDeclaredTools({ roots, inventory })
  assert.equal(declared.owners.declared_tool, 'dsh-world-core')
  assert.equal(declared.owners.unused_only, undefined, '未加载插件不参与声明归属')
  const labels = discoverPluginLabels({ roots, inventory })
  assert.equal(labels['dsh-world-core'], '世界核心')
})

test('listPluginPackages 忽略非插件包（无 dsh/cordis 字段）', () => {
  const { home, profile } = makeProfile()
  const plain = path.join(profile, 'node_modules', 'plain-lib')
  fs.mkdirSync(plain, { recursive: true })
  fs.writeFileSync(path.join(plain, 'package.json'), JSON.stringify({ name: 'plain-lib', version: '0.1.0' }))
  const names = listPluginPackages(profile).map((pkg) => pkg.name).sort()
  assert.deepEqual(names, ['@scope/tools', 'dsh-local-models', 'dsh-world-core', 'other-plugin'])
})
