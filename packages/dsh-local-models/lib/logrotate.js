import fs from 'node:fs'

/**
 * 超过 maxBytes 时把日志改名为 <file>.1（覆盖旧的 .1）。
 * 任何失败都吞掉：日志轮转不能影响插件或引擎启动。
 */
export function rotateIfLarge(file, maxBytes = 2 * 1024 * 1024) {
  try {
    const stat = fs.statSync(file)
    if (!stat.isFile() || stat.size < maxBytes) return false
    const backup = `${file}.1`
    try { fs.rmSync(backup, { force: true }) } catch { /* ignore */ }
    fs.renameSync(file, backup)
    return true
  } catch {
    return false
  }
}
