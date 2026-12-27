#!/usr/bin/env node
/**
 * 只读审计 catalog.json 与静态来源/中文词典的差异（不改任何文件）。
 *
 * DSH 0.3 的 ToolDefinition / ToolEntries 不记录「工具 → 注册插件」，
 * 因此新装插件带来的工具只能由维护者显式补进 lib/tool-dictionary.js 的 TOOL_SOURCES。
 * 本脚本列出所有未命中词典的工具及其宿主 description / guidanceSection，
 * 供一次性批量补齐，避免每轮靠命名前缀临时猜分组。
 *
 * 用法：node scripts/audit-catalog.mjs [--json]
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { classifyTool } from '../packages/dsh-local-models/lib/tool-dictionary.js'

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
const unclassified = []
for (const item of tools) {
  const name = String(item?.name ?? '').trim()
  if (!name || name === 'run_code') continue
  const meta = classifyTool(name)
  if (meta.sourceId !== '其他') continue
  const description = typeof item.description === 'string' ? item.description.replace(/\s+/g, ' ').trim() : ''
  unclassified.push({
    name,
    description,
    guidanceSection: typeof item.guidanceSection === 'string' ? item.guidanceSection : '',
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
    const hint = item.guidanceSection ? ` [section=${item.guidanceSection}]` : ''
    process.stdout.write(`  - ${item.name}${hint}\n      ${item.description || '(宿主未提供 description)'}\n`)
  }
}
