#!/usr/bin/env node
/**
 * seed-dev-state.mjs —— 生成开发用的 `~/.dsh/local-models/config.json`
 * （或 `DSH_LOCAL_MODELS_STATE_DIR` 指向的目录），把三个本地 GGUF 模型登记进去。
 *
 * 默认 `--dry-run` 只打印将写入的内容；加 `--apply` 才真正写文件，写前若已有 config.json
 * 会先备份为 `config.json.bak-<时间戳>`，再整文件原子替换。
 *
 * 只读校验引擎与模型文件是否存在：不存在只给警告，不会让脚本失败。
 *
 * 用法：
 *   node scripts/seed-dev-state.mjs                 # dry-run（默认）
 *   node scripts/seed-dev-state.mjs --apply         # 备份后写入
 *   node scripts/seed-dev-state.mjs --state-dir <dir> --apply
 *
 * 状态目录优先级：
 *   1. `--state-dir <dir>`（命令行显式指定）
 *   2. 环境变量 `DSH_LOCAL_MODELS_STATE_DIR`
 *   3. `${DSH_HOME:-~/.dsh}/local-models`
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

/** 已有 GGUF 的位置（与 docs/archive/CONTRACT-phase1.md 一致）。 */
const MODEL_DIR = 'C:/Users/a_mol/WorkBuddy/2026-12-19-18-49-26/.poc/models'
const ENGINE_PATH = 'D:/llama-poc/engine/llama-server.exe'

/** 开发用配置：整文件写入，字段与 docs/archive/CONTRACT-phase1.md §1 对齐。 */
const DEV_CONFIG = {
  version: 1,
  enginePath: ENGINE_PATH,
  idleMinutes: 10,
  autoStartOnRequest: true,
  models: [
    {
      id: 'qwen3.5-4b',
      name: 'Qwen3.5 4B 视觉',
      gguf: `${MODEL_DIR}/qwen3.5-4b.gguf`,
      mmproj: `${MODEL_DIR}/qwen3.5-4b-mmproj.gguf`,
      contextWindow: 32768,
      maxTokens: 4096,
      vision: true,
      thinking: 'toggle',
      extraArgs: [],
    },
    {
      id: 'qwen3.5-9b',
      name: 'Qwen3.5 9B 纯文本',
      gguf: `${MODEL_DIR}/qwen3.5-9b.gguf`,
      mmproj: null,
      contextWindow: 32768,
      maxTokens: 4096,
      vision: false,
      thinking: 'toggle',
      extraArgs: [],
    },
    {
      id: 'deepseek-r1-8b',
      name: 'DeepSeek R1 8B 推理',
      gguf: `${MODEL_DIR}/deepseek-r1-8b.gguf`,
      mmproj: null,
      contextWindow: 24576,
      maxTokens: 4096,
      vision: false,
      thinking: 'always',
      extraArgs: [],
    },
  ],
}

function fail(message) {
  process.stderr.write(`\n[seed-dev] 错误：${message}\n\n`)
  process.exit(1)
}

function usage() {
  return [
    '用法：node scripts/seed-dev-state.mjs [--apply | --dry-run] [--state-dir <dir>]',
    '',
    '把三个开发用模型（qwen3.5-4b 视觉 / qwen3.5-9b 纯文本 / deepseek-r1-8b）写入',
    '<stateDir>/config.json。默认 dry-run 只打印；--apply 才写（写前备份已有 config.json）。',
    '',
    '选项：',
    '  --state-dir <dir>  覆盖状态目录（优先于环境变量）；目录不存在时 --apply 会创建',
    '  --apply            备份（如已存在）后写入 config.json',
    '  --dry-run          只打印将写入的内容（默认）',
    '  -h, --help         显示本帮助',
    '',
    '状态目录优先级：--state-dir > DSH_LOCAL_MODELS_STATE_DIR > ${DSH_HOME:-~/.dsh}/local-models',
  ].join('\n')
}

function parseArgs(argv) {
  const opts = { apply: false, stateDir: null, help: false }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--apply') {
      opts.apply = true
    } else if (arg === '--dry-run') {
      opts.apply = false
    } else if (arg === '--state-dir') {
      const value = argv[++i]
      if (!value) fail('--state-dir 需要一个目录参数')
      opts.stateDir = value
    } else if (arg.startsWith('--state-dir=')) {
      const value = arg.slice('--state-dir='.length)
      if (!value) fail('--state-dir= 后面需要一个目录参数')
      opts.stateDir = value
    } else if (arg === '--help' || arg === '-h') {
      opts.help = true
    } else {
      fail(`未知参数：${arg}（用 --help 查看用法）`)
    }
  }
  return opts
}

/** 与 packages/dsh-local-models/lib/store.js 的 stateDir() 保持同一优先级。 */
function resolveStateDir(opts) {
  if (opts.stateDir) return path.resolve(opts.stateDir)
  const explicit = String(process.env.DSH_LOCAL_MODELS_STATE_DIR ?? '').trim()
  if (explicit) return path.resolve(explicit)
  const dshHome = String(process.env.DSH_HOME ?? '').trim() || path.join(os.homedir(), '.dsh')
  return path.join(path.resolve(dshHome), 'local-models')
}

function timestamp(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0')
  return (
    `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}` +
    `-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
  )
}

/** 只读检查：返回 { ok, detail }，任何异常都转成提示而不抛出。 */
function probeFile(file) {
  try {
    const stat = fs.statSync(file)
    if (!stat.isFile()) return { ok: false, detail: '不是普通文件' }
    return { ok: true, detail: `存在，${stat.size.toLocaleString('en-US')} 字节` }
  } catch (error) {
    const code = error?.code
    if (code === 'ENOENT') return { ok: false, detail: '不存在' }
    if (code === 'EACCES' || code === 'EPERM') return { ok: false, detail: `无权访问（${code}）` }
    return { ok: false, detail: `无法读取（${code ?? error?.message ?? error}）` }
  }
}

/** 先写临时文件再 rename；rename 失败时退回直接写入。 */
function atomicWrite(file, content) {
  const tmp = `${file}.tmp-${process.pid}`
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
    return { note: `原子替换失败（${error?.code ?? error?.message ?? error}），已直接写入` }
  }
  return { note: null }
}

function main() {
  const opts = parseArgs(process.argv.slice(2))
  if (opts.help) {
    process.stdout.write(`${usage()}\n`)
    return
  }

  const stateDir = resolveStateDir(opts)
  const configFile = path.join(stateDir, 'config.json')
  const content = `${JSON.stringify(DEV_CONFIG, null, 2)}\n`
  const mode = opts.apply ? 'APPLY（会写文件）' : 'DRY-RUN（只打印，不写文件）'

  process.stdout.write(`[seed-dev] 模式：${mode}\n`)
  process.stdout.write(`[seed-dev] 状态目录：${stateDir}\n`)
  process.stdout.write(`[seed-dev] 配置文件：${configFile}\n`)

  // ── 只读校验：引擎与模型文件 ────────────────────────────────────────────
  const warnings = []
  process.stdout.write('\n[seed-dev] 文件检查（只读，不创建/不修改任何文件）：\n')

  const engineCheck = probeFile(ENGINE_PATH)
  process.stdout.write(`  ${engineCheck.ok ? '✓' : '!'} 引擎 llama-server：${ENGINE_PATH} —— ${engineCheck.detail}\n`)
  if (!engineCheck.ok) warnings.push(`引擎路径不可用（${engineCheck.detail}）：${ENGINE_PATH}`)

  for (const model of DEV_CONFIG.models) {
    const ggufCheck = probeFile(model.gguf)
    process.stdout.write(`  ${ggufCheck.ok ? '✓' : '!'} 模型 ${model.id} gguf：${model.gguf} —— ${ggufCheck.detail}\n`)
    if (!ggufCheck.ok) warnings.push(`模型 ${model.id} 的 gguf 不可用（${ggufCheck.detail}）：${model.gguf}`)
    if (model.mmproj) {
      const mmprojCheck = probeFile(model.mmproj)
      process.stdout.write(`  ${mmprojCheck.ok ? '✓' : '!'} 模型 ${model.id} mmproj：${model.mmproj} —— ${mmprojCheck.detail}\n`)
      if (!mmprojCheck.ok) warnings.push(`模型 ${model.id} 的 mmproj 不可用（${mmprojCheck.detail}）：${model.mmproj}`)
    }
  }

  // ── 与现有 config.json 比较 ─────────────────────────────────────────────
  let existingContent = null
  let exists = false
  try {
    const stat = fs.statSync(configFile)
    if (stat.isDirectory()) fail(`${configFile} 是一个目录，不是配置文件`)
    exists = true
    existingContent = fs.readFileSync(configFile, 'utf8')
  } catch (error) {
    if (error?.code !== 'ENOENT') {
      // 存在但读不了（例如被占用）：给出警告，apply 时仍会尝试备份与写入
      warnings.push(`无法读取现有 config.json（${error?.code ?? error?.message ?? error}），将继续按新文件处理`)
    }
  }

  const unchanged = exists && existingContent === content

  // ── 摘要 ────────────────────────────────────────────────────────────────
  process.stdout.write('\n[seed-dev] 配置摘要：\n')
  process.stdout.write(`  引擎：${DEV_CONFIG.enginePath}\n`)
  process.stdout.write(`  空闲卸载：${DEV_CONFIG.idleMinutes} 分钟；首条消息自动启动：${DEV_CONFIG.autoStartOnRequest}\n`)
  for (const model of DEV_CONFIG.models) {
    const ctx = `${Math.round(model.contextWindow / 1024)}K`
    const modeBits = [
      model.vision ? '视觉' : '纯文本',
      `上下文 ${ctx} (${model.contextWindow})`,
      `最大输出 ${model.maxTokens}`,
      `思考 ${model.thinking}`,
      model.mmproj ? '带 mmproj' : '无 mmproj',
    ].join(' / ')
    process.stdout.write(`  - ${model.id}（${model.name}）：${modeBits}\n`)
  }

  if (warnings.length > 0) {
    process.stdout.write('\n[seed-dev] 警告（不影响脚本继续，但运行时对应模型/引擎可能无法启动）：\n')
    for (const text of warnings) process.stdout.write(`  ! ${text}\n`)
  } else {
    process.stdout.write('\n[seed-dev] 文件检查全部通过。\n')
  }

  // ── 写入 / 打印 ─────────────────────────────────────────────────────────
  if (unchanged) {
    process.stdout.write('\n[seed-dev] config.json 已存在且内容与目标完全一致，无需备份或写入。\n')
    process.stdout.write(`[seed-dev] 运行时日志会写到：${path.join(stateDir, 'logs', '<id>.log')}\n`)
    return
  }

  if (!opts.apply) {
    if (exists) {
      process.stdout.write(`\n[seed-dev] 现有 config.json 与目标内容不同：--apply 时会先备份为 config.json.bak-<时间戳> 再覆盖。\n`)
    } else {
      process.stdout.write('\n[seed-dev] 现有 config.json 不存在：--apply 时会新建（并自动创建状态目录）。\n')
    }
    process.stdout.write('\n--- 将写入的 config.json 内容 ---\n')
    process.stdout.write(content)
    process.stdout.write('--- 内容结束 ---\n')
    process.stdout.write('\n[seed-dev] DRY-RUN：未写入任何文件。确认无误后加 --apply 写入。\n')
    return
  }

  // --apply：建目录、备份、原子写入
  try {
    fs.mkdirSync(stateDir, { recursive: true })
  } catch (error) {
    fail(`无法创建状态目录 ${stateDir}：${error?.message ?? error}`)
  }

  if (exists) {
    const backupFile = `${configFile}.bak-${timestamp()}`
    try {
      fs.copyFileSync(configFile, backupFile)
    } catch (error) {
      fail(`备份现有 config.json 失败，未做任何修改：${error?.message ?? error}`)
    }
    process.stdout.write(`\n[seed-dev] 已备份：${backupFile}\n`)
  }

  try {
    const write = atomicWrite(configFile, content)
    process.stdout.write(`[seed-dev] 已写入：${configFile}${write.note ? `（${write.note}）` : ''}\n`)
  } catch (error) {
    fail(`写入 config.json 失败：${error?.message ?? error}`)
  }

  process.stdout.write(`[seed-dev] 已登记 ${DEV_CONFIG.models.length} 个模型；运行时日志会写到：${path.join(stateDir, 'logs', '<id>.log')}\n`)
  process.stdout.write('[seed-dev] 完成。若 DSH 已加载插件，刷新插件页「本地模型」即可看到这些模型。\n')
}

main()
