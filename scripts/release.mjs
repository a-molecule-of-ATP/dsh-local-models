#!/usr/bin/env node
/**
 * release.mjs —— 验证并把两个插件包打成可分发的 npm tarball（默认 dry-run）。
 *
 * 做的事（且只做这些）：
 *   1. 读取两个包的 package.json（name / version）；
 *   2. `--apply` 时：先跑 `verify`（可 `--skip-verify` 跳过），若给了 `--version` 则把两个包
 *      的 version 同步改为该值（只改 version 这一行，其余格式不动）；
 *   3. 分别在两个包目录执行 `npm pack --pack-destination <out>`；
 *   4. 解包校验 tgz 的文件清单：只允许 files 白名单（lib/、locale/、presets/、client.js 等）
 *      以及 dsh-local-models 里 bundled 的 @deepseek-ai/schemastery、@deepseek-ai/cosmokit、
 *      sharp（含 @img/colour、@img/sharp-win32-x64、detect-libc、semver）；
 *      出现 test/、scripts/、docs/、多余 node_modules 等即判失败；
 *   5. 计算 sha256，更新 `<out>/SHA256SUMS`；
 *   6. 打印产出路径与下一步（快照安装 / 切回 link / 发布）命令。
 *
 * 默认 `--dry-run` 只打印计划，不写任何文件。
 *
 * 用法：
 *   node scripts/release.mjs                              # dry-run
 *   node scripts/release.mjs --version 0.2.0 --apply      # 改版本 + 校验 + 打包
 *   node scripts/release.mjs --apply                      # 以当前版本重新打包（目标已存在则失败）
 *   node scripts/release.mjs --apply --overwrite          # 覆盖同名 tgz
 *
 * 选项：
 *   --version <semver>  同时把两个包版本改成该值（只有 --apply 才写入）
 *   --apply             真正执行（默认不写文件、不跑 verify）
 *   --dry-run           只打印计划（默认行为）
 *   --out <dir>         输出目录，默认 <仓库根>/dist
 *   --overwrite         允许覆盖已存在的同名 tgz
 *   --skip-verify       跳过 verify（不推荐）
 *   -h, --help          显示帮助
 */

import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import zlib from 'node:zlib'
import crypto from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(SCRIPT_DIR, '..')

/** 两个插件包（顺序即打包/摘要顺序）。 */
const PACKAGES = [
  { name: 'dsh-local-models', dir: 'packages/dsh-local-models' },
  { name: 'dsh-local-profile', dir: 'packages/dsh-local-profile' },
]

const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/

/** 打包内容白名单：顶层单文件 + 允许的目录前缀（相对 `package/` 之后）。 */
const COMMON_FILES = ['package.json', 'README.md', 'THIRD_PARTY_NOTICES.md', 'LICENSE', 'cordis.patch.yml', 'icon.svg']
const COMMON_PREFIXES = ['lib/', 'locale/']
const PKG_FILES = {
  'dsh-local-models': ['client.js'],
  'dsh-local-profile': [],
}
const PKG_PREFIXES = {
  'dsh-local-models': [
    'node_modules/@deepseek-ai/schemastery/',
    'node_modules/@deepseek-ai/cosmokit/',
    'node_modules/sharp/',
    'node_modules/@img/colour/',
    'node_modules/@img/sharp-win32-x64/',
    'node_modules/detect-libc/',
    'node_modules/semver/',
  ],
  'dsh-local-profile': ['presets/'],
}

function usage() {
  return [
    '用法：node scripts/release.mjs [--version <semver>] [--apply] [--out <dir>] [--overwrite] [--skip-verify]',
    '',
    '验证并把 dsh-local-models / dsh-local-profile 打成 dist/*.tgz（默认 dry-run，只打印计划）。',
    '',
    '选项：',
    '  --version <semver>  同时把两个包 version 改为该值（只有 --apply 才写入）',
    '  --apply             真正执行：verify → 写版本（可选）→ npm pack ×2 → 校验 tgz → SHA256SUMS',
    '  --out <dir>         输出目录（默认 <仓库根>/dist）',
    '  --overwrite         允许覆盖已存在的同名 tgz',
    '  --skip-verify       跳过 verify（不推荐）',
    '  --dry-run           只打印计划（默认）',
    '  -h, --help          显示帮助',
  ].join('\n')
}

function fail(message) {
  process.stderr.write(`\n[release] 错误：${message}\n\n`)
  process.exit(1)
}

function parseArgs(argv) {
  const opts = { apply: false, out: path.join(REPO_ROOT, 'dist'), version: null, overwrite: false, skipVerify: false, help: false }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--apply') opts.apply = true
    else if (arg === '--dry-run') opts.apply = false
    else if (arg === '--overwrite') opts.overwrite = true
    else if (arg === '--skip-verify') opts.skipVerify = true
    else if (arg === '-h' || arg === '--help') opts.help = true
    else if (arg === '--version') {
      const value = argv[i + 1]
      if (!value || value.startsWith('--')) fail('--version 需要一个版本号，例如 --version 0.2.0')
      opts.version = value
      i += 1
    } else if (arg === '--out') {
      const value = argv[i + 1]
      if (!value) fail('--out 需要一个目录路径')
      opts.out = path.resolve(process.cwd(), value)
      i += 1
    } else if (arg.startsWith('--version=')) opts.version = arg.slice('--version='.length)
    else if (arg.startsWith('--out=')) opts.out = path.resolve(process.cwd(), arg.slice('--out='.length))
    else fail(`未知参数 ${arg}（用 --help 查看用法）`)
  }
  if (opts.version !== null && !SEMVER_RE.test(opts.version)) fail(`版本号不合法：${opts.version}（应形如 0.2.0 或 0.2.0-rc.1）`)
  return opts
}

function readPackage(relDir) {
  const file = path.join(REPO_ROOT, relDir, 'package.json')
  const text = fs.readFileSync(file, 'utf8')
  return { file, text, json: JSON.parse(text) }
}

/** 把 package.json 里的 version 行替换为新值（保留其余格式与行尾）。 */
function setPackageVersion(pkg, version) {
  const pattern = /("version"\s*:\s*")[^"]*(")/
  if (!pattern.test(pkg.text)) fail(`在 ${pkg.file} 里找不到 version 字段`)
  const next = pkg.text.replace(pattern, `$1${version}$2`)
  fs.writeFileSync(pkg.file, next, 'utf8')
  JSON.parse(fs.readFileSync(pkg.file, 'utf8'))
}

function run(command, args, options = {}) {
  return spawnSync(command, args, {
    cwd: options.cwd ?? REPO_ROOT,
    stdio: options.stdio ?? 'pipe',
    encoding: 'utf8',
    shell: options.shell ?? false,
    env: { ...process.env, ...(options.env ?? {}) },
  })
}

function runVerify() {
  process.stdout.write('[release] 检查前端产物与 client-src 一致性…\n')
  const client = run(process.execPath, [path.join(REPO_ROOT, 'scripts', 'build-client.mjs'), '--check'], { stdio: 'inherit' })
  if (client.status !== 0) fail('client.js 与 client-src 不一致，请先运行 node scripts/build-client.mjs')
  process.stdout.write('[release] 运行 verify（两个包）…\n')
  const r = run(process.execPath, [path.join(REPO_ROOT, 'packages', 'dsh-local-models', 'test', 'verify.mjs')], { stdio: 'inherit' })
  if (r.status !== 0) fail('dsh-local-models 的 verify 失败，已中止')
  const r2 = run(process.execPath, [path.join(REPO_ROOT, 'packages', 'dsh-local-profile', 'test', 'verify.mjs')], { stdio: 'inherit' })
  if (r2.status !== 0) fail('dsh-local-profile 的 verify 失败，已中止')
}

/** 解压 .tgz 并返回文件条目列表（相对 `package/`）。 */
function listTarballFiles(tgzPath) {
  const raw = fs.readFileSync(tgzPath)
  const buf = zlib.gunzipSync(raw)
  const files = []
  let pos = 0
  let pendingLongName = null
  while (pos + 512 <= buf.length) {
    const header = buf.subarray(pos, pos + 512)
    if (header.every((byte) => byte === 0)) break
    const name = header.subarray(0, 100).toString('utf8').replace(/\0.*$/, '')
    const prefix = header.subarray(345, 500).toString('utf8').replace(/\0.*$/, '')
    const sizeText = header.subarray(124, 136).toString('utf8').replace(/\0.*$/, '').trim()
    const size = Number.parseInt(sizeText, 8) || 0
    const type = String.fromCharCode(header[156])
    const dataStart = pos + 512
    let full = prefix ? `${prefix}/${name}` : name
    if (type === 'x') {
      // pax 扩展头：可能携带 path=...
      const body = buf.subarray(dataStart, dataStart + size).toString('utf8')
      const m = body.match(/(?:^|\n)\d+ path=([^\n]+)/)
      if (m) pendingLongName = m[1]
    } else if (type === 'L') {
      pendingLongName = buf.subarray(dataStart, dataStart + size).toString('utf8').replace(/\0.*$/, '').replace(/\n$/, '')
    } else if (type === '0' || type === '\0') {
      if (pendingLongName) { full = pendingLongName; pendingLongName = null }
      files.push(full)
    }
    pos = dataStart + Math.ceil(size / 512) * 512
  }
  return files
}

function validateTarball(pkgName, tgzPath) {
  const files = listTarballFiles(tgzPath).map((f) => f.replace(/^package\//, ''))
  const singles = new Set([...COMMON_FILES, ...(PKG_FILES[pkgName] ?? [])])
  const prefixes = [...COMMON_PREFIXES, ...(PKG_PREFIXES[pkgName] ?? [])]
  const disallowed = files.filter((rel) => {
    if (singles.has(rel)) return false
    return !prefixes.some((p) => rel.startsWith(p))
  })
  if (disallowed.length > 0) {
    fail(`${pkgName} 的 tgz 含白名单外文件：\n  - ${disallowed.join('\n  - ')}`)
  }
  const mandatory = ['package.json', 'README.md', 'lib/index.js', 'cordis.patch.yml']
  if (pkgName === 'dsh-local-models') {
    mandatory.push(
      'client.js',
      'lib/chat-templates/deepseek-r1-0528-qwen3-8b-tools.jinja',
      'node_modules/@deepseek-ai/schemastery/package.json',
      'node_modules/@deepseek-ai/cosmokit/package.json',
      'node_modules/sharp/package.json',
      'node_modules/@img/colour/package.json',
      'node_modules/@img/sharp-win32-x64/package.json',
      'node_modules/detect-libc/package.json',
      'node_modules/semver/package.json',
    )
  }
  for (const req of mandatory) {
    if (!files.includes(req)) fail(`${pkgName} 的 tgz 缺少必需文件：${req}`)
  }
  return files
}

function sha256(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')
}

function updateShaSums(outDir, tgzPaths) {
  const sumsFile = path.join(outDir, 'SHA256SUMS')
  const map = new Map()
  if (fs.existsSync(sumsFile)) {
    for (const line of fs.readFileSync(sumsFile, 'utf8').split(/\r?\n/)) {
      const m = line.match(/^([0-9a-f]{64})\s+\*?(.+)$/)
      if (m) map.set(m[2].trim(), m[1])
    }
  }
  for (const file of tgzPaths) map.set(path.basename(file), sha256(file))
  const lines = [...map.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([name, hash]) => `${hash}  ${name}`)
  fs.writeFileSync(sumsFile, `${lines.join('\n')}\n`, 'utf8')
  return sumsFile
}

function printNextSteps(outDir, tgzs, versionOf) {
  const models = tgzs.get('dsh-local-models')
  const profile = tgzs.get('dsh-local-profile')
  const profileDir = path.join(process.env.DSH_HOME?.trim() || path.join(os.homedir(), '.dsh'), 'profiles', 'desktop')
  process.stdout.write([
    '',
    '[release] 下一步：',
    `  · 以发布快照安装到 profile（会把两条 link: 切成 file:，装的是 tgz 解包副本）：`,
    `      cd "${profileDir}" && pnpm add "file:${models}" "file:${profile}"`,
    `  · 切回开发 link（改仓库即生效）：`,
    `      node scripts/link-dev.mjs --apply && cd "${profileDir}" && pnpm install`,
    `  · 发布到 npm（包名未加 scope，发布前确认归属）：`,
    `      npm publish "${models}" && npm publish "${profile}"`,
    `  · 或把两个 tgz 作为 GitHub Release 附件上传。`,
    '',
  ].join('\n'))
}

function main() {
  const opts = parseArgs(process.argv.slice(2))
  if (opts.help) {
    process.stdout.write(`${usage()}\n`)
    return
  }

  const targets = PACKAGES.map(({ name, dir }) => {
    const pkg = readPackage(dir)
    if (pkg.json.name !== name) fail(`${dir}/package.json 的 name 是 ${pkg.json.name}，预期 ${name}`)
    return { name, dir, pkg }
  })

  const plannedVersion = opts.version ?? targets[0].pkg.json.version
  if (opts.version !== null) {
    if (targets[1].pkg.json.version !== targets[0].pkg.json.version) {
      process.stdout.write(`[release] 提示：两包当前版本不一致（${targets[0].pkg.json.version} / ${targets[1].pkg.json.version}），将统一为 ${opts.version}\n`)
    }
  }

  const planned = targets.map((t) => ({
    ...t,
    version: opts.version ?? t.pkg.json.version,
    tgz: path.join(opts.out, `${t.name}-${opts.version ?? t.pkg.json.version}.tgz`),
  }))

  const existing = planned.filter((t) => fs.existsSync(t.tgz))

  if (!opts.apply) {
    const lines = [
      '[release] 计划（dry-run，不写任何文件）：',
      ...planned.map((t) => `  · ${t.name.padEnd(18)} ${t.pkg.json.version}${opts.version ? ` -> ${opts.version}` : ''}`),
      `  · 输出目录：${opts.out}`,
      `  · 步骤：${opts.skipVerify ? '' : 'verify → '}${opts.version ? '写版本 → ' : ''}npm pack ×2 → 校验 tgz → SHA256SUMS`,
    ]
    if (existing.length > 0) {
      lines.push(`  ! 同名 tgz 已存在（需 --overwrite 才会覆盖）：${existing.map((t) => path.basename(t.tgz)).join(', ')}`)
    }
    lines.push('  · 传 --apply 才会真正执行。')
    process.stdout.write(`${lines.join('\n')}\n`)
    return
  }

  if (existing.length > 0 && !opts.overwrite) {
    fail(`目标 tgz 已存在：${existing.map((t) => t.tgz).join(', ')}（换 --version 或加 --overwrite）`)
  }

  // 工作区脏不阻止发布，但先提示一下，避免把未提交改动打进去没人知道。
  const gitStatus = run('git', ['status', '--porcelain'], { cwd: REPO_ROOT })
  if (gitStatus.status === 0 && gitStatus.stdout.trim()) {
    process.stdout.write('[release] 提示：工作区有未提交改动，tgz 将是当前工作树内容：\n' + gitStatus.stdout.replace(/^/gm, '  '))
  }

  if (!opts.skipVerify) runVerify()

  if (opts.version !== null) {
    for (const t of targets) setPackageVersion(t.pkg, opts.version)
    process.stdout.write(`[release] 已把两个包版本写为 ${opts.version}\n`)
  }

  fs.mkdirSync(opts.out, { recursive: true })
  const tgzPaths = []
  for (const t of planned) {
    const r = run('npm', ['pack', '--pack-destination', opts.out, '--json'], {
      cwd: path.join(REPO_ROOT, t.dir),
      shell: process.platform === 'win32',
    })
    if (r.status !== 0) fail(`npm pack ${t.name} 失败：\n${r.stderr || r.stdout}`)
    let info
    try {
      info = JSON.parse(r.stdout.trim())[0]
    } catch {
      fail(`npm pack ${t.name} 的输出无法解析：\n${r.stdout}`)
    }
    const tgz = path.join(opts.out, info.filename)
    if (!fs.existsSync(tgz)) fail(`npm pack 没有产出 ${tgz}`)
    const files = validateTarball(t.name, tgz)
    const sizeKb = (fs.statSync(tgz).size / 1024).toFixed(1)
    process.stdout.write(`[release] ${path.basename(tgz)}  ${sizeKb} KiB  ${files.length} 个文件  校验通过\n`)
    tgzPaths.push(tgz)
  }

  const sumsFile = updateShaSums(opts.out, tgzPaths)
  process.stdout.write(`[release] 已更新 ${sumsFile}\n`)
  const tgzMap = new Map(planned.map((t) => [t.name, t.tgz]))
  printNextSteps(opts.out, tgzMap)
}

main()
