import fs from 'node:fs'
import path from 'node:path'
import { normalizeConfig, stateDir } from './store.js'
import {
  classifySection,
  classifyTool,
  isAutoToolSection,
  SECTION_NAME_RE,
  TOOL_NAME_RE,
} from './whitelist.js'

export function catalogPath() {
  return path.join(stateDir(), 'catalog.json')
}

function emptyCatalog() {
  return { updatedAt: null, tools: [], sections: [] }
}

let cache = { key: '', value: emptyCatalog() }

/**
 * 读取由 dsh-local-profile 写出的 catalog.json，并补充来源、中文释义与 locked 标记。
 * - installed：可用工具（全局清单 + 本地模型白名单内实际声明的工具）；visible：最近一次本地
 *   模型拼装实际下发的工具（全局快照，会随最近一次会话的档位变化，不用于展示“不可用”）。
 *   raw.locked === true —— 宿主 agent scope 自注册（如 cua_run_code / glob / grep / read），
 *   tools.restrict 拿不掉，UI 标为不可移除；由精简层按「本轮可见但不在 root 全局注册表」显式标记。
 * - 说明段只保留用户可控的独立段：跳过 complete 段（宿主重建，无法撤回）与全部 tool:*
 *   工具说明段（包括 tool:goal/tool:jobs/tool:pty 等共享段，它们跟随工具勾选自动保留/撤回，
 *   由 dsh-local-profile 按真实工具归属控制）。text 为最近一次拼装置空前的原文；chars 为
 *   原文字数；两者均为 0/空表示该条件性说明段本次未产出正文。
 */
export function readCatalog() {
  const file = catalogPath()
  try {
    const stat = fs.statSync(file)
    const key = `${file}:${stat.mtimeMs}:${stat.size}`
    if (cache.key === key) return cache.value
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
    const value = annotateCatalog(raw)
    cache = { key, value }
    return value
  } catch {
    cache = { key: '', value: emptyCatalog() }
    return cache.value
  }
}

// 宿主 guidance.section 的常见非插件命名空间；其余前缀按插件名动态分组。
const NON_PLUGIN_NAMESPACES = new Set(['context', 'tool', 'soul', 'plan', 'harness', 'mnemon', 'mcp', 'complete'])

/** 静态词典未命中时，从宿主采集的 guidanceSection / mcp__ 命名推断来源。 */
function dynamicSource(item) {
  const section = typeof item?.guidanceSection === 'string' ? item.guidanceSection.trim() : ''
  const name = String(item?.name ?? '').trim()
  let match = section.match(/^plugin:([A-Za-z0-9][A-Za-z0-9._-]*)/)
  if (match) return { sourceId: `plugin:${match[1]}`, sourceLabel: `插件 · ${match[1]}`, kind: 'plugin' }
  match = name.match(/^mcp__([A-Za-z0-9][A-Za-z0-9._-]*)__/)
  if (match) return { sourceId: `mcp:${match[1]}`, sourceLabel: `MCP · ${match[1]}`, kind: 'plugin' }
  match = section.match(/^([A-Za-z][A-Za-z0-9._-]*):/)
  if (match && !NON_PLUGIN_NAMESPACES.has(match[1])) {
    return { sourceId: `plugin:${match[1]}`, sourceLabel: `插件 · ${match[1]}`, kind: 'plugin' }
  }
  return null
}

/** 宿主 ToolDefinition.description 取首句，供列表中一行显示。 */
function shortDescription(text) {
  const clean = String(text ?? '').replace(/\s+/g, ' ').trim()
  if (clean.length === 0) return ''
  const first = clean.split(/(?<=[.。!！?？])\s*/)[0] || clean
  return first.length > 120 ? `${first.slice(0, 119)}…` : first
}

export function annotateCatalog(raw) {
  const result = emptyCatalog()
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return result
  result.updatedAt = typeof raw.updatedAt === 'string' && raw.updatedAt.length > 0 ? raw.updatedAt : null
  const tools = []
  const seenTools = new Set()
  for (const item of Array.isArray(raw.tools) ? raw.tools : []) {
    const name = String(item?.name ?? '').trim()
    // run_code 是 DSH PTC 根的程序入口（保留名），不是用户可选工具，也不进白名单。
    if (name === 'run_code') continue
    if (!TOOL_NAME_RE.test(name) || seenTools.has(name)) continue
    seenTools.add(name)
    const meta = classifyTool(name)
    // 静态中文词典优先；未命中的新工具按宿主元数据动态归类并显示宿主 description。
    const source = meta.sourceId === '其他' ? (dynamicSource(item) || meta) : meta
    const installed = item?.installed === true
    const visible = item?.visible === true
    // 新 catalog 写显式 locked 字段；旧 catalog 没有该字段时沿用旧规则兜底（root 未注册但本轮可见）。
    const locked = typeof item?.locked === 'boolean' ? item.locked : (visible && !installed)
    tools.push({
      name,
      zh: meta.zh || shortDescription(item?.description),
      sourceId: source.sourceId,
      sourceLabel: source.sourceLabel,
      kind: source.kind,
      installed,
      visible,
      locked,
    })
  }
  // 静态表与宿主元数据都未命中的工具：同命名前缀 ≥3 个时自动聚组，不让「其他」变成垃圾桶。
  const unclassified = tools.filter((tool) => tool.sourceId === '其他')
  const prefixCounts = new Map()
  for (const tool of unclassified) {
    const match = tool.name.match(/^([a-z][a-z0-9]{1,20})_/)
    if (match) prefixCounts.set(match[1], (prefixCounts.get(match[1]) ?? 0) + 1)
  }
  for (const tool of unclassified) {
    const match = tool.name.match(/^([a-z][a-z0-9]{1,20})_/)
    if (match && (prefixCounts.get(match[1]) ?? 0) >= 3) {
      tool.sourceId = `prefix:${match[1]}`
      tool.sourceLabel = `插件 · ${match[1]}*`
    }
  }
  tools.sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === 'native' ? -1 : 1
    if (a.sourceId !== b.sourceId) return a.sourceId < b.sourceId ? -1 : 1
    return a.name < b.name ? -1 : a.name > b.name ? 1 : 0
  })
  result.tools = tools

  const sections = []
  const seenSections = new Set()
  for (const item of Array.isArray(raw.sections) ? raw.sections : []) {
    const name = String(item?.name ?? '').trim()
    if (!SECTION_NAME_RE.test(name) || seenSections.has(name)) continue
    if (item?.complete === true) continue
    if (isAutoToolSection(name)) continue
    seenSections.add(name)
    const meta = classifySection(name)
    sections.push({
      name,
      zh: meta.zh,
      sourceId: meta.sourceId,
      sourceLabel: meta.sourceLabel,
      kind: meta.kind,
      chars: Number.isFinite(Number(item?.chars)) ? Math.max(0, Math.trunc(Number(item.chars))) : 0,
      text: typeof item?.text === 'string' ? item.text : '',
      complete: false,
    })
  }
  sections.sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === 'native' ? -1 : 1
    if (a.sourceId !== b.sourceId) return a.sourceId < b.sourceId ? -1 : a.sourceId > b.sourceId ? 1 : 0
    return a.name < b.name ? -1 : a.name > b.name ? 1 : 0
  })
  result.sections = sections
  return result
}
