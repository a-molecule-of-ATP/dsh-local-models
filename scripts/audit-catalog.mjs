#!/usr/bin/env node
/**
 * 只读审计 catalog.json 与静态来源/中文词典的差异（不改任何文件）。
 *
 * 工具来源有两条：精简层（lib/profile/owner-discovery.js）从已安装插件源码精确发现 ownerPackage
 * （name: '<tool>' 且唯一命中），以及 lib/tool-dictionary.js 的显式词典。
 * 本脚本按与面板相同的标注逻辑列出仍然「未归类」的工具及其宿主 description；
 * 正常应长期为 0，出现新条目时优先检查插件包源码的 name 声明形态，必要时再补词典。
 *
 * 用法：node scripts/audit-catalog.mjs [--json]
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { annotateCatalog } from '../packages/dsh-local-models/lib/catalog.js'

const asJson = process.argv.includes('--json')
const stateDir = process.env.DSH_LOCAL_MODELS_STATE_DIR?.trim()
  || process.env.DSH_HOME?.trim()
  || path.join(os.homedir(), '.dsh')
const file = path.join(stateDir.endsWith('local-models') ? stateDir : path.join(stateDir, 'local-models'), 'catalog.json')

let raw
try {
  raw = JSON.parse(fs.readFileSync(file, 'utf8'))
} catch (error) {
  process.stderr.write(`[audit-catalog] 无法读取 ${file}：${error?.message ?? error}\n`)
  process.exit(1)
}

const tools = Array.isArray(raw.tools) ? raw.tools : []
// 用与面板相同的标注逻辑（词典 + 已安装插件源码发现的 ownerPackage）判断是否仍未归类。
const annotated = annotateCatalog(raw)
const sourceByName = new Map(annotated.tools.map((tool) => [tool.name, tool.sourceId]))
const unclassified = []
for (const item of tools) {
  const name = String(item?.name ?? '').trim()
  if (!name || name === 'run_code') continue
  if (sourceByName.get(name) && sourceByName.get(name) !== '其他') continue
  const description = typeof item.description === 'string' ? item.description.replace(/\s+/g, ' ').trim() : ''
  unclassified.push({
    name,
    description,
    installed: item.installed === true,
    visible: item.visible === true,
  })
}
unclassified.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))

if (asJson) {
  process.stdout.write(`${JSON.stringify({ updatedAt: raw.updatedAt ?? null, total: tools.length, unclassified }, null, 2)}\n`)
} else {
  process.stdout.write(`[audit-catalog] ${file}\n`)
  process.stdout.write(`[audit-catalog] updatedAt=${raw.updatedAt ?? 'null'} 工具总数=${tools.length} 未归类=${unclassified.length}\n`)
  for (const item of unclassified) {
    process.stdout.write(`  - ${item.name}\n      ${item.description || '(宿主未提供 description)'}\n`)
  }
}
