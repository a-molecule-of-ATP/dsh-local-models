/**
 * dsh-local-models 客户端面板（2026-12 定稿 UI）。
 *
 * 挂在 DSH Web「插件」页的 `plugins.tab` 槽位上，作为「本地模型」标签页出现。
 * 所有读写都走宿主注册的 HTTP bridge（全部 POST，JSON）：
 * `/api/dsh-local-models/<route>`。
 *
 * 页面：
 *   - 页头：标题 + 副标题 + 刷新
 *   - 引擎路径卡（实时 GPU 空闲值）与「引擎与自动启动」设置卡
 *   - 横向模型条：点击切换选中模型，下方详情卡与白名单随之联动
 *   - 详情卡：显存预算（按“没有本地模型运行时的空闲显存”估算）、上下文 (-c)、
 *     高级模型设置、启动 / 停止 / 删除
 *   - 全局设置卡：空闲卸载分钟数
 *   - 「允许的工具」与「保留的说明段」：清单来自运行时采集（catalog），
 *     按来源分组、组头三态复选框、搜索、折叠、用途预设与用户自定义预设
 *   - 底部操作条：保存白名单 / 恢复默认 / 刷新清单 / 状态文本
 *
 * 约定：
 *   - 单文件经典脚本，只 require('react')，不用 JSX，只用 React.createElement。
 *   - 样式通过页面内 <style> 注入，选择器全部以 .dsh-lm- 前缀限定；
 *     只使用 DSH 0.3 已核实的 --dsw-alias-* 令牌（见 CSS_TEXT 顶部说明）；
 *     inline style 只用于预算条宽度的动态百分比。
 *   - 禁用原生 <select>/<option> 弹层，下拉使用宿主 DOM 自定义菜单。
 *   - 容错：state 缺字段、接口失败、宿主没给 slots 都不能让页面白屏；文案只有中文。
 */

const LOCAL_MODELS_MODULE = {
  id: 'dsh-local-models',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    // 宿主自带的官方品牌组件：运行时 require，绝不把鲸鱼路径或图标资源复制进本包。
    let HostFishLogo = null
    try {
      const hostPrimitives = require('@deepseek-ai/dsh-client-ui-primitives/client')
      if (hostPrimitives && typeof hostPrimitives.FishLogo === 'function') HostFishLogo = hostPrimitives.FishLogo
    } catch {
      HostFishLogo = null
    }

    const BRIDGE = '/api/dsh-local-models'
    // 与 lib/error-codes.js 的错误码一致；文案模板由 /state 下发，只在此处留兜底。
    const ERROR_CODES = {
      VRAM_INSUFFICIENT: 'VRAM_INSUFFICIENT',
      MMPROJ_MISSING: 'MMPROJ_MISSING',
    }
    let errorTemplates = {}
    function formatTemplate(template, params) {
      if (typeof template !== 'string') return ''
      return template.replace(/\{(\w+)\}/g, (_, key) => String((params && params[key]) ?? ''))
    }
    function serverErrorText(code, params) {
      return formatTemplate(errorTemplates[code], params)
    }
    const POLL_MS = 2000
    // 聚焦/可见/手动刷新都会请求强制重探测 GPU，最短间隔防抖，避免快速切窗连续拉起 nvidia-smi。
    const FORCE_PROBE_MIN_MS = 1500
    // fetch 没有默认超时：/state 给 15s，/start 要等引擎就绪（宿主最多等 120s）给 150s，其余 60s。
    const TIMEOUT_STATE_MS = 15000
    const TIMEOUT_START_MS = 150000
    const TIMEOUT_IMPORT_MS = 600000
    const TIMEOUT_DEFAULT_MS = 60000
    const PRESET_NAME_MAX = 32
    // 主界面与高级设置共用思考模式文案，避免「toggle」与「可切换（Qwen）」两套说法。
    const THINKING_OPTIONS = [
      ['toggle', '可切换'],
      ['always', '始终思考'],
      ['none', '不思考'],
    ]
    const THINKING_LABELS = Object.fromEntries(THINKING_OPTIONS)
    // 上下文动态档位：按可用显存反推的 fit_max 与模型原生上下文（native_max）动态生成，按档位索引等距吸附。
    // 最小 4K、最大 1M、自定义 256 步进；档位总数控制在 18 以内（小显存区间更密，大显存区间更疏）。
    const CONTEXT_MIN = 4096
    const CONTEXT_MAX = 1048576
    const CONTEXT_STEP = 256
    const CONTEXT_DEFAULT = 32768
    const CONTEXT_ANCHORS = [4096, 8192, 16384, 32768, 65536, 131072, 262144]
    const CONTEXT_TIER_LIMIT = 18
    const CONTEXT_OVER_STEP = 2048
    const JOB_LABELS = {
      checking: '检查中',
      downloading: '下载中',
      extracting: '校验并解压中',
      done: '安装完成',
      error: '安装失败',
      canceled: '已取消',
    }
    const ACTIVE_JOB_STATES = ['checking', 'downloading', 'extracting']
    const IMPORT_JOB_LABELS = {
      preparing: '准备中',
      copying: '复制文件',
      saving: '写入模型库',
      done: '导入完成',
      error: '导入失败',
      canceled: '已取消',
    }
    const ACTIVE_IMPORT_JOB_STATES = ['preparing', 'copying', 'saving']

    const PROBE_JOB_LABELS = {
      probing: '实测中',
      done: '实测完成',
      error: '实测失败',
      canceled: '已取消',
    }
    const ACTIVE_PROBE_JOB_STATES = ['probing']

    const RUNTIME_LABELS = {
      stopped: '已停止',
      starting: '启动中',
      running: '运行中',
      stopping: '停止中',
      error: '出错',
    }
    const RUNTIME_TONES = {
      stopped: 'neutral',
      starting: 'warning',
      running: 'success',
      stopping: 'warning',
      error: 'danger',
    }

    // 内置用途预设（不可改名/删除；可用当前勾选另存为用户预设）。
    const TOOL_PRESETS = [
      { name: '日常对话', tools: ['read', 'grep', 'glob'] },
      { name: '识图 OCR', tools: ['read_image', 'read', 'grep', 'glob'] },
      { name: '编程', tools: ['read', 'write', 'edit', 'apply_patch', 'glob', 'grep', 'bash', 'pwsh'] },
      { name: '网页调研', tools: ['read', 'grep', 'glob', 'web_search', 'web_fetch', 'research', 'multi_search', 'platform_search'] },
      { name: '全部启用', all: true },
    ]
    const SECTION_PRESETS = [
      { name: '仅元信息', test: (item) => item.name === 'context:file-reference' },
      { name: '元信息 + 工具说明', test: (item) => item.name === 'context:file-reference' || item.name.startsWith('tool:') },
      { name: '全部保留', mode: 'all' },
      { name: '全部撤回', mode: 'none' },
    ]
    const MISSING_GROUP_ID = '已失效（当前环境没有）'

    // DSH 0.3.0-rc.4 实际定义的主题令牌（已对照 app.asar 核对）；不要引入未定义变量。
    // 仅有的非令牌颜色是勾号/横杠的白色与下拉阴影的 rgba 黑，集中在本样式表内。
