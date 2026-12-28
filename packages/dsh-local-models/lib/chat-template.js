import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const LIB_DIR = path.dirname(fileURLToPath(import.meta.url))

export const BUILTIN_TEMPLATE_PREFIX = 'builtin:'

/** 随包发布的聊天模板补丁（opt-in，默认不启用）。 */
export const BUILTIN_CHAT_TEMPLATES = {
  'builtin:r1-tool-calls': {
    id: 'builtin:r1-tool-calls',
    label: 'R1 工具调用模板补丁',
    file: 'chat-templates/deepseek-r1-0528-qwen3-8b-tools.jinja',
    description: '补齐 DeepSeek-R1-0528-Qwen3-8B 内嵌模板缺失的 tools 声明块；用紧凑中文格式头避免与宿主英文工具协议叠加引发长思考，仅通过 --chat-template-file 覆盖，不改 GGUF。',
  },
}

export function builtinTemplatePath(id, baseDir = LIB_DIR) {
  const entry = Object.prototype.hasOwnProperty.call(BUILTIN_CHAT_TEMPLATES, id)
    ? BUILTIN_CHAT_TEMPLATES[id]
    : null
  return entry ? path.resolve(baseDir, entry.file) : null
}

/** 解析模型 chatTemplateFile：空 → null；builtin:* → 包内路径；其余 → 绝对路径。 */
export function resolveChatTemplateFile(value, baseDir = LIB_DIR) {
  const raw = String(value ?? '').trim()
  if (raw.length === 0) return null
  if (raw.startsWith(BUILTIN_TEMPLATE_PREFIX)) {
    const resolved = builtinTemplatePath(raw, baseDir)
    if (!resolved) throw new Error(`未知的内置聊天模板：${raw}`)
    return resolved
  }
  return path.resolve(raw)
}

/** 启动前校验：文件必须存在且为普通文件，否则给出明确中文原因。 */
export function assertChatTemplateFile(value, baseDir = LIB_DIR) {
  const resolved = resolveChatTemplateFile(value, baseDir)
  if (!resolved) return null
  let ok = false
  try {
    ok = fs.statSync(resolved).isFile()
  } catch {
    ok = false
  }
  if (!ok) throw new Error(`找不到聊天模板文件：${resolved}`)
  return resolved
}

export function chatTemplateFileExists(value, baseDir = LIB_DIR) {
  try {
    const resolved = resolveChatTemplateFile(value, baseDir)
    if (!resolved) return false
    return fs.statSync(resolved).isFile()
  } catch {
    return false
  }
}
