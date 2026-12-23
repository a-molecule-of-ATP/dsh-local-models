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
 * - installed：root 作用域注册过；visible：最近一次本地模型拼装实际下发的工具（全局快照，
 *   会随最近一次会话的档位变化，因此只用于推导 locked，不用于展示“不可用”）。
 *   visible === true && installed === false —— 宿主 agent scope 自注册（如 cua_run_code），
 *   tools.restrict 拿不掉，UI 标为不可移除。
 * - 说明段只保留用户可控的独立段：跳过 complete 段（宿主重建，无法撤回）与跟随工具的
 *   tool:<工具名> 段。text 为最近一次拼装置空前的原文；chars 为原文字数；两者均为 0/空表示
 *   该条件性说明段本次未产出正文。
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

export function annotateCatalog(raw) {
  const result = emptyCatalog()
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return result
  result.updatedAt = typeof raw.updatedAt === 'string' && raw.updatedAt.length > 0 ? raw.updatedAt : null
  const tools = []
  const seenTools = new Set()
  for (const item of Array.isArray(raw.tools) ? raw.tools : []) {
    const name = String(item?.name ?? '').trim()
    if (!TOOL_NAME_RE.test(name) || seenTools.has(name)) continue
    seenTools.add(name)
    const meta = classifyTool(name)
    const installed = item?.installed === true
    const visible = item?.visible === true
    tools.push({
      name,
      zh: meta.zh,
      sourceId: meta.sourceId,
      sourceLabel: meta.sourceLabel,
      kind: meta.kind,
      installed,
      visible,
      locked: visible && !installed,
    })
  }
  tools.sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === 'native' ? -1 : 1
    if (a.sourceId !== b.sourceId) return a.sourceId < b.sourceId ? -1 : 1
    return a.name < b.name ? -1 : a.name > b.name ? 1 : 0
  })
  result.tools = tools

  const toolNames = new Set(tools.map((tool) => tool.name))
  const sections = []
  const seenSections = new Set()
  for (const item of Array.isArray(raw.sections) ? raw.sections : []) {
    const name = String(item?.name ?? '').trim()
    if (!SECTION_NAME_RE.test(name) || seenSections.has(name)) continue
    if (item?.complete === true) continue
    if (isAutoToolSection(name, toolNames)) continue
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
