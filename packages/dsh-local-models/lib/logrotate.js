import fs from 'node:fs'

/**
 * 超过 maxBytes 时轮转：<file> → <file>.1，旧 .1 → .2 …… 最多保留 maxBackups 份。
 * 任何失败都吞掉：日志轮转不能影响插件或引擎启动。
 */
export function rotateIfLarge(file, maxBytes = 2 * 1024 * 1024, maxBackups = 3) {
  try {
    const stat = fs.statSync(file)
    if (!stat.isFile() || stat.size < maxBytes) return false
    const keep = Math.max(1, Math.trunc(Number(maxBackups) || 3))
    try { fs.rmSync(`${file}.${keep}`, { force: true }) } catch { /* ignore */ }
    for (let index = keep - 1; index >= 1; index -= 1) {
      try {
        fs.renameSync(`${file}.${index}`, `${file}.${index + 1}`)
      } catch {
        /* 旧备份不存在 */
      }
    }
    fs.renameSync(file, `${file}.1`)
    return true
  } catch {
    return false
  }
}