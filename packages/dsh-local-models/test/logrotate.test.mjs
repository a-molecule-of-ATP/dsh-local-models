import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { rotateIfLarge } from '../lib/logrotate.js'

test('rotateIfLarge：小于阈值不动；达到阈值改名为 .1 并支持连续轮转；缺失文件安全返回 false', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-local-models-rotate-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const file = path.join(dir, 'plugin.log')

  assert.equal(rotateIfLarge(file, 100), false, '文件不存在时不抛错')
  fs.writeFileSync(file, 'a'.repeat(50), 'utf8')
  assert.equal(rotateIfLarge(file, 100), false)
  assert.equal(fs.existsSync(file), true)
  assert.equal(fs.existsSync(file + '.1'), false)

  fs.writeFileSync(file, 'b'.repeat(100), 'utf8')
  assert.equal(rotateIfLarge(file, 100), true)
  assert.equal(fs.existsSync(file), false)
  assert.equal(fs.readFileSync(file + '.1', 'utf8').length, 100)

  // 第二次轮转保留旧备份为 .2，新日志进 .1
  fs.writeFileSync(file, 'c'.repeat(120), 'utf8')
  assert.equal(rotateIfLarge(file, 100), true)
  assert.equal(fs.readFileSync(file + '.1', 'utf8'), 'c'.repeat(120))
  assert.equal(fs.readFileSync(file + '.2', 'utf8').length, 100)

  // 连续轮转超过备份上限：最旧一份被丢弃，最多保留 3 份
  for (const ch of ['d', 'e', 'f']) {
    fs.writeFileSync(file, ch.repeat(101), 'utf8')
    assert.equal(rotateIfLarge(file, 100), true)
  }
  assert.equal(fs.readFileSync(file + '.1', 'utf8'), 'f'.repeat(101))
  assert.equal(fs.readFileSync(file + '.2', 'utf8'), 'e'.repeat(101))
  assert.equal(fs.readFileSync(file + '.3', 'utf8'), 'd'.repeat(101))
  assert.equal(fs.existsSync(file + '.4'), false)
})
