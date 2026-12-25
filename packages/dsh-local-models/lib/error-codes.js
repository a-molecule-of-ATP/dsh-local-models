/**
 * 前后端共用的错误码与中文文案模板。
 *
 * 后端抛出带 code / params 的错误；HTTP bridge 在响应里附带这两个字段；
 * /state 把 ERROR_TEMPLATES 下发给客户端，客户端按 code 套模板渲染。
 * 这样文案只在此文件维护一处，前后端与测试都不再比对整句中文。
 */

export const ERROR_CODES = Object.freeze({
  VRAM_INSUFFICIENT: 'VRAM_INSUFFICIENT',
  MMPROJ_MISSING: 'MMPROJ_MISSING',
})

export const ERROR_TEMPLATES = Object.freeze({
  [ERROR_CODES.VRAM_INSUFFICIENT]:
    '显存不足，无法启动：预计需要 {estimatedMiB} MiB，当前空闲 {freeMiB} MiB；请降低上下文长度后重试',
  [ERROR_CODES.MMPROJ_MISSING]:
    '已绑定的 mmproj 文件不存在（可能被删除或改名），请重新选择 mmproj 或解除绑定后按纯文本使用',
})

export function formatErrorMessage(code, params = {}) {
  const template = ERROR_TEMPLATES[code]
  if (typeof template !== 'string') return ''
  return template.replace(/\{(\w+)\}/g, (_, key) => String((params && params[key]) ?? ''))
}

export function localModelsError(code, params = {}) {
  const error = new Error(formatErrorMessage(code, params) || '操作失败')
  error.code = code
  error.params = params
  return error
}
