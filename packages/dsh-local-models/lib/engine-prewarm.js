import { execFile } from 'node:child_process'

/**
 * 预热 llama-server 引擎本身：不加载模型、不占显存。
 * 优先执行 `llama-server --list-devices`（加载可执行文件并初始化 CUDA/Metal/Vulkan 等后端设备枚举），
 * 旧构建不支持 `--list-devices` 时回退 `--version`。失败只返回结果，不抛出。
 */
export function prewarmEngine(enginePath, options = {}) {
  const exe = typeof enginePath === 'string' ? enginePath.trim() : ''
  if (!exe) return Promise.resolve({ ok: false, mode: null, error: '未配置引擎路径' })
  const timeout = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : 15000
  const runImpl = typeof options.run === 'function'
    ? options.run
    : (file, args) => new Promise((resolve) => {
        execFile(
          file,
          args,
          { windowsHide: true, timeout, maxBuffer: 128 * 1024 },
          (error, stdout, stderr) => resolve({ error, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') }),
        )
      })
  return (async () => {
    let result = await runImpl(exe, ['--list-devices'])
    let mode = 'list-devices'
    if (result?.error) {
      result = await runImpl(exe, ['--version'])
      mode = 'version'
    }
    if (result?.error) {
      return { ok: false, mode, error: String(result.error?.message ?? result.error) }
    }
    return { ok: true, mode }
  })()
}