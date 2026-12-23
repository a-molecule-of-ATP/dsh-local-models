/**
 * 引擎下载 / 安装模块的统一错误类型。
 * code 供上层映射提示文案与测试断言，message 直接面向用户（中文）。
 */
export class EngineError extends Error {
  constructor(code, message, info = {}) {
    super(message)
    this.name = 'EngineError'
    this.code = code
    this.info = info
  }
}
