#!/usr/bin/env node
/**
 * link-dev.mjs —— 把本仓库的两个插件以 `link:` 形式登记到 DSH 桌面 profile。
 *
 * 做的事（且只做这些）：
 *   1. 读取 profile 的 package.json；
 *   2. 只把 `dependencies` 里的 `dsh-local-models` 与 `dsh-local-profile` 两条
 *      设为 `link:<仓库绝对路径>/packages/<pkg>`，并把两个包名追加到
 *      `dsh.profile.bundles` 激活列表（已存在则不动），其余字段一律原样保留；
 *   3. `--apply` 时先把原 package.json 备份为 `package.json.bak-link-dev-<时间戳>`，
 *      再原子写回；默认 `--dry-run` 只打印计划，不写任何文件。
 *
 * 脚本不会运行 pnpm，也不会启动/重启 DSH —— 只把要执行的命令和后续启用步骤打印出来。
 *
 * 用法：
 *   node scripts/link-dev.mjs                          # dry-run（默认）
 *   node scripts/link-dev.mjs --apply                  # 备份后写入
 *   node scripts/link-dev.mjs --profile <dir> --apply  # 指定 profile 目录
 *
 * 选项：
 *   --profile <dir>    profile 目录（内含 package.json），也可直接给 package.json 路径；
 *                      默认 `${DSH_HOME:-~/.dsh}/profiles/desktop`
 *   --apply            真正写入（写前备份）
 *   --dry-run          只打印（默认行为）
 *   -h, --help         显示帮助
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(SCRIPT_DIR, '..')

/** 需要登记到 profile dependencies 的两个包（顺序即新增时的追加顺序）。 */
const PLUGIN_PACKAGES = ['dsh-local-models', 'dsh-local-profile']

function defaultProfileDir() {
  const dshHome = String(process.env.DSH_HOME ?? '').trim() || path.join(os.homedir(), '.dsh')
  return path.join(dshHome, 'profiles', 'desktop')
}

function fail(message) {
  process.stderr.write(`\n[link-dev] 错误：${message}\n\n`)
  process.exit(1)
}

function usage() {
  return [
    '用法：node scripts/link-dev.mjs [--apply | --dry-run] [--profile <dir>]',
    '',
    '把本仓库的 dsh-local-models / dsh-local-profile 以 link: 形式登记到 DSH 桌面 profile 的',
    'package.json（只改 dependencies 两条与 dsh.profile.bundles 激活列表，其余字段不动）。默认 dry-run，不写任何文件。',
    '',
    '选项：',
    `  --profile <dir>   profile 目录（或其中的 package.json）；默认 ${defaultProfileDir()}`,
    '  --apply           备份 package.json 后写入（备份名 package.json.bak-link-dev-<时间戳>）',
    '  --dry-run         只打印将要做的改动（默认）',
    '  -h, --help        显示本帮助',
    '',
    '本脚本不会运行 pnpm，也不会启动 DSH；执行后会打印下一步命令与启用说明。',
  ].join('\n')
}

function parseArgs(argv) {
  const opts = { apply: false, profile: null, help: false }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--apply') {
      opts.apply = true
    } else if (arg === '--dry-run') {
      opts.apply = false
    } else if (arg === '--profile' || arg === '-p') {
      const value = argv[++i]
      if (!value) fail('--profile 需要一个目录参数')
      opts.profile = value
    } else if (arg.startsWith('--profile=')) {
      const value = arg.slice('--profile='.length)
      if (!value) fail('--profile= 后面需要一个目录参数')
      opts.profile = value
    } else if (arg === '--help' || arg === '-h') {
      opts.help = true
    } else {
      fail(`未知参数：${arg}（用 --help 查看用法）`)
    }
  }
  return opts
}

/** 本地时间戳，形如 20261220-153012（与 profile 里已有备份的命名习惯一致）。 */
function timestamp(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0')
  return (
    `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}` +
    `-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
  )
}

/** 把绝对路径转成 pnpm link: 规范里的正斜杠形式（如 link:C:/.../packages/dsh-local-models）。 */
function toLinkSpec(targetDir) {
  const posix = targetDir.replace(/\\/g, '/').replace(/\/+$/, '')
  return `link:${posix}`
}

/** 探测原文件的缩进与换行风格，写回时尽量保持一致。 */
function detectFormat(raw) {
  const indentMatch = raw.match(/^[ \t]+(?=")/m)
  const indent = indentMatch ? indentMatch[0] : '  '
  const eol = raw.includes('\r\n') ? '\r\n' : '\n'
  return { indent, eol }
}

function serialize(value, { indent, eol }) {
  return `${JSON.stringify(value, null, indent).replace(/\n/g, eol)}${eol}`
}

/** 先写同目录临时文件再 rename；rename 失败（如杀软占用）时退回直接覆盖。 */
function atomicWrite(file, content) {
  const tmp = `${file}.tmp-link-dev-${process.pid}`
  try {
    fs.writeFileSync(tmp, content, 'utf8')
    fs.renameSync(tmp, file)
  } catch (error) {
    try {
      fs.rmSync(tmp, { force: true })
    } catch {
      /* ignore */
    }
    fs.writeFileSync(file, content, 'utf8')
    return { mode: 'direct', note: `原子替换失败（${error?.code ?? error?.message ?? error}），已直接写入` }
  }
  return { mode: 'atomic', note: null }
}

function resolveProfilePackagePath(profileOpt) {
  const base = profileOpt === null ? defaultProfileDir() : path.resolve(profileOpt)
  if (path.basename(base).toLowerCase() === 'package.json') {
    return { profileDir: path.dirname(base), pkgPath: base }
  }
  return { profileDir: base, pkgPath: path.join(base, 'package.json') }
}

function main() {
  const opts = parseArgs(process.argv.slice(2))
  if (opts.help) {
    process.stdout.write(`${usage()}\n`)
    return
  }

  const { profileDir, pkgPath } = resolveProfilePackagePath(opts.profile)
  const mode = opts.apply ? 'APPLY（会写文件）' : 'DRY-RUN（只打印，不写文件）'

  process.stdout.write(`[link-dev] 模式：${mode}\n`)
  process.stdout.write(`[link-dev] 仓库根：${REPO_ROOT}\n`)
  process.stdout.write(`[link-dev] profile：${profileDir}\n`)
  process.stdout.write(`[link-dev] 目标文件：${pkgPath}\n`)

  if (!fs.existsSync(pkgPath)) {
    fail(
      `找不到 profile 的 package.json：${pkgPath}\n` +
        `请确认 DSH 桌面 profile 已创建，或用 --profile <dir> 指向正确的 profile 目录。`,
    )
  }

  let raw
  try {
    raw = fs.readFileSync(pkgPath, 'utf8')
  } catch (error) {
    fail(`读不了 ${pkgPath}：${error?.message ?? error}`)
  }

  const stripBom = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw
  let pkg
  try {
    pkg = JSON.parse(stripBom)
  } catch (error) {
    fail(`${pkgPath} 不是合法 JSON：${error?.message ?? error}`)
  }
  if (pkg === null || typeof pkg !== 'object' || Array.isArray(pkg)) {
    fail(`${pkgPath} 顶层不是 JSON 对象，拒绝修改`)
  }

  const existingDeps = pkg.dependencies
  if (existingDeps !== undefined && (existingDeps === null || typeof existingDeps !== 'object' || Array.isArray(existingDeps))) {
    fail(`${pkgPath} 里的 dependencies 不是对象，拒绝修改`)
  }
  const deps = { ...(existingDeps ?? {}) }

  // 计算两条目标依赖（只碰这两个 key，其余依赖原样保留）。
  const changes = []
  for (const name of PLUGIN_PACKAGES) {
    const pkgDir = path.join(REPO_ROOT, 'packages', name)
    const spec = toLinkSpec(pkgDir)
    const before = Object.prototype.hasOwnProperty.call(deps, name) ? deps[name] : undefined
    if (before === spec) {
      changes.push({ name, spec, status: 'unchanged', before })
    } else {
      changes.push({ name, spec, status: before === undefined ? 'add' : 'update', before })
      deps[name] = spec
    }
    const manifest = path.join(pkgDir, 'package.json')
    if (!fs.existsSync(manifest)) {
      process.stdout.write(`[link-dev] 警告：未找到 ${manifest}，该链接目标可能尚不完整（仍按计划登记）。\n`)
    }
  }

  // DSH 的 bundle 激活列表在 dsh.profile.bundles；只依赖 link: 不会让插件出现在页面上。
  const bundleChanges = []
  const bundlesSupported = Boolean(
    pkg.dsh && typeof pkg.dsh === 'object' && pkg.dsh.profile && typeof pkg.dsh.profile === 'object',
  )
  const bundles = bundlesSupported && Array.isArray(pkg.dsh.profile.bundles)
    ? [...pkg.dsh.profile.bundles]
    : []
  if (bundlesSupported) {
    for (const name of PLUGIN_PACKAGES) {
      if (bundles.includes(name)) {
        bundleChanges.push({ name, status: 'unchanged' })
      } else {
        bundles.push(name)
        bundleChanges.push({ name, status: 'add' })
      }
    }
  } else {
    process.stdout.write('[link-dev] 警告：profile package.json 没有 dsh.profile 对象；只登记 dependencies，不创建 bundles 列表。\n')
  }

  const dependenciesChanged = changes.some((item) => item.status !== 'unchanged')
  const bundlesChanged = bundleChanges.some((item) => item.status !== 'unchanged')
  const changed = dependenciesChanged || bundlesChanged

  process.stdout.write('\n[link-dev] dependencies 计划改动：\n')
  for (const item of changes) {
    if (item.status === 'add') {
      process.stdout.write(`  + ${item.name}: "${item.spec}"（新增）\n`)
    } else if (item.status === 'update') {
      process.stdout.write(`  ~ ${item.name}: "${String(item.before)}" → "${item.spec}"（更新）\n`)
    } else {
      process.stdout.write(`  = ${item.name}: "${item.spec}"（已一致，不改）\n`)
    }
  }
  process.stdout.write('  其余依赖、name、private 等字段保持原样。\n')
  process.stdout.write('\n[link-dev] dsh.profile.bundles 计划改动：\n')
  if (!bundlesSupported) {
    process.stdout.write('  （profile 结构不支持，跳过）\n')
  } else {
    for (const item of bundleChanges) {
      process.stdout.write(
        item.status === 'add'
          ? `  + ${item.name}（追加到激活列表）\n`
          : `  = ${item.name}（已在激活列表）\n`,
      )
    }
  }

  const nextPkg = bundlesChanged
    ? { ...pkg, dependencies: deps, dsh: { ...pkg.dsh, profile: { ...pkg.dsh.profile, bundles } } }
    : { ...pkg, dependencies: deps }
  const format = detectFormat(stripBom)
  const nextContent = serialize(nextPkg, format)

  if (!changed) {
    process.stdout.write('\n[link-dev] package.json 已是目标状态，无需备份或写入。\n')
  } else if (!opts.apply) {
    process.stdout.write('\n[link-dev] 写入后的 dependencies 预览：\n')
    const preview = JSON.stringify(deps, null, format.indent)
      .split('\n')
      .map((line) => `  ${line}`)
      .join(format.eol)
    process.stdout.write(`${preview}${format.eol}`)
    process.stdout.write(`\n[link-dev] DRY-RUN：未写入任何文件。若要真正写入，请加 --apply（会先备份为 ${path.basename(pkgPath)}.bak-link-dev-<时间戳>）。\n`)
  } else {
    const backupPath = `${pkgPath}.bak-link-dev-${timestamp()}`
    try {
      fs.copyFileSync(pkgPath, backupPath)
    } catch (error) {
      fail(`备份失败，未做任何修改：${error?.message ?? error}`)
    }
    process.stdout.write(`\n[link-dev] 已备份：${backupPath}\n`)
    const write = atomicWrite(pkgPath, nextContent)
    process.stdout.write(`[link-dev] 已写入：${pkgPath}${write.note ? `（${write.note}）` : ''}\n`)
  }

  // 无论 dry-run 还是 apply，都把后续步骤打印清楚（脚本本身不执行这些命令）。
  const pnpmCmd = `pnpm install --dir "${profileDir}"`
  const cdCmd = `cd "${profileDir}" && pnpm install`
  process.stdout.write('\n[link-dev] 下一步（本脚本不会自动执行）：\n')
  process.stdout.write('  1) 安装/刷新链接（在 profile 目录执行；link: 只建链接，不复制文件）：\n')
  process.stdout.write(`       ${cdCmd}\n`)
  process.stdout.write(`     等价写法：${pnpmCmd}\n`)
  process.stdout.write('  2) 激活插件：dsh.profile.bundles 已按上面的计划处理；若未改动（例如未传 --apply），请在 DSH 插件管理页启用，\n')
  process.stdout.write('     或手工把包名加入 dsh.profile.bundles。保存后重启 DSH 桌面端，在插件页应出现「本地模型」标签。\n')
  process.stdout.write('     （"dsh-local-profile" 当前是 Phase 3 占位，可先不启用。）\n')
  process.stdout.write('  3) 生成开发用模型配置（默认 dry-run，加 --apply 才写入 ~/.dsh/local-models/config.json）：\n')
  process.stdout.write('       node scripts/seed-dev-state.mjs --apply\n')
  process.stdout.write('  4) 运行自测：\n')
  process.stdout.write('       npm run verify\n')
  if (changed) {
    process.stdout.write('\n[link-dev] 回滚：用本次备份覆盖 package.json（同时还原 dependencies 与 dsh.profile.bundles），再重新执行 pnpm install。\n')
  }
  process.stdout.write(
    '\n[link-dev] 提示：启用插件时 dsh.profile.bundles 会被改动；若之后不再需要该插件，除了还原 dependencies，\n' +
      '           也请把它从 dsh.profile.bundles 中移除，再执行一次 pnpm install。\n',
  )
}

main()
