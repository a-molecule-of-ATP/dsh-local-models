#!/usr/bin/env node
// Aggregated test entry for dsh-local-tune.
// 在独立子进程中运行 test/*.test.mjs，输出与 dsh-local-models verify 兼容的摘要。
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url))
const filters = process.argv.slice(2).filter((arg) => !arg.startsWith('-'))

const files = fs
  .readdirSync(TEST_DIR)
  .filter((name) => name.endsWith('.test.mjs'))
  .filter((name) => filters.length === 0 || filters.some((filter) => name.includes(filter)))
  .sort()

if (files.length === 0) {
  console.error(`verify: 未找到测试文件（${path.join(TEST_DIR, '*.test.mjs')}）`)
  process.exit(1)
}

function parseCounts(output, key) {
  const matches = [...output.matchAll(new RegExp(`^# ${key} (\\d+)\\s*$`, 'gm'))]
  return matches.length === 0 ? 0 : Number(matches[matches.length - 1][1])
}

const results = []
for (const file of files) {
  const started = Date.now()
  const child = spawnSync(process.execPath, [path.join(TEST_DIR, file)], {
    cwd: path.resolve(TEST_DIR, '..'),
    encoding: 'utf8',
    timeout: 120000,
    env: { ...process.env, NO_COLOR: '1', FORCE_COLOR: '0' },
  })
  const output = `${child.stdout ?? ''}${child.stderr ?? ''}`
  const passed = !child.error && child.status === 0
  results.push({
    file,
    passed,
    exitCode: child.status,
    tests: parseCounts(output, 'tests'),
    pass: parseCounts(output, 'pass'),
    fail: parseCounts(output, 'fail'),
    skipped: parseCounts(output, 'skipped'),
    durationMs: Date.now() - started,
    output,
  })
  process.stdout.write(`\n──────── ${file} ────────\n`)
  process.stdout.write(output.endsWith('\n') || output.length === 0 ? output : `${output}\n`)
}

const failed = results.filter((result) => !result.passed)
const totalTests = results.reduce((sum, r) => sum + r.tests, 0)
const totalPass = results.reduce((sum, r) => sum + r.pass, 0)
const totalFail = results.reduce((sum, r) => sum + r.fail, 0)
const totalSkipped = results.reduce((sum, r) => sum + r.skipped, 0)

process.stdout.write('\n════════ dsh-local-tune verify summary ════════\n')
for (const result of results) {
  const label = result.passed ? 'PASS' : 'FAIL'
  const counts = result.tests > 0 ? `${result.pass}/${result.tests} passed${result.skipped ? `, ${result.skipped} skipped` : ''}` : `exit=${result.exitCode ?? 'null'}`
  process.stdout.write(`${label}  ${result.file.padEnd(24)} ${counts}  (${result.durationMs}ms)\n`)
}
process.stdout.write(`\n文件：${results.length - failed.length}/${results.length} 通过；测试：${totalPass}/${totalTests} 通过，${totalFail} 失败${totalSkipped ? `，${totalSkipped} 跳过` : ''}\n`)
if (failed.length > 0) {
  process.stdout.write(`失败文件：${failed.map((r) => r.file).join(', ')}\n结果：FAIL\n`)
  process.exit(1)
}
process.stdout.write('结果：PASS\n')
process.exit(0)