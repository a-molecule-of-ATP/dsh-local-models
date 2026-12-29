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

/** 自动学习词典：静态词典未命中的工具/说明段，在 catalog 刷新时立刻补充中文释义与归属。 */
export function autoDictionaryPath() {
  return path.join(stateDir(), 'tool-dictionary.auto.json')
}

export function loadAutoDictionary(file = autoDictionaryPath()) {
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
    return {
      updatedAt: typeof raw?.updatedAt === 'string' ? raw.updatedAt : null,
      tools: raw?.tools && typeof raw.tools === 'object' && !Array.isArray(raw.tools) ? raw.tools : {},
      sections: raw?.sections && typeof raw.sections === 'object' && !Array.isArray(raw.sections) ? raw.sections : {},
    }
  } catch {
    return { updatedAt: null, tools: {}, sections: {} }
  }
}

export function saveAutoDictionary(dict, file = autoDictionaryPath()) {
  try {
    const dir = path.dirname(file)
    fs.mkdirSync(dir, { recursive: true })
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
    const payload = {
      updatedAt: new Date().toISOString(),
      tools: dict.tools && typeof dict.tools === 'object' ? dict.tools : {},
      sections: dict.sections && typeof dict.sections === 'object' ? dict.sections : {},
    }
    fs.writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
    fs.renameSync(tmp, file)
    return payload
  } catch {
    return null
  }
}

function emptyCatalog() {
  return { updatedAt: null, tools: [], sections: [] }
}

let cache = { key: '', value: emptyCatalog() }

/**
 * 读取由精简层组件 local-profile（lib/profile）写出的 catalog.json，并补充来源、中文释义与 locked 标记。
 * - installed：可用工具（全局清单 + 本地模型白名单内实际声明的工具）；visible：最近一次本地
 *   模型拼装实际下发的工具（全局快照，会随最近一次会话的档位变化，不用于展示“不可用”）。
 *   raw.locked === true —— 宿主 agent scope 自注册（如 cua_run_code / glob / grep / read），
 *   tools.restrict 拿不掉，UI 标为不可移除；由精简层按「本轮可见但不在 root 全局注册表」显式标记。
 * - 说明段只保留用户可控的独立段：跳过 complete 段（宿主重建，无法撤回）与全部 tool:*
 *   工具说明段（包括 tool:goal/tool:jobs/tool:pty 等共享段，它们跟随工具勾选自动保留/撤回，
 *   由 local-profile 组件按真实工具归属控制）。text 为最近一次拼装置空前的原文；chars 为
 *   原文字数；两者均为 0/空表示该条件性说明段本次未产出正文。
 */
export function readCatalog() {
  const file = catalogPath()
  try {
    const stat = fs.statSync(file)
    const key = `${file}:${stat.mtimeMs}:${stat.size}`
    if (cache.key === key) return cache.value
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
    const value = annotateCatalog(raw, { persist: true })
    cache = { key, value }
    return value
  } catch {
    cache = { key: '', value: emptyCatalog() }
    return cache.value
  }
}

/** profile 端发现的插件包名（来自已安装插件源码的 name 声明）；非法值忽略。 */
function ownerPackageOf(item) {
  const raw = typeof item?.ownerPackage === 'string' ? item.ownerPackage.trim() : ''
  return /^(@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/i.test(raw) ? raw : ''
}

/** 宿主 ToolDefinition.description 取首句，供列表中一行显示。 */
function shortDescription(text) {
  const clean = String(text ?? '').replace(/\s+/g, ' ').trim()
  if (clean.length === 0) return ''
  const first = clean.split(/(?<=[.。!！?？])\s*/)[0] || clean
  return first.length > 120 ? `${first.slice(0, 119)}…` : first
}

export function annotateCatalog(raw, options = {}) {
  const result = emptyCatalog()
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return result
  result.updatedAt = typeof raw.updatedAt === 'string' && raw.updatedAt.length > 0 ? raw.updatedAt : null
  const autoDict = options.autoDictionary ?? loadAutoDictionary()
  let autoChanged = false
  const tools = []
  const seenTools = new Set()
  for (const item of Array.isArray(raw.tools) ? raw.tools : []) {
    const name = String(item?.name ?? '').trim()
    // run_code 是 DSH PTC 根的程序入口（保留名），不是用户可选工具，也不进白名单。
    if (name === 'run_code') continue
    if (!TOOL_NAME_RE.test(name) || seenTools.has(name)) continue
    seenTools.add(name)
    // 词典命中的用词典；未命中时优先用自动学习词典，其次 profile 端从已安装插件源码发现的
    // ownerPackage（精确 name 声明且唯一命中），再其次诚实标「未归类」。
    const meta = classifyTool(name)
    const mcpMatch = /^mcp__([^_][^]*?)__(.+)$/.exec(name)
    const mcpServer = mcpMatch && mcpMatch[1] && !mcpMatch[1].includes('__') ? mcpMatch[1] : ''
    const owner = mcpServer
      ? `mcp:${mcpServer}`
      : (ownerPackageOf(item) || (typeof autoDict.tools[name]?.ownerPackage === 'string' ? autoDict.tools[name].ownerPackage : ''))
    const ownerTitle = mcpServer
      ? mcpServer
      : ((typeof item?.ownerLabel === 'string' ? item.ownerLabel.trim() : '') || (typeof autoDict.tools[name]?.ownerLabel === 'string' ? autoDict.tools[name].ownerLabel : ''))
    const ownerLabel = owner ? `${ownerTitle || owner}（${owner}）` : ownerTitle
    const source = mcpServer
      ? { sourceId: `mcp:${mcpServer}`, sourceLabel: `MCP · ${mcpServer}`, kind: 'plugin', zh: meta.zh }
      : (meta.sourceId !== '其他' || !owner
        ? meta
        : { sourceId: owner, sourceLabel: `插件 · ${ownerTitle || owner}`, kind: 'plugin', zh: meta.zh })
    const declaredName = typeof item?.displayName === 'string' ? item.displayName.trim() : ''
    const learnedZh = autoDict.tools[name]?.zh || ''
    const zh = meta.zh || declaredName || source.zh || learnedZh || shortDescription(item?.description)
    const rawOwnerSource = typeof item?.ownerSource === 'string' ? item.ownerSource : ''
    const ownerSource = mcpServer
      ? 'mcp'
      : (['declared', 'inferred'].includes(rawOwnerSource)
        ? rawOwnerSource
        : (meta.sourceId !== '其他' || owner ? (meta.sourceId !== '其他' ? 'static' : 'inferred') : ''))
    if (!meta.zh && zh && (autoDict.tools[name]?.zh !== zh || (owner && autoDict.tools[name]?.ownerPackage !== owner) || (ownerTitle && autoDict.tools[name]?.ownerLabel !== ownerTitle) || (ownerSource && autoDict.tools[name]?.ownerSource !== ownerSource))) {
      autoDict.tools[name] = {
        zh,
        ...(owner ? { ownerPackage: owner, ownerLabel } : {}),
        ...(ownerSource ? { ownerSource } : {}),
        updatedAt: new Date().toISOString(),
      }
      autoChanged = true
    }
    const installed = item?.installed === true
    const visible = item?.visible === true
    // 新 catalog 写显式 locked 字段；旧 catalog 没有该字段时沿用旧规则兜底（root 未注册但本轮可见）。
    const locked = typeof item?.locked === 'boolean' ? item.locked : (visible && !installed)
    tools.push({
      name,
      zh: zh || source.zh || learnedZh,
      sourceId: source.sourceId,
      sourceLabel: source.sourceLabel,
      kind: source.kind,
      ownerSource,
      ownerPackage: owner || '',
      installed,
      visible,
      locked,
      ...(meta.zh ? {} : { autoLearned: true }),
    })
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
  if (options.persist === true && autoChanged) saveAutoDictionary(autoDict, options.autoDictionaryPath)
  return result
}
