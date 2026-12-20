#!/usr/bin/env node
// Aggregated test entry for dsh-local-models (npm run verify).
// Runs every test/*.test.mjs in its own child process (isolation for env vars and
// temp state dirs), prints the TAP output, and exits non-zero if anything failed.
//
// Usage:
//   node packages/dsh-local-models/test/verify.mjs            # run all *.test.mjs
//   node packages/dsh-local-models/test/verify.mjs sse bridge # only files matching a filter
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url))
const filters = process.argv.slice(2).filter((arg) => !arg.startsWith('-'))
const verbose = !process.argv.includes('--quiet')

const files = fs
  .readdirSync(TEST_DIR)
  .filter((name) => name.endsWith('.test.mjs'))
  .filter((name) => filters.length === 0 || filters.some((filter) => name.includes(filter)))
  .sort()

if (files.length === 0) {
  console.error(`verify: 未找到测试文件（${path.join(TEST_DIR, '*.test.mjs')}）${filters.length ? `，过滤条件：${filters.join(', ')}` : ''}`)
  process.exit(1)
}

function parseCounts(output, key) {
  const matches = [...output.matchAll(new RegExp(`^# ${key} (\\d+)\\s*$`, 'gm'))]
  if (matches.length === 0) return 0
  return Number(matches[matches.length - 1][1])
}

const results = []
for (const file of files) {
  const fullPath = path.join(TEST_DIR, file)
  const started = Date.now()
  const child = spawnSync(process.execPath, [fullPath], {
    cwd: path.resolve(TEST_DIR, '..'),
    encoding: 'utf8',
    timeout: 120000,
    env: { ...process.env, NO_COLOR: '1', FORCE_COLOR: '0' },
  })
  const durationMs = Date.now() - started
  const stdout = child.stdout ?? ''
  const stderr = child.stderr ?? ''
  const output = `${stdout}${stderr}`
  const spawnError = child.error
  const timedOut = spawnError?.code === 'ETIMEDOUT' || child.signal === 'SIGTERM'
  const exitCode = child.status
  const passed = !spawnError && exitCode === 0
  const result = {
    file,
    passed,
    exitCode,
    signal: child.signal ?? null,
    timedOut,
    spawnError: spawnError ? String(spawnError.message ?? spawnError) : null,
    tests: parseCounts(output, 'tests'),
    pass: parseCounts(output, 'pass'),
    fail: parseCounts(output, 'fail'),
    skipped: parseCounts(output, 'skipped'),
    durationMs,
    output,
  }
  results.push(result)

  if (verbose) {
    process.stdout.write(`\n──────── ${file} ────────\n`)
    process.stdout.write(output.endsWith('\n') || output.length === 0 ? output : `${output}\n`)
    if (spawnError) process.stdout.write(`[verify] 子进程错误：${result.spawnError}\n`)
    if (result.timedOut) process.stdout.write('[verify] 子进程超时（120s）已终止\n')
  }
}

const failedFiles = results.filter((result) => !result.passed)
const totalTests = results.reduce((sum, r) => sum + r.tests, 0)
const totalPass = results.reduce((sum, r) => sum + r.pass, 0)
const totalFail = results.reduce((sum, r) => sum + r.fail, 0)
const totalSkipped = results.reduce((sum, r) => sum + r.skipped, 0)

process.stdout.write('\n════════ dsh-local-models verify summary ════════\n')
for (const result of results) {
  const label = result.passed ? 'PASS' : 'FAIL'
  const counts = result.tests > 0 ? `${result.pass}/${result.tests} passed${result.skipped ? `, ${result.skipped} skipped` : ''}` : `exit=${result.exitCode ?? 'null'}${result.signal ? ` signal=${result.signal}` : ''}`
  process.stdout.write(`${label}  ${result.file.padEnd(24)} ${counts}  (${result.durationMs}ms)\n`)
}
process.stdout.write(
  `\n文件：${results.length - failedFiles.length}/${results.length} 通过；测试：${totalPass}/${totalTests} 通过，${totalFail} 失败${totalSkipped ? `，${totalSkipped} 跳过` : ''}\n`,
)
if (failedFiles.length > 0) {
  process.stdout.write(`失败文件：${failedFiles.map((r) => r.file).join(', ')}\n`)
  process.stdout.write('结果：FAIL\n')
  process.exit(1)
}
process.stdout.write('结果：PASS\n')
process.exit(0)
