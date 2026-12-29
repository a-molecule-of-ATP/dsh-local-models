// 插件工具归属发现：DSH 0.3 的 ToolDefinition / ToolEntries 不记录注册者插件，
// 但已安装插件在 profile/node_modules 里是真实源码，工具注册对象几乎都写成
// `name: '<tool>'`。这里按「已安装且带 dsh/cordis 字段的插件包」扫一遍源码，
// 把精确命中的字面量声明作为归属证据；同一工具命中多个包时不猜（返回未归属）。
//
// 结果按「插件包列表签名」缓存到 stateDir/owner-cache.json，插件版本不变时零扫描。
import fs from 'node:fs'
import path from 'node:path'

const MAX_SCAN_BYTES = 2 * 1024 * 1024
const MAX_DEPTH = 5
const SKIP_DIRS = new Set(['node_modules', '.git', 'test', 'tests', '__tests__', 'docs', 'assets'])
const NAME_DECL_RE = /\bname\s*:\s*['"]([a-z][a-z0-9_]{1,40})['"]/g
const PACKAGE_NAME_RE = /^(@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/i

/** 找到本 profile 目录：node_modules/dsh-local-models 存在的那些 profile。 */
export function findProfileDirs(root) {
  try {
    const out = []
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const dir = path.join(root, entry.name)
      if (fs.existsSync(path.join(dir, 'node_modules', 'dsh-local-models'))) out.push(dir)
    }
    return out
  } catch {
    return []
  }
}

/** 列出 profile 内声明了 dsh 或 cordis 字段的插件包（顶层与 @scope）。 */
export function listPluginPackages(profileDir) {
  const nm = path.join(profileDir, 'node_modules')
  const out = []
  const consider = (dir) => {
    try {
      const pj = path.join(dir, 'package.json')
      const stat = fs.statSync(pj)
      const pkg = JSON.parse(fs.readFileSync(pj, 'utf8'))
      if (!pkg || (!pkg.dsh && !pkg.cordis)) return
      const name = typeof pkg.name === 'string' && PACKAGE_NAME_RE.test(pkg.name) ? pkg.name : ''
      if (!name) return
      let displayName = ''
      try {
        const locale = JSON.parse(fs.readFileSync(path.join(dir, 'locale', 'zh.json'), 'utf8'))
        if (typeof locale?.meta?.title === 'string' && locale.meta.title.trim()) displayName = locale.meta.title.trim()
      } catch {
        /* 没有中文 locale */
      }
      let displayNameEn = ''
      try {
        const locale = JSON.parse(fs.readFileSync(path.join(dir, 'locale', 'en.json'), 'utf8'))
        if (typeof locale?.meta?.title === 'string' && locale.meta.title.trim()) displayNameEn = locale.meta.title.trim()
      } catch {
        /* 没有英文 locale */
      }
      if (!displayName) {
        const direct = pkg?.dsh?.title ?? pkg?.cordis?.title ?? pkg?.displayName
        if (typeof direct === 'string' && direct.trim()) displayName = direct.trim()
        else if (direct && typeof direct === 'object' && typeof direct.zh === 'string' && direct.zh.trim()) displayName = direct.zh.trim()
        else if (direct && typeof direct === 'object' && typeof direct.en === 'string' && direct.en.trim()) displayName = direct.en.trim()
      }
      if (!displayNameEn) {
        const direct = pkg?.dsh?.title ?? pkg?.cordis?.title ?? pkg?.displayName
        if (direct && typeof direct === 'object' && typeof direct.en === 'string' && direct.en.trim()) displayNameEn = direct.en.trim()
      }
      if (!displayName && typeof pkg.description === 'string' && /[\u4e00-\u9fff]/.test(pkg.description)) {
        displayName = pkg.description.split(/[。.!！?？\n]/)[0].slice(0, 40)
      }
      out.push({ name, dir, version: String(pkg.version ?? ''), mtime: Math.trunc(stat.mtimeMs), displayName, displayNameEn, declaredTools: parseDeclaredTools(pkg?.dsh?.tools ?? pkg?.cordis?.tools) })
    } catch {
      /* 无 package.json 或损坏：忽略 */
    }
  }
  let entries = []
  try {
    entries = fs.readdirSync(nm, { withFileTypes: true })
  } catch {
    return out
  }
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue
    const dir = path.join(nm, entry.name)
    if (!entry.isDirectory()) continue
    if (entry.name.startsWith('@')) {
      try {
        for (const sub of fs.readdirSync(dir, { withFileTypes: true })) {
          if (sub.isDirectory()) consider(path.join(dir, sub.name))
        }
      } catch {
        /* 忽略不可读 scope 目录 */
      }
    } else {
      consider(dir)
    }
  }
  return out
}

const DECLARED_TOOL_NAME_RE = /^[A-Za-z][A-Za-z0-9_.:-]{0,79}$/

/** 解析 package.json 的 `dsh.tools` / `cordis.tools` 声明（支持字符串或对象列表）。 */
export function parseDeclaredTools(raw) {
  if (!Array.isArray(raw)) return []
  const out = []
  const seen = new Set()
  for (const item of raw) {
    let name = ''
    let displayName = ''
    let displayNameEn = ''
    let userDescription = ''
    let modelDescription = ''
    if (typeof item === 'string') {
      name = item.trim()
    } else if (item && typeof item === 'object') {
      name = String(item.name ?? '').trim()
      const title = item.title
      displayName = String(item.displayName ?? item.zh ?? (title && typeof title === 'object' ? title.zh : title) ?? '').trim()
      displayNameEn = String(item.displayNameEn ?? item.en ?? (title && typeof title === 'object' ? title.en : '') ?? '').trim()
      userDescription = String(item.userDescription ?? '').trim()
      modelDescription = String(item.modelDescription ?? item.description ?? '').trim()
    }
    if (!DECLARED_TOOL_NAME_RE.test(name) || seen.has(name)) continue
    seen.add(name)
    out.push({
      name,
      ...(displayName ? { displayName } : {}),
      ...(displayNameEn ? { displayNameEn } : {}),
      ...(userDescription ? { userDescription } : {}),
      ...(modelDescription ? { modelDescription } : {}),
    })
  }
  return out
}

/** 从 `@scope/pkg/subpath` 或 `pkg/subpath` 提取 npm 包名；相对路径/非法 specifier 返回空。 */
export function packageNameOfModule(moduleName) {
  const raw = String(moduleName ?? '').trim()
  if (!raw || raw.startsWith('.') || raw.startsWith('/') || raw.startsWith('\\') || raw.includes('://')) return ''
  const parts = raw.split(/[\\/]/)
  const name = raw.startsWith('@') ? (parts.length >= 2 ? `${parts[0]}/${parts[1]}` : '') : parts[0]
  return PACKAGE_NAME_RE.test(name) ? name : ''
}

function titleOfMeta(meta) {
  const title = meta && typeof meta === 'object' ? meta.title : undefined
  if (typeof title === 'string') return title.trim()
  if (title && typeof title === 'object') {
    const preferred = ['zh', 'zh-CN', 'zh-Hans']
    for (const key of preferred) {
      if (typeof title[key] === 'string' && title[key].trim()) return title[key].trim()
    }
    if (typeof title.en === 'string' && title.en.trim()) return title.en.trim()
    for (const value of Object.values(title)) {
      if (typeof value === 'string' && value.trim()) return value.trim()
    }
  }
  return ''
}

/**
 * 把 DSH `pluginInventory.list()` 快照规范化成包级清单：
 * 条目 + agentPresets 组合行都算已加载模块，标题来自宿主解析后的 locale（meta.title）。
 */
export function parseInventorySnapshot(snapshot) {
  const map = new Map()
  const add = (row) => {
    const moduleName = String(row?.moduleName ?? '').trim()
    const name = packageNameOfModule(moduleName)
    if (!name) return
    const title = titleOfMeta(row?.meta)
    const prev = map.get(name)
    if (prev) {
      if (!prev.displayName && title) prev.displayName = title
      if (!prev.entryId && row?.entryId) prev.entryId = String(row.entryId)
      return
    }
    map.set(name, {
      name,
      moduleName,
      displayName: title,
      displayNameEn: typeof row?.meta?.title === 'object' && typeof row.meta.title?.en === 'string' ? row.meta.title.en.trim() : '',
      entryId: typeof row?.entryId === 'string' ? row.entryId : '',
      enabled: row?.enabled !== false,
      fiberPhase: typeof row?.fiberPhase === 'string' ? row.fiberPhase : null,
    })
  }
  for (const entry of Array.isArray(snapshot?.entries) ? snapshot.entries : []) add(entry)
  for (const preset of Array.isArray(snapshot?.agentPresets) ? snapshot.agentPresets : []) {
    for (const row of Array.isArray(preset?.rows) ? preset.rows : []) add(row)
  }
  return [...map.values()]
}

/** 合并 profile 内插件包，并用 Loader 清单过滤/补全（Loader 认为已加载的包优先）。 */
function collectPluginPackages({ roots = [], inventory = null } = {}) {
  const merged = new Map()
  if (Array.isArray(roots)) {
    for (const root of roots) {
      for (const profileDir of findProfileDirs(root)) {
        for (const pkg of listPluginPackages(profileDir)) {
          if (!merged.has(pkg.name)) merged.set(pkg.name, pkg)
        }
      }
    }
  }
  const invList = Array.isArray(inventory) ? inventory.filter((item) => item && typeof item.name === 'string' && item.name) : []
  if (invList.length === 0) return { packages: [...merged.values()], inventory: [] }
  const invMap = new Map(invList.map((item) => [item.name, item]))
  const kept = [...merged.values()].filter((pkg) => invMap.has(pkg.name))
  // inventory 可能只有部分模块名可解析（相对路径/内置模块）：交集为空时退回全量扫描，避免全盘丢失归属。
  const packages = kept.length > 0 ? kept : [...merged.values()]
  return { packages, inventory: invList }
}

const ICON_MIME = {
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
}
const ICON_MAX_BYTES = 256 * 1024

function packageIconRelative(pkg) {
  const direct = pkg?.icon
  if (typeof direct === 'string' && direct.trim()) return direct.trim()
  const exported = pkg?.exports?.['./icon']
  const fromExports = typeof exported === 'string' ? exported : (exported && typeof exported === 'object' ? (exported.default ?? exported.import ?? exported.require) : '')
  if (typeof fromExports === 'string' && fromExports.trim()) return fromExports.trim()
  for (const fallback of ['icon.svg', 'icon.png', 'icon.webp', 'icon.jpg', 'icon.jpeg', 'icon.gif']) {
    if (fs.existsSync(path.join(pkgDirOf(pkg), fallback))) return fallback
  }
  return ''
}

function pkgDirOf(pkg) {
  return pkg?.dir || ''
}

/**
 * 运行时读取已安装插件自己的图标（不把任何图标资源放进本包）。
 * 返回 data URL；包不存在、路径越界、非普通文件或过大时返回空字符串。
 */
export function readPluginIcon(packageName, { roots = [] } = {}) {
  const name = String(packageName ?? '').trim()
  if (!PACKAGE_NAME_RE.test(name)) return ''
  for (const root of Array.isArray(roots) ? roots : []) {
    for (const profileDir of findProfileDirs(root)) {
      const dir = path.join(profileDir, 'node_modules', ...name.split('/'))
      let pkg
      try {
        pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'))
      } catch {
        continue
      }
      if (!pkg || pkg.name !== name) continue
      const relative = packageIconRelative({ ...pkg, dir })
      if (!relative) continue
      const absolute = path.resolve(dir, relative)
      const rel = path.relative(dir, absolute)
      if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) continue
      const ext = path.extname(absolute).toLowerCase()
      const mime = ICON_MIME[ext]
      if (!mime) continue
      try {
        const stat = fs.lstatSync(absolute)
        if (!stat.isFile() || stat.size <= 0 || stat.size > ICON_MAX_BYTES) continue
        const data = fs.readFileSync(absolute)
        return `data:${mime};base64,${data.toString('base64')}`
      } catch {
        /* try next profile */
      }
    }
  }
  return ''
}

/** 发现已安装插件的中文显示名：Loader meta.title → locale/zh.json meta.title → dsh.title → 含中文 description 首句。 */
export function discoverPluginLabels({ roots = [], inventory = null } = {}) {
  const { packages, inventory: invList } = collectPluginPackages({ roots, inventory })
  const labels = {}
  for (const item of invList) {
    if (item.displayName) labels[item.name] = item.displayName
  }
  for (const pkg of packages) {
    if (!labels[pkg.name] && pkg.displayName) labels[pkg.name] = pkg.displayName
  }
  return labels
}

/** 读取已安装插件包 manifest 里显式声明的工具（dsh.tools）；冲突声明不归属。 */
export function discoverDeclaredTools({ roots = [], inventory = null } = {}) {
  const tools = {}
  const candidates = new Map()
  const { packages } = collectPluginPackages({ roots, inventory })
  if (packages.length === 0) return { tools, owners: {} }
  for (const pkg of packages) {
    for (const tool of Array.isArray(pkg.declaredTools) ? pkg.declaredTools : []) {
      const set = candidates.get(tool.name) || new Set()
      set.add(pkg.name)
      candidates.set(tool.name, set)
      if (!tools[tool.name]) tools[tool.name] = { ...tool, owners: [] }
      if (!tools[tool.name].owners.includes(pkg.name)) tools[tool.name].owners.push(pkg.name)
    }
  }
  const owners = {}
  for (const [name, entry] of Object.entries(tools)) {
    const list = candidates.get(name) || new Set()
    if (list.size === 1) owners[name] = [...list][0]
    else entry.ambiguous = true
  }
  return { tools, owners }
}

/** 扫描插件包源码里的 `name: '<tool>'` 声明，返回 tool → Set<packageName>。 */
export function scanNameDeclarations(packages) {
  const byTool = new Map()
  for (const pkg of packages) {
    const seen = new Set()
    const stack = [[pkg.dir, 0]]
    while (stack.length > 0) {
      const [dir, depth] = stack.pop()
      if (depth > MAX_DEPTH) continue
      let entries
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true })
      } catch {
        continue
      }
      for (const entry of entries) {
        const full = path.join(dir, entry.name)
        if (entry.isDirectory()) {
          if (!SKIP_DIRS.has(entry.name)) stack.push([full, depth + 1])
          continue
        }
        if (!/\.(js|mjs|cjs)$/.test(entry.name) || entry.name.endsWith('.min.js')) continue
        let stat
        try {
          stat = fs.statSync(full)
        } catch {
          continue
        }
        if (stat.size > MAX_SCAN_BYTES) continue
        let text
        try {
          text = fs.readFileSync(full, 'utf8')
        } catch {
          continue
        }
        NAME_DECL_RE.lastIndex = 0
        let match
        while ((match = NAME_DECL_RE.exec(text)) !== null) seen.add(match[1])
      }
    }
    for (const tool of seen) {
      let set = byTool.get(tool)
      if (!set) {
        set = new Set()
        byTool.set(tool, set)
      }
      set.add(pkg.name)
    }
  }
  return byTool
}

/**
 * 给一批工具名找唯一归属插件包。
 * 返回值 { toolName: packageName }；未命中或命中多个包的都不返回（留给上层归「其他」）。
 */
export function discoverToolOwners({ toolNames = [], roots = [], inventory = null, cacheFile = '' } = {}) {
  const owners = {}
  const wanted = [...new Set((Array.isArray(toolNames) ? toolNames : []).map((name) => String(name ?? '').trim()).filter(Boolean))]
  if (wanted.length === 0 || !Array.isArray(roots) || roots.length === 0) return owners
  const { packages } = collectPluginPackages({ roots, inventory })
  if (packages.length === 0) return owners
  const signature = packages
    .map((pkg) => `${pkg.name}@${pkg.version}:${pkg.mtime}`)
    .sort()
    .join('|')

  let byTool = null
  if (cacheFile) {
    try {
      const cached = JSON.parse(fs.readFileSync(cacheFile, 'utf8'))
      if (cached && cached.signature === signature && cached.owners && typeof cached.owners === 'object') {
        byTool = new Map()
        for (const [tool, list] of Object.entries(cached.owners)) {
          if (Array.isArray(list)) byTool.set(tool, new Set(list))
        }
      }
    } catch {
      /* 缓存缺失或损坏：重扫 */
    }
  }
  if (!byTool) {
    byTool = scanNameDeclarations(packages)
    if (cacheFile) {
      try {
        fs.mkdirSync(path.dirname(cacheFile), { recursive: true })
        const ownersObj = {}
        for (const [tool, set] of [...byTool.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
          ownersObj[tool] = [...set].sort()
        }
        fs.writeFileSync(cacheFile, `${JSON.stringify({ signature, owners: ownersObj }, null, 2)}\n`, 'utf8')
      } catch {
        /* 缓存写入失败不影响本次结果 */
      }
    }
  }
  for (const tool of wanted) {
    const set = byTool.get(tool)
    if (set && set.size === 1) owners[tool] = [...set][0]
  }
  return owners
}
