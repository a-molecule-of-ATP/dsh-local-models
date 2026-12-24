import crypto from 'node:crypto'

export const DEFAULT_KEEP_META_SECTIONS = ['context:file-reference']
export const TOOL_NAME_RE = /^[A-Za-z][A-Za-z0-9_.:-]{0,79}$/
export const SECTION_NAME_RE = /^[a-z][a-z0-9:_-]{0,79}$/
export const PRESET_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/
const MAX_TOOLS = 300
const MAX_KEEP_META = 300
const MAX_PRESETS = 30
const MAX_PRESET_NAME = 32

export const MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/

export const PROFILE_IDS = ['vision-ocr', 'long-reason', 'text-code']

/** 按用途的默认工具集；与 dsh-local-profile DEFAULT_PROFILES 对齐（跨包测试守护）。 */
export const PROFILE_DEFAULTS = {
  'vision-ocr': {
    allow: ['read_image', 'read', 'grep', 'glob', 'im_read', 'im_history'],
    keepMeta: DEFAULT_KEEP_META_SECTIONS,
  },
  'long-reason': {
    allow: ['read', 'grep', 'glob', 'im_read', 'im_history', 'web_fetch', 'read_mcp_resource'],
    keepMeta: DEFAULT_KEEP_META_SECTIONS,
  },
  'text-code': {
    allow: ['read', 'grep', 'glob', 'im_read', 'im_history', 'web_fetch', 'read_mcp_resource', 'skill'],
    keepMeta: DEFAULT_KEEP_META_SECTIONS,
  },
}

export const WHITELIST_MODELS = [
  {
    id: 'qwen3.5-4b',
    profileId: 'vision-ocr',
    label: '4B 视觉 OCR',
    defaultAllow: [...PROFILE_DEFAULTS['vision-ocr'].allow],
    defaultKeepMeta: [...PROFILE_DEFAULTS['vision-ocr'].keepMeta],
  },
  {
    id: 'deepseek-r1-8b',
    profileId: 'long-reason',
    label: 'R1 长文推理',
    defaultAllow: [...PROFILE_DEFAULTS['long-reason'].allow],
    defaultKeepMeta: [...PROFILE_DEFAULTS['long-reason'].keepMeta],
  },
  {
    id: 'qwen3.5-9b',
    profileId: 'text-code',
    label: '9B 中文与代码',
    defaultAllow: [...PROFILE_DEFAULTS['text-code'].allow],
    defaultKeepMeta: [...PROFILE_DEFAULTS['text-code'].keepMeta],
  },
]

/** 内置模型保留既有用途；自定义模型按计划缺省：vision → vision-ocr，否则 text-code。 */
export function defaultProfileIdFor(id, vision = false) {
  const builtin = WHITELIST_MODELS.find((item) => item.id === id)
  if (builtin) return builtin.profileId
  return vision === true ? 'vision-ocr' : 'text-code'
}

export function normalizeProfileId(value) {
  const text = String(value ?? '').trim()
  return PROFILE_IDS.includes(text) ? text : ''
}

/**
 * 面板白名单模型清单：按当前配置的模型动态生成。
 * - 三个内置 id 仍使用原来的 label/defaultAllow/defaultKeepMeta；
 * - 自定义模型按 profileId（缺省按 vision）取对应用途的默认 allow / keepMeta；
 * - 配置为空时回退内置 3 项（兼容旧状态调用）。
 */
export function buildWhitelistModels(models = null) {
  const configured = Array.isArray(models)
    ? models.filter((item) => item && typeof item === 'object' && MODEL_ID_RE.test(String(item.id ?? '').trim()))
    : []
  const source = configured.length > 0
    ? configured
    : WHITELIST_MODELS.map((item) => ({ id: item.id, name: item.label, profileId: item.profileId, vision: item.id === 'qwen3.5-4b' }))
  const seen = new Set()
  const out = []
  for (const model of source) {
    const id = String(model.id ?? '').trim()
    if (seen.has(id)) continue
    seen.add(id)
    const builtin = WHITELIST_MODELS.find((item) => item.id === id)
    if (builtin) {
      out.push({
        id,
        label: builtin.label,
        profileId: builtin.profileId,
        defaultAllow: [...builtin.defaultAllow],
        defaultKeepMeta: [...builtin.defaultKeepMeta],
      })
      continue
    }
    const profileId = normalizeProfileId(model.profileId) || defaultProfileIdFor(id, model.vision === true)
    const preset = PROFILE_DEFAULTS[profileId] || PROFILE_DEFAULTS['text-code']
    const name = String(model.name ?? '').trim()
    out.push({
      id,
      label: name.length > 0 ? name : id,
      profileId,
      defaultAllow: [...preset.allow],
      defaultKeepMeta: [...preset.keepMeta],
    })
  }
  return out
}

export const TOOL_PROFILE_MODELS = WHITELIST_MODELS.map((item) => item.id)
export const TOOL_PROFILE_DEFAULTS = Object.fromEntries(
  WHITELIST_MODELS.map((item) => [item.id, [...item.defaultAllow]]),
)


// 由 2026-12-23 定稿环境枚举生成；新增插件/工具时在这里补条目即可，未命中会降级为「未归类」。
const TOOL_SOURCES = [
  {
    "id": "DSH 核心",
    "kind": "native",
    "label": "DSH 官方（原生）",
    "tools": [
      [
        "read",
        "读取文件内容"
      ],
      [
        "write",
        "新建或覆盖写入文件"
      ],
      [
        "edit",
        "按字面文本替换修改文件"
      ],
      [
        "apply_patch",
        "按补丁格式修改文件"
      ],
      [
        "glob",
        "按路径模式查找文件"
      ],
      [
        "grep",
        "搜索文件内容"
      ],
      [
        "read_image",
        "读取图片（视觉模型）"
      ],
      [
        "present",
        "把文件作为交付物展示给用户"
      ],
      [
        "todo_write",
        "维护任务清单与进度"
      ],
      [
        "skill",
        "加载技能完整说明"
      ],
      [
        "bash",
        "执行 Bash 命令"
      ],
      [
        "pwsh",
        "执行 PowerShell 命令"
      ],
      [
        "job_list",
        "列出后台任务"
      ],
      [
        "job_output",
        "读取后台任务输出"
      ],
      [
        "job_kill",
        "终止后台任务"
      ],
      [
        "terminal_open",
        "打开终端"
      ],
      [
        "terminal_list",
        "列出终端"
      ],
      [
        "terminal_read",
        "读取终端输出"
      ],
      [
        "terminal_send",
        "向终端发送输入"
      ],
      [
        "terminal_close",
        "关闭终端"
      ],
      [
        "terminal_signal",
        "向终端发送信号"
      ],
      [
        "user_terminal_list",
        "列出用户控制的终端"
      ],
      [
        "user_terminal_read",
        "读取用户终端输出"
      ],
      [
        "web_search",
        "网页搜索"
      ],
      [
        "web_fetch",
        "抓取网页正文"
      ],
      [
        "subagent",
        "派发独立子代理"
      ],
      [
        "subagent_fork",
        "派发继承上下文的子代理"
      ],
      [
        "send_message",
        "给代理发消息"
      ],
      [
        "list_agents",
        "列出代理树（含子代理）"
      ],
      [
        "wait_agent",
        "等待代理消息或完成"
      ],
      [
        "list_subagent_models",
        "列出可用的子代理模型路由"
      ],
      [
        "interrupt_agent",
        "中断运行中的代理"
      ],
      [
        "ask_user_question",
        "向用户提问"
      ],
      [
        "create_goal",
        "创建长期目标"
      ],
      [
        "get_goal",
        "读取当前目标"
      ],
      [
        "update_goal",
        "更新当前目标"
      ],
      [
        "schedule_create",
        "创建定时任务"
      ],
      [
        "schedule_edit",
        "编辑 / 暂停 / 删除定时任务"
      ],
      [
        "schedule_list",
        "列出定时任务"
      ],
      [
        "schedule_view",
        "查看单个定时任务"
      ],
      [
        "plugin_manager",
        "管理插件"
      ],
      [
        "plugin_market",
        "浏览插件市场"
      ],
      [
        "cordis_inspect",
        "查询 Cordis 服务与 Provider"
      ],
      [
        "list_mcp_resources",
        "列出 MCP 资源"
      ],
      [
        "list_mcp_resource_templates",
        "列出 MCP 资源模板"
      ],
      [
        "read_mcp_resource",
        "读取 MCP 资源"
      ],
      [
        "session_search",
        "搜索会话记录"
      ],
      [
        "session_trace",
        "追踪会话执行过程"
      ],
      [
        "session_event_read",
        "读取会话事件"
      ],
      [
        "session_event_search",
        "搜索会话事件"
      ],
      [
        "session_event_trace",
        "追踪会话事件"
      ],
      [
        "session_send_message",
        "向会话发送消息"
      ],
      [
        "load_workspace_dependencies",
        "加载工作区依赖"
      ],
      [
        "cua_run_code",
        "执行 Computer Use 桌面操作"
      ],
      [
        "enter_worktree",
        "进入临时 Git worktree"
      ],
      [
        "exit_worktree",
        "退出并清理临时 Git worktree"
      ],
      [
        "team_task_create",
        "创建团队任务"
      ],
      [
        "team_task_get",
        "查看团队任务"
      ],
      [
        "team_task_list",
        "列出团队任务"
      ],
      [
        "team_task_update",
        "更新团队任务"
      ],
      [
        "timeline_pull",
        "拉取时间线任务"
      ],
      [
        "timeline_read",
        "读取时间线"
      ],
      [
        "timeline_reply",
        "回复时间线节点"
      ],
      [
        "timeline_tasks",
        "查看时间线任务"
      ],
      [
        "timeline_tree",
        "查看时间线树"
      ]
    ]
  },
  {
    "id": "dsh-builtin-browser",
    "kind": "plugin",
    "label": "第三方插件 · 浏览器自动化",
    "tools": [
      [
        "dsh_browser_a11y",
        "读取无障碍树"
      ],
      [
        "dsh_browser_assert",
        "批量断言页面状态"
      ],
      [
        "dsh_browser_auth",
        "导出或恢复登录 Cookie"
      ],
      [
        "dsh_browser_challenge",
        "检测人机验证"
      ],
      [
        "dsh_browser_checkout_evidence",
        "留存结账证据"
      ],
      [
        "dsh_browser_click",
        "点击页面元素"
      ],
      [
        "dsh_browser_console",
        "读取控制台日志"
      ],
      [
        "dsh_browser_content",
        "读取页面内容（HTML / Markdown）"
      ],
      [
        "dsh_browser_data_sources",
        "列出页面数据源"
      ],
      [
        "dsh_browser_dialog",
        "处理页面弹窗"
      ],
      [
        "dsh_browser_do",
        "一次调用执行多步操作"
      ],
      [
        "dsh_browser_doctor",
        "诊断浏览器状态"
      ],
      [
        "dsh_browser_download",
        "下载文件（保留登录态）"
      ],
      [
        "dsh_browser_drag",
        "拖拽元素（指针按下移动抬起）"
      ],
      [
        "dsh_browser_execute",
        "在页面内执行 JavaScript"
      ],
      [
        "dsh_browser_fetch_json",
        "在页面内发起 JSON 请求"
      ],
      [
        "dsh_browser_file_grant",
        "授权页面访问本地文件"
      ],
      [
        "dsh_browser_fill_saved_login",
        "用已保存登录信息填表"
      ],
      [
        "dsh_browser_find",
        "页面内查找文字"
      ],
      [
        "dsh_browser_get_value",
        "读取输入控件当前值"
      ],
      [
        "dsh_browser_help",
        "查看浏览器使用帮助"
      ],
      [
        "dsh_browser_history",
        "查看操作历史"
      ],
      [
        "dsh_browser_hover",
        "悬停在元素上"
      ],
      [
        "dsh_browser_input",
        "向输入框键入文字"
      ],
      [
        "dsh_browser_key",
        "按键"
      ],
      [
        "dsh_browser_login_status",
        "查看站点登录态"
      ],
      [
        "dsh_browser_navigate",
        "跳转到指定网址"
      ],
      [
        "dsh_browser_network",
        "列出网络响应"
      ],
      [
        "dsh_browser_network_request",
        "查看单条网络请求详情"
      ],
      [
        "dsh_browser_open",
        "打开或复用页面"
      ],
      [
        "dsh_browser_pointer",
        "移动或点击指针"
      ],
      [
        "dsh_browser_reference_capture",
        "捕获页面引用"
      ],
      [
        "dsh_browser_reference_list",
        "列出页面引用"
      ],
      [
        "dsh_browser_reference_reveal",
        "在页面中定位引用"
      ],
      [
        "dsh_browser_replay",
        "重放历史操作"
      ],
      [
        "dsh_browser_request_takeover",
        "接管单个请求"
      ],
      [
        "dsh_browser_reset",
        "重置浏览器会话"
      ],
      [
        "dsh_browser_restrict",
        "限制可用浏览器工具"
      ],
      [
        "dsh_browser_scrape",
        "按选择器结构化抓取"
      ],
      [
        "dsh_browser_screenshot",
        "页面截图"
      ],
      [
        "dsh_browser_scroll",
        "滚动页面"
      ],
      [
        "dsh_browser_session",
        "查看当前浏览器会话"
      ],
      [
        "dsh_browser_shortcuts",
        "查看快捷键"
      ],
      [
        "dsh_browser_snapshot",
        "获取页面可访问性快照"
      ],
      [
        "dsh_browser_state",
        "查看当前页面状态"
      ],
      [
        "dsh_browser_tabs",
        "管理标签页"
      ],
      [
        "dsh_browser_task_answer",
        "回答浏览器任务的提问"
      ],
      [
        "dsh_browser_task_question",
        "向浏览器任务提问"
      ],
      [
        "dsh_browser_task_start",
        "启动后台浏览器任务"
      ],
      [
        "dsh_browser_task_status",
        "查看任务状态"
      ],
      [
        "dsh_browser_task_steer",
        "干预任务方向"
      ],
      [
        "dsh_browser_task_stop",
        "停止任务"
      ],
      [
        "dsh_browser_upload",
        "上传本地文件到页面"
      ],
      [
        "dsh_browser_visited",
        "查看访问历史"
      ],
      [
        "dsh_browser_wait",
        "等待页面加载完成"
      ],
      [
        "dsh_browser_wait_for_response",
        "等待指定响应返回"
      ],
      [
        "dsh_browser_web_fetch",
        "用浏览器会话抓取网页"
      ],
      [
        "dsh_browser_web_fetch_batch",
        "批量用浏览器抓取"
      ]
    ]
  },
  {
    "id": "dsh-free-search",
    "kind": "plugin",
    "label": "第三方插件 · 搜索聚合",
    "tools": [
      [
        "advanced_search",
        "带时间筛选的网页搜索"
      ],
      [
        "cache_search",
        "搜索已抓取网页的本地缓存"
      ],
      [
        "deep_research",
        "多轮深度研究并生成报告"
      ],
      [
        "domain_search",
        "垂直领域数据源查询"
      ],
      [
        "free_search_test",
        "测试搜索后端连通性"
      ],
      [
        "multi_search",
        "多引擎并发搜索并合并结果"
      ],
      [
        "parallel_fetch",
        "并行抓取多个网页"
      ],
      [
        "platform_search",
        "指定平台搜索（GitHub / V2EX / B站…）"
      ],
      [
        "research",
        "一站式研究：搜索 + 抓取 + 摘要"
      ],
      [
        "scholar_citations",
        "检索学术引用"
      ],
      [
        "scholar_fulltext",
        "获取论文全文"
      ],
      [
        "video_search",
        "视频搜索"
      ],
      [
        "weather",
        "天气与预报"
      ]
    ]
  },
  {
    "id": "dsh-ghost-download",
    "kind": "plugin",
    "label": "本地插件 · Ghost 下载器",
    "tools": [
      [
        "ghost_download",
        "提交下载任务"
      ],
      [
        "ghost_probe",
        "探测下载链接"
      ],
      [
        "ghost_tasks",
        "列出下载任务"
      ],
      [
        "ghost_task",
        "查看单个下载任务"
      ],
      [
        "ghost_control",
        "暂停 / 继续 / 取消下载"
      ],
      [
        "ghost_wait",
        "等待下载完成"
      ],
      [
        "ghost_stats",
        "查看下载统计"
      ],
      [
        "ghost_doctor",
        "诊断下载器环境"
      ]
    ]
  },
  {
    "id": "dsh-soul-md",
    "kind": "plugin",
    "label": "第三方插件 · 人格与记忆",
    "tools": [
      [
        "soul_read",
        "读取 SOUL 人格文件"
      ],
      [
        "soul_update",
        "更新 SOUL 人格文件"
      ],
      [
        "memory_read",
        "读取工作区记忆"
      ],
      [
        "memory_append",
        "追加工作区记忆"
      ],
      [
        "memory_search",
        "搜索工作区记忆"
      ],
      [
        "memory_rewrite",
        "重写工作区记忆"
      ],
      [
        "memory_digest",
        "压缩整理工作区记忆"
      ]
    ]
  },
  {
    "id": "dsh-xiumi",
    "kind": "plugin",
    "label": "本地插件 · 秀米排版",
    "tools": [
      [
        "xiumi_build",
        "把图文素材排成秀米图文"
      ],
      [
        "xiumi_login",
        "打开秀米编辑器登录"
      ],
      [
        "xiumi_preview",
        "在浏览器预览排版结果"
      ],
      [
        "xiumi_publish",
        "发布到秀米账号"
      ],
      [
        "xiumi_review",
        "对排版结果做体检评分"
      ]
    ]
  },
  {
    "id": "dsh-win-pwsh7",
    "kind": "plugin",
    "label": "第三方插件 · PowerShell 7",
    "tools": [
      [
        "pwsh7_install",
        "安装 PowerShell 7"
      ],
      [
        "pwsh7_status",
        "查看 PowerShell 7 状态"
      ]
    ]
  },
  {
    "id": "dsh-better-sidebar",
    "kind": "plugin",
    "label": "第三方插件 · 侧栏",
    "tools": [
      [
        "sidebar_open",
        "在侧栏打开文件或网页"
      ]
    ]
  },
  {
    "id": "dsh-bili-watch",
    "kind": "plugin",
    "label": "第三方插件 · B 站视频",
    "tools": [
      [
        "bili_watch",
        "读取并总结 B 站视频"
      ]
    ]
  },
  {
    "id": "dsh-connect-workbuddy",
    "kind": "plugin",
    "label": "第三方插件 · WorkBuddy 模型",
    "tools": [
      [
        "codebuddy_ask",
        "向 WorkBuddy 模型提问"
      ]
    ]
  },
  {
    "id": "@local/bandizip",
    "kind": "plugin",
    "label": "本地插件 · 压缩包",
    "tools": [
      [
        "bandizip",
        "压缩包：创建 / 解压 / 列表 / 校验 / 浏览 / 转换（旧版单工具）"
      ],
      [
        "create_archive",
        "创建压缩包"
      ],
      [
        "extract_archive",
        "解压压缩包"
      ],
      [
        "list_archive",
        "列出压缩包内容"
      ],
      [
        "check_archive",
        "校验压缩包完整性"
      ],
      [
        "diff_archive",
        "比较压缩包差异"
      ],
      [
        "convert_archive",
        "转换压缩包格式"
      ],
      [
        "compress_file",
        "压缩单个文件"
      ],
      [
        "decompress_file",
        "解压单个文件"
      ],
      [
        "detect_format",
        "识别压缩包格式"
      ]
    ]
  },
  {
    "id": "@local/dsh-inherit-guard",
    "kind": "plugin",
    "label": "本地插件 · 子代理模型守卫",
    "tools": [
      [
        "inherit_guard_status",
        "查看子代理模型守卫状态"
      ]
    ]
  },
  {
    "id": "dsh-apk-vm",
    "kind": "plugin",
    "label": "第三方插件 · APK 虚拟机",
    "tools": [
      [
        "apk_vm",
        "管理 Android 虚拟机（安装 / 启停 / 截图 / 输入）"
      ]
    ]
  },
  {
    "id": "@tencent-connect/dsh-qqbot",
    "kind": "plugin",
    "label": "第三方插件 · QQ 机器人",
    "tools": [
      [
        "qqbot_describe_image",
        "描述 QQ 图片内容"
      ],
      [
        "qqbot_send_file",
        "通过 QQ 机器人发送文件"
      ]
    ]
  }
]

const SECTION_SOURCES = [
  {
    "id": "DSH 核心",
    "kind": "native",
    "label": "DSH 官方（原生）",
    "sections": [
      [
        "context:file-reference",
        "文件引用元信息（@ 路径说明）"
      ],
      [
        "harness:identity",
        "Harness 身份声明"
      ],
      [
        "deployment:persona-prefix",
        "人格前缀"
      ],
      [
        "deployment:persona-suffix",
        "人格后缀"
      ],
      [
        "computer-use:dsh-cua",
        "Computer Use 桌面操作说明（dsh-cua）"
      ],
      [
        "tool:read",
        "读取文件工具说明"
      ],
      [
        "tool:write",
        "写入文件工具说明"
      ],
      [
        "tool:edit",
        "编辑文件工具说明"
      ],
      [
        "tool:apply_patch",
        "补丁修改工具说明"
      ],
      [
        "tool:glob",
        "文件查找工具说明"
      ],
      [
        "tool:grep",
        "内容搜索工具说明"
      ],
      [
        "tool:schedule",
        "定时任务工具说明"
      ],
      [
        "tool:subagent",
        "子代理工具说明"
      ],
      [
        "workspace:instructions",
        "工作区指令"
      ],
      [
        "example:response-style",
        "回复风格示例"
      ],
      [
        "example:workspace-policy",
        "工作区策略示例"
      ],
      [
        "app:web-surface",
        "Web 界面说明"
      ],
      [
        "ui:deliverable-file-references",
        "交付文件引用 UI"
      ],
      [
        "harness:source",
        "来源标识说明"
      ],
      [
        "mcp-resource-servers",
        "MCP 资源服务器总览"
      ],
      [
        "mcp:${server}",
        "单个 MCP 服务器说明（动态）"
      ],
      [
        "plan:policy",
        "计划模式策略"
      ],
      [
        "plan:status",
        "计划状态"
      ],
      [
        "team:policy",
        "团队协作策略"
      ],
      [
        "timeline:planning",
        "时间线规划"
      ],
      [
        "tool:bash",
        "Bash 工具说明"
      ],
      [
        "tool:pwsh",
        "PowerShell 工具说明"
      ],
      [
        "tool:jobs",
        "后台任务工具说明"
      ],
      [
        "tool:web_search",
        "网页搜索工具说明"
      ],
      [
        "tool:web_fetch",
        "网页抓取工具说明"
      ],
      [
        "tool:workflow",
        "工作流工具说明"
      ],
      [
        "tool:goal",
        "目标工具说明"
      ],
      [
        "tool:ralph",
        "循环任务工具说明"
      ],
      [
        "tool:session-query",
        "会话查询工具说明"
      ],
      [
        "tool:pty",
        "终端工具说明"
      ],
      [
        "tool:pty-panel",
        "终端面板说明"
      ],
      [
        "tools:ptc-only",
        "PTC 专用工具说明"
      ],
      [
        "tools:sdk",
        "工具 SDK 说明"
      ]
    ]
  },
  {
    "id": "dsh-builtin-browser",
    "kind": "plugin",
    "label": "第三方插件 · 浏览器",
    "sections": [
      [
        "tool:dsh-builtin-browser",
        "内置浏览器工具说明"
      ],
      [
        "tool:dsh-browser-reference-presentation",
        "浏览器引用展示说明"
      ]
    ]
  },
  {
    "id": "dsh-free-search",
    "kind": "plugin",
    "label": "第三方插件 · 搜索聚合",
    "sections": [
      [
        "free-search:engines",
        "搜索后端说明"
      ]
    ]
  },
  {
    "id": "dsh-win-pwsh7",
    "kind": "plugin",
    "label": "第三方插件 · PowerShell 7",
    "sections": [
      [
        "tool:pwsh-runtime",
        "PowerShell 7 运行时说明"
      ]
    ]
  },
  {
    "id": "dsh-soul-md",
    "kind": "plugin",
    "label": "第三方插件 · 人格与记忆",
    "sections": [
      [
        "soul:memory",
        "人格记忆说明"
      ],
      [
        "soul:persona",
        "人格设定说明"
      ],
      [
        "soul:recall",
        "人格回忆说明"
      ]
    ]
  },
  {
    "id": "其他已装插件",
    "kind": "plugin",
    "label": "第三方插件 · 其他扩展",
    "sections": [
      [
        "mnemon:routing",
        "记忆路由说明"
      ],
      [
        "plugin:dsh-imagegen",
        "图像生成插件说明"
      ],
      [
        "dsh-excel-chat:interaction",
        "Excel 对话交互说明"
      ],
      [
        "dsh-ops:repository-tooling:mode-standard",
        "仓库工具：标准模式"
      ],
      [
        "dsh-ops:repository-tooling:mode-ptc",
        "仓库工具：PTC 模式"
      ],
      [
        "dsh-ops:repository-tooling:mode-cordis",
        "仓库工具：Cordis 模式"
      ],
      [
        "dshpg-capabilities",
        "dshpg 能力说明"
      ],
      [
        "tool:mindmap",
        "脑图工具说明"
      ]
    ]
  }
]


const TOOL_INFO = new Map()
for (const group of TOOL_SOURCES) {
  for (const [name, zh] of group.tools) {
    TOOL_INFO.set(name, { zh, sourceId: group.id, sourceLabel: group.label, kind: group.kind })
  }
}
const SECTION_INFO = new Map()
for (const group of SECTION_SOURCES) {
  for (const [name, zh] of group.sections) {
    SECTION_INFO.set(name, { zh, sourceId: group.id, sourceLabel: group.label, kind: group.kind })
  }
}
const BROWSER_GROUP = TOOL_SOURCES.find((group) => group.id === 'dsh-builtin-browser')

export function toolLabel(name) {
  return TOOL_INFO.get(String(name))?.zh ?? ''
}

export function sectionLabel(name) {
  return SECTION_INFO.get(String(name))?.zh ?? ''
}

/** 工具 / 说明段来源归类；未命中返回「未归类」，不影响勾选与保存。 */
export function classifyTool(name) {
  const key = String(name)
  const hit = TOOL_INFO.get(key)
  if (hit) return { sourceId: hit.sourceId, sourceLabel: hit.sourceLabel, kind: hit.kind, zh: hit.zh }
  if (BROWSER_GROUP && key.startsWith('dsh_browser_')) {
    return { sourceId: BROWSER_GROUP.id, sourceLabel: BROWSER_GROUP.label, kind: BROWSER_GROUP.kind, zh: '' }
  }
  return { sourceId: '其他', sourceLabel: '未归类', kind: 'plugin', zh: '' }
}

export function classifySection(name) {
  const key = String(name)
  const hit = SECTION_INFO.get(key)
  if (hit) return { sourceId: hit.sourceId, sourceLabel: hit.sourceLabel, kind: hit.kind, zh: hit.zh }
  // 工具说明段默认与同名的工具同源（例如 tool:ghost_download ↔ 工具 ghost_download）；
  // 显式表没收录的新工具说明段也能跟着工具来源归类，不会掉进「未归类」。
  if (key.startsWith('tool:')) {
    const tool = classifyTool(key.slice('tool:'.length))
    if (tool.sourceId !== '其他') {
      return {
        sourceId: tool.sourceId,
        sourceLabel: tool.sourceLabel,
        kind: tool.kind,
        zh: tool.zh ? `${tool.zh}（工具说明）` : '',
      }
    }
  }
  return { sourceId: '其他', sourceLabel: '未归类', kind: 'plugin', zh: '' }
}


function normalizeList(input, pattern, limit) {
  const out = []
  if (!Array.isArray(input)) return out
  for (const item of input) {
    const name = String(item ?? '').trim()
    if (!pattern.test(name) || out.includes(name)) continue
    out.push(name)
    if (out.length >= limit) break
  }
  return out
}

/** 模型工具白名单覆盖：allow 非空才保留；keepMeta 显式给出数组就保留（含 []）。 */
export function normalizeToolProfiles(raw, allowedIds = null) {
  const out = {}
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return out
  const allowed = allowedIds === null || allowedIds === undefined
    ? null
    : (allowedIds instanceof Set ? allowedIds : new Set(Array.from(allowedIds, String)))
  for (const key of Object.keys(raw)) {
    if (!MODEL_ID_RE.test(key)) continue
    if (allowed !== null && !allowed.has(key)) continue
    const entry = raw[key]
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) continue
    const allow = normalizeList(entry.allow, TOOL_NAME_RE, MAX_TOOLS)
    if (allow.length === 0) continue
    const norm = { allow }
    if (Array.isArray(entry.keepMeta)) {
      // 显式数组（包括空数组）都保留：[] 表示用户撤回了全部独立说明段。
      norm.keepMeta = normalizeList(entry.keepMeta, SECTION_NAME_RE, MAX_KEEP_META)
    }
    out[key] = norm
  }
  return out
}

function cleanPresetName(value) {
  const name = String(value ?? '').trim()
  if (name.length === 0 || name.length > MAX_PRESET_NAME) return ''
  return name
}

function makePresetId(prefix, taken) {
  for (let i = 0; i < 8; i++) {
    const id = `${prefix}-${crypto.randomBytes(4).toString('hex')}`
    if (!taken.has(id)) return id
  }
  return `${prefix}-${Date.now().toString(36)}`
}

function normalizePresets(raw, { prefix, pattern, field }) {
  const out = []
  if (!Array.isArray(raw)) return out
  const takenIds = new Set()
  for (const item of raw) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) continue
    const name = cleanPresetName(item.name)
    if (!name) continue
    const values = normalizeList(item[field], pattern, MAX_TOOLS)
    if (values.length === 0) continue
    let id = String(item.id ?? '').trim()
    if (!PRESET_ID_RE.test(id) || takenIds.has(id)) id = makePresetId(prefix, takenIds)
    takenIds.add(id)
    const preset = { id, name, [field]: values }
    // 同名保存视为覆盖原预设。
    const existing = out.findIndex((entry) => entry.name === name)
    if (existing >= 0) out[existing] = preset
    else if (out.length < MAX_PRESETS) out.push(preset)
  }
  return out
}

export function normalizeToolPresets(raw) {
  return normalizePresets(raw, { prefix: 'tp', pattern: TOOL_NAME_RE, field: 'tools' })
}

export function normalizeSectionPresets(raw) {
  return normalizePresets(raw, { prefix: 'sp', pattern: SECTION_NAME_RE, field: 'sections' })
}

/**
 * 工具自带 guidance 段名为 tool:<工具名>，跟随工具勾选自动保留/撤回，
 * 不在「保留的说明段」卡片中重复列出。plugin 独立注册的 tool:dsh-builtin-browser、
 * tool:pwsh-runtime 等后缀不是工具名，仍作为独立说明段列出。
 */
export function isAutoToolSection(sectionName, toolNames = null) {
  const name = String(sectionName ?? '')
  if (!name.startsWith('tool:')) return false
  const suffix = name.slice(5)
  // 同名工具在本次采集清单里，或后缀本身就是已知工具名 → 这是该工具的原生 guidance，
  // 跟随「允许的工具」自动保留/撤回，不在「保留的说明段」里单独当开关。
  // 后缀不是工具名的（如 tool:schedule / tool:jobs / tool:pwsh-runtime）是插件共享说明段，仍独立展示。
  if (toolNames instanceof Set && toolNames.has(suffix)) return true
  return TOOL_INFO.has(suffix)
}

export function whitelistDefaults(models = null) {
  return Object.fromEntries(buildWhitelistModels(models).map((item) => [
    item.id,
    { allow: [...item.defaultAllow], keepMeta: [...item.defaultKeepMeta] },
  ]))
}
