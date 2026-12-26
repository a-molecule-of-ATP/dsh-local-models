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
    const CSS_TEXT = `
.dsh-lm-page { display: flex; flex-direction: column; gap: 14px; padding: 20px 24px 56px; box-sizing: border-box; width: 100%; max-width: 1100px; color: var(--dsw-alias-label-primary); font-size: 13px; line-height: 1.5; }
.dsh-lm-page * { box-sizing: border-box; }
.dsh-lm-card { border: 1px solid var(--dsw-alias-border-l1); border-radius: 12px; background: var(--dsw-alias-card-fill); padding: 16px 18px; display: flex; flex-direction: column; gap: 12px; }
.dsh-lm-card-head { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.dsh-lm-title { font-size: 15px; font-weight: 600; letter-spacing: -.01em; line-height: 1.25; margin: 0; }
.dsh-lm-row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; min-width: 0; }
.dsh-lm-grow { flex: 1; min-width: 0; }
.dsh-lm-ml-auto { margin-left: auto; }
.dsh-lm-muted { font-size: 12px; color: var(--dsw-alias-label-secondary); }
.dsh-lm-label { font-size: 13px; color: var(--dsw-alias-label-primary); }
.dsh-lm-pill { display: inline-flex; align-items: center; gap: 4px; padding: 2px 9px; border-radius: 999px; font-size: 12px; line-height: 1.5; white-space: nowrap; border: 1px solid var(--dsw-alias-border-l2); background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-secondary); }
.dsh-lm-pill.success, .dsh-lm-pill.ok { color: var(--dsw-alias-state-success-primary); border-color: color-mix(in srgb, var(--dsw-alias-state-success-primary) 45%, transparent); background: color-mix(in srgb, var(--dsw-alias-state-success-primary) 10%, transparent); }
.dsh-lm-pill.warning { color: var(--dsw-alias-state-warn-primary); border-color: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 45%, transparent); background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 10%, transparent); }
.dsh-lm-pill.danger { color: var(--dsw-alias-state-error-primary); border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary) 45%, transparent); background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 10%, transparent); }
.dsh-lm-pill.info { color: var(--dsw-alias-link); border-color: color-mix(in srgb, var(--dsw-alias-link) 45%, transparent); background: color-mix(in srgb, var(--dsw-alias-link) 10%, transparent); }
.dsh-lm-header { display: flex; align-items: flex-start; gap: 12px; }
.dsh-lm-header-main { flex: 1; min-width: 0; }
.dsh-lm-h1 { margin: 0; font-size: 20px; font-weight: 600; letter-spacing: -.01em; line-height: 1.3; }
.dsh-lm-sub { margin: 2px 0 0; font-size: 13px; color: var(--dsw-alias-label-secondary); }
.dsh-lm-offline { font-size: 12px; color: var(--dsw-alias-state-warn-primary); align-self: center; }
.dsh-lm-card-title { font-size: 15px; font-weight: 600; line-height: 1.3; }
.dsh-lm-name { font-size: 15px; font-weight: 600; }
.dsh-lm-id { font: 12px/1.4 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; padding: 1px 6px; border-radius: 6px; color: var(--dsw-alias-label-secondary); background: color-mix(in srgb, var(--dsw-alias-label-primary) 7%, transparent); }
.dsh-lm-path { font: 12px/1.5 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; color: var(--dsw-alias-label-secondary); overflow-wrap: anywhere; word-break: break-all; }
.dsh-lm-input { width: 100%; height: 34px; padding: 0 12px; font: inherit; font-size: 13px; color: var(--dsw-alias-label-primary); background: var(--dsw-alias-bg-layer-2); border: 1px solid var(--dsw-alias-border-l2); border-radius: 9px; }
.dsh-lm-input:focus { outline: none; border-color: var(--dsw-alias-link); box-shadow: 0 0 0 3px color-mix(in srgb, var(--dsw-alias-link) 22%, transparent); }
.dsh-lm-input.narrow { width: 120px; height: 32px; }
.dsh-lm-input.is-disabled { opacity: .5; cursor: not-allowed; }
.dsh-lm-textarea { height: auto; min-height: 64px; padding: 6px 10px; resize: vertical; font: 12px/1.5 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
.dsh-lm-hint { display: inline-flex; align-items: center; justify-content: center; width: 15px; height: 15px; padding: 0; border-radius: 50%; cursor: help; font: inherit; font-size: 10px; line-height: 1; color: var(--dsw-alias-label-secondary); border: 1px solid var(--dsw-alias-border-l2); background: transparent; }
.dsh-lm-btn { font: inherit; font-size: 12.5px; line-height: 1.4; cursor: pointer; padding: 6px 12px; border-radius: 9px; border: 1px solid var(--dsw-alias-border-l2); background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-primary); white-space: nowrap; }
.dsh-lm-btn:hover { background: var(--dsw-alias-bg-layer-1); }
.dsh-lm-btn.sm { padding: 4px 9px; font-size: 11.5px; }
.dsh-lm-btn.primary { background: var(--dsw-alias-button-info-fill); border-color: transparent; color: var(--dsw-alias-label-primary-foreground); font-weight: 600; }
.dsh-lm-btn.primary:hover { background: var(--dsw-alias-button-info-hover); }
.dsh-lm-btn.danger { color: var(--dsw-alias-state-error-primary); border-color: var(--dsw-alias-state-error-primary); }
.dsh-lm-btn.is-disabled, .dsh-lm-btn[disabled] { opacity: .45; cursor: not-allowed; }
.dsh-lm-file-btn { position: relative; display: inline-flex; align-items: center; flex: none; }
.dsh-lm-file-input { position: absolute; width: 1px; height: 1px; opacity: 0; overflow: hidden; pointer-events: none; }
.dsh-lm-dropzone { display: flex; flex-direction: column; gap: 10px; padding: 10px; border: 1px dashed var(--dsw-alias-border-l2); border-radius: 9px; }
.dsh-lm-model-tile.is-over { border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary) 55%, var(--dsw-alias-border-l2)); }
.dsh-lm-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr)); gap: 10px 14px; padding: 2px 0 0; }
.dsh-lm-field { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
.dsh-lm-adv-grid .dsh-lm-field > .dsh-lm-muted { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; line-height: 16px; min-height: 16px; }
.dsh-lm-field.wide { grid-column: 1 / -1; }
.dsh-lm-check { display: inline-flex; align-items: center; gap: 8px; cursor: pointer; font-size: 13px; }
.dsh-lm-check input { appearance: none; -webkit-appearance: none; width: 15px; height: 15px; margin: 0; flex: none; border-radius: 4px; border: 1.5px solid color-mix(in srgb, var(--dsw-alias-label-primary) 32%, transparent); background: color-mix(in srgb, var(--dsw-alias-label-primary) 9%, transparent); position: relative; cursor: pointer; transition: background 140ms, border-color 140ms; }
.dsh-lm-check:hover input { border-color: color-mix(in srgb, var(--dsw-alias-label-primary) 55%, transparent); background: color-mix(in srgb, var(--dsw-alias-label-primary) 14%, transparent); }
.dsh-lm-check input:checked { background: var(--dsw-alias-link); border-color: var(--dsw-alias-link); }
.dsh-lm-check input:checked::after { content: ""; position: absolute; left: 4px; top: 0.5px; width: 4px; height: 8px; border: solid var(--dsw-alias-label-primary-foreground, #fff); border-width: 0 2px 2px 0; transform: rotate(45deg); }
.dsh-lm-budget { display: flex; flex-direction: column; gap: 5px; }
.dsh-lm-budget-slot { display: flex; align-items: center; justify-content: space-between; gap: 8px; min-height: 32px; }
.dsh-lm-track { height: 8px; width: 100%; display: flex; border-radius: 999px; overflow: hidden; background: color-mix(in srgb, var(--dsw-alias-label-primary) 10%, transparent); }
.dsh-lm-seg { height: 100%; flex: none; }
.dsh-lm-seg.weights { background: var(--dsw-alias-link); }
.dsh-lm-seg.kv { background: var(--dsw-static-violet-400); }
.dsh-lm-seg.runtime { background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 72%, transparent); }
.dsh-lm-seg.safety { background: color-mix(in srgb, var(--dsw-alias-label-secondary) 55%, transparent); }
.dsh-lm-track.is-over .dsh-lm-seg.weights { background: var(--dsw-alias-state-error-primary); }
.dsh-lm-fill { height: 100%; border-radius: 999px; background: var(--dsw-alias-link); }
.dsh-lm-fill.danger { background: var(--dsw-alias-state-error-primary); }
.dsh-lm-fill.neutral { background: var(--dsw-alias-label-secondary); }
.dsh-lm-adv-grid { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 10px 14px; padding: 2px 0 0; align-items: start; }
.dsh-lm-adv-block { display: flex; flex-direction: column; gap: 8px; grid-column: 1 / -1; padding: 10px 12px; border: 1px solid var(--dsw-alias-border-l1); border-radius: 10px; background: color-mix(in srgb, var(--dsw-alias-label-primary) 3%, transparent); }
.dsh-lm-adv-block-head { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.dsh-lm-adv-tokens { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px 14px; }
.dsh-lm-input:disabled { opacity: .5; cursor: not-allowed; }
.dsh-lm-ctx { display: flex; flex-direction: column; gap: 7px; }
.dsh-lm-ctx-head { display: flex; align-items: center; gap: 8px; flex-wrap: nowrap; height: 32px; min-height: 32px; }
.dsh-lm-ctx-preview { min-height: 17px; line-height: 17px; font-size: 12px; }
.dsh-lm-ctx-title { display: inline-flex; align-items: center; gap: 4px; white-space: nowrap; }
.dsh-lm-ctx-info { cursor: help; color: var(--dsw-alias-label-secondary); font-size: 12px; }
.dsh-lm-ctx-value { display: inline-flex; align-items: baseline; gap: 4px; font-variant-numeric: tabular-nums; white-space: nowrap; }
.dsh-lm-ctx-value strong { font-size: 14px; font-weight: 600; color: var(--dsw-alias-label-primary); }
.dsh-lm-ctx-dirty { font-size: 12px; color: var(--dsw-alias-state-warn-primary); white-space: nowrap; }
.dsh-lm-ctx-rail { position: relative; padding-bottom: 30px; }
.dsh-lm-ctx-track { position: absolute; left: 8px; right: 8px; top: 12px; height: 8px; border-radius: 999px; overflow: hidden; pointer-events: none; z-index: 0; background: color-mix(in srgb, var(--dsw-alias-label-primary) 20%, transparent); box-shadow: inset 0 1px 2px rgba(0, 0, 0, .75), inset 0 -1px 2px rgba(0, 0, 0, .4), 0 1px 0 rgba(255, 255, 255, .05); }
.dsh-lm-ctx-fill { height: 100%; background: var(--dsw-alias-link); border-radius: 999px; }
.dsh-lm-ctx-ext { position: absolute; top: 0; bottom: 0; background: repeating-linear-gradient(135deg, color-mix(in srgb, var(--dsw-alias-state-warn-primary) 80%, transparent) 0 3px, transparent 3px 6px); }
.dsh-lm-ctx-over { position: absolute; top: 0; bottom: 0; background: repeating-linear-gradient(135deg, color-mix(in srgb, var(--dsw-alias-state-error-primary) 78%, transparent) 0 3px, transparent 3px 6px); }
.dsh-lm-ctx-custom-mark { position: absolute; top: 8px; width: 3px; height: 16px; margin-left: -1.5px; border-radius: 999px; background: var(--dsw-alias-label-primary); box-shadow: 0 0 0 1px var(--dsw-alias-bg-base, #18181b), 0 1px 3px rgba(0, 0, 0, .7); z-index: 2; pointer-events: none; }
.dsh-lm-range { position: relative; z-index: 2; display: block; flex: 1 1 auto; width: 100%; min-width: 0; height: 32px; margin: 0; padding: 0; border: 0; background: transparent; -webkit-appearance: none; appearance: none; cursor: pointer; }
.dsh-lm-range::-webkit-slider-runnable-track { height: 32px; background: transparent; border: 0; }
.dsh-lm-range::-webkit-slider-thumb { -webkit-appearance: none; appearance: none; width: 20px; height: 20px; margin-top: 6px; border-radius: 50%; background: var(--dsw-alias-link); border: 3px solid var(--dsw-alias-bg-base, #18181b); box-shadow: 0 2px 6px rgba(0, 0, 0, .65), 0 0 0 2px color-mix(in srgb, var(--dsw-alias-link) 55%, transparent); cursor: grab; }
.dsh-lm-range:active::-webkit-slider-thumb { cursor: grabbing; filter: brightness(1.12); }
.dsh-lm-range:focus-visible { outline: 2px solid var(--dsw-alias-link); outline-offset: 4px; border-radius: 8px; }
.dsh-lm-range::-moz-range-track { height: 32px; background: transparent; border: 0; }
.dsh-lm-range::-moz-range-thumb { width: 20px; height: 20px; border-radius: 50%; background: var(--dsw-alias-link); border: 3px solid var(--dsw-alias-bg-base, #18181b); box-shadow: 0 2px 6px rgba(0, 0, 0, .65), 0 0 0 2px color-mix(in srgb, var(--dsw-alias-link) 55%, transparent); cursor: grab; }
.dsh-lm-range:disabled { opacity: .5; cursor: not-allowed; }
.dsh-lm-ctx-ticks { position: absolute; left: 8px; right: 8px; top: 0; bottom: 0; z-index: 3; pointer-events: none; }
.dsh-lm-ctx-tick { position: absolute; top: 32px; transform: translateX(-50%); width: 26px; height: 30px; display: flex; flex-direction: column; align-items: center; justify-content: flex-start; padding: 4px 0 0; border: 0; border-radius: 7px; background: transparent; cursor: pointer; pointer-events: auto; font-family: inherit; font-size: 13px; line-height: 18px; color: color-mix(in srgb, var(--dsw-alias-label-primary) 74%, transparent); }
.dsh-lm-ctx-tick:hover { background: color-mix(in srgb, var(--dsw-alias-label-primary) 9%, transparent); }
.dsh-lm-ctx-tick-dot { position: absolute; top: -20px; left: 50%; width: 8px; height: 8px; margin: 0; border-radius: 999px; transform: translateX(-50%); background: color-mix(in srgb, var(--dsw-alias-label-primary) 46%, transparent); box-shadow: 0 0 0 1.5px var(--dsw-alias-bg-base, #18181b), 0 1px 2px rgba(0, 0, 0, .7); pointer-events: none; }
.dsh-lm-ctx-tick.is-on .dsh-lm-ctx-tick-dot { background: var(--dsw-alias-link); }
.dsh-lm-ctx-tick.is-current .dsh-lm-ctx-tick-dot { top: -22px; width: 12px; height: 12px; background: var(--dsw-alias-link); box-shadow: 0 0 0 2px var(--dsw-alias-bg-base, #18181b), 0 0 0 4px color-mix(in srgb, var(--dsw-alias-link) 45%, transparent), 0 1px 4px rgba(0, 0, 0, .7); }
.dsh-lm-ctx-tick.is-ext .dsh-lm-ctx-tick-dot { background: var(--dsw-alias-state-warn-primary); }
.dsh-lm-ctx-tick.is-ext.is-on .dsh-lm-ctx-tick-dot { background: var(--dsw-alias-state-warn-primary); }
.dsh-lm-ctx-tick-label { margin-top: 0; white-space: nowrap; font-variant-numeric: tabular-nums; }
.dsh-lm-ctx-tick-mini { width: 6px; height: 2px; margin-top: 8px; border-radius: 999px; background: color-mix(in srgb, var(--dsw-alias-label-primary) 34%, transparent); }
.dsh-lm-ctx-tick.is-ext .dsh-lm-ctx-tick-mini { background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 65%, transparent); }
.dsh-lm-ctx-tick:hover .dsh-lm-ctx-tick-label, .dsh-lm-ctx-tick.is-current .dsh-lm-ctx-tick-label { color: var(--dsw-alias-link); }
.dsh-lm-ctx-tick.is-current .dsh-lm-ctx-tick-label { font-weight: 600; }
.dsh-lm-ctx-tick.is-ext .dsh-lm-ctx-tick-label, .dsh-lm-ctx-tick.is-ext.is-current .dsh-lm-ctx-tick-label { color: var(--dsw-alias-state-warn-primary); }
.dsh-lm-ctx-tick.is-over .dsh-lm-ctx-tick-dot, .dsh-lm-ctx-tick.is-over.is-on .dsh-lm-ctx-tick-dot { background: var(--dsw-alias-state-warn-primary); }
.dsh-lm-ctx-tick.is-over .dsh-lm-ctx-tick-label, .dsh-lm-ctx-tick.is-over.is-current .dsh-lm-ctx-tick-label { color: var(--dsw-alias-state-warn-primary); }
.dsh-lm-ctx-tick.is-over .dsh-lm-ctx-tick-mini { background: var(--dsw-alias-state-warn-primary); }
.dsh-lm-ctx-tick.is-hard-over .dsh-lm-ctx-tick-dot, .dsh-lm-ctx-tick.is-hard-over.is-on .dsh-lm-ctx-tick-dot { background: var(--dsw-alias-state-error-primary); }
.dsh-lm-ctx-tick.is-hard-over.is-current .dsh-lm-ctx-tick-dot { box-shadow: 0 0 0 2px var(--dsw-alias-bg-base, #18181b), 0 0 0 4px color-mix(in srgb, var(--dsw-alias-state-error-primary) 45%, transparent), 0 1px 4px rgba(0, 0, 0, .7); }
.dsh-lm-ctx-tick.is-hard-over .dsh-lm-ctx-tick-label, .dsh-lm-ctx-tick.is-hard-over.is-current .dsh-lm-ctx-tick-label { color: var(--dsw-alias-state-error-primary); }
.dsh-lm-ctx-tick.is-hard-over .dsh-lm-ctx-tick-mini { background: var(--dsw-alias-state-error-primary); }
.dsh-lm-ctx-tick:disabled { cursor: not-allowed; opacity: .5; }
.dsh-lm-ctx-foot { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; }
.dsh-lm-ctx-custom { display: inline-flex; align-items: center; gap: 6px; }
.dsh-lm-ctx-custom .dsh-lm-input { width: 104px; }
.dsh-lm-btn.is-on { border-color: var(--dsw-alias-link); color: var(--dsw-alias-link); }
@media (max-width: 820px) { .dsh-lm-adv-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
.dsh-lm-details { border-top: 1px solid var(--dsw-alias-border-l1); padding-top: 8px; }
.dsh-lm-details > summary { cursor: pointer; color: var(--dsw-alias-label-secondary); font-size: 12px; user-select: none; }
.dsh-lm-details[open] > summary { margin-bottom: 8px; color: var(--dsw-alias-label-primary); }
.dsh-lm-adv-checks { display: flex; align-items: center; gap: 16px; flex-wrap: wrap; padding: 10px 0 2px; }
.dsh-lm-drop-wrap { position: relative; width: 100%; min-width: 0; }
.dsh-lm-drop-trigger { display: flex; align-items: center; justify-content: space-between; gap: 8px; text-align: left; cursor: pointer; padding: 0 10px; }
.dsh-lm-drop-chevron { flex: none; font-size: 10px; color: var(--dsw-alias-label-secondary); }
.dsh-lm-drop-menu { position: absolute; top: calc(100% + 4px); left: 0; right: 0; z-index: 40; box-sizing: border-box; padding: 4px; background: var(--dsw-alias-bg-base); color: var(--dsw-alias-label-primary); border: 1px solid var(--dsw-alias-border-l2); border-radius: 9px; box-shadow: 0 12px 32px rgba(0, 0, 0, .45); max-height: 240px; overflow-y: auto; }
.dsh-lm-drop-option { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 6px 8px; color: var(--dsw-alias-label-primary); border-radius: 7px; cursor: pointer; font-size: 13px; white-space: nowrap; }
.dsh-lm-drop-option:hover { background: color-mix(in srgb, var(--dsw-alias-label-primary) 8%, transparent); }
.dsh-lm-drop-option.is-selected { color: var(--dsw-alias-brand-primary); font-weight: 600; }
.dsh-lm-banner { display: flex; align-items: center; gap: 8px; padding: 8px 12px; font-size: 13px; border-radius: 9px; border: 1px solid var(--dsw-alias-border-l2); overflow-wrap: anywhere; }
.dsh-lm-banner-error { color: var(--dsw-alias-state-error-primary); background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 10%, transparent); border-color: var(--dsw-alias-state-error-primary); }
.dsh-lm-banner-success { color: var(--dsw-alias-state-success-primary); background: color-mix(in srgb, var(--dsw-alias-state-success-primary) 10%, transparent); border-color: var(--dsw-alias-state-success-primary); }
.dsh-lm-bar-close { font: inherit; font-size: 12px; padding: 0 4px; color: inherit; background: transparent; border: none; cursor: pointer; text-decoration: underline; white-space: nowrap; }
.dsh-lm-center { align-items: center; padding: 28px 16px; text-align: center; gap: 8px; }
.dsh-lm-empty-title { font-size: 15px; font-weight: 600; color: var(--dsw-alias-label-primary); }
.dsh-lm-error-text { font-size: 12px; color: var(--dsw-alias-state-error-primary); white-space: pre-wrap; overflow-wrap: anywhere; }
.dsh-lm-empty-hint { font-size: 12px; color: var(--dsw-alias-label-secondary); padding: 6px 10px; border-radius: 8px; border: 1px dashed var(--dsw-alias-border-l2); }
.dsh-lm-warn-text { font-size: 12px; color: var(--dsw-alias-state-warn-primary); }
.dsh-lm-models-row { display: flex; gap: 8px; overflow-x: auto; padding: 2px 2px 8px; }
.dsh-lm-model-tile { flex: 0 0 auto; min-width: 186px; max-width: 220px; min-height: 108px; justify-content: space-between; display: flex; flex-direction: column; gap: 6px; align-items: stretch; padding: 10px 12px; text-align: left; font: inherit; color: inherit; border: 1px solid var(--dsw-alias-border-l1); border-radius: 11px; background: var(--dsw-alias-card-fill); cursor: pointer; transition: border-color 140ms, background 140ms, box-shadow 140ms; }
.dsh-lm-model-tile:hover { background: color-mix(in srgb, var(--dsw-alias-label-primary) 4%, var(--dsw-alias-card-fill)); }
.dsh-lm-model-tile.is-active { border-color: transparent; background: color-mix(in srgb, var(--dsw-alias-link) 9%, transparent); box-shadow: inset 2px 0 0 var(--dsw-alias-link); }
.dsh-lm-tile-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; height: 22px; }
.dsh-lm-tile-head .dsh-lm-name { flex: 1; min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.dsh-lm-tile-head .dsh-lm-pill { flex: none; }
.dsh-lm-tile-meta { display: flex; align-items: center; gap: 8px; flex-wrap: nowrap; min-height: 26px; }
.dsh-lm-tile-meta .dsh-lm-id { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dsh-lm-tile-stat { display: block; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.dsh-lm-menu-wrap { position: relative; }
.dsh-lm-menu { position: absolute; top: calc(100% + 5px); right: 0; z-index: 45; min-width: 228px; max-height: 340px; overflow-y: auto; padding: 5px; display: flex; flex-direction: column; gap: 1px; background: var(--dsw-alias-bg-base); color: var(--dsw-alias-label-primary); border: 1px solid var(--dsw-alias-border-l2); border-radius: 10px; box-shadow: 0 12px 32px rgba(0, 0, 0, .45); }
.dsh-lm-menu-label { padding: 4px 9px 2px; font-size: 11px; color: var(--dsw-alias-label-secondary); }
.dsh-lm-menu-item { display: flex; align-items: center; gap: 8px; width: 100%; text-align: left; font: inherit; font-size: 12.5px; color: var(--dsw-alias-label-primary); background: transparent; border: 0; border-radius: 7px; padding: 6px 9px; cursor: pointer; white-space: nowrap; }
.dsh-lm-menu-item:hover { background: color-mix(in srgb, var(--dsw-alias-label-primary) 8%, transparent); }
.dsh-lm-menu-item.danger { color: var(--dsw-alias-state-error-primary); }
.dsh-lm-menu-apply { flex: 1; min-width: 0; text-align: left; font: inherit; font-size: 12.5px; color: inherit; background: transparent; border: 0; padding: 0; cursor: pointer; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.dsh-lm-menu-sep { height: 1px; background: var(--dsw-alias-border-l1); margin: 3px 4px; }
.dsh-lm-menu-icon { flex: none; font: inherit; font-size: 11px; line-height: 1; padding: 2px 5px; border-radius: 6px; border: 0; background: transparent; color: var(--dsw-alias-label-secondary); cursor: pointer; }
.dsh-lm-menu-icon:hover { color: var(--dsw-alias-label-primary); background: color-mix(in srgb, var(--dsw-alias-label-primary) 10%, transparent); }
.dsh-lm-preset-edit { display: inline-flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.dsh-lm-preset-input { height: 28px; padding: 0 9px; width: 160px; font: inherit; font-size: 12px; color: var(--dsw-alias-label-primary); background: var(--dsw-alias-bg-layer-2); border: 1px solid var(--dsw-alias-link); border-radius: 8px; outline: none; }
.dsh-lm-group { display: flex; flex-direction: column; gap: 8px; }
.dsh-lm-group-head { display: flex; align-items: center; gap: 9px; flex-wrap: wrap; padding: 6px 10px; border-radius: 10px; background: color-mix(in srgb, var(--dsw-alias-label-primary) 4%, transparent); }
.dsh-lm-group-toggle { display: inline-flex; align-items: center; gap: 7px; flex-wrap: wrap; border: 0; background: transparent; padding: 3px 4px; font: inherit; color: inherit; text-align: left; cursor: pointer; border-radius: 7px; min-width: 0; }
.dsh-lm-group-toggle:hover { background: color-mix(in srgb, var(--dsw-alias-label-primary) 6%, transparent); }
.dsh-lm-chevron { flex: none; width: 12px; text-align: center; font-size: 10px; color: var(--dsw-alias-label-secondary); transition: transform 140ms; }
.dsh-lm-group:not(.is-collapsed) .dsh-lm-chevron { transform: rotate(90deg); }
.dsh-lm-group-title { font-size: 12.5px; font-weight: 600; font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
.dsh-lm-group-title.native { font-family: inherit; }
.dsh-lm-dot { width: 7px; height: 7px; border-radius: 50%; flex: none; background: color-mix(in srgb, var(--dsw-alias-label-primary) 45%, transparent); }
.dsh-lm-dot.native { background: var(--dsw-alias-link); }
.dsh-lm-dot.third { background: var(--dsw-static-violet-400); }
.dsh-lm-group-count { font-size: 11.5px; color: var(--dsw-alias-label-secondary); white-space: nowrap; }
.dsh-lm-group-check { margin-left: auto; display: inline-flex; align-items: center; padding: 2px 3px; border-radius: 7px; cursor: pointer; user-select: none; }
.dsh-lm-group-check:hover { background: color-mix(in srgb, var(--dsw-alias-label-primary) 6%, transparent); }
.dsh-lm-group-check input { appearance: none; -webkit-appearance: none; width: 15px; height: 15px; margin: 0; flex: none; border-radius: 4px; border: 1.5px solid color-mix(in srgb, var(--dsw-alias-label-primary) 32%, transparent); background: color-mix(in srgb, var(--dsw-alias-label-primary) 9%, transparent); position: relative; cursor: pointer; transition: background 140ms, border-color 140ms; }
.dsh-lm-group-check:hover input { border-color: color-mix(in srgb, var(--dsw-alias-label-primary) 55%, transparent); }
.dsh-lm-group-check input:checked, .dsh-lm-group-check input:indeterminate { background: var(--dsw-alias-link); border-color: var(--dsw-alias-link); }
.dsh-lm-group-check input:checked::after { content: ""; position: absolute; left: 4px; top: 0.5px; width: 4px; height: 8px; border: solid var(--dsw-alias-label-primary-foreground, #fff); border-width: 0 2px 2px 0; transform: rotate(45deg); }
.dsh-lm-group-check input:indeterminate::after { content: ""; position: absolute; left: 3px; top: 5px; width: 7px; height: 2px; border-radius: 1px; background: var(--dsw-alias-label-primary-foreground, #fff); }
.dsh-lm-group.is-collapsed .dsh-lm-group-body { display: none; }
.dsh-lm-group-body { padding: 0 2px 2px; }
.dsh-lm-tools-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(300px, 1fr)); gap: 6px; }
.dsh-lm-tool { display: flex; align-items: flex-start; gap: 9px; min-width: 0; min-height: 34px; padding: 7px 10px; border: 1px solid var(--dsw-alias-border-l1); border-radius: 10px; background: var(--dsw-alias-card-fill); cursor: pointer; user-select: none; transition: background 140ms, border-color 140ms, box-shadow 140ms; }
.dsh-lm-tool:hover { background: color-mix(in srgb, var(--dsw-alias-label-primary) 4%, var(--dsw-alias-card-fill)); }
.dsh-lm-tool.is-on { border-color: transparent; background: color-mix(in srgb, var(--dsw-alias-link) 9%, transparent); box-shadow: inset 2px 0 0 var(--dsw-alias-link); }
.dsh-lm-tool.is-locked { cursor: default; }
.dsh-lm-tool-body { display: flex; flex-direction: column; gap: 2px; min-width: 0; flex: 1; }
.dsh-lm-tool-line { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; min-width: 0; }
.dsh-lm-tool code { font: 12px/1.5 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; white-space: nowrap; flex: none; }
.dsh-lm-tool .dsh-lm-zh { min-width: 0; font-size: 12px; color: var(--dsw-alias-label-secondary); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; max-width: 100%; text-align: left; }
.dsh-lm-tool .dsh-lm-tag { display: inline-flex; align-items: center; gap: 4px; flex: none; font-size: 10.5px; line-height: 1.4; padding: 1px 7px; border-radius: 999px; border: 1px dashed color-mix(in srgb, var(--dsw-alias-state-warn-primary) 55%, transparent); color: var(--dsw-alias-state-warn-primary); background: transparent; white-space: nowrap; }
.dsh-lm-tool .dsh-lm-tag svg { flex: none; display: block; }
.dsh-lm-tool input, .dsh-lm-sec-row input { appearance: none; -webkit-appearance: none; width: 15px; height: 15px; margin: 2px 0 0 0; flex: none; border-radius: 5px; border: 1.5px solid color-mix(in srgb, var(--dsw-alias-label-primary) 34%, transparent); background: color-mix(in srgb, var(--dsw-alias-label-primary) 7%, transparent); position: relative; cursor: pointer; transition: background 140ms, border-color 140ms; }
.dsh-lm-tool:hover input:not(:checked):not(:disabled), .dsh-lm-sec-row:hover input:not(:checked):not(:disabled) { border-color: color-mix(in srgb, var(--dsw-alias-label-primary) 55%, transparent); background: color-mix(in srgb, var(--dsw-alias-label-primary) 14%, transparent); }
.dsh-lm-tool input:checked, .dsh-lm-sec-row input:checked { background: var(--dsw-alias-link); border-color: var(--dsw-alias-link); }
.dsh-lm-tool input:checked::after, .dsh-lm-sec-row input:checked::after { content: ""; position: absolute; left: 4px; top: 0.5px; width: 4px; height: 8px; border: solid var(--dsw-alias-label-primary-foreground); border-width: 0 2px 2px 0; transform: rotate(45deg); }
.dsh-lm-tool input:disabled { cursor: default; }
.dsh-lm-sec-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(330px, 1fr)); gap: 6px; }
.dsh-lm-sec-row { display: flex; align-items: center; gap: 6px; min-height: 34px; padding: 6px 10px; border: 1px solid var(--dsw-alias-border-l1); border-radius: 10px; background: var(--dsw-alias-card-fill); min-width: 0; transition: background 140ms, border-color 140ms, box-shadow 140ms; }
.dsh-lm-sec-row input { margin-top: 0; }
.dsh-lm-sec-row.is-on { border-color: transparent; background: color-mix(in srgb, var(--dsw-alias-link) 9%, transparent); box-shadow: inset 2px 0 0 var(--dsw-alias-link); }
.dsh-lm-sec-label { display: flex; align-items: center; gap: 8px; flex: 1 1 auto; min-width: 0; cursor: pointer; }
.dsh-lm-sec-preview { flex: none; font: inherit; font-size: 11px; line-height: 1.4; padding: 2px 8px; border-radius: 999px; cursor: pointer; color: var(--dsw-alias-label-secondary); background: transparent; border: 1px solid var(--dsw-alias-border-l2); }
.dsh-lm-sec-preview:hover { color: var(--dsw-alias-label-primary); border-color: var(--dsw-alias-label-secondary); }
.dsh-lm-sec-empty { flex: none; font-size: 10.5px; line-height: 1.4; padding: 2px 7px; border-radius: 999px; color: var(--dsw-alias-label-secondary); border: 1px dashed var(--dsw-alias-border-l2); white-space: nowrap; }
.dsh-lm-sec-row:hover { background: color-mix(in srgb, var(--dsw-alias-label-primary) 4%, var(--dsw-alias-card-fill)); }
.dsh-lm-sec-row.is-on:hover { background: color-mix(in srgb, var(--dsw-alias-link) 11%, transparent); }
.dsh-lm-sec-row code { font: 11.5px/1.4 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; flex: 0 1 auto; min-width: 0; }
.dsh-lm-sec-chars { flex: none; font-size: 10.5px; color: var(--dsw-alias-label-secondary); white-space: nowrap; }
.dsh-lm-action-bar { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; padding: 2px 2px 0; }
.dsh-lm-action-state { margin-left: auto; font-size: 12px; color: var(--dsw-alias-label-secondary); }
.dsh-lm-action-state.is-dirty { color: var(--dsw-alias-state-warn-primary); }
.dsh-lm-action-state.is-saved { color: var(--dsw-alias-state-success-primary); }
.dsh-lm-engine-path { flex: 1; min-width: 220px; width: auto; }
.dsh-lm-settings { border-top: 1px dashed var(--dsw-alias-border-l1); padding-top: 9px; display: flex; flex-direction: column; gap: 8px; }
.dsh-lm-settings-head { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.dsh-lm-settings-toggle { font: inherit; font-size: 12.5px; color: var(--dsw-alias-label-primary); background: transparent; border: 0; padding: 2px 0; cursor: pointer; }
.dsh-lm-settings-body { display: flex; flex-direction: column; align-items: stretch; gap: 10px; }
.dsh-lm-icon-btn { font: inherit; font-size: 14px; line-height: 1; padding: 4px 8px; border-radius: 8px; border: 0; background: transparent; color: var(--dsw-alias-label-secondary); cursor: pointer; }
.dsh-lm-icon-btn:hover { color: var(--dsw-alias-label-primary); background: color-mix(in srgb, var(--dsw-alias-label-primary) 8%, transparent); }
.dsh-lm-modal-mask { position: fixed; inset: 0; z-index: 80; display: flex; align-items: center; justify-content: center; padding: 28px; background: rgba(0, 0, 0, .55); }
.dsh-lm-modal { display: flex; flex-direction: column; width: min(820px, 100%); max-height: 82vh; background: var(--dsw-alias-bg-base); color: var(--dsw-alias-label-primary); border: 1px solid var(--dsw-alias-border-l2); border-radius: 12px; box-shadow: 0 18px 48px rgba(0, 0, 0, .5); overflow: hidden; }
.dsh-lm-modal-head { display: flex; align-items: center; gap: 10px; padding: 12px 16px; border-bottom: 1px solid var(--dsw-alias-border-l1); flex-wrap: wrap; }
.dsh-lm-modal-title { display: flex; align-items: baseline; gap: 8px; flex: 1 1 auto; min-width: 0; flex-wrap: wrap; }
.dsh-lm-modal-title code { font: 12px/1.4 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; overflow-wrap: anywhere; }
.dsh-lm-modal-meta { flex: none; font-size: 11.5px; color: var(--dsw-alias-label-secondary); white-space: nowrap; }
.dsh-lm-modal-body { margin: 0; padding: 14px 16px; overflow: auto; white-space: pre-wrap; overflow-wrap: anywhere; font: 12px/1.65 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; color: var(--dsw-alias-label-primary); }
.dsh-lm-modal-empty { padding: 22px 16px; font-size: 13px; color: var(--dsw-alias-label-secondary); }

.dsh-lm-tile-add { flex: 0 0 auto; min-width: 132px; display: inline-flex; align-items: center; justify-content: center; gap: 5px; border: 1px dashed var(--dsw-alias-border-l2); border-radius: 11px; background: transparent; color: var(--dsw-alias-label-primary); font: inherit; font-size: 13px; cursor: pointer; padding: 10px 12px; white-space: nowrap; }
.dsh-lm-tile-add:hover { background: color-mix(in srgb, var(--dsw-alias-label-primary) 4%, transparent); border-style: solid; }
.dsh-lm-tile-add[disabled] { opacity: .45; cursor: not-allowed; }
.dsh-lm-modal-content { padding: 12px 16px 14px; overflow: auto; display: flex; flex-direction: column; gap: 10px; }
.dsh-lm-modal-body-col { display: flex; flex-direction: column; gap: 10px; }
.dsh-lm-modal-sm { width: min(520px, 100%); }
.dsh-lm-form { display: flex; flex-direction: column; gap: 10px; }
.dsh-lm-steps { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; font-size: 12px; color: var(--dsw-alias-label-secondary); }
.dsh-lm-step { display: inline-flex; align-items: center; gap: 5px; padding: 2px 9px; border-radius: 999px; border: 1px solid var(--dsw-alias-border-l1); }
.dsh-lm-step.is-on { color: var(--dsw-alias-label-primary); border-color: var(--dsw-alias-link); font-weight: 600; }
.dsh-lm-step.is-done { color: var(--dsw-alias-label-primary); background: color-mix(in srgb, var(--dsw-alias-link) 10%, transparent); border-color: transparent; }
.dsh-lm-tabbar { display: inline-flex; align-self: flex-start; padding: 3px; border-radius: 10px; background: var(--dsw-alias-bg-layer-2); gap: 2px; }
.dsh-lm-tab { font: inherit; font-size: 12.5px; padding: 5px 12px; border: 0; border-radius: 8px; background: transparent; color: var(--dsw-alias-label-secondary); cursor: pointer; }
.dsh-lm-tab.is-on { background: var(--dsw-alias-card-fill); color: var(--dsw-alias-label-primary); font-weight: 600; }
.dsh-lm-source-list { display: flex; flex-direction: column; gap: 6px; max-height: 240px; overflow-y: auto; }
.dsh-lm-source { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; width: 100%; text-align: left; font: inherit; font-size: 13px; color: var(--dsw-alias-label-primary); padding: 8px 10px; border-radius: 10px; border: 1px solid var(--dsw-alias-border-l1); background: var(--dsw-alias-card-fill); cursor: pointer; }
.dsh-lm-source:hover { background: color-mix(in srgb, var(--dsw-alias-label-primary) 4%, var(--dsw-alias-card-fill)); }
.dsh-lm-source.is-on { border-color: transparent; background: color-mix(in srgb, var(--dsw-alias-link) 9%, transparent); box-shadow: inset 2px 0 0 var(--dsw-alias-link); }
.dsh-lm-backend-list { display: flex; flex-direction: column; gap: 6px; }
.dsh-lm-backend { display: flex; align-items: flex-start; gap: 9px; padding: 9px 11px; border-radius: 10px; border: 1px solid var(--dsw-alias-border-l1); background: var(--dsw-alias-card-fill); cursor: pointer; }
.dsh-lm-backend:hover { background: color-mix(in srgb, var(--dsw-alias-label-primary) 4%, var(--dsw-alias-card-fill)); }
.dsh-lm-backend.is-on { border-color: transparent; background: color-mix(in srgb, var(--dsw-alias-link) 8%, transparent); box-shadow: inset 2px 0 0 var(--dsw-alias-link); }
.dsh-lm-backend input { margin: 3px 0 0 0; flex: none; accent-color: var(--dsw-alias-link); }
.dsh-lm-backend-body { display: flex; flex-direction: column; gap: 2px; min-width: 0; flex: 1; }
.dsh-lm-backend-title { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; font-weight: 600; }
.dsh-lm-foot { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; padding-top: 6px; border-top: 1px solid var(--dsw-alias-border-l1); }
.dsh-lm-cap-grid { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.dsh-lm-engine-more { border-top: 1px dashed var(--dsw-alias-border-l1); padding-top: 9px; display: flex; flex-direction: column; gap: 6px; }
.dsh-lm-managed { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; padding: 6px 9px; border-radius: 9px; background: color-mix(in srgb, var(--dsw-alias-label-primary) 4%, transparent); }
`

    function describeError(error) {
      if (error && error.code) {
        const text = serverErrorText(error.code, error.params)
        if (text) return text
      }
      if (error && typeof error.message === 'string' && error.message) return error.message
      if (typeof error === 'string' && error) return error
      return '未知错误'
    }

    function timeoutFor(route) {
      if (route === 'state') return TIMEOUT_STATE_MS
      if (route === 'start') return TIMEOUT_START_MS
      if (route === 'models-import') return TIMEOUT_IMPORT_MS
      return TIMEOUT_DEFAULT_MS
    }

    /** 调一条 bridge 路由；HTTP 非 2xx、ok:false、超时、网络失败都抛中文 Error。 */
    async function call(route, body) {
      const limitMs = timeoutFor(route)
      const controller = typeof AbortController === 'function' ? new AbortController() : null
      const timer = controller === null ? null : setTimeout(() => controller.abort(), limitMs)
      const aborted = (error) => {
        if (error && error.name === 'AbortError') return true
        return controller !== null && controller.signal.aborted === true
      }
      const timeoutError = () => {
        const error = new Error('请求超时（' + Math.round(limitMs / 1000) + ' 秒未响应）：' + route)
        error.timeout = true
        return error
      }
      try {
        if (typeof fetch !== 'function') throw new Error('当前环境不支持 fetch，无法访问本地模型接口')
        let response
        try {
          response = await fetch(BRIDGE + '/' + route, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body === undefined ? {} : body),
            ...(controller === null ? {} : { signal: controller.signal }),
          })
        } catch (error) {
          if (aborted(error)) throw timeoutError()
          throw new Error('无法连接本地模型接口（' + route + '）：' + describeError(error))
        }
        let rawText = ''
        try {
          rawText = await response.text()
        } catch (error) {
          if (aborted(error)) throw timeoutError()
          rawText = ''
        }
        let payload = null
        if (rawText) {
          try {
            payload = JSON.parse(rawText)
          } catch (error) {
            payload = null
          }
        }
        const attachErrorInfo = (error) => {
          if (payload && typeof payload.code === 'string' && payload.code.length > 0) {
            error.code = payload.code
            error.params = payload.params && typeof payload.params === 'object' ? payload.params : {}
          }
          return error
        }
        if (!response.ok) {
          const detail =
            payload && typeof payload.error === 'string' && payload.error
              ? payload.error
              : 'HTTP ' + response.status
          throw attachErrorInfo(new Error(detail))
        }
        if (!payload || typeof payload !== 'object') {
          throw new Error('接口返回了无法解析的数据（' + route + '）')
        }
        if (payload.ok === false) {
          throw attachErrorInfo(
            new Error(
              typeof payload.error === 'string' && payload.error ? payload.error : '操作失败（' + route + '）',
            ),
          )
        }
        return payload
      } finally {
        if (timer !== null) clearTimeout(timer)
      }
    }

    function finiteNumber(value) {
      return typeof value === 'number' && Number.isFinite(value) ? value : null
    }

    function asString(value) {
      return typeof value === 'string' ? value : ''
    }

    function sameSet(a, b) {
      const left = Array.isArray(a) ? a : []
      const right = Array.isArray(b) ? b : []
      if (left.length !== right.length) return false
      const set = new Set(left)
      for (const item of right) if (!set.has(item)) return false
      return true
    }

    function formatContext(value) {
      const num = finiteNumber(value)
      if (num === null) return '未设上下文'
      if (num >= 1048576) return Math.round((num / 1048576) * 10) / 10 + 'M'
      if (num >= 1024) return Math.round(num / 1024) + 'K'
      return String(num)
    }

    function formatTokens(value) {
      return String(value).replace(/\B(?=(\d{3})+(?!\d))/g, ',')
    }

    /** 上下文长度归一到 4K–1M、256 步进；不强制吸附到档位，允许「自定义」值。 */
    function normalizeContextWindow(value) {
      const raw = String(value ?? '').trim()
      if (raw === '') return null
      const num = Number(raw)
      if (!Number.isFinite(num)) return null
      const clamped = Math.min(CONTEXT_MAX, Math.max(CONTEXT_MIN, num))
      return Math.round(clamped / CONTEXT_STEP) * CONTEXT_STEP
    }

    /** 规格步进曲线：≤32K 每 2K；32–64K 每 4K；64–128K 每 8K；128–256K 每 16K；>256K 每 64K/128K。 */
    function contextBaseSteps() {
      const steps = []
      for (let v = 4096; v <= 32768; v += 2048) steps.push(v)
      for (let v = 36864; v <= 65536; v += 4096) steps.push(v)
      for (let v = 73728; v <= 131072; v += 8192) steps.push(v)
      for (let v = 147456; v <= 262144; v += 16384) steps.push(v)
      for (let v = 327680; v <= 524288; v += 65536) steps.push(v)
      for (let v = 655360; v <= 1048576; v += 131072) steps.push(v)
      return steps
    }
    const CONTEXT_BASE_STEPS = contextBaseSteps()

    function nextContextStepAbove(value) {
      for (const step of CONTEXT_BASE_STEPS) if (step > value) return step
      return CONTEXT_MAX
    }

    /**
     * 动态生成档位：
     * - slider_max：fit_max 之上留两档超限展示；fit 充足时取 native_max 后一档展示扩展模式；
     * - 强制并入常用锚点、fit_max、native_max、slider_max 与当前档位，去重排序后限制在 18 档内。
     */
    function buildContextTiers(options) {
      const opts = options && typeof options === 'object' ? options : {}
      const nativeNum = opts.nativeMax === null || opts.nativeMax === undefined ? NaN : Number(opts.nativeMax)
      const nativeMax = Number.isFinite(nativeNum) && nativeNum > 0 ? Math.trunc(nativeNum) : null
      const fitNum = opts.fitMax === null || opts.fitMax === undefined ? NaN : Number(opts.fitMax)
      const fitRaw = Number.isFinite(fitNum) ? fitNum : null
      const fitAligned = fitRaw !== null && fitRaw >= CONTEXT_MIN ? Math.min(CONTEXT_MAX, Math.floor(fitRaw / 1024) * 1024) : null
      const nativeCap = nativeMax !== null ? nextContextStepAbove(nativeMax) : null
      let sliderMax
      if (fitRaw !== null && fitRaw < CONTEXT_MIN) {
        sliderMax = 8192
      } else if (fitAligned !== null) {
        const fitCap = nextContextStepAbove(nextContextStepAbove(fitAligned))
        if (nativeCap !== null && fitAligned >= nativeMax) sliderMax = nativeCap
        else if (nativeCap !== null && fitCap >= nativeCap) sliderMax = nativeCap
        else sliderMax = fitCap
      } else {
        sliderMax = nativeCap !== null ? nativeCap : CONTEXT_MAX
      }
      sliderMax = Math.min(CONTEXT_MAX, Math.max(CONTEXT_MIN, sliderMax))
      const forced = new Set([CONTEXT_MIN, sliderMax])
      for (const anchor of CONTEXT_ANCHORS) if (anchor <= sliderMax) forced.add(anchor)
      if (fitAligned !== null && fitAligned <= sliderMax) forced.add(fitAligned)
      if (nativeMax !== null && nativeMax >= CONTEXT_MIN && nativeMax <= sliderMax) forced.add(nativeMax)
      const currentNum = opts.current === null || opts.current === undefined ? NaN : Number(opts.current)
      if (Number.isFinite(currentNum)) {
        let nearestBase = CONTEXT_MIN
        let bestDist = Infinity
        for (const step of CONTEXT_BASE_STEPS) {
          if (step > sliderMax) break
          const dist = Math.abs(step - currentNum)
          if (dist < bestDist) {
            nearestBase = step
            bestDist = dist
          }
        }
        if (bestDist <= 2048) forced.add(nearestBase)
      }
      const merged = Array.from(new Set([...CONTEXT_BASE_STEPS.filter((v) => v <= sliderMax), ...forced]))
        .filter((v) => v >= CONTEXT_MIN && v <= sliderMax)
        .sort((a, b) => a - b)
      if (merged.length <= CONTEXT_TIER_LIMIT) return merged
      const mandatory = Array.from(forced).filter((v) => v >= CONTEXT_MIN && v <= sliderMax).sort((a, b) => a - b)
      const out = new Set(mandatory)
      const optional = merged.filter((v) => !out.has(v))
      const slots = Math.max(0, CONTEXT_TIER_LIMIT - out.size)
      if (optional.length <= slots) {
        for (const value of optional) out.add(value)
      } else if (slots > 0) {
        for (let i = 0; i < slots; i++) {
          const idx = Math.round(((i + 0.5) / slots) * (optional.length - 1))
          out.add(optional[Math.min(optional.length - 1, idx)])
        }
      }
      return Array.from(out).sort((a, b) => a - b)
    }

    /** 最近档位索引。 */
    function contextTierIndex(value, tiers) {
      const list = Array.isArray(tiers) && tiers.length > 0 ? tiers : [CONTEXT_DEFAULT]
      const num = Number(String(value ?? '').trim())
      if (!Number.isFinite(num)) return Math.max(0, list.indexOf(CONTEXT_DEFAULT))
      let best = 0
      let bestDist = Infinity
      for (let i = 0; i < list.length; i++) {
        const dist = Math.abs(list[i] - num)
        if (dist < bestDist) {
          best = i
          bestDist = dist
        }
      }
      return best
    }

    function nearestContextTier(value, tiers) {
      const list = Array.isArray(tiers) && tiers.length > 0 ? tiers : [CONTEXT_DEFAULT]
      return list[contextTierIndex(value, list)]
    }

    /** 滑块位置（档位索引）；自定义值按相邻档位在 token 空间线性插值，thumb 落点不跳档。 */
    function contextSliderPos(value, tiers) {
      const list = Array.isArray(tiers) && tiers.length > 0 ? tiers : [CONTEXT_DEFAULT]
      const num = Number(String(value ?? '').trim())
      if (!Number.isFinite(num)) return Math.max(0, list.indexOf(CONTEXT_DEFAULT))
      const exact = list.indexOf(num)
      if (exact >= 0) return exact
      for (let i = 1; i < list.length; i++) {
        if (num <= list[i]) {
          const lo = list[i - 1]
          const hi = list[i]
          const frac = Math.max(0, Math.min(1, (num - lo) / (hi - lo)))
          return Math.round((i - 1 + frac) * 1000) / 1000
        }
      }
      return list.length - 1
    }

    function formatClock(value) {
      const date = new Date(value)
      if (Number.isNaN(date.getTime())) return ''
      const pad = (num) => String(num).padStart(2, '0')
      return pad(date.getHours()) + ':' + pad(date.getMinutes())
    }

    function nowClock() {
      const date = new Date()
      const pad = (num) => String(num).padStart(2, '0')
      return pad(date.getHours()) + ':' + pad(date.getMinutes())
    }

    function formatBytes(value) {
      const n = Number(value)
      if (!Number.isFinite(n) || n <= 0) return '0 B'
      if (n >= 1024 * 1024 * 1024) return (n / 1024 / 1024 / 1024).toFixed(1).replace(/\.0$/, '') + ' GiB'
      if (n >= 1024 * 1024) return Math.round(n / 1024 / 1024) + ' MiB'
      if (n >= 1024) return Math.round(n / 1024) + ' KiB'
      return Math.round(n) + ' B'
    }

    function formatDateTime(iso) {
      if (typeof iso !== 'string' || iso.length === 0) return ''
      const date = new Date(iso)
      if (Number.isNaN(date.getTime())) return ''
      const pad = (num) => String(num).padStart(2, '0')
      return pad(date.getMonth() + 1) + '-' + pad(date.getDate()) + ' ' + pad(date.getHours()) + ':' + pad(date.getMinutes())
    }

    function normalizeJob(raw) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
      const state = asString(raw.state)
      if (!state) return null
      const error = raw.error && typeof raw.error === 'object'
        ? { code: asString(raw.error.code) || null, message: asString(raw.error.message) }
        : null
      return {
        id: finiteNumber(raw.id),
        state,
        version: asString(raw.version),
        backend: asString(raw.backend),
        label: asString(raw.label),
        asset: raw.asset === null || raw.asset === undefined ? '' : asString(raw.asset),
        received: finiteNumber(raw.received),
        total: finiteNumber(raw.total),
        completedBytes: finiteNumber(raw.completedBytes),
        totalBytes: finiteNumber(raw.totalBytes),
        percent: finiteNumber(raw.percent) === null ? 0 : Math.max(0, Math.min(100, finiteNumber(raw.percent))),
        resumed: raw.resumed === true,
        direct: raw.direct === true,
        via: asString(raw.via),
        dir: asString(raw.dir),
        exePath: asString(raw.exePath),
        enginePath: asString(raw.enginePath),
        alreadyValid: raw.alreadyValid === true,
        error,
        startedAt: asString(raw.startedAt),
        finishedAt: asString(raw.finishedAt),
      }
    }

    function makePresetId(prefix) {
      return prefix + '-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6)
    }

    function normalizeModel(raw, index) {
      if (!raw || typeof raw !== 'object') return null
      const source = Array.isArray(raw) ? {} : raw
      const runtimeRaw =
        source.runtime && typeof source.runtime === 'object' && !Array.isArray(source.runtime)
          ? source.runtime
          : {}
      const id = asString(source.id)
      const name = asString(source.name)
      return {
        raw: source,
        key: id !== '' ? id : '__model_' + index,
        id,
        name: name !== '' ? name : id !== '' ? id : '未命名模型',
        profileId: asString(source.profileId),
        gguf: asString(source.gguf),
        vision: source.vision === true,
        thinking: asString(source.thinking),
        contextWindow: finiteNumber(source.contextWindow),
        nativeContextLength: finiteNumber(source.nativeContextLength),
        maxTokens: finiteNumber(source.maxTokens),
        ngl: finiteNumber(source.ngl),
        fit: source.fit === true,
        flashAttention: asString(source.flashAttention),
        kvType: asString(source.kvType),
        parallel: finiteNumber(source.parallel),
        imageMinTokens: finiteNumber(source.imageMinTokens),
        imageMaxTokens: finiteNumber(source.imageMaxTokens),
        chatTemplateFile: asString(source.chatTemplateFile),
        chatTemplateFileExists: source.chatTemplateFileExists === undefined ? null : source.chatTemplateFileExists === true,
        nativeToolTemplate: source.nativeToolTemplate === undefined ? null : source.nativeToolTemplate === true,
        mmprojExists: source.mmprojExists === undefined ? null : source.mmprojExists === true,
        budget: source.budget && typeof source.budget === 'object' ? source.budget : null,
        runtime: {
          state: typeof runtimeRaw.state === 'string' && runtimeRaw.state ? runtimeRaw.state : 'stopped',
          pid: finiteNumber(runtimeRaw.pid),
          port: finiteNumber(runtimeRaw.port),
          contextWindow: finiteNumber(runtimeRaw.contextWindow),
          startedAt: runtimeRaw.startedAt === undefined || runtimeRaw.startedAt === null ? null : runtimeRaw.startedAt,
          lastError: typeof runtimeRaw.lastError === 'string' && runtimeRaw.lastError ? runtimeRaw.lastError : null,
        },
      }
    }

    function normalizeWhitelist(raw) {
      const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
      const models = Array.isArray(source.models)
        ? source.models.map((item) => {
            if (!item || typeof item !== 'object') return null
            const id = asString(item.id)
            if (!id) return null
            return {
              id,
              label: asString(item.label) || id,
              profileId: asString(item.profileId),
              defaultAllow: Array.isArray(item.defaultAllow) ? item.defaultAllow.map(String).filter(Boolean) : [],
              defaultKeepMeta: Array.isArray(item.defaultKeepMeta) ? item.defaultKeepMeta.map(String).filter(Boolean) : [],
            }
          }).filter(Boolean)
        : []
      const catRaw = source.catalog && typeof source.catalog === 'object' && !Array.isArray(source.catalog) ? source.catalog : {}
      const normalizeItems = (list, isTool) => {
        if (!Array.isArray(list)) return []
        return list.map((item) => {
          if (!item || typeof item !== 'object') return null
          const name = asString(item.name)
          if (!name) return null
          const base = {
            name,
            zh: asString(item.zh),
            sourceId: asString(item.sourceId) || '其他',
            sourceLabel: asString(item.sourceLabel) || '未归类',
            kind: asString(item.kind) === 'native' ? 'native' : 'plugin',
          }
          if (isTool) {
            return {
              ...base,
              installed: item.installed === true,
              visible: item.visible === true,
              locked: item.locked === true,
            }
          }
          return { ...base, chars: finiteNumber(item.chars) || 0, text: asString(item.text) }
        }).filter(Boolean)
      }
      const normalizePresets = (list, field) => {
        if (!Array.isArray(list)) return []
        return list.map((item) => {
          if (!item || typeof item !== 'object') return null
          const name = asString(item.name)
          if (!name || !Array.isArray(item[field])) return null
          return {
            id: asString(item.id),
            name,
            [field]: item[field].map(String).filter(Boolean),
          }
        }).filter(Boolean)
      }
      return {
        models,
        catalog: {
          updatedAt: asString(catRaw.updatedAt) || null,
          tools: normalizeItems(catRaw.tools, true),
          sections: normalizeItems(catRaw.sections, false),
        },
        toolPresets: normalizePresets(source.toolPresets, 'tools'),
        sectionPresets: normalizePresets(source.sectionPresets, 'sections'),
      }
    }

    const EMPTY_WHITELIST = {
      models: [],
      catalog: { updatedAt: null, tools: [], sections: [] },
      toolPresets: [],
      sectionPresets: [],
    }

    function normalizeState(raw) {
      const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
      const engineRaw =
        source.engine && typeof source.engine === 'object' && !Array.isArray(source.engine) ? source.engine : {}
      const models = []
      if (Array.isArray(source.models)) {
        for (let index = 0; index < source.models.length; index += 1) {
          const model = normalizeModel(source.models[index], index)
          if (model !== null) models.push(model)
        }
      }
      const managed = Array.isArray(engineRaw.managed)
        ? engineRaw.managed.filter((item) => item && typeof item === 'object' && !Array.isArray(item)).map((item) => ({
            version: asString(item.version),
            backend: asString(item.backend),
            label: asString(item.label),
            dirName: asString(item.dirName),
            dir: asString(item.dir),
            exePath: asString(item.exePath),
            valid: item.valid === true,
            installedAt: asString(item.installedAt),
          }))
        : []
      const backends = Array.isArray(engineRaw.backends)
        ? engineRaw.backends.filter((item) => item && typeof item === 'object' && !Array.isArray(item) && asString(item.id)).map((item) => ({
            id: asString(item.id),
            label: asString(item.label) || asString(item.id),
            dirName: asString(item.dirName),
            recommended: item.recommended === true,
            note: asString(item.note),
            downloadBytes: finiteNumber(item.downloadBytes),
            requiredFreeBytes: finiteNumber(item.requiredFreeBytes),
          }))
        : []
      return {
        engine: {
          path: asString(engineRaw.path),
          exists: engineRaw.exists === true,
          runningModelId: typeof engineRaw.runningModelId === 'string' && engineRaw.runningModelId ? engineRaw.runningModelId : null,
          runtimeRoot: asString(engineRaw.runtimeRoot),
          managed,
          job: normalizeJob(engineRaw.job),
          backends,
        },
        idleMinutes: finiteNumber(source.idleMinutes),
        autoStartOnRequest:
          typeof source.autoStartOnRequest === 'boolean' ? source.autoStartOnRequest : null,
        toolProfiles: source.toolProfiles && typeof source.toolProfiles === 'object' && !Array.isArray(source.toolProfiles)
          ? source.toolProfiles
          : {},
        whitelist: source.whitelist === undefined ? EMPTY_WHITELIST : normalizeWhitelist(source.whitelist),
        gpu: source.gpu && typeof source.gpu === 'object'
          ? {
              name: asString(source.gpu.name),
              totalMiB: finiteNumber(source.gpu.totalMiB),
              freeMiB: finiteNumber(source.gpu.freeMiB),
            }
          : null,
        preset: source.preset && typeof source.preset === 'object' && !Array.isArray(source.preset)
          ? {
              id: asString(source.preset.id) || 'local-models',
              name: asString(source.preset.name) || '本地模型',
              registered: source.preset.registered === true,
              error: asString(source.preset.error) || null,
            }
          : { id: 'local-models', name: '本地模型', registered: false, error: null },
        models,
      }
    }

    /** 保存模型时提交整张配置对象：复制原对象、去掉只读的 runtime、改 contextWindow。 */
    function modelForSave(raw, id, contextWindow) {
      const copy = {}
      if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
        for (const key of Object.keys(raw)) {
          if (key === 'runtime') continue
          copy[key] = raw[key]
        }
      }
      if (typeof copy.id !== 'string' || copy.id === '') copy.id = id
      copy.contextWindow = contextWindow
      return copy
    }

    /** 高级模型设置草稿的初始值（与保存 patch 字段一一对应）。 */
    function advancedFormFor(model) {
      const raw = model && model.raw ? model.raw : {}
      return {
        name: raw.name === undefined ? (model && model.name) || '' : String(raw.name),
        mmproj: raw.mmproj === undefined || raw.mmproj === null ? '' : String(raw.mmproj),
        maxTokens: raw.maxTokens === undefined || raw.maxTokens === null ? '' : String(raw.maxTokens),
        vision: raw.vision === true,
        thinking: raw.thinking || 'toggle',
        profileId: asString(raw.profileId) || (raw.vision === true ? 'vision-ocr' : 'text-code'),
        ngl: raw.ngl === undefined || raw.ngl === null ? '99' : String(raw.ngl),
        fit: raw.fit === true,
        flashAttention: raw.flashAttention || 'on',
        kvType: raw.kvType || 'q8_0',
        parallel: raw.parallel === undefined || raw.parallel === null ? '1' : String(raw.parallel),
        imageMinTokens: raw.imageMinTokens === undefined || raw.imageMinTokens === null ? '' : String(raw.imageMinTokens),
        imageMaxTokens: raw.imageMaxTokens === undefined || raw.imageMaxTokens === null ? '' : String(raw.imageMaxTokens),
        chatTemplateFile: asString(raw.chatTemplateFile),
        extraArgs: Array.isArray(raw.extraArgs) ? raw.extraArgs.join('\n') : '',
      }
    }

    /** 把高级设置草稿转成 save-model 需要的补丁（路径与未改字段由外层模型对象保留）。 */
    function advancedPatchFromForm(form) {
      return {
        name: form.name,
        mmproj: String(form.mmproj || '').trim().length > 0 ? form.mmproj.trim() : null,
        maxTokens: Number(form.maxTokens),
        vision: form.vision,
        thinking: form.thinking,
        profileId: form.profileId,
        ngl: Number(form.ngl),
        fit: form.fit,
        flashAttention: form.flashAttention,
        kvType: form.kvType,
        parallel: Number(form.parallel),
        imageMinTokens: form.imageMinTokens === '' ? null : Number(form.imageMinTokens),
        imageMaxTokens: form.imageMaxTokens === '' ? null : Number(form.imageMaxTokens),
        chatTemplateFile: String(form.chatTemplateFile || '').trim() || null,
        extraArgs: String(form.extraArgs || '').split(/\r?\n/).map((line) => line.trim()).filter((line) => line.length > 0),
      }
    }

    function advancedFormDirty(model, form) {
      return JSON.stringify(form) !== JSON.stringify(advancedFormFor(model))
    }

    /** 仅当模型启用视觉时，已绑定但文件丢失的 mmproj 才强拦截；纯文本模型允许忽略旧绑定。 */
    function assertMmprojValid(model, patch) {
      const current = String((model.raw && model.raw.mmproj) || '')
      const next = patch && patch.mmproj !== undefined ? String(patch.mmproj || '') : current
      const vision = patch && patch.vision !== undefined ? patch.vision === true : model.vision === true
      if (vision && model.mmprojExists === false && next === current && next.length > 0) {
        throw new Error(mmprojMissingMessage())
      }
    }

    /** Electron 文件对象的本地路径（兼容旧 File.path 与 webUtils.getPathForFile）。 */
    function filePathOf(file) {
      if (!file) return ''
      if (typeof file.path === 'string' && file.path.length > 0) return file.path
      try {
        const w = typeof window !== 'undefined' ? window : null
        const utils = w && (w.webUtils || w.__webUtils || (w.electron && w.electron.webUtils))
        if (utils && typeof utils.getPathForFile === 'function') {
          const value = utils.getPathForFile(file)
          if (typeof value === 'string' && value.length > 0) return value
        }
      } catch { /* ignore */ }
      return ''
    }

    /** 与后端 start() 共用 lib/error-codes.js 的错误码与文案模板（由 /state 下发）。 */
    function overBudgetMessage(estimatedMiB, freeMiB) {
      return serverErrorText(ERROR_CODES.VRAM_INSUFFICIENT, { estimatedMiB, freeMiB }) ||
        '显存不足，无法启动（预计 ' + estimatedMiB + ' MiB，当前空闲 ' + freeMiB + ' MiB）'
    }
    function mmprojMissingMessage() {
      return serverErrorText(ERROR_CODES.MMPROJ_MISSING) || '已绑定的 mmproj 文件不存在，请更换或解除绑定'
    }

    /** 拖拽文件分流：非 .gguf 忽略，mmproj 单独取，分片只取第一片。 */
    function parseDroppedModelPaths(paths, current = {}) {
      const accepted = []
      const ignored = []
      for (const raw of Array.from(paths || [])) {
        const p = filePathOf(raw)
        if (!p) {
          ignored.push('(无本地路径)')
          continue
        }
        const base = String(p).split(/[\\/]/).pop() || ''
        if (!/\.gguf$/i.test(base)) {
          ignored.push(base)
          continue
        }
        accepted.push({ path: p, base })
      }
      if (accepted.length === 0) {
        return { error: '仅支持 .gguf 文件（mmproj 也需为 .gguf）' + (ignored.length > 0 ? '；已忽略：' + ignored.join('、') : '') }
      }
      const mmproj = accepted.find((item) => /mmproj/i.test(item.base))
      const mains = accepted.filter((item) => item !== mmproj)
      const shardRe = /-(\d+)-of-(\d+)\.gguf$/i
      const shards = mains.filter((item) => shardRe.test(item.base))
      let chosen = null
      let shardNote = ''
      if (shards.length > 0) {
        shards.sort((a, b) => Number(a.base.match(shardRe)[1]) - Number(b.base.match(shardRe)[1]))
        const first = shards[0]
        const firstIndex = Number(first.base.match(shardRe)[1])
        const total = Number(first.base.match(shardRe)[2])
        const firstBase = first.base.replace(shardRe, (_, __, t) => '-00001-of-' + t + '.gguf')
        const dirPart = first.path.slice(0, first.path.length - first.base.length)
        chosen = { path: dirPart + firstBase, base: firstBase }
        shardNote = firstIndex > 1
          ? '拖入的是第 ' + firstIndex + ' 片，已定位同组第一片 ' + firstBase + '（共 ' + total + ' 片；检查时会核对全部分片是否完整）'
          : '分片模型已选第一片 ' + firstBase + '（共 ' + total + ' 片，检查时会核对全部分片是否完整）'
      } else if (mains.length > 0) {
        chosen = mains[0]
        if (mains.length > 1) shardNote = '已选 ' + chosen.base + '，忽略其余 ' + (mains.length - 1) + ' 个 GGUF 文件'
      }
      const ggufPath = chosen ? chosen.path : (current.ggufPath || '')
      const mmprojPath = mmproj ? mmproj.path : (current.mmprojPath || '')
      if (!ggufPath) return { error: '拖入的文件只有 mmproj，缺少主 GGUF 模型文件' }
      const notes = []
      if (ignored.length > 0) notes.push('已忽略非 .gguf 文件：' + ignored.join('、'))
      if (shardNote) notes.push(shardNote)
      return { ggufPath, mmprojPath, note: notes.join('；') }
    }

    function groupItems(items) {
      const groups = []
      const byKey = new Map()
      for (const item of items) {
        const key = item.sourceId + '\u0000' + item.sourceLabel + '\u0000' + item.kind
        let group = byKey.get(key)
        if (!group) {
          group = { sourceId: item.sourceId, sourceLabel: item.sourceLabel, kind: item.kind, items: [] }
          byKey.set(key, group)
          groups.push(group)
        }
        group.items.push(item)
      }
      return groups
    }

    function pill(text, tone, title) {
      return h('span', {
        className: 'dsh-lm-pill' + (tone && tone !== 'neutral' ? ' ' + tone : ''),
        ...(title ? { title } : {}),
      }, text)
    }

    function lockIcon() {
      return h(
        'svg',
        { width: 9, height: 9, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 2.6, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true' },
        h('rect', { x: 4, y: 11, width: 16, height: 10, rx: 2.5 }),
        h('path', { d: 'M8 11V7a4 4 0 0 1 8 0v4' }),
      )
    }

    function uiButton(label, onClick, options) {
      const opts = options || {}
      const classes = ['dsh-lm-btn']
      if (opts.variant === 'primary') classes.push('primary')
      if (opts.variant === 'danger') classes.push('danger')
      if (opts.small) classes.push('sm')
      if (opts.active) classes.push('is-on')
      if (opts.disabled) classes.push('is-disabled')
      const props = {
        type: 'button',
        className: classes.join(' '),
        onClick,
        disabled: !!opts.disabled,
      }
      if (typeof opts.title === 'string' && opts.title) props.title = opts.title
      if (typeof opts.label === 'string' && opts.label) props['aria-label'] = opts.label
      return h('button', props, label)
    }

    function stopMenuClick(event) {
      if (event && typeof event.stopPropagation === 'function') event.stopPropagation()
    }

    /** 自定义下拉：菜单是宿主 DOM，颜色走 --dsw-alias-*，不用原生 <select> 弹层。 */
    function dropDown({ id, value, options, disabled, openId, setOpenId, onChange }) {
      const open = openId === id
      const current = options.find(([item]) => String(item) === String(value))
      const stopBubble = (event) => {
        if (event && typeof event.stopPropagation === 'function') event.stopPropagation()
      }
      return h(
        'div',
        { className: 'dsh-lm-drop-wrap', onClick: stopBubble },
        h(
          'button',
          {
            id,
            type: 'button',
            disabled: !!disabled,
            'aria-haspopup': 'listbox',
            'aria-expanded': open,
            className: 'dsh-lm-input dsh-lm-drop-trigger' + (disabled ? ' is-disabled' : ''),
            onClick: () => setOpenId(open ? null : id),
          },
          h('span', null, current ? current[1] : ''),
          h('span', { className: 'dsh-lm-drop-chevron' }, open ? '▴' : '▾'),
        ),
        open
          ? h(
              'div',
              { role: 'listbox', className: 'dsh-lm-drop-menu' },
              options.map(([item, text]) => {
                const selected = String(item) === String(value)
                return h(
                  'div',
                  {
                    key: String(item),
                    role: 'option',
                    'aria-selected': selected,
                    className: 'dsh-lm-drop-option' + (selected ? ' is-selected' : ''),
                    onClick: () => {
                      setOpenId(null)
                      onChange(String(item))
                    },
                  },
                  h('span', null, text),
                  selected ? h('span', { className: 'dsh-lm-drop-chevron' }, '✓') : null,
                )
              }),
            )
          : null,
      )
    }

    function useDropOutsideClick(openId, setOpenId) {
      React.useEffect(() => {
        if (openId === null || openId === undefined) return undefined
        const doc = typeof document !== 'undefined' ? document : null
        if (!doc || typeof doc.addEventListener !== 'function') return undefined
        const close = (event) => {
          const target = event && event.target
          if (target && typeof target.closest === 'function') {
            if (target.closest('.dsh-lm-menu-wrap') || target.closest('.dsh-lm-drop-wrap')) return
          }
          setOpenId(null)
        }
        const onKey = (event) => { if (event && event.key === 'Escape') setOpenId(null) }
        doc.addEventListener('click', close)
        doc.addEventListener('keydown', onKey)
        return () => {
          doc.removeEventListener('click', close)
          doc.removeEventListener('keydown', onKey)
        }
      }, [openId])
    }

    /** 显存预算块（纯渲染函数，直接调用而非组件）。四段：权重 / KV / 计算与运行 / 安全余量。 */
    function renderBudget(budget, contextWindow, onApplySuggestion) {
      if (budget && budget.running === true) {
        const measured = finiteNumber(budget.measuredTotalMiB)
        return h(
          'div',
          { className: 'dsh-lm-budget', 'data-role': 'budget-running' },
          h(
            'div',
            { className: 'dsh-lm-row' },
            h('span', { className: 'dsh-lm-label' }, '显存预算'),
            pill(measured !== null ? '运行中 · 实测占用 ' + measured + ' MiB' : '运行中 · 不做预计', measured !== null ? 'info' : 'neutral'),
          ),
          h(
            'div',
            { className: 'dsh-lm-muted' },
            measured !== null
              ? '按 llama-server 进程实测显存（含部分层 offload 到 CPU 的实际结果）；停止后再按实时空闲估算启动预算。'
              : (budget.note || '模型已在运行，显存由 llama-server 实际占用；停止后再估算启动预算。'),
          ),
        )
      }
      if (!budget || budget.estimatedMiB === null || budget.estimatedMiB === undefined) {
        return h('div', { className: 'dsh-lm-budget' },
          h('div', { className: 'dsh-lm-muted' }, '显存预算：' + ((budget && budget.note) || '暂时无法估算')))
      }
      const free = finiteNumber(budget.freeMiB)
      const total = finiteNumber(budget.totalMiB)
      const tone = budget.fits === false ? 'danger' : (budget.fits === true && budget.strictFits === false) ? 'warning' : budget.fits === true ? 'info' : 'neutral'
      const statusLabel = budget.fits === false
        ? '超出空闲显存'
        : (budget.fits === true && budget.strictFits === false)
          ? '接近上限（未校准）'
          : budget.fits === true ? '可容纳' : '未探测到 GPU'
      const weights = finiteNumber(budget.weightsMiB) ?? 0
      const kv = finiteNumber(budget.kvMiB) ?? 0
      const runtime = finiteNumber(budget.runtimeMiB) ?? 0
      const safety = finiteNumber(budget.safetyMiB) ?? 0
      const sum = weights + kv + runtime + safety
      const scale = free !== null && free > 0 ? Math.max(free, sum) : (sum > 0 ? sum : 1)
      const segPct = (part) => Math.min(100, Math.max(0, (part / scale) * 100))
      const canSuggest = budget.fits === false && budget.suggestedContextWindow &&
        budget.suggestedContextWindow !== contextWindow
      const runtimeParts = []
      const driver = finiteNumber(budget.driverMiB)
      const compute = finiteNumber(budget.computeMiB)
      const vision = finiteNumber(budget.visionMiB)
      if (driver !== null) runtimeParts.push('驱动 ' + driver)
      if (compute !== null) runtimeParts.push('计算 ' + compute)
      if (vision !== null && vision > 0) runtimeParts.push('视觉 ' + vision)
      const runtimeDetail = runtimeParts.length > 0 ? '（' + runtimeParts.join(' + ') + '）' : ''
      return h(
        'div',
        { className: 'dsh-lm-budget' },
        h(
          'div',
          { className: 'dsh-lm-row' },
          h('span', { className: 'dsh-lm-label' }, '显存预算'),
          h('button', {
            type: 'button',
            className: 'dsh-lm-hint',
            title: '按当前实时空闲显存估算：权重 + KV + 计算与运行开销（驱动 / 计算缓冲 / 视觉）+ 安全余量（WDDM 约 8%）。运行中 llama-server 的占用已从实时空闲扣除，不再加回；切换模型时会先停旧模型，再重新探测实时空闲并校验。未实测校准时启动判定含约 2.5% 显存容差，首次启动后按 llama-server 日志实测校准。',
            'aria-label': '显存预算按空闲显存基线估算',
          }, 'i'),
          pill(statusLabel, tone),
          budget.calibrated === true
            ? pill('实测校准', 'info', budget.calibrationSource === 'gpu-process'
                ? '已按运行中 llama-server 进程实测显存校准'
                : '已按 llama-server 启动日志实测 buffer 校准')
            : null,
          h(
            'span',
            { className: 'dsh-lm-muted' },
            '预计 ' + budget.estimatedMiB + ' MiB' +
              (free !== null ? ' / 空闲 ' + free + ' MiB' : '') +
              (total !== null ? ' / 总计 ' + total + ' MiB' : ''),
          ),
        ),
        h(
          'div',
          { className: 'dsh-lm-track' + (budget.fits === false ? ' is-over' : ''), role: 'img', 'aria-label': '显存构成：权重 / KV / 计算与运行 / 安全余量' },
          h('div', { className: 'dsh-lm-seg weights', title: '权重 ' + weights + ' MiB', style: { width: Math.round(segPct(weights)) + '%' } }),
          h('div', { className: 'dsh-lm-seg kv', title: 'KV 缓存 ' + kv + ' MiB', style: { width: Math.round(segPct(kv)) + '%' } }),
          h('div', { className: 'dsh-lm-seg runtime', title: '计算与运行 ' + runtime + ' MiB' + runtimeDetail, style: { width: Math.round(segPct(runtime)) + '%' } }),
          h('div', { className: 'dsh-lm-seg safety', title: '安全余量 ' + safety + ' MiB', style: { width: Math.round(segPct(safety)) + '%' } }),
        ),
        h(
          'div',
          { className: 'dsh-lm-muted' },
          '权重 ' + (budget.weightsMiB ?? '?') + ' MiB · KV ' + (budget.kvMiB ?? '?') +
            ' MiB · 计算与运行 ' + (budget.runtimeMiB ?? '?') + ' MiB' + runtimeDetail +
            ' · 安全余量 ' + (budget.safetyMiB ?? '?') + ' MiB' +
            (budget.architectureNote ? ' · ' + budget.architectureNote : ''),
        ),
        // 固定高度槽位：超限提示与「应用建议上下文」按钮出现/消失时不改变预算块高度，避免挤动下方滑轨。
        h(
          'div',
          { className: 'dsh-lm-budget-slot' },
          budget.note
            ? h('div', { className: budget.fits === false ? 'dsh-lm-error-text' : 'dsh-lm-warn-text' }, budget.note)
            : null,
          canSuggest
            ? uiButton('应用建议上下文 ' + budget.suggestedContextWindow, onApplySuggestion, {
                title: '把建议值填入上面的上下文输入框，再点保存',
              })
            : null,
        ),
      )
    }

    function ModelAdvancedEditor({ model, form, busyAny, onChange, onSave }) {
      const [openDrop, setOpenDrop] = React.useState(null)
      const [confirmStop, setConfirmStop] = React.useState(false)
      const [fileNote, setFileNote] = React.useState('')
      useDropOutsideClick(openDrop, setOpenDrop)
      const update = (key, value) => {
        setConfirmStop(false)
        setFileNote('')
        onChange({ ...form, [key]: value })
      }
      const prefix = 'local-models-adv-' + model.key + '-'
      // 标签保持单行省略，范围/步进等补充说明放 title 悬浮提示，避免同排输入框因标签换行而下沉。
      const field = (label, id, control, hint) =>
        h('label', { key: id, className: 'dsh-lm-field', title: hint || label }, h('span', { className: 'dsh-lm-muted' }, label), control)
      const fieldSelect = (label, id, control, hint) =>
        h('div', { key: id, className: 'dsh-lm-field', title: hint || label }, h('span', { className: 'dsh-lm-muted' }, label), control)
      const disabled = (extra) => busyAny || extra === true
      const numberInput = (key, min, max, step, extraDisabled, title, placeholder) =>
        h('input', {
          id: prefix + key,
          type: 'number',
          min,
          max,
          step: step === undefined ? 1 : step,
          value: form[key],
          placeholder,
          title,
          disabled: disabled(extraDisabled),
          className: 'dsh-lm-input' + (disabled(extraDisabled) ? ' is-disabled' : ''),
          onChange: (event) => update(key, event && event.target ? event.target.value : ''),
        })
      const textInput = (key, extraDisabled) =>
        h('input', {
          id: prefix + key,
          type: 'text',
          value: form[key],
          disabled: disabled(extraDisabled),
          className: 'dsh-lm-input' + (disabled(extraDisabled) ? ' is-disabled' : ''),
          onChange: (event) => update(key, event && event.target ? event.target.value : ''),
        })
      const selectInput = (key, options, extraDisabled) =>
        dropDown({
          id: prefix + key,
          value: form[key],
          options,
          disabled: disabled(extraDisabled),
          openId: openDrop,
          setOpenId: setOpenDrop,
          onChange: (value) => update(key, value),
        })
      const checkbox = (key, label, extraDisabled) =>
        h(
          'label',
          { className: 'dsh-lm-check' },
          h('input', {
            id: prefix + key,
            type: 'checkbox',
            checked: form[key] === true,
            disabled: disabled(extraDisabled),
            onChange: (event) => update(key, !!(event && event.target && event.target.checked)),
          }),
          h('span', null, label),
        )

      const submit = () => {
        setConfirmStop(false)
        onSave(advancedPatchFromForm(form))
      }
      const running = !!(model.runtime && model.runtime.state === 'running')
      const mmprojPath = String(form.mmproj || '').trim()
      const mmprojInvalid = mmprojPath.length > 0 && model.mmprojExists === false
      const visionActiveInvalid = mmprojInvalid && form.vision === true
      const onUnbindMmproj = () => {
        setConfirmStop(false)
        setFileNote('')
        onChange({ ...form, mmproj: '', vision: false })
      }
      const onPickMmproj = (event) => {
        const file = event && event.target && event.target.files ? event.target.files[0] : null
        const picked = filePathOf(file)
        if (!picked) {
          setFileNote('无法读取所选文件的完整路径；请重新选择，或确认文件选择器可用。')
          return
        }
        update('mmproj', picked)
      }
      const saveLabel = busyAny
        ? '保存中…'
        : running
          ? (confirmStop ? '确认保存并停止模型' : '保存并停止模型')
          : '保存高级设置'

      return h(
        'details',
        { className: 'dsh-lm-details' },
        h('summary', null, '高级模型设置'),
        h(
          'div',
          { className: 'dsh-lm-adv-grid' },
          field('显示名', prefix + 'name', textInput('name'), '模型显示名称'),
          field('最大输出 tokens', prefix + 'maxTokens', numberInput('maxTokens', 256, 32768, 256, false, '范围 256–32768，步进 256，默认 4096'), '范围 256–32768，步进 256，默认 4096'),
          field(form.fit ? 'GPU 层数 -ngl（已由 --fit 接管）' : 'GPU 层数 -ngl', prefix + 'ngl', numberInput('ngl', 0, 99, 1, form.fit, form.fit ? '已开启自动显存适配 --fit，此项已禁用' : '范围 0–99，99=全部，默认 99'), form.fit ? '已开启自动显存适配 --fit，此项已禁用' : '范围 0–99，99=全部，默认 99'),
          field('并行槽数 -np', prefix + 'parallel', numberInput('parallel', 1, 16, 1, false, '范围 1–16，默认 1'), '范围 1–16，默认 1'),
          fieldSelect('思考模式', prefix + 'thinking', selectInput('thinking', THINKING_OPTIONS), '可切换 / 始终思考 / 不思考'),
          fieldSelect('Flash Attention', prefix + 'flashAttention', selectInput('flashAttention', [['on', '开启'], ['off', '关闭'], ['auto', '自动']]), '开启 / 关闭 / 自动，默认开启'),
          fieldSelect('KV 类型', prefix + 'kvType', selectInput('kvType', [['q8_0', 'q8_0（省显存）'], ['f16', 'f16（更高质量）']]), 'q8_0 省显存 / f16 更高质量'),
          h('div', { key: prefix + 'fit', className: 'dsh-lm-field' },
            h('span', { className: 'dsh-lm-muted' }, '显存适配'),
            checkbox('fit', '自动显存适配 --fit'),
          ),
          h(
            'div',
            { className: 'dsh-lm-adv-block' },
            h(
              'div',
              { className: 'dsh-lm-adv-block-head' },
              checkbox('vision', '视觉模型（需要 mmproj）', !form.vision && (mmprojPath.length === 0 || mmprojInvalid)),
              h('span', { className: 'dsh-lm-muted dsh-lm-grow dsh-lm-path', title: mmprojPath || '未绑定' }, mmprojPath ? (mmprojInvalid ? '绑定已失效：' + mmprojPath : '已绑定：' + mmprojPath) : '未绑定：先选择 mmproj 才能勾选视觉模型'),
              h(
                'label',
                { className: 'dsh-lm-btn sm dsh-lm-file-btn' + (busyAny ? ' is-disabled' : '') },
                mmprojPath ? '更换…' : '选择…',
                h('input', {
                  type: 'file',
                  accept: '.gguf',
                  className: 'dsh-lm-file-input',
                  disabled: busyAny,
                  onChange: onPickMmproj,
                }),
              ),
              mmprojInvalid
                ? uiButton('解除绑定', onUnbindMmproj, { small: true, disabled: busyAny, title: '解除失效的 mmproj 绑定并关闭视觉模型，按纯文本使用' })
                : null,
            ),
            form.vision
              ? h(
                  'div',
                  { className: 'dsh-lm-adv-tokens' },
                  field('图片最小 tokens（0–8192，步进 256，默认 0）', prefix + 'imageMinTokens', numberInput('imageMinTokens', 0, 8192, 256, false, '范围 0–8192，步进 256，默认 0（不限制）', '0')),
                  field('图片最大 tokens（0–8192，步进 256，默认 0）', prefix + 'imageMaxTokens', numberInput('imageMaxTokens', 0, 8192, 256, false, '范围 0–8192，步进 256，默认 0（不限制）', '0')),
                )
              : null,
            fileNote ? h('div', { className: 'dsh-lm-error-text' }, fileNote) : null,
            visionActiveInvalid
              ? h('div', { className: 'dsh-lm-error-text', 'data-role': 'mmproj-invalid' }, mmprojMissingMessage())
              : null,
            mmprojInvalid && !form.vision
              ? h('div', { className: 'dsh-lm-warn-text', 'data-role': 'mmproj-invalid-legacy' }, '历史绑定的 mmproj 文件已失效；当前未启用视觉，不影响纯文本使用，可点「解除绑定」清理。')
              : null,
            form.vision && !mmprojPath ? h('div', { className: 'dsh-lm-warn-text' }, '视觉模型缺少 mmproj：请先选择文件，或取消勾选视觉模型。') : null,
          ),
          h(
            'div',
            { key: prefix + 'chatTemplateFile', className: 'dsh-lm-field wide' },
            h('span', { className: 'dsh-lm-muted' }, '聊天模板覆盖（opt-in，默认关闭；留空用 GGUF 内嵌模板）'),
            h('input', {
              id: prefix + 'chatTemplateFile',
              type: 'text',
              placeholder: 'builtin:r1-tool-calls 或 .jinja 模板文件完整路径',
              value: form.chatTemplateFile,
              disabled: busyAny,
              className: 'dsh-lm-input' + (busyAny ? ' is-disabled' : ''),
              onChange: (event) => update('chatTemplateFile', event && event.target ? event.target.value : ''),
            }),
            model.nativeToolTemplate === false
              ? h(
                  'div',
                  { className: 'dsh-lm-row', 'data-role': 'native-tool-template-warning' },
                  h('span', { className: 'dsh-lm-warn-text' }, '内嵌模板未声明 tools：模型可能无法发起真实工具调用（只在正文模拟）。启用内置补丁仅追加启动参数 --chat-template-file，不修改 GGUF。'),
                  form.chatTemplateFile !== 'builtin:r1-tool-calls'
                    ? uiButton('填入 R1 工具模板补丁', () => update('chatTemplateFile', 'builtin:r1-tool-calls'), { small: true, disabled: busyAny })
                    : null,
                )
              : null,
            String(form.chatTemplateFile || '').trim().length > 0 && model.chatTemplateFileExists === false
              ? h('div', { className: 'dsh-lm-error-text', 'data-role': 'chat-template-missing' }, '所选聊天模板文件不存在；启动前需修正路径。')
              : null,
          ),
          h(
            'label',
            { key: prefix + 'extraArgs', className: 'dsh-lm-field wide' },
            h('span', { className: 'dsh-lm-muted' }, '额外 llama-server 参数（每行一个，须以 -- 开头）'),
            h('textarea', {
              id: prefix + 'extraArgs',
              placeholder: '例如：\n--cache-type-k q8_0\n--no-mmap',
              value: form.extraArgs,
              disabled: busyAny,
              className: 'dsh-lm-input dsh-lm-textarea' + (busyAny ? ' is-disabled' : ''),
              onChange: (event) => update('extraArgs', event && event.target ? event.target.value : ''),
            }),
          ),
        ),
        h(
          'div',
          { className: 'dsh-lm-row' },
          uiButton(saveLabel, () => {
            if (running && !confirmStop) {
              setConfirmStop(true)
              return
            }
            submit()
          }, {
            variant: running && confirmStop ? 'danger' : 'primary',
            disabled: busyAny || visionActiveInvalid,
            title: visionActiveInvalid ? mmprojMissingMessage() : (running ? '保存会先停止正在运行的模型' : undefined),
          }),
          confirmStop
            ? uiButton('取消', () => setConfirmStop(false), { disabled: busyAny })
            : null,
          running
            ? h('span', { className: 'dsh-lm-warn-text' }, confirmStop ? '再点一次确认：保存会先停止运行中的模型。' : '模型正在运行：保存会先停止它，下次启动按新参数生效。')
            : h('span', { className: 'dsh-lm-muted' }, '保存后下次启动按新参数生效。'),
        ),
      )
    }

    function LocalModelsTab() {
      const [data, setData] = React.useState(null)
      const [loading, setLoading] = React.useState(true)
      const [message, setMessage] = React.useState(null)
      const [busy, setBusy] = React.useState(null)
      const [offline, setOffline] = React.useState(false)
      const [drafts, setDrafts] = React.useState({})
      const [idleDraft, setIdleDraft] = React.useState('')
      const [selectedModelId, setSelectedModelId] = React.useState(null)
      const [wlDrafts, setWlDrafts] = React.useState({})
      const [savedAt, setSavedAt] = React.useState({})
      const [toolQuery, setToolQuery] = React.useState('')
      const [sectionQuery, setSectionQuery] = React.useState('')
      const [onlyChecked, setOnlyChecked] = React.useState(false)
      const [collapsed, setCollapsed] = React.useState({})
      const [presetEditor, setPresetEditor] = React.useState(null)
      const [previewSection, setPreviewSection] = React.useState(null)
      const [engineDraft, setEngineDraft] = React.useState('')
      const [autoStartDraft, setAutoStartDraft] = React.useState(true)
      const [engineSettingsOpen, setEngineSettingsOpen] = React.useState(true)
      const [openMenu, setOpenMenu] = React.useState(null)
      const [downloadOpen, setDownloadOpen] = React.useState(false)
      const [downloadBackend, setDownloadBackend] = React.useState('')
      const [jobSpeed, setJobSpeed] = React.useState(null)
      const [importOpen, setImportOpen] = React.useState(false)
      const [wizard, setWizard] = React.useState(null)
      const [deleteTarget, setDeleteTarget] = React.useState(null)
      const [ctxConfirmKey, setCtxConfirmKey] = React.useState(null)
      const [ctxHotKey, setCtxHotKey] = React.useState(null)
      const [deleteFiles, setDeleteFiles] = React.useState(false)
      const [advForms, setAdvForms] = React.useState({})
      const [unsavedPrompt, setUnsavedPrompt] = React.useState(null)
      const pendingActionRef = React.useRef(null)

      const busyRef = React.useRef(null)
      const seqRef = React.useRef(0)
      const mountedRef = React.useRef(false)
      const idleDirtyRef = React.useRef(false)
      const engineDirtyRef = React.useRef(false)
      const autoStartDirtyRef = React.useRef(false)
      const speedRef = React.useRef(null)
      const lastForceAtRef = React.useRef(0)
      useDropOutsideClick(openMenu, setOpenMenu)

      const loadState = React.useCallback(async (options) => {
        const opts = options || {}
        const silent = opts.silent === true
        const manual = opts.manual === true
        let forceGpu = opts.force === true || manual
        if (forceGpu) {
          const now = Date.now()
          if (now - lastForceAtRef.current < FORCE_PROBE_MIN_MS) forceGpu = false
          else lastForceAtRef.current = now
        }
        if (manual) {
          if (busyRef.current !== null) return
          busyRef.current = 'reload'
          setBusy('reload')
        }
        const seq = ++seqRef.current
        try {
          const payload = await call('state', forceGpu ? { force: true } : {})
          if (!mountedRef.current) return
          if (!payload.state || typeof payload.state !== 'object') {
            throw new Error('接口返回缺少 state 字段')
          }
          if (seq !== seqRef.current) return
          errorTemplates = payload.state.errorTemplates && typeof payload.state.errorTemplates === 'object'
            ? payload.state.errorTemplates
            : {}
          setData(normalizeState(payload.state))
          setOffline(false)
          if (manual && !forceGpu) {
            setMessage({ tone: 'success', text: '已刷新状态（显存探测处于节流窗口内，沿用最近一次实时结果）' })
          }
        } catch (error) {
          if (!mountedRef.current) return
          if (silent) {
            setOffline(true)
          } else {
            setMessage({ tone: 'error', text: '读取状态失败：' + describeError(error) })
            setOffline(true)
          }
        } finally {
          if (mountedRef.current) {
            if (manual && busyRef.current === 'reload') {
              busyRef.current = null
              setBusy(null)
            }
            if (!silent) setLoading(false)
          }
        }
      }, [])

      React.useEffect(() => {
        mountedRef.current = true
        loadState({})
        const timer = setInterval(() => {
          if (typeof document !== 'undefined' && document.hidden) return
          loadState({ silent: true })
        }, POLL_MS)
        const win = typeof window !== 'undefined' ? window : null
        const refreshOnFocus = () => {
          if (mountedRef.current && !(typeof document !== 'undefined' && document.hidden)) {
            loadState({ silent: true, force: true })
          }
        }
        const doc = typeof document !== 'undefined' ? document : null
        const onVisibility = () => {
          if (doc && !doc.hidden) refreshOnFocus()
        }
        if (win && typeof win.addEventListener === 'function') win.addEventListener('focus', refreshOnFocus)
        if (doc && typeof doc.addEventListener === 'function') doc.addEventListener('visibilitychange', onVisibility)
        return () => {
          mountedRef.current = false
          clearInterval(timer)
          if (win && typeof win.removeEventListener === 'function') win.removeEventListener('focus', refreshOnFocus)
          if (doc && typeof doc.removeEventListener === 'function') doc.removeEventListener('visibilitychange', onVisibility)
        }
      }, [loadState])

      // 模型列表变化时，为还没有草稿的模型初始化上下文输入框；不覆盖正在编辑的值。
      React.useEffect(() => {
        if (data === null) return
        setDrafts((prev) => {
          const previous = prev || {}
          const next = {}
          let changed = false
          const seen = {}
          for (const model of data.models) {
            seen[model.key] = true
            if (Object.prototype.hasOwnProperty.call(previous, model.key)) {
              next[model.key] = previous[model.key]
            } else {
              next[model.key] = model.contextWindow === null ? '' : String(model.contextWindow)
              changed = true
            }
          }
          for (const key of Object.keys(previous)) {
            if (!seen[key]) changed = true
          }
          return changed ? next : prev
        })
      }, [data])

      React.useEffect(() => {
        if (data === null) return
        if (idleDirtyRef.current) return
        const next = data.idleMinutes === null ? '' : String(data.idleMinutes)
        setIdleDraft((prev) => (prev === next ? prev : next))
      }, [data])

      React.useEffect(() => {
        if (data === null) return
        if (!engineDirtyRef.current) {
          const next = data.engine ? data.engine.path : ''
          setEngineDraft((prev) => (prev === next ? prev : next))
        }
        if (!autoStartDirtyRef.current) {
          const next = data.autoStartOnRequest !== false
          setAutoStartDraft((prev) => (prev === next ? prev : next))
        }
      }, [data])

      React.useEffect(() => {
        const job = data !== null && data.engine ? data.engine.job : null
        if (!job || job.state !== 'downloading' || job.completedBytes === null || job.id === null) {
          speedRef.current = null
          setJobSpeed((prev) => (prev === null ? prev : null))
          return
        }
        const now = Date.now()
        const prev = speedRef.current
        if (prev && prev.id === job.id && now > prev.at && job.completedBytes >= prev.bytes) {
          const bytesPerSec = ((job.completedBytes - prev.bytes) * 1000) / (now - prev.at)
          if (bytesPerSec > 0) setJobSpeed(formatBytes(bytesPerSec) + '/s')
        }
        speedRef.current = { id: job.id, bytes: job.completedBytes, at: now }
      }, [data])

      const models = data === null ? [] : data.models
      const engine = data === null ? null : data.engine
      const engineJob = engine ? engine.job : null
      const engineJobActive = !!(engineJob && ACTIVE_JOB_STATES.indexOf(engineJob.state) >= 0)
      const modelIds = models.map((model) => model.id).filter(Boolean)
      const fallbackSelectedId = data !== null && data.engine.runningModelId && modelIds.includes(data.engine.runningModelId)
        ? data.engine.runningModelId
        : (modelIds[0] || null)
      const activeSelectedId = selectedModelId && modelIds.includes(selectedModelId) ? selectedModelId : fallbackSelectedId
      const selectedModel = models.find((model) => model.id === activeSelectedId) || models[0] || null

      const whitelist = data === null ? EMPTY_WHITELIST : data.whitelist
      // 选中模型必须是白名单的归属：自定义模型不在旧 whitelist.models 里时按真实 id 建占位，
      // 绝不回退到 whitelist.models[0]（否则会误改 4B 的白名单）。
      const knownWl = selectedModel ? whitelist.models.find((item) => item.id === selectedModel.id) : null
      const wlModel = selectedModel
        ? (knownWl || (selectedModel.id
            ? {
                id: selectedModel.id,
                label: selectedModel.name || selectedModel.id,
                profileId: selectedModel.profileId || '',
                defaultAllow: [],
                defaultKeepMeta: [],
              }
            : null))
        : (whitelist.models[0] || null)
      const wlModelId = wlModel ? wlModel.id : null
      const catalog = whitelist.catalog
      const wlOverride = data !== null && wlModelId ? data.toolProfiles[wlModelId] : undefined

      const defaultDraftFor = (modelId) => {
        const meta = whitelist.models.find((item) => item.id === modelId)
        const override = data !== null ? data.toolProfiles[modelId] : undefined
        const allow = override && Array.isArray(override.allow) && override.allow.length > 0
          ? override.allow.map(String)
          : (meta ? meta.defaultAllow.map(String) : [])
        const keepMeta = override && Array.isArray(override.keepMeta)
          ? override.keepMeta.map(String)
          : (meta ? meta.defaultKeepMeta.map(String) : [])
        return { allow, keepMeta, dirty: false }
      }

      // 选中模型的已保存覆盖/默认值变化时同步到草稿；用户正在编辑（dirty）则不覆盖。
      React.useEffect(() => {
        if (data === null || !wlModelId) return
        const meta = whitelist.models.find((item) => item.id === wlModelId)
        if (!meta) return
        const base = defaultDraftFor(wlModelId)
        setWlDrafts((prev) => {
          const cur = prev[wlModelId]
          if (!cur) return { ...prev, [wlModelId]: { allow: base.allow, keepMeta: base.keepMeta, dirty: false } }
          if (cur.dirty) return prev
          if (sameSet(cur.allow, base.allow) && sameSet(cur.keepMeta, base.keepMeta)) return prev
          return { ...prev, [wlModelId]: { allow: base.allow, keepMeta: base.keepMeta, dirty: false } }
        })
      }, [data, wlModelId])

      const wlDraft = wlModelId
        ? (wlDrafts[wlModelId] || defaultDraftFor(wlModelId))
        : { allow: [], keepMeta: [], dirty: false }
      const wlDirty = wlDraft.dirty === true

      // ---- 未保存改动统一拦截 ----
      const advFormOf = (model) => advForms[model.key] || advancedFormFor(model)
      const isAdvDirty = (model) => advancedFormDirty(model, advFormOf(model))
      const ctxDraftText = (model) => {
        if (!model) return ''
        if (drafts[model.key] === undefined) return model.contextWindow === null ? '' : String(model.contextWindow)
        return String(drafts[model.key] === null ? '' : drafts[model.key])
      }
      const isCtxDirty = (model) => {
        if (!model) return false
        const configured = model.contextWindow === null ? '' : String(model.contextWindow)
        return ctxDraftText(model).trim() !== configured
      }
      const dirtyKindsFor = (model) => {
        const kinds = []
        if (!model) return kinds
        if (isCtxDirty(model)) kinds.push('上下文')
        if (isAdvDirty(model)) kinds.push('高级模型设置')
        if (wlModelId === model.id && wlDirty) kinds.push('白名单')
        return kinds
      }
      const discardUnsaved = () => {
        const model = selectedModel
        if (!model) return
        setDrafts((prev) => {
          if (!prev || !Object.prototype.hasOwnProperty.call(prev, model.key)) return prev
          const next = { ...prev }
          delete next[model.key]
          return next
        })
        setAdvForms((prev) => {
          if (!prev || !Object.prototype.hasOwnProperty.call(prev, model.key)) return prev
          const next = { ...prev }
          delete next[model.key]
          return next
        })
        if (wlDirty && wlModelId) {
          const base = defaultDraftFor(wlModelId)
          setWlDrafts((prev) => ({ ...prev, [wlModelId]: { allow: base.allow, keepMeta: base.keepMeta, dirty: false } }))
        }
      }
      const saveUnsavedNow = async () => {
        const model = selectedModel
        const savedParts = []
        try {
          if (!model) return
          if (!model.id) throw new Error('模型缺少 id，无法保存')
          const kinds = dirtyKindsFor(model)
          const ctxDirty = kinds.indexOf('上下文') >= 0
          const advDirty = kinds.indexOf('高级模型设置') >= 0
          const advPatch = advDirty ? advancedPatchFromForm(advFormOf(model)) : null
          // 启用视觉时，已绑定 mmproj 文件失效不允许把旧路径原样保存回去；纯文本模型不受影响。
          assertMmprojValid(model, advPatch)
          let ctxValue = model.contextWindow
          if (ctxDirty) {
            const value = normalizeContextWindow(ctxDraftText(model))
            if (value === null) throw new Error('上下文长度需为数字，范围 ' + CONTEXT_MIN + '–' + CONTEXT_MAX + '，无法保存并继续')
            ctxValue = value
          }
          if (ctxDirty || advDirty) {
            let merged = modelForSave(model.raw, model.id, ctxValue)
            if (advDirty) {
              const patch = advPatch
              if (patch.vision && !patch.mmproj) throw new Error('视觉模型需要 mmproj 文件，无法保存并继续')
              merged = { ...merged, ...patch }
            }
            await call('save-model', { model: merged })
            if (ctxDirty) savedParts.push('上下文')
            if (advDirty) savedParts.push('高级模型设置')
            if (mountedRef.current) {
              if (ctxDirty) setDrafts((prev) => ({ ...(prev || {}), [model.key]: String(ctxValue) }))
              if (advDirty) {
                setAdvForms((prev) => {
                  if (!prev || !Object.prototype.hasOwnProperty.call(prev, model.key)) return prev
                  const next = { ...prev }
                  delete next[model.key]
                  return next
                })
              }
            }
          }
          if (kinds.indexOf('白名单') >= 0 && wlModelId) {
            if (wlDraft.allow.length === 0) throw new Error('至少保留一个工具')
            const payload = { allow: [...wlDraft.allow], keepMeta: [...wlDraft.keepMeta] }
            await call('save-settings', { toolProfiles: { [wlModelId]: payload } })
            savedParts.push('白名单')
            if (mountedRef.current) {
              setWlDrafts((prev) => ({ ...prev, [wlModelId]: { allow: payload.allow, keepMeta: payload.keepMeta, dirty: false } }))
              setSavedAt((prev) => ({ ...prev, [wlModelId]: nowClock() }))
            }
          }
        } catch (error) {
          if (error && typeof error === 'object') error.__savedParts = savedParts
          throw error
        }
      }
      const guardAction = (label, action) => {
        const kinds = dirtyKindsFor(selectedModel)
        if (kinds.length === 0) {
          action()
          return
        }
        pendingActionRef.current = action
        setUnsavedPrompt({ label, kinds })
      }
      const onUnsavedChoice = async (choice) => {
        const info = unsavedPrompt
        const action = pendingActionRef.current
        pendingActionRef.current = null
        setUnsavedPrompt(null)
        if (!info || choice === 'cancel') return
        if (choice === 'discard') {
          discardUnsaved()
          if (typeof action === 'function') action()
          return
        }
        if (choice === 'save') {
          if (busyRef.current !== null) return
          busyRef.current = 'unsaved-save'
          setBusy('unsaved-save')
          setMessage(null)
          try {
            await saveUnsavedNow()
            if (mountedRef.current) {
              setMessage({ tone: 'success', text: '已保存未保存的改动' })
              await loadState({ silent: true })
            }
          } catch (error) {
            const parts = Array.isArray(error && error.__savedParts) ? error.__savedParts : []
            const text = parts.length > 0
              ? '部分保存失败：' + parts.join('、') + '已保存；' + describeError(error) + '。其余改动仍保留，请重试。'
              : describeError(error)
            if (mountedRef.current) setMessage({ tone: 'error', text })
            if (mountedRef.current) await loadState({ silent: true })
            if (busyRef.current === 'unsaved-save') {
              busyRef.current = null
              if (mountedRef.current) setBusy(null)
            }
            return
          }
          if (busyRef.current === 'unsaved-save') {
            busyRef.current = null
            if (mountedRef.current) setBusy(null)
          }
          if (typeof action === 'function') action()
        }
      }

      const mutateWl = (updater) => {
        if (!wlModelId) return
        setWlDrafts((prev) => {
          const base = prev[wlModelId] || defaultDraftFor(wlModelId)
          const next = updater({ allow: [...base.allow], keepMeta: [...base.keepMeta], dirty: base.dirty })
          return {
            ...prev,
            [wlModelId]: { allow: next.allow, keepMeta: next.keepMeta, dirty: true },
          }
        })
      }

      const setToolChecked = (name, on) => {
        mutateWl((cur) => {
          const set = new Set(cur.allow)
          if (on) set.add(name)
          else set.delete(name)
          return { ...cur, allow: [...set] }
        })
      }

      const setSectionChecked = (name, on) => {
        mutateWl((cur) => {
          const set = new Set(cur.keepMeta)
          if (on) set.add(name)
          else set.delete(name)
          return { ...cur, keepMeta: [...set] }
        })
      }

      const setGroupTools = (items, on) => {
        mutateWl((cur) => {
          const set = new Set(cur.allow)
          for (const item of items) {
            if (item.locked) continue
            if (on) set.add(item.name)
            else set.delete(item.name)
          }
          return { ...cur, allow: [...set] }
        })
      }

      const setGroupSections = (items, on) => {
        mutateWl((cur) => {
          const set = new Set(cur.keepMeta)
          for (const item of items) {
            if (on) set.add(item.name)
            else set.delete(item.name)
          }
          return { ...cur, keepMeta: [...set] }
        })
      }

      const runTask = React.useCallback(
        async (key, work) => {
          if (busyRef.current !== null) return
          busyRef.current = key
          setBusy(key)
          setMessage(null)
          let ok = false
          try {
            const outcome = await work()
            if (mountedRef.current) {
              ok = true
              if (outcome && typeof outcome.message === 'string' && outcome.message) {
                setMessage({ tone: 'success', text: outcome.message })
              }
            }
          } catch (error) {
            if (mountedRef.current) {
              setMessage({ tone: 'error', text: describeError(error) })
            }
          }
          await loadState(ok ? {} : { silent: true })
          if (busyRef.current === key) {
            busyRef.current = null
            if (mountedRef.current) setBusy(null)
          }
        },
        [loadState],
      )

      const onRefresh = () => {
        if (busyRef.current !== null) return
        guardAction('刷新', () => {
          setMessage(null)
          loadState({ manual: true })
        })
      }

      const onStart = (model) => {
        guardAction('启动模型', () => {
          runTask('start:' + model.key, async () => {
            if (!model.id) throw new Error('模型缺少 id，无法启动')
            await call('start', { id: model.id })
            return { message: '已启动：' + model.name }
          })
        })
      }

      const onStop = (model) => {
        runTask('stop:' + model.key, async () => {
          if (!model.id) throw new Error('模型缺少 id，无法停止')
          await call('stop', { id: model.id })
          return { message: '已停止：' + model.name }
        })
      }

      const onSaveModel = (model) => {
        runTask('save:' + model.key, async () => {
          if (!model.id) throw new Error('模型缺少 id，无法保存')
          const text = String(drafts[model.key] === undefined ? '' : drafts[model.key]).trim()
          const value = normalizeContextWindow(text)
          if (value === null) {
            throw new Error('上下文长度需为数字，范围 ' + CONTEXT_MIN + '–' + CONTEXT_MAX)
          }
          await call('save-model', { model: modelForSave(model.raw, model.id, value) })
          if (mountedRef.current) {
            setDrafts((prev) => ({ ...(prev || {}), [model.key]: String(value) }))
          }
          return { message: '已保存上下文：' + model.name + ' → ' + value }
        })
      }

      const isLibraryModel = (model) => {
        const id = model && model.id ? String(model.id) : ''
        const gguf = model && model.gguf ? String(model.gguf).replace(/\\/g, '/') : ''
        if (!id || !gguf) return false
        return gguf.toLowerCase().indexOf('/local-models/models/' + id.toLowerCase() + '/') >= 0
      }

      const onDelete = (model) => {
        if (busyRef.current !== null) return
        setDeleteFiles(false)
        setDeleteTarget(model)
      }

      const confirmDelete = () => {
        const model = deleteTarget
        if (!model) return
        if (!model.id) {
          setMessage({ tone: 'error', text: '模型缺少 id，无法删除' })
          setDeleteTarget(null)
          return
        }
        const id = model.id
        const removeFiles = deleteFiles === true && isLibraryModel(model)
        runTask('delete:' + model.key, async () => {
          await call('delete-model', removeFiles ? { id, removeFiles: true } : { id })
          if (mountedRef.current) {
            setDeleteTarget(null)
            setDeleteFiles(false)
            setDrafts((prev) => {
              if (!prev || !Object.prototype.hasOwnProperty.call(prev, model.key)) return prev
              const next = { ...prev }
              delete next[model.key]
              return next
            })
          }
          return { message: '已删除：' + model.name }
        })
      }

      // ---- 引擎托管下载 ----
      const openDownload = () => {
        const backends = data && data.engine ? data.engine.backends : []
        const preferred = backends.find((item) => item.recommended) || backends[0]
        setDownloadBackend(preferred ? preferred.id : '')
        setDownloadOpen(true)
      }

      const startEngineInstall = (backendId, version) => {
        if (!backendId) {
          setMessage({ tone: 'error', text: '没有可用的引擎后端' })
          return
        }
        runTask('engine-install', async () => {
          const payload = { backend: backendId, confirm: true }
          if (version) payload.version = version
          await call('engine-install', payload)
          return { message: '已开始下载引擎：' + backendId }
        })
      }

      const cancelEngineInstall = () => {
        runTask('engine-cancel', async () => {
          await call('engine-cancel', {})
          return { message: '已取消引擎下载' }
        })
      }

      // ---- 模型导入向导 ----
      const patchWizard = (patch) => {
        setWizard((prev) => {
          if (!prev) return prev
          const next = typeof patch === 'function' ? patch(prev) : patch
          return { ...prev, ...next }
        })
      }

      const openImport = () => {
        setOpenMenu(null)
        setWizard({
          step: 1,
          tab: 'gguf',
          ggufPath: '',
          mmprojPath: '',
          ollama: null,
          scanBusy: false,
          scanError: null,
          selectedEntry: null,
          inspectBusy: false,
          inspection: null,
          form: null,
          importBusy: false,
          error: null,
          dropNote: null,
          autoNote: null,
          mmprojTouched: false,
          useAutoMmproj: false,
          result: null,
        })
        setImportOpen(true)
      }

      const closeImport = () => {
        if (wizard && (wizard.importBusy || wizard.inspectBusy)) return
        setImportOpen(false)
        setWizard(null)
        setOpenMenu(null)
      }

      const scanOllama = async () => {
        patchWizard({ scanBusy: true, scanError: null })
        try {
          const payload = await call('models-scan-ollama', {})
          if (!mountedRef.current) return
          const ollama = payload.ollama && typeof payload.ollama === 'object'
            ? {
                root: asString(payload.ollama.root),
                models: Array.isArray(payload.ollama.models) ? payload.ollama.models : [],
                errors: Array.isArray(payload.ollama.errors) ? payload.ollama.errors : [],
              }
            : { root: '', models: [], errors: [] }
          patchWizard({ scanBusy: false, ollama })
        } catch (error) {
          if (!mountedRef.current) return
          patchWizard({ scanBusy: false, scanError: describeError(error) })
        }
      }

      const acceptInspection = (inspection) => {
        const insp = inspection && typeof inspection === 'object' ? inspection : {}
        const suggested = insp.suggested && typeof insp.suggested === 'object' ? insp.suggested : {}
        const capabilities = insp.capabilities && typeof insp.capabilities === 'object' ? insp.capabilities : {}
        const isOllama = insp.kind === 'ollama'
        const defaultId = isOllama ? asString(insp.id) : (asString(insp.suggestedName) || '')
        const defaultName = isOllama ? (asString(insp.ref) || asString(insp.name)) : (asString(insp.suggestedName) || defaultId)
        const profileId = capabilities.vision ? 'vision-ocr' : (capabilities.thinking === 'always' ? 'long-reason' : 'text-code')
        const ctx = suggested.contextWindow ? String(suggested.contextWindow) : '32768'
        const useAutoMmproj = insp.autoDetectedMmproj === true && wizard && wizard.mmprojTouched !== true
        const candidateCount = Array.isArray(insp.autoMmprojCandidates) ? insp.autoMmprojCandidates.length : 0
        const autoNotes = []
        if (useAutoMmproj) {
          autoNotes.push('已自动探测同目录 mmproj 视觉投影文件：' + ((insp.files && insp.files.mmproj) || ''))
          if (candidateCount > 1) autoNotes.push('同目录发现 ' + candidateCount + ' 个候选，默认取第一个；可在下方取消视觉或手动更换')
        }
        if (Array.isArray(insp.autoMmprojSkippedSymlinks) && insp.autoMmprojSkippedSymlinks.length > 0) {
          autoNotes.push('同目录 mmproj 符号链接已跳过（不支持符号链接）：' + insp.autoMmprojSkippedSymlinks.join('、') + '；可手动选择普通文件')
        }
        patchWizard({
          step: 2,
          inspection: insp,
          inspectBusy: false,
          error: null,
          useAutoMmproj,
          autoMmprojPath: useAutoMmproj ? ((insp.files && insp.files.mmproj) || '') : '',
          autoNote: autoNotes.length > 0 ? autoNotes.join('；') : null,
          form: { id: defaultId, name: defaultName, profileId, contextWindow: ctx, suggestedContext: ctx, suggestedMaxTokens: suggested.maxTokens || '' },
        })
      }

      const inspectGguf = async () => {
        const path = String(wizard && wizard.ggufPath ? wizard.ggufPath : '').trim()
        if (!path) {
          patchWizard({ error: '缺少 GGUF 文件路径' })
          return
        }
        const mmprojPath = String(wizard && wizard.mmprojPath ? wizard.mmprojPath : '').trim()
        const norm = (value) => String(value || '').replace(/\\/g, '/').toLowerCase()
        const known = (data && data.models ? data.models : []).find((item) => norm(item.gguf) === norm(path))
        // 已「解除绑定」并关闭视觉的库内模型，重新检查时视为明确清空，不再自动探测填回。
        const explicitOptOut = (wizard && wizard.mmprojTouched === true) ||
          (!!known && known.vision !== true && !(known.raw && known.raw.mmproj))
        const payload = mmprojPath
          ? { kind: 'gguf', path, mmprojPath }
          : { kind: 'gguf', path, autoDetectMmproj: explicitOptOut ? false : true }
        patchWizard({ inspectBusy: true, error: null, mmprojTouched: explicitOptOut })
        try {
          const res = await call('models-inspect', payload)
          if (!mountedRef.current) return
          acceptInspection(res.inspection)
        } catch (error) {
          if (!mountedRef.current) return
          patchWizard({ inspectBusy: false, error: describeError(error) })
        }
      }

      const inspectOllama = async () => {
        const entry = wizard ? wizard.selectedEntry : null
        if (!entry || !entry.id) {
          patchWizard({ error: '请先选择一个 Ollama 模型' })
          return
        }
        patchWizard({ inspectBusy: true, error: null })
        try {
          const payload = await call('models-inspect', { kind: 'ollama', id: entry.id })
          if (!mountedRef.current) return
          acceptInspection(payload.inspection)
        } catch (error) {
          if (!mountedRef.current) return
          patchWizard({ inspectBusy: false, error: describeError(error) })
        }
      }

      const runImport = async () => {
        if (!wizard || !wizard.inspection || !wizard.form) return
        const insp = wizard.inspection
        const form = wizard.form
        const id = String(form.id || '').trim()
        if (!id) {
          patchWizard({ error: '模型 id 不能为空' })
          return
        }
        const ctxText = String(form.contextWindow === undefined || form.contextWindow === null ? '' : form.contextWindow).trim()
        const rawCtx = Number(ctxText)
        if (ctxText === '' || !Number.isFinite(rawCtx) || rawCtx < CONTEXT_MIN || rawCtx > CONTEXT_MAX) {
          patchWizard({ error: '上下文需在 ' + CONTEXT_MIN + '–' + CONTEXT_MAX + ' 之间' })
          return
        }
        const ctxValue = normalizeContextWindow(rawCtx)
        const name = String(form.name || '').trim()
        const profileId = form.profileId || undefined
        const explicitPath = String(wizard.mmprojPath || '').trim()
        let mmprojPath
        if (wizard.mmprojTouched === true && explicitPath.length > 0) mmprojPath = explicitPath
        else if (wizard.useAutoMmproj === true && wizard.autoMmprojPath) mmprojPath = wizard.autoMmprojPath
        else if (wizard.mmprojTouched === true) mmprojPath = undefined
        else mmprojPath = insp.files && insp.files.mmproj ? insp.files.mmproj : undefined
        const payload = insp.kind === 'ollama'
          ? {
              kind: 'ollama',
              entry: wizard.selectedEntry,
              id,
              name: name || undefined,
              profileId,
            }
          : {
              kind: 'gguf',
              path: insp.path || String(wizard.ggufPath || '').trim(),
              mmprojPath,
              autoDetectMmproj: false,
              id,
              name: name || undefined,
              profileId,
            }
        patchWizard({ importBusy: true, error: null })
        try {
          const payloadRes = await call('models-import', payload)
          if (!mountedRef.current) return
          let state = payloadRes.state
          let model = payloadRes.model
          if (model && Number(model.contextWindow) !== ctxValue) {
            const adjusted = { ...model, contextWindow: ctxValue }
            const saved = await call('save-model', { model: adjusted })
            if (saved && saved.state) state = saved.state
            model = adjusted
          }
          if (state && typeof state === 'object') setData(normalizeState(state))
          const imported = payloadRes.imported && typeof payloadRes.imported === 'object'
            ? payloadRes.imported
            : { id, dir: '', copied: false, kind: insp.kind, name: name || id }
          if (imported.id) setSelectedModelId(imported.id)
          patchWizard({ importBusy: false, step: 3, result: imported, model })
        } catch (error) {
          if (!mountedRef.current) return
          patchWizard({ importBusy: false, error: describeError(error) })
        }
      }

      const toggleAutoMmproj = (checked) => {
        const cur = wizard
        if (!cur) return
        patchWizard({
          useAutoMmproj: checked === true,
          mmprojTouched: checked === true ? false : true,
          mmprojPath: checked === true ? '' : (cur.mmprojPath || ''),
          form: cur.form ? { ...cur.form, profileId: checked === true ? 'vision-ocr' : 'text-code' } : null,
          error: null,
        })
      }

      const pickStep2Mmproj = (file) => {
        const picked = filePathOf(file)
        const cur = wizard
        if (!picked || !cur) return
        patchWizard({
          mmprojTouched: true,
          useAutoMmproj: false,
          mmprojPath: picked,
          autoNote: null,
          form: cur.form ? { ...cur.form, profileId: 'vision-ocr' } : null,
          error: null,
        })
      }

      const finishImport = () => {
        const result = wizard ? wizard.result : null
        setImportOpen(false)
        setWizard(null)
        setOpenMenu(null)
        if (result) setMessage({ tone: 'success', text: '已导入模型：' + (result.name || result.id) })
      }

      const onSaveSettings = () => {
        runTask('settings', async () => {
          const text = String(idleDraft === undefined || idleDraft === null ? '' : idleDraft).trim()
          const value = Number(text)
          if (text === '' || !Number.isInteger(value) || value < 0) {
            throw new Error('空闲卸载分钟数需为非负整数')
          }
          const enginePath = String(engineDraft === undefined || engineDraft === null ? '' : engineDraft).trim()
          await call('save-settings', {
            enginePath,
            autoStartOnRequest: autoStartDraft !== false,
            idleMinutes: value,
          })
          idleDirtyRef.current = false
          engineDirtyRef.current = false
          autoStartDirtyRef.current = false
          if (mountedRef.current) setIdleDraft(String(value))
          return { message: '已保存引擎与运行设置：空闲卸载 ' + value + ' 分钟' }
        })
      }

      const onSaveAdvanced = (model, patch) => {
        runTask('advanced:' + model.key, async () => {
          if (!model.id) throw new Error('模型缺少 id，无法保存')
          if (patch.vision && !patch.mmproj) throw new Error('视觉模型需要 mmproj 文件')
          assertMmprojValid(model, patch)
          const base = modelForSave(model.raw, model.id, model.contextWindow)
          await call('save-model', { model: { ...base, ...patch } })
          if (mountedRef.current) {
            setAdvForms((prev) => {
              if (!prev || !Object.prototype.hasOwnProperty.call(prev, model.key)) return prev
              const next = { ...prev }
              delete next[model.key]
              return next
            })
          }
          return { message: '已保存高级设置：' + model.name }
        })
      }

      // ---- 白名单：保存 / 恢复默认 ----
      const onSaveWhitelist = () => {
        if (!wlModelId) return
        if (wlDraft.allow.length === 0) {
          setMessage({ tone: 'error', text: '至少保留一个工具' })
          return
        }
        if (!wlDirty) return
        const payload = {
          allow: [...wlDraft.allow],
          keepMeta: [...wlDraft.keepMeta],
        }
        runTask('whitelist-save', async () => {
          await call('save-settings', { toolProfiles: { [wlModelId]: payload } })
          setWlDrafts((prev) => ({
            ...prev,
            [wlModelId]: { allow: payload.allow, keepMeta: payload.keepMeta, dirty: false },
          }))
          setSavedAt((prev) => ({ ...prev, [wlModelId]: nowClock() }))
          return { message: '已保存工具与说明白名单：' + (wlModel ? wlModel.label : wlModelId) }
        })
      }

      const onResetWhitelist = () => {
        if (!wlModelId) return
        const meta = whitelist.models.find((item) => item.id === wlModelId)
        const defaults = {
          allow: meta ? meta.defaultAllow.map(String) : [],
          keepMeta: meta ? meta.defaultKeepMeta.map(String) : [],
        }
        runTask('whitelist-reset', async () => {
          await call('save-settings', { toolProfiles: { [wlModelId]: null } })
          setWlDrafts((prev) => ({
            ...prev,
            [wlModelId]: { allow: defaults.allow, keepMeta: defaults.keepMeta, dirty: false },
          }))
          setSavedAt((prev) => {
            const next = { ...prev }
            delete next[wlModelId]
            return next
          })
          return { message: '已恢复默认白名单：' + (wlModel ? wlModel.label : wlModelId) }
        })
      }

      // ---- 白名单：预设 ----
      const applyToolPreset = (preset) => {
        if (!wlModelId) return
        if (catalog.tools.length === 0) {
          setMessage({ tone: 'error', text: '尚未采集到工具清单，无法应用预设' })
          return
        }
        const available = catalog.tools.filter((item) => !item.locked).map((item) => item.name)
        const availableSet = new Set(available)
        const list = preset.all === true
          ? available
          : (preset.tools || []).filter((name) => availableSet.has(name))
        if (list.length === 0) {
          setMessage({ tone: 'error', text: '预设「' + preset.name + '」没有当前可用的工具' })
          return
        }
        setMessage(null)
        mutateWl((cur) => ({ ...cur, allow: [...list] }))
      }

      const applySectionPreset = (preset) => {
        if (!wlModelId) return
        const items = catalog.sections
        let list
        if (preset.mode === 'all') list = items.map((item) => item.name)
        else if (preset.mode === 'none') list = []
        else if (typeof preset.test === 'function') list = items.filter((item) => preset.test(item)).map((item) => item.name)
        else list = (preset.sections || []).filter((name) => items.some((item) => item.name === name))
        setMessage(null)
        mutateWl((cur) => ({ ...cur, keepMeta: [...list] }))
      }

      const openPresetEditor = (kind, mode, preset) => {
        setPresetEditor({ kind, mode, id: preset ? preset.id : null, name: preset ? preset.name : '' })
      }

      const submitPresetEditor = () => {
        if (!presetEditor) return
        const { kind, mode, id } = presetEditor
        const name = String(presetEditor.name || '').trim()
        const builtinNames = (kind === 'tool' ? TOOL_PRESETS : SECTION_PRESETS).map((item) => item.name)
        if (name.length === 0) {
          setMessage({ tone: 'error', text: '预设名称不能为空' })
          return
        }
        if (name.length > PRESET_NAME_MAX) {
          setMessage({ tone: 'error', text: '预设名称最多 ' + PRESET_NAME_MAX + ' 个字' })
          return
        }
        if (builtinNames.includes(name)) {
          setMessage({ tone: 'error', text: '预设名称与内置预设重复：' + name })
          return
        }
        const sourceList = kind === 'tool' ? whitelist.toolPresets : whitelist.sectionPresets
        runTask('preset-' + kind, async () => {
          const currentList = sourceList.map((item) => (
            kind === 'tool'
              ? { id: item.id, name: item.name, tools: [...item.tools] }
              : { id: item.id, name: item.name, sections: [...item.sections] }
          ))
          let nextList
          if (mode === 'rename') {
            const index = currentList.findIndex((item) => item.id === id)
            if (index < 0) throw new Error('预设不存在或已被删除')
            if (currentList.some((item, idx) => idx !== index && item.name === name)) {
              throw new Error('已有同名预设：' + name)
            }
            nextList = currentList.map((item, idx) => (idx === index ? { ...item, name } : item))
          } else {
            const values = kind === 'tool' ? [...wlDraft.allow] : [...wlDraft.keepMeta]
            if (kind === 'tool' && values.length === 0) {
              throw new Error('至少勾选一个工具才能保存为工具预设')
            }
            const sameIndex = currentList.findIndex((item) => item.name === name)
            const presetId = sameIndex >= 0 ? currentList[sameIndex].id : makePresetId(kind === 'tool' ? 'tp' : 'sp')
            const item = kind === 'tool'
              ? { id: presetId, name, tools: values }
              : { id: presetId, name, sections: values }
            nextList = sameIndex >= 0
              ? currentList.map((entry, idx) => (idx === sameIndex ? item : entry))
              : [...currentList, item]
            if (nextList.length > 30) throw new Error('预设数量最多 30 个')
          }
          await call('save-settings', kind === 'tool' ? { toolPresets: nextList } : { sectionPresets: nextList })
          setPresetEditor(null)
          return { message: (mode === 'rename' ? '已重命名预设：' : '已保存预设：') + name }
        })
      }

      const deletePreset = (kind, preset) => {
        if (busyRef.current !== null) return
        const sourceList = kind === 'tool' ? whitelist.toolPresets : whitelist.sectionPresets
        const nextList = sourceList
          .filter((item) => item.id !== preset.id)
          .map((item) => (
            kind === 'tool'
              ? { id: item.id, name: item.name, tools: [...item.tools] }
              : { id: item.id, name: item.name, sections: [...item.sections] }
          ))
        if (presetEditor && presetEditor.id === preset.id) setPresetEditor(null)
        runTask('preset-delete', async () => {
          await call('save-settings', kind === 'tool' ? { toolPresets: nextList } : { sectionPresets: nextList })
          return { message: '已删除预设：' + preset.name }
        })
      }

      const busyAny = busy !== null

      // ---------- 渲染：模型详情 ----------
      const renderDetail = (model) => {
        const runtime = model.runtime
        const stateLabel = RUNTIME_LABELS[runtime.state] || (runtime.state ? runtime.state : '未知')
        const stateTone = RUNTIME_TONES[runtime.state] || 'neutral'
        const configuredText = model.contextWindow === null ? '' : String(model.contextWindow)
        const draft = drafts[model.key] === undefined ? configuredText : String(drafts[model.key] === null ? '' : drafts[model.key])
        const draftValue = normalizeContextWindow(draft)
        const configuredNormalized = normalizeContextWindow(model.contextWindow)
        const changed = draftValue !== null ? draftValue !== configuredNormalized : draft.trim() !== configuredText
        const nativeContext = model.nativeContextLength === null || model.nativeContextLength === undefined ? null : Number(model.nativeContextLength)
        const ctxRunning = runtime.state === 'running'
        const ctxConfirm = ctxConfirmKey === model.key
        const ctxHot = ctxHotKey === model.key
        const budgetInfo = model.budget && typeof model.budget === 'object' ? model.budget : null
        const configuredCtxNum = finiteNumber(model.contextWindow)
        const kvPerToken = budgetInfo
          ? (finiteNumber(budgetInfo.kvBytesPerToken) !== null && Number(budgetInfo.kvBytesPerToken) > 0
            ? Number(budgetInfo.kvBytesPerToken) / 1048576
            : (budgetInfo.kvMiB !== null && budgetInfo.kvMiB !== undefined && configuredCtxNum && configuredCtxNum > 0
              ? Number(budgetInfo.kvMiB) / configuredCtxNum
              : null))
          : null
        // 可用显存反推 fit_max：优先用后端下发的 fitContextWindow，缺失时按 权重+运行+安全 反推。
        const fitMax = (() => {
          if (!budgetInfo) return null
          const direct = finiteNumber(budgetInfo.fitContextWindow)
          if (direct !== null) return Math.max(0, Math.floor(Number(direct)))
          const freeMiB = finiteNumber(budgetInfo.freeMiB)
          const weightsMiB = finiteNumber(budgetInfo.weightsMiB)
          if (freeMiB === null || weightsMiB === null || kvPerToken === null) return null
          const runtimeMiB = finiteNumber(budgetInfo.runtimeMiB) ?? 0
          const safetyMiB = finiteNumber(budgetInfo.safetyMiB) ?? 0
          const availableMiB = freeMiB - weightsMiB - runtimeMiB - safetyMiB
          if (availableMiB <= 0) return 0
          const maxTokens = Math.floor(availableMiB / kvPerToken)
          return Math.max(0, Math.min(CONTEXT_MAX, Math.floor(maxTokens / 1024) * 1024))
        })()
        const fitAligned = fitMax !== null && fitMax >= CONTEXT_MIN ? Math.min(CONTEXT_MAX, Math.floor(fitMax / 1024) * 1024) : null
        const tiers = buildContextTiers({
          fitMax,
          nativeMax: nativeContext,
          current: draftValue !== null ? draftValue : (configuredNormalized !== null ? configuredNormalized : CONTEXT_DEFAULT),
        })
        const tierCount = tiers.length
        const tierIndex = contextTierIndex(draft, tiers)
        const draftIsCustom = draftValue !== null && tiers.indexOf(draftValue) < 0
        const currentTierIndex = draftValue === null ? -1 : tiers.indexOf(draftValue)
        const sliderPos = draftValue === null ? tierIndex : contextSliderPos(draftValue, tiers)
        const overFit = fitMax !== null && draftValue !== null && fitMax >= 0 && draftValue > fitMax
        const hardOverFit = overFit && fitMax !== null && draftValue !== null && draftValue > fitMax + CONTEXT_OVER_STEP
        const overNative = nativeContext !== null && draftValue !== null && draftValue > nativeContext
        const estKvMiB = kvPerToken !== null && draftValue !== null ? Math.ceil(kvPerToken * draftValue) : null
        const baseRuntimeMiB = budgetInfo ? (finiteNumber(budgetInfo.runtimeMiB) ?? 0) : 0
        const baseSafetyMiB = budgetInfo ? (finiteNumber(budgetInfo.safetyMiB) ?? 0) : 0
        const estTotalMiB = budgetInfo && estKvMiB !== null && budgetInfo.weightsMiB !== null && budgetInfo.safetyMiB !== null
          ? (finiteNumber(budgetInfo.weightsMiB) ?? 0) + estKvMiB + baseRuntimeMiB + baseSafetyMiB
          : null
        const fitTierIndex = fitAligned !== null ? tiers.indexOf(fitAligned) : -1
        const nativeTierIndex = nativeContext === null ? -1 : tiers.indexOf(nativeContext)
        const nativePosPct = nativeTierIndex >= 0 ? (nativeTierIndex / Math.max(1, tierCount - 1)) * 100 : 100
        const extSpanPct = nativeTierIndex >= 0 && nativeTierIndex < tierCount - 1 ? 100 - nativePosPct : 0
        let overStartPct = 0
        let overSpanPct = 0
        if (fitMax !== null) {
          if (fitMax < CONTEXT_MIN) {
            overStartPct = 0
            overSpanPct = nativeTierIndex >= 0 ? nativePosPct : 100
          } else if (fitTierIndex >= 0 && fitTierIndex < tierCount - 1) {
            overStartPct = (fitTierIndex / Math.max(1, tierCount - 1)) * 100
            overSpanPct = (nativeTierIndex >= 0 ? nativePosPct : 100) - overStartPct
          }
        }
        const fillPct = Math.max(0, Math.min(100, (sliderPos / Math.max(1, tierCount - 1)) * 100))
        const customMarkPct = draftIsCustom && draftValue !== null
          ? Math.max(0, Math.min(100, (contextSliderPos(draftValue, tiers) / Math.max(1, tierCount - 1)) * 100))
          : null
        const recommendedValue = fitMax === null
          ? null
          : (fitMax < CONTEXT_MIN
            ? null
            : Math.min(
                fitAligned !== null ? fitAligned : Math.floor(fitMax / 1024) * 1024,
                nativeContext !== null && nativeContext > 0 ? nativeContext : CONTEXT_MAX,
              ))
        // 档位下方 UI 标签：锚点优先，其次 fit / native / 末档，相邻档位过密时跳过次要标签。
        const labelIndexes = new Set()
        const labelPriority = (tier, idx) => (
          CONTEXT_ANCHORS.indexOf(tier) >= 0 ? 3
            : (fitAligned !== null && tier === fitAligned) ? 2
              : (nativeContext !== null && tier === nativeContext) ? 2
                : (idx === tierCount - 1 ? 1 : 0)
        )
        const labelCandidates = tiers
          .map((tier, idx) => ({ idx, priority: labelPriority(tier, idx) }))
          .filter((item) => item.priority > 0)
          .sort((a, b) => b.priority - a.priority || a.idx - b.idx)
        for (const candidate of labelCandidates) {
          let conflict = false
          for (const idx of labelIndexes) {
            if (Math.abs(idx - candidate.idx) < 2) {
              conflict = true
              break
            }
          }
          if (!conflict) labelIndexes.add(candidate.idx)
        }
        const ctxBelowMaxTokens = draftValue !== null && model.maxTokens !== null && draftValue !== null && draftValue <= model.maxTokens + 1024
        // 拖动/悬停时按未保存的上下文实时折算预算：权重与计算/运行/安全余量不变，KV 按每 token 成本线性缩放。
        const previewBudget = (() => {
          if (!budgetInfo || budgetInfo.running === true || kvPerToken === null || draftValue === null) return budgetInfo
          if (budgetInfo.freeMiB === null || budgetInfo.freeMiB === undefined) return budgetInfo
          const kvMiB = Math.ceil(kvPerToken * draftValue)
          const weightsMiB = finiteNumber(budgetInfo.weightsMiB) ?? 0
          const tolerance = finiteNumber(budgetInfo.toleranceMiB) ?? 0
          const estimatedMiB = weightsMiB + kvMiB + baseRuntimeMiB + baseSafetyMiB
          const freeMiB = budgetInfo.freeMiB
          const fits = estimatedMiB <= freeMiB + tolerance
          const headroomMiB = freeMiB - estimatedMiB
          return {
            ...budgetInfo,
            kvMiB,
            estimatedMiB,
            fits,
            strictFits: estimatedMiB <= freeMiB,
            headroomMiB,
            note: fits ? undefined : '预计超出空闲显存 ' + Math.abs(headroomMiB) + ' MiB',
          }
        })()
        const setCtxTier = (tier) => {
          setCtxConfirmKey(null)
          setDrafts((prev) => ({ ...(prev || {}), [model.key]: String(tier) }))
        }
        const setCtxHot = (hot) => {
          setCtxHotKey((prev) => (hot ? model.key : (prev === model.key ? null : prev)))
        }
        const canStart = runtime.state !== 'running' && runtime.state !== 'starting' && runtime.state !== 'stopping'
        const fitsFalse = !!(model.budget && model.budget.fits === false)
        const mmprojMissing = !!(model.vision === true && model.mmprojExists === false && model.raw && model.raw.mmproj)
        const legacyMmprojMissing = !!(model.vision !== true && model.mmprojExists === false && model.raw && model.raw.mmproj)
        const canStop = runtime.state !== 'stopped' && runtime.state !== 'stopping'
        const startTitle = fitsFalse
          ? overBudgetMessage(model.budget.estimatedMiB, model.budget.freeMiB)
          : mmprojMissing
            ? mmprojMissingMessage()
            : (dirtyKindsFor(model).length > 0 ? '有未保存改动，启动前会询问是否保存' : undefined)
        const runtimeBits = []
        if (runtime.port !== null) runtimeBits.push('端口 ' + runtime.port)
        if (runtime.pid !== null) runtimeBits.push('PID ' + runtime.pid)
        const metaBits = []
        if (model.vision) metaBits.push('支持图片')
        if (model.thinking) metaBits.push('思考：' + (THINKING_LABELS[model.thinking] || model.thinking))
        if (model.maxTokens !== null) metaBits.push('最大输出：' + model.maxTokens)
        const labelFor = (key, idleLabel, busyLabel) => (busy === key ? busyLabel : idleLabel)
        const moreKey = 'more:' + model.key
        const moreOpen = openMenu === moreKey

        return h(
          'div',
          { key: 'detail:' + model.key, className: 'dsh-lm-card', id: 'local-models-detail' },
          h(
            'div',
            { className: 'dsh-lm-row' },
            h('span', { className: 'dsh-lm-name' }, model.name),
            model.id ? h('code', { className: 'dsh-lm-id' }, model.id) : h('span', { className: 'dsh-lm-muted' }, '（缺少 id）'),
            pill(stateLabel, stateTone),
            runtimeBits.length > 0 ? h('span', { className: 'dsh-lm-muted' }, runtimeBits.join(' · ')) : null,
            h('span', { className: 'dsh-lm-grow' }),
            uiButton(labelFor('start:' + model.key, '启动', '启动中…'), () => onStart(model), {
              variant: 'primary',
              disabled: busyAny || !canStart || fitsFalse || mmprojMissing,
              title: startTitle,
            }),
            uiButton(labelFor('stop:' + model.key, '停止', '停止中…'), () => onStop(model), {
              disabled: busyAny || !canStop,
            }),
            h(
              'div',
              { className: 'dsh-lm-menu-wrap', onClick: stopMenuClick },
              h(
                'button',
                {
                  type: 'button',
                  className: 'dsh-lm-icon-btn',
                  title: '更多操作',
                  'aria-label': '更多操作：' + model.name,
                  'aria-haspopup': 'menu',
                  'aria-expanded': moreOpen,
                  onClick: (event) => {
                    if (event && typeof event.stopPropagation === 'function') event.stopPropagation()
                    setOpenMenu(moreOpen ? null : moreKey)
                  },
                },
                '⋯',
              ),
              moreOpen
                ? h(
                    'div',
                    { className: 'dsh-lm-menu', role: 'menu' },
                    h(
                      'button',
                      {
                        type: 'button',
                        role: 'menuitem',
                        className: 'dsh-lm-menu-item danger',
                        disabled: busyAny,
                        onClick: () => {
                          setOpenMenu(null)
                          onDelete(model)
                        },
                      },
                      labelFor('delete:' + model.key, '删除模型', '删除中…'),
                    ),
                  )
                : null,
            ),
          ),
          model.gguf ? h('div', { className: 'dsh-lm-path', title: model.gguf }, 'GGUF：' + model.gguf) : null,
          metaBits.length > 0 ? h('div', { className: 'dsh-lm-muted' }, metaBits.join(' · ')) : null,
          renderBudget(previewBudget, draftValue === null ? model.contextWindow : draftValue, () => {
            if (model.budget && model.budget.suggestedContextWindow) {
              const suggested = normalizeContextWindow(model.budget.suggestedContextWindow) ?? model.budget.suggestedContextWindow
              setCtxTier(suggested)
            }
          }),
          fitsFalse
            ? h('div', { className: 'dsh-lm-warn-text', 'data-role': 'budget-over' }, overBudgetMessage(model.budget.estimatedMiB, model.budget.freeMiB) + ' 可点击上方建议上下文降低占用后保存，或换更小模型。')
            : null,
          mmprojMissing
            ? h('div', { className: 'dsh-lm-error-text', 'data-role': 'mmproj-missing' }, mmprojMissingMessage())
            : null,
          legacyMmprojMissing
            ? h('div', { className: 'dsh-lm-muted', 'data-role': 'mmproj-missing-legacy' }, '历史绑定的 mmproj 文件已失效；当前未启用视觉，不影响纯文本使用，可在高级设置解除绑定。')
            : null,
          h(
            'div',
            { className: 'dsh-lm-ctx' },
            h(
              'div',
              { className: 'dsh-lm-ctx-head' },
              h(
                'label',
                { className: 'dsh-lm-label dsh-lm-ctx-title', htmlFor: 'local-models-ctx-' + model.key },
                '上下文长度',
                h(
                  'span',
                  {
                    className: 'dsh-lm-ctx-info',
                    title: '对应 llama-server 的 -c 参数。档位按可用显存与模型原生上下文动态生成（每档等距吸附）；也可用右侧「自定义」按 256 步进输入任意值。保存后下次启动生效。',
                    'aria-label': '上下文长度说明',
                  },
                  'ⓘ',
                ),
              ),
              h(
                'span',
                { className: 'dsh-lm-ctx-value', 'data-role': 'ctx-value' },
                draftValue === null
                  ? '未设置'
                  : h('strong', null, formatContext(draftValue)),
                draftValue === null ? null : h('span', { className: 'dsh-lm-muted' }, '（' + formatTokens(draftValue) + '）'),
                draftIsCustom ? h('span', { className: 'dsh-lm-pill info', 'data-role': 'ctx-custom-badge' }, '自定义') : null,
              ),
              overFit
                ? pill(hardOverFit ? '超出可用显存' : '接近可用上限', hardOverFit ? 'danger' : 'warning')
                : null,
              nativeContext === null
                ? null
                : overNative
                  ? pill('超出原生 ' + formatContext(nativeContext) + ' · 扩展模式', 'warning')
                  : pill('原生 ' + formatContext(nativeContext), 'neutral'),
              h('span', { className: 'dsh-lm-grow' }),
              uiButton(
                '推荐最大' + (recommendedValue !== null ? ' ' + formatContext(recommendedValue) : ''),
                () => {
                  if (recommendedValue !== null) setCtxTier(recommendedValue)
                },
                {
                  small: true,
                  disabled: busyAny || recommendedValue === null,
                  active: recommendedValue !== null && draftValue === recommendedValue,
                  title: recommendedValue === null
                    ? '当前可用显存不足以容纳 4K 上下文'
                    : '按可用显存反推推荐最大 ' + formatContext(recommendedValue) + '（已含原生上限），点击填入（不会自动保存）',
                },
              ),
              changed ? h('span', { className: 'dsh-lm-ctx-dirty', 'data-role': 'ctx-dirty' }, '● 未保存改动') : null,
              changed
                ? uiButton(
                    '撤销',
                    () => {
                      setCtxConfirmKey(null)
                      setDrafts((prev) => {
                        const next = { ...(prev || {}) }
                        delete next[model.key]
                        return next
                      })
                    },
                    { small: true, disabled: busyAny, title: '恢复到上次保存的上下文长度' },
                  )
                : null,
              ...(changed
                ? [
                    uiButton(
                      labelFor(
                        'save:' + model.key,
                        ctxRunning ? (ctxConfirm ? '确认保存并停止模型' : '保存并停止模型') : '保存',
                        '保存中…',
                      ),
                      () => {
                        if (ctxRunning && !ctxConfirm) {
                          setCtxConfirmKey(model.key)
                          return
                        }
                        setCtxConfirmKey(null)
                        onSaveModel(model)
                      },
                      {
                        variant: ctxRunning && ctxConfirm ? 'danger' : 'primary',
                        disabled: busyAny,
                        title: ctxRunning ? '保存会先停止正在运行的模型' : '保存上下文长度到配置',
                      },
                    ),
                    ctxRunning && ctxConfirm ? uiButton('取消', () => setCtxConfirmKey(null), { disabled: busyAny }) : null,
                  ]
                : []),
            ),
            ctxRunning && changed
              ? h(
                  'div',
                  { className: 'dsh-lm-warn-text', 'data-role': 'ctx-stop-hint' },
                  ctxConfirm ? '再点一次确认：保存会先停止运行中的模型。' : '模型正在运行：保存会先停止它，下次启动按新参数生效。',
                )
              : null,
            h(
              'div',
              { className: 'dsh-lm-ctx-rail' },
              h(
                'div',
                { className: 'dsh-lm-ctx-track', 'aria-hidden': 'true' },
                h('div', { className: 'dsh-lm-ctx-fill', 'data-role': 'ctx-track-fill', style: { width: Math.round(fillPct) + '%' } }),
                overSpanPct > 0
                  ? h('div', {
                      className: 'dsh-lm-ctx-over',
                      'data-role': 'ctx-over-zone',
                      style: { left: Math.round(overStartPct * 10) / 10 + '%', width: Math.round(overSpanPct * 10) / 10 + '%' },
                    })
                  : null,
                extSpanPct > 0
                  ? h('div', {
                      className: 'dsh-lm-ctx-ext',
                      'data-role': 'ctx-ext-zone',
                      style: { left: Math.round(nativePosPct * 10) / 10 + '%', width: Math.round(extSpanPct * 10) / 10 + '%' },
                    })
                  : null,
              ),
              customMarkPct !== null
                ? h('span', {
                    className: 'dsh-lm-ctx-custom-mark',
                    'data-role': 'ctx-custom-mark',
                    style: { left: Math.round(customMarkPct * 10) / 10 + '%' },
                    title: '自定义值 ' + formatContext(draftValue) + '（' + formatTokens(draftValue) + ' tokens）',
                  })
                : null,
              h('input', {
                id: 'local-models-ctx-' + model.key,
                'data-tiers': tiers.join(','),
                type: 'range',
                step: 0.001,
                min: 0,
                max: Math.max(1, tierCount - 1),
                value: String(sliderPos),
                title: '拖动吸附到 ' + tierCount + ' 个档位（' + formatContext(tiers[0]) + '–' + formatContext(tiers[tierCount - 1]) + '）；自定义值按相邻档位显示落点',
                'aria-label': '上下文长度档位',
                'aria-valuetext': draftValue === null ? '' : formatContext(draftValue) + '（' + formatTokens(draftValue) + ' tokens）',
                className: 'dsh-lm-range' + (busyAny ? ' is-disabled' : ''),
                disabled: busyAny,
                onMouseEnter: () => setCtxHot(true),
                onMouseLeave: () => setCtxHot(false),
                onFocus: () => setCtxHot(true),
                onBlur: () => setCtxHot(false),
                onChange: (event) => {
                  const index = Math.round(Number(event && event.target ? event.target.value : NaN))
                  if (Number.isInteger(index) && tiers[index] !== undefined) setCtxTier(tiers[index])
                },
              }),
              h(
                'div',
                { className: 'dsh-lm-ctx-ticks' },
                tiers.map((tier, idx) => {
                  const isAnchor = CONTEXT_ANCHORS.indexOf(tier) >= 0
                  const isExt = nativeContext !== null && tier > nativeContext
                  const isOver = fitMax !== null && fitMax >= 0 && tier > fitMax
                  const isHardOver = isOver && fitMax !== null && tier > fitMax + CONTEXT_OVER_STEP
                  const isFit = fitAligned !== null && tier === fitAligned
                  const isNative = nativeContext !== null && tier === nativeContext
                  const isCurrent = currentTierIndex === idx
                  const labelHere = labelIndexes.has(idx)
                  const pct = Math.round((idx / Math.max(1, tierCount - 1)) * 10000) / 100
                  return h(
                    'button',
                    {
                      key: 'tick:' + tier,
                      type: 'button',
                      className:
                        'dsh-lm-ctx-tick dsh-lm-ctx-tick-btn' +
                        (draftValue !== null && tier <= draftValue ? ' is-on' : '') +
                        (isCurrent ? ' is-current' : '') +
                        (isExt ? ' is-ext' : '') +
                        (isOver ? ' is-over' : '') +
                        (isHardOver ? ' is-hard-over' : '') +
                        (isFit ? ' is-fit' : '') +
                        (isNative ? ' is-native' : ''),
                      style: { left: pct + '%' },
                      ...(isAnchor ? { 'data-role': 'ctx-anchor', 'data-tokens': tier } : {}),
                      disabled: busyAny,
                      title:
                        '档位 ' + (idx + 1) + '/' + tierCount + ' · ' + formatContext(tier) + '（' + formatTokens(tier) + ' tokens）' +
                        (isFit ? ' · 推荐最大（按可用显存反推）' : '') +
                        (isHardOver ? ' · 超出可用显存' : isOver ? ' · 接近可用上限（2K 内）' : '') +
                        (isExt ? ' · 扩展档（超出原生上下文）' : '') +
                        (isNative ? ' · 原生上限' : ''),
                      'aria-label': '设为 ' + formatContext(tier),
                      onClick: () => setCtxTier(tier),
                    },
                    h('span', { className: 'dsh-lm-ctx-tick-dot' }),
                    labelHere
                      ? h('span', { className: 'dsh-lm-ctx-tick-label' }, formatContext(tier))
                      : h('span', { className: 'dsh-lm-ctx-tick-mini' }),
                  )
                }),
              ),
            ),
            h(
              'div',
              { className: 'dsh-lm-muted dsh-lm-ctx-preview', 'aria-live': 'polite' },
              ctxHot && draftValue !== null && estKvMiB !== null && estTotalMiB !== null && budgetInfo && budgetInfo.freeMiB !== null
                ? h(
                    'span',
                    { 'data-role': 'ctx-preview-note' },
                    (changed ? '未保存预估：按 ' : '当前预估：按 ') + formatContext(draftValue) + '（' + formatTokens(draftValue) + '）计算，KV 约 ' + estKvMiB +
                      ' MiB · 总预计 ' + estTotalMiB + ' / 空闲 ' + budgetInfo.freeMiB + ' MiB' + (changed ? '；保存后生效。' : '。'),
                  )
                : null,
            ),
            h(
              'div',
              { className: 'dsh-lm-ctx-foot' },
              h(
                'span',
                { className: 'dsh-lm-muted', 'data-role': 'ctx-range-note' },
                currentTierIndex >= 0
                  ? '档位 ' + (currentTierIndex + 1) + '/' + tierCount + '（' + formatContext(tiers[0]) + '–' + formatContext(tiers[tierCount - 1]) + '）'
                  : (draftIsCustom ? '自定义值 · 不在 ' + tierCount + ' 档内' : '未设置'),
              ),
              h(
                'span',
                { className: 'dsh-lm-muted', 'data-role': 'ctx-recommend-note' },
                recommendedValue !== null
                  ? '推荐最大 ' + formatContext(recommendedValue)
                  : (fitMax !== null && fitMax < CONTEXT_MIN ? '可用显存不足以容纳 4K 上下文' : '未探测到可用显存'),
              ),
              h(
                'label',
                { className: 'dsh-lm-ctx-custom' },
                h('span', { className: 'dsh-lm-muted' }, '自定义'),
                h('input', {
                  id: 'local-models-ctx-custom-' + model.key,
                  type: 'number',
                  min: CONTEXT_MIN,
                  max: CONTEXT_MAX,
                  step: CONTEXT_STEP,
                  value: draftValue === null ? '' : String(draftValue),
                  placeholder: '默认 ' + CONTEXT_DEFAULT + '（256 步进）',
                  'aria-label': '自定义上下文 tokens',
                  disabled: busyAny,
                  title: '范围 ' + CONTEXT_MIN + '–' + CONTEXT_MAX + '，按 ' + CONTEXT_STEP + ' 对齐；可输入任意值（不吸附档位），输入后进入「未保存改动」，点「保存」生效',
                  className: 'dsh-lm-input' + (busyAny ? ' is-disabled' : ''),
                  onChange: (event) => {
                    const raw = event && event.target ? String(event.target.value) : ''
                    if (raw.trim() === '') {
                      setCtxConfirmKey(null)
                      setDrafts((prev) => ({ ...(prev || {}), [model.key]: '' }))
                      return
                    }
                    const next = normalizeContextWindow(raw)
                    if (next === null) return
                    setCtxTier(next)
                  },
                }),
                h('span', { className: 'dsh-lm-muted' }, 'tokens'),
              ),
            ),
            overFit
              ? h(
                  'div',
                  { className: 'dsh-lm-warn-text', 'data-role': 'ctx-fit-warn' },
                  hardOverFit
                    ? '当前值 ' + formatContext(draftValue) + ' 超出可用显存反推上限 ' + formatContext(fitAligned !== null ? fitAligned : fitMax) +
                      (estTotalMiB !== null && budgetInfo && budgetInfo.freeMiB !== null ? '（预计超出 ' + (estTotalMiB - budgetInfo.freeMiB) + ' MiB）' : '') +
                      '；保存后无法直接启动。'
                    : '当前值 ' + formatContext(draftValue) + ' 超过推荐最大 ' + formatContext(fitAligned !== null ? fitAligned : fitMax) +
                      '（2K 内），显存可能紧张；建议退回推荐值。',
                )
              : null,
            overNative
              ? h(
                  'div',
                  { className: 'dsh-lm-warn-text', 'data-role': 'ctx-native-warn' },
                  '当前档位 ' + formatContext(draftValue) + ' 超过模型原生上下文 ' + formatContext(nativeContext) +
                    '（扩展模式）；显存占用会继续增加，输出质量也可能下降。',
                )
              : null,
            ctxBelowMaxTokens
              ? h(
                  'div',
                  { className: 'dsh-lm-warn-text', 'data-role': 'ctx-max-output-warn' },
                  '上下文 ' + formatContext(draftValue) + ' 仅够当前最大输出（' + model.maxTokens + ' tokens），没有空间容纳提示词与工具定义；建议提高到 8K 以上，或到高级设置调低最大输出。',
                )
              : null,
          ),
          h(ModelAdvancedEditor, {
            key: 'adv:' + model.key,
            model,
            form: advFormOf(model),
            busyAny,
            onChange: (nextForm) => setAdvForms((prev) => ({ ...(prev || {}), [model.key]: nextForm })),
            onSave: (patch) => onSaveAdvanced(model, patch),
          }),
          runtime.lastError
            ? h('div', { className: 'dsh-lm-error-text' }, '最近错误：' + runtime.lastError)
            : null,
        )
      }

      // ---------- 渲染：白名单卡片（工具 / 说明段共用） ----------
      const renderWhitelistCard = (kind) => {
        if (!wlModelId || !wlModel) return null
        const isTool = kind === 'tool'
        const selectedNames = isTool ? wlDraft.allow : wlDraft.keepMeta
        const selectedSet = new Set(selectedNames)
        const catalogItems = isTool ? catalog.tools : catalog.sections
        const catalogNames = new Set(catalogItems.map((item) => item.name))
        const missingItems = selectedNames
          .filter((name) => !catalogNames.has(name))
          .map((name) => (isTool
            ? { name, zh: '当前环境没有此工具（已失效）', sourceId: MISSING_GROUP_ID, sourceLabel: '已选', kind: 'plugin', installed: false, visible: false, locked: false, missing: true }
            : { name, zh: '当前环境没有此说明段（已失效）', sourceId: MISSING_GROUP_ID, sourceLabel: '已选', kind: 'plugin', chars: 0, text: '', missing: true }))
        const removeMissing = () => {
          if (missingItems.length === 0) return
          const dead = new Set(missingItems.map((item) => item.name))
          if (isTool) mutateWl((cur) => ({ ...cur, allow: cur.allow.filter((name) => !dead.has(name)) }))
          else mutateWl((cur) => ({ ...cur, keepMeta: cur.keepMeta.filter((name) => !dead.has(name)) }))
        }
        const allItems = [...catalogItems, ...missingItems]
        const groups = groupItems(allItems)
        const usedGroups = groups.filter((group) => group.items.length > 0)
        const realGroupCount = usedGroups.filter((group) => group.sourceId !== MISSING_GROUP_ID).length
        const query = (isTool ? toolQuery : sectionQuery).trim().toLowerCase()
        const searching = query.length > 0
        const itemMatches = (item) => {
          if (isTool && onlyChecked && !selectedSet.has(item.name)) return false
          if (!searching) return true
          return item.name.toLowerCase().includes(query) ||
            (item.zh || '').toLowerCase().includes(query) ||
            (item.sourceId || '').toLowerCase().includes(query) ||
            (item.sourceLabel || '').toLowerCase().includes(query)
        }
        const visibleGroups = []
        for (const group of usedGroups) {
          const matched = group.items.filter(itemMatches)
          if (matched.length === 0) continue
          visibleGroups.push({ group, matched })
        }
        const groupKeyOf = (group) => kind + ':' + group.sourceId
        const defaultCollapsedFor = (group, index) => {
          if (group.sourceId === MISSING_GROUP_ID) return false
          return index !== 0
        }
        const isCollapsedFor = (group, index) => {
          if (searching) return false
          const value = collapsed[groupKeyOf(group)]
          return value === undefined ? defaultCollapsedFor(group, index) : value === true
        }
        const toggleGroup = (group, index) => {
          if (searching) return
          const key = groupKeyOf(group)
          const current = isCollapsedFor(group, index)
          setCollapsed((prev) => ({ ...prev, [key]: !current }))
        }
        const setAllCollapsed = (value) => {
          setCollapsed((prev) => {
            const next = { ...prev }
            for (const group of usedGroups) next[groupKeyOf(group)] = value
            return next
          })
        }
        const allCollapsedNow = usedGroups.length > 0 && usedGroups.every((group, index) => isCollapsedFor(group, index))
        const applyGroupCheck = (group, checked) => {
          if (isTool) setGroupTools(group.items, checked)
          else setGroupSections(group.items, checked)
        }
        const renderItems = (items) => {
          if (isTool) {
            return h('div', { className: 'dsh-lm-tools-grid' }, items.map((item) => {
              const on = selectedSet.has(item.name)
              const locked = item.locked === true
              return h(
                'label',
                {
                  key: item.name,
                  className: 'dsh-lm-tool' + (on ? ' is-on' : '') + (locked ? ' is-locked' : ''),
                  title: item.name + (item.zh ? ' — ' + item.zh : ''),
                  'data-tool': item.name,
                },
                h('input', {
                  type: 'checkbox',
                  checked: locked ? true : on,
                  disabled: busyAny || locked,
                  'aria-label': '允许工具：' + item.name,
                  onChange: (event) => setToolChecked(item.name, !!(event && event.target && event.target.checked)),
                }),
                h(
                  'span',
                  { className: 'dsh-lm-tool-body' },
                  h(
                    'span',
                    { className: 'dsh-lm-tool-line' },
                    h('code', null, item.name),
                    locked ? h('span', { className: 'dsh-lm-tag' }, '宿主自注册 · 不可移除', lockIcon()) : null,
                  ),
                  item.zh ? h('span', { className: 'dsh-lm-zh' }, item.zh) : null,
                ),
              )
            }))
          }
          return h('div', { className: 'dsh-lm-sec-grid' }, items.map((item) => {
            const on = selectedSet.has(item.name)
            const text = typeof item.text === 'string' ? item.text : ''
            const hasPreview = !item.missing && (item.chars > 0 || text.length > 0)
            return h(
              'div',
              {
                key: item.name,
                className: 'dsh-lm-sec-row' + (on ? ' is-on' : ''),
                title: item.name + (item.zh ? ' — ' + item.zh : ''),
                'data-section': item.name,
              },
              h(
                'label',
                { className: 'dsh-lm-sec-label' },
                h('input', {
                  type: 'checkbox',
                  checked: on,
                  disabled: busyAny,
                  'aria-label': '保留说明段：' + item.name,
                  onChange: (event) => setSectionChecked(item.name, !!(event && event.target && event.target.checked)),
                }),
                h('code', null, item.name),
                item.zh ? h('span', { className: 'dsh-lm-zh' }, item.zh) : null,
                item.chars > 0 ? h('span', { className: 'dsh-lm-sec-chars' }, item.chars + ' 字') : null,
              ),
              hasPreview
                ? h('button', {
                    type: 'button',
                    className: 'dsh-lm-sec-preview',
                    title: '预览该说明段的原文（置空前采集）',
                    'data-preview': item.name,
                    onClick: () => setPreviewSection({ name: item.name, zh: item.zh || '', chars: item.chars || 0, text }),
                  }, '预览')
                : item.missing
                  ? null
                  : h('span', {
                      className: 'dsh-lm-sec-empty',
                      'data-empty-section': item.name,
                      title: '条件性 / 动态说明段：本次拼装时宿主未产出正文（例如未进入计划模式、未配置 MCP 服务器、对应工具未启用）',
                    }, '本次为空'),
            )
          }))
        }
        const groupNodes = visibleGroups.map(({ group, matched }, index) => {
          const collapsedNow = isCollapsedFor(group, index)
          const selectedInGroup = group.items.filter((item) => selectedSet.has(item.name)).length
          const checkable = group.items.filter((item) => !item.locked)
          const selectedCheckable = checkable.filter((item) => selectedSet.has(item.name)).length
          const allOn = checkable.length > 0 && selectedCheckable === checkable.length
          const someOn = selectedCheckable > 0
          const indeterminate = someOn && !allOn
          const stateAttr = allOn ? 'all' : indeterminate ? 'some' : 'none'
          const dotClass = 'dsh-lm-dot ' + (group.kind === 'native' ? 'native' : 'third')
          return h(
            'div',
            {
              key: kind + ':' + group.sourceId,
              className: 'dsh-lm-group' + (collapsedNow ? ' is-collapsed' : ''),
              'data-group': group.sourceId,
              'data-kind': kind,
            },
            h(
              'div',
              { className: 'dsh-lm-group-head' },
              h(
                'button',
                {
                  type: 'button',
                  className: 'dsh-lm-group-toggle',
                  'aria-expanded': !collapsedNow,
                  title: group.sourceLabel || group.sourceId,
                  onClick: () => toggleGroup(group, index),
                },
                h('span', { className: 'dsh-lm-chevron' }, '▸'),
                h('span', { className: dotClass, 'aria-hidden': 'true' }),
                h('span', { className: 'dsh-lm-group-title' + (group.kind === 'native' ? ' native' : '') }, group.sourceId),
              ),
              h(
                'label',
                {
                  className: 'dsh-lm-group-check',
                  title: '整组全选 / 清空',
                  'data-state': stateAttr,
                  'data-group-check': group.sourceId,
                },
                h('input', {
                  type: 'checkbox',
                  checked: allOn,
                  disabled: busyAny || checkable.length === 0,
                  'aria-label': '整组全选：' + group.sourceId,
                  ref: (node) => {
                    if (node && typeof node === 'object') node.indeterminate = indeterminate
                  },
                  onChange: (event) => applyGroupCheck(group, !!(event && event.target && event.target.checked)),
                }),
              ),
              group.sourceId === MISSING_GROUP_ID && selectedInGroup > 0
                ? uiButton('移除失效项', removeMissing, { small: true, title: '把这些当前环境不存在的工具从白名单中移除（保存白名单后写入配置）' })
                : null,
              h('span', { className: 'dsh-lm-group-count' }, selectedInGroup + ' / ' + group.items.length),
            ),
            h('div', { className: 'dsh-lm-group-body' }, renderItems(matched)),
          )
        })

        const cardId = isTool ? 'local-models-tools-card' : 'local-models-sections-card'
        const title = isTool ? '允许的工具' : '保留的说明段'
        const hintText = isTool
          ? '按模型限制可见工具；组头复选框可整组全选 / 清空；工具自带的说明段（单个或共享的 tool:* 段）会随勾选自动保留 / 撤回，不在说明段卡片里单独列出'
          : '插件独立注册到系统提示词的说明段；取消勾选 = 置空文本撤回；点「预览」看采集到的原文；工具说明段（tool:*）已和工具绑定，不在本卡列出'
        const userPresets = isTool ? whitelist.toolPresets : whitelist.sectionPresets
        const builtins = isTool ? TOOL_PRESETS : SECTION_PRESETS
        let hintNode = null
        if (isTool && catalog.tools.length === 0) {
          hintNode = h('div', { className: 'dsh-lm-empty-hint', 'data-role': 'tool-catalog-hint' },
            '尚未采集到工具清单：点击「刷新」重试。')
        } else if (!isTool && catalog.sections.length === 0) {
          hintNode = h('div', { className: 'dsh-lm-empty-hint', 'data-role': 'section-catalog-hint' },
            '尚未采集到说明段清单：先用本地模型发一条消息，再点「刷新」。')
        }

        const presetEditorNode = presetEditor && presetEditor.kind === kind
          ? h(
              'div',
              { className: 'dsh-lm-row' },
              h(
                'span',
                { className: 'dsh-lm-preset-edit' },
                h('input', {
                  id: 'local-models-preset-name',
                  type: 'text',
                  className: 'dsh-lm-preset-input',
                  value: presetEditor.name,
                  maxLength: PRESET_NAME_MAX,
                  placeholder: '预设名称（最多 32 字）',
                  'aria-label': '预设名称',
                  onChange: (event) => {
                    const value = event && event.target ? event.target.value : ''
                    setPresetEditor((prev) => (prev ? { ...prev, name: value } : prev))
                  },
                }),
                uiButton('保存预设', submitPresetEditor, { small: true, variant: 'primary' }),
                uiButton('取消', () => setPresetEditor(null), { small: true }),
              ),
            )
          : null

        const menuKey = 'preset:' + kind
        const menuOpen = openMenu === menuKey
        const presetMenu = h(
          'div',
          { className: 'dsh-lm-menu-wrap', onClick: stopMenuClick },
          uiButton('预设 ▾', () => setOpenMenu(menuOpen ? null : menuKey), {
            small: true,
            title: '预设组合：应用、另存、重命名或删除；恢复默认也在这里',
          }),
          menuOpen
            ? h(
                'div',
                { className: 'dsh-lm-menu', role: 'menu' },
                h('div', { className: 'dsh-lm-menu-label' }, '内置预设'),
                builtins.map((preset) => h(
                  'button',
                  {
                    key: 'builtin:' + preset.name,
                    type: 'button',
                    role: 'menuitem',
                    className: 'dsh-lm-menu-item',
                    'data-preset-name': preset.name,
                    onClick: () => {
                      setOpenMenu(null)
                      if (isTool) applyToolPreset(preset)
                      else applySectionPreset(preset)
                    },
                  },
                  preset.name,
                )),
                userPresets.length > 0 ? h('div', { className: 'dsh-lm-menu-sep' }) : null,
                userPresets.length > 0 ? h('div', { className: 'dsh-lm-menu-label' }, '我的预设') : null,
                userPresets.map((preset) => h(
                  'div',
                  { key: 'user:' + preset.id, className: 'dsh-lm-menu-item' },
                  h('button', {
                    type: 'button',
                    role: 'menuitem',
                    className: 'dsh-lm-menu-apply',
                    'data-preset-name': preset.name,
                    onClick: () => {
                      setOpenMenu(null)
                      if (isTool) applyToolPreset(preset)
                      else applySectionPreset(preset)
                    },
                  }, preset.name),
                  h('button', {
                    type: 'button',
                    className: 'dsh-lm-menu-icon',
                    title: '重命名预设：' + preset.name,
                    'aria-label': '重命名预设：' + preset.name,
                    onClick: () => {
                      setOpenMenu(null)
                      openPresetEditor(kind, 'rename', preset)
                    },
                  }, '✎'),
                  h('button', {
                    type: 'button',
                    className: 'dsh-lm-menu-icon',
                    title: '删除预设：' + preset.name,
                    'aria-label': '删除预设：' + preset.name,
                    onClick: () => {
                      setOpenMenu(null)
                      deletePreset(kind, preset)
                    },
                  }, '×'),
                )),
                h('div', { className: 'dsh-lm-menu-sep' }),
                h('button', {
                  type: 'button',
                  role: 'menuitem',
                  className: 'dsh-lm-menu-item',
                  onClick: () => {
                    setOpenMenu(null)
                    openPresetEditor(kind, 'create', null)
                  },
                }, '＋ 保存当前为预设…'),
                isTool
                  ? h('button', {
                      type: 'button',
                      role: 'menuitem',
                      className: 'dsh-lm-menu-item danger',
                      onClick: () => {
                        setOpenMenu(null)
                        mutateWl((cur) => ({ ...cur, allow: [] }))
                      },
                    }, '清空全部勾选')
                  : null,
                h('div', { className: 'dsh-lm-menu-sep' }),
                h('button', {
                  type: 'button',
                  role: 'menuitem',
                  className: 'dsh-lm-menu-item danger',
                  onClick: () => {
                    setOpenMenu(null)
                    onResetWhitelist()
                  },
                }, '恢复默认（删除此模型覆盖）'),
              )
            : null,
        )

        const searchRow = h(
          'div',
          { className: 'dsh-lm-row' },
          h('input', {
            id: 'local-models-' + kind + '-search',
            type: 'text',
            className: 'dsh-lm-input dsh-lm-grow',
            value: isTool ? toolQuery : sectionQuery,
            placeholder: isTool
              ? '搜索工具名或中文释义，例如 read / 读取 / 浏览器'
              : '搜索说明段，例如 identity / 身份 / file',
            'aria-label': isTool ? '搜索工具' : '搜索说明段',
            onChange: (event) => {
              const value = event && event.target ? event.target.value : ''
              if (isTool) setToolQuery(value)
              else setSectionQuery(value)
            },
          }),
          h('span', { className: 'dsh-lm-muted' }, '共 ' + catalogItems.length + ' 项 · ' + realGroupCount + ' 个来源'),
          isTool
            ? uiButton(onlyChecked ? '显示全部工具' : '只看已勾选', () => setOnlyChecked((prev) => !prev), { small: true })
            : null,
          uiButton(allCollapsedNow ? '全部展开' : '全部折叠', () => setAllCollapsed(!allCollapsedNow), { small: true }),
        )

        return h(
          'div',
          { key: 'whitelist-' + kind, className: 'dsh-lm-card', id: cardId },
          h(
            'div',
            { className: 'dsh-lm-card-head' },
            h('h3', { className: 'dsh-lm-title' }, title),
            h('span', { className: 'dsh-lm-pill info', 'data-role': kind + '-model-chip' }, wlModel.label),
            h('span', { className: 'dsh-lm-grow' }),
            presetMenu,
            h('button', { type: 'button', className: 'dsh-lm-hint', title: hintText, 'aria-label': hintText }, 'i'),
            h('span', { className: 'dsh-lm-pill ok', 'data-role': kind + '-summary' }, '已选 ' + selectedSet.size + ' 项'),
          ),
          presetEditorNode,
          hintNode,
          searchRow,
          groupNodes,
        )
      }

      const header = h(
        'div',
        { className: 'dsh-lm-header' },
        h(
          'div',
          { className: 'dsh-lm-header-main' },
          h('h2', { className: 'dsh-lm-h1' }, '本地模型'),
          h('p', { className: 'dsh-lm-sub' }, 'llama.cpp 引擎与本地 GGUF 模型'),
        ),
        offline ? h('span', { className: 'dsh-lm-offline' }, '连接中断，正在重试…') : null,
        uiButton(busy === 'reload' ? '刷新中…' : '刷新', onRefresh, {
          disabled: busyAny,
          title: '重新读取本地模型状态、显存探测与工具清单；工具清单需发送一条本地模型消息后才会更新',
        }),
      )

      const engineCard = engine === null
        ? null
        : (() => {
            const normPath = (value) => String(value || '').replace(/\\/g, '/').toLowerCase()
            const activeManaged = (engine.managed || []).find((item) => normPath(item.exePath) === normPath(engine.path))
            return h(
            'div',
            { className: 'dsh-lm-card' },
            h(
              'div',
              { className: 'dsh-lm-row' },
              h('span', { className: 'dsh-lm-label' }, '当前实际生效引擎'),
              pill(
                !engine.path
                  ? '未设置'
                  : activeManaged
                    ? '托管 · ' + (activeManaged.label || activeManaged.backend)
                    : '自定义路径',
                !engine.path ? 'warning' : activeManaged ? 'success' : 'info',
              ),
              h('span', { className: 'dsh-lm-path dsh-lm-grow', title: engine.path || '' }, engine.path || '(未设置)'),
              engine.exists ? pill('正常', 'success') : pill('未找到', 'danger'),
              uiButton(engineJobActive ? '查看下载进度' : '下载引擎', openDownload, {
                small: true,
                title: '下载并安装 llama.cpp 引擎（需确认后才会开始）',
              }),
            ),
            h(
              'div',
              { className: 'dsh-lm-row' },
              h('span', { className: 'dsh-lm-muted' }, '自定义引擎路径（可选）'),
              h('input', {
                id: 'local-models-engine-path',
                type: 'text',
                value: engineDraft,
                disabled: busyAny,
                className: 'dsh-lm-input dsh-lm-engine-path dsh-lm-grow' + (busyAny ? ' is-disabled' : ''),
                'aria-label': '自定义 llama-server.exe 路径',
                title: '普通用户使用托管引擎即可；仅在需要自定义二进制时填写',
                onChange: (event) => {
                  engineDirtyRef.current = true
                  setEngineDraft(event && event.target ? event.target.value : '')
                },
              }),
            ),
            h(
              'div',
              { className: 'dsh-lm-muted' },
              data.gpu
                ? '设备：' + (data.gpu.name || '未知设备') +
                  (data.gpu.totalMiB !== null ? ' · 总计 ' + data.gpu.totalMiB + ' MiB' : '') +
                  (data.gpu.freeMiB !== null ? ' · 空闲 ' + data.gpu.freeMiB + ' MiB' : '') +
                  (engine.runningModelId ? ' · 当前接管：' + engine.runningModelId : '')
                : '设备：未探测到显存信息' + (engine.runningModelId ? ' · 当前接管：' + engine.runningModelId : ''),
            ),
            h(
              'div',
              { className: 'dsh-lm-engine-more' },
              h('div', { className: 'dsh-lm-muted' }, '托管引擎'),
              engine.managed.length > 0
                ? engine.managed.map((item) => h(
                    'div',
                    { key: item.dirName || item.backend, className: 'dsh-lm-managed' },
                    h('span', { className: 'dsh-lm-dot ' + (item.valid ? 'native' : 'third'), 'aria-hidden': 'true' }),
                    h('span', { className: 'dsh-lm-label' }, item.label || item.backend),
                    h('span', { className: 'dsh-lm-path dsh-lm-grow' }, item.dir || ''),
                    pill(item.valid ? '可用' : '不完整', item.valid ? 'success' : 'warning'),
                    item.installedAt ? h('span', { className: 'dsh-lm-muted' }, formatDateTime(item.installedAt)) : null,
                  ))
                : h('div', { className: 'dsh-lm-muted' }, '还没有托管引擎；当前使用上方「引擎路径」的 llama.cpp'),
            ),
            h(
              'div',
              { className: 'dsh-lm-settings' },
              h(
                'div',
                { className: 'dsh-lm-settings-head' },
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'dsh-lm-settings-toggle',
                    'aria-expanded': engineSettingsOpen,
                    onClick: () => setEngineSettingsOpen((prev) => !prev),
                  },
                  (engineSettingsOpen ? '▾ ' : '▸ ') + '引擎与运行设置',
                ),
                h('span', { className: 'dsh-lm-muted' }, '首条消息自动启动 · 空闲卸载'),
                h('span', { className: 'dsh-lm-grow' }),
                uiButton(busy === 'settings' ? '保存中…' : '保存', onSaveSettings, {
                  variant: 'primary',
                  small: true,
                  disabled: busyAny,
                  title: '保存引擎路径、自动启动与空闲卸载设置',
                }),
              ),
              engineSettingsOpen
                ? h(
                    'div',
                    { className: 'dsh-lm-settings-body' },
                    h(
                      'div',
                      { className: 'dsh-lm-row' },
                      h(
                        'label',
                        { className: 'dsh-lm-check' },
                        h('input', {
                          id: 'local-models-auto-start',
                          type: 'checkbox',
                          checked: autoStartDraft,
                          disabled: busyAny,
                          onChange: (event) => {
                            autoStartDirtyRef.current = true
                            setAutoStartDraft(!!(event && event.target && event.target.checked))
                          },
                        }),
                        h('span', null, '首条消息自动启动模型'),
                      ),
                    ),
                    h(
                      'div',
                      { className: 'dsh-lm-row' },
                      h('label', { className: 'dsh-lm-label', htmlFor: 'local-models-idle-minutes' }, '空闲卸载'),
                      h('input', {
                        id: 'local-models-idle-minutes',
                        type: 'number',
                        step: 1,
                        min: 0,
                        value: idleDraft,
                        title: '空闲超过该时长后自动停止引擎进程；0 表示不自动卸载',
                        className: 'dsh-lm-input narrow' + (busyAny ? ' is-disabled' : ''),
                        disabled: busyAny,
                        onChange: (event) => {
                          idleDirtyRef.current = true
                          setIdleDraft(event && event.target ? event.target.value : '')
                        },
                      }),
                      h('span', { className: 'dsh-lm-muted' }, '分钟'),
                      h('span', { className: 'dsh-lm-muted' }, '空闲超过该时长后自动停止引擎进程；0 表示不自动卸载'),
                    ),
                  )
                : null,
            ),
          )
          })()

      const presetInfo = data && data.preset ? data.preset : null
      const presetCard = presetInfo === null
        ? null
        : h(
            'div',
            { className: 'dsh-lm-card', id: 'local-models-preset-card' },
            h(
              'div',
              { className: 'dsh-lm-row' },
              h('span', { className: 'dsh-lm-label' }, '「' + (presetInfo.name || '本地模型') + '」会话 preset'),
              pill(presetInfo.registered ? '已注册' : '未注册', presetInfo.registered ? 'success' : 'warning'),
            ),
            h(
              'div',
              { className: 'dsh-lm-muted', 'data-role': 'preset-note' },
              presetInfo.registered
                ? '插件已注册「本地模型」preset，并按当前配置里的每个本地模型自动生成压缩策略（headroomTokens / maxTokens）。新建或空白会话选中本地模型（local-native）时会自动切到此 preset，切回云端模型时自动还原；不修改全局默认 preset。'
                : '插件未能注册会话 preset（需要 DSH 提供 agentPresets 服务）' + (presetInfo.error ? '：' + presetInfo.error : '') + '。',
            ),
          )

      const messageBar = message === null
        ? null
        : h(
            'div',
            {
              className: 'dsh-lm-banner ' + (message.tone === 'error' ? 'dsh-lm-banner-error' : 'dsh-lm-banner-success'),
              role: message.tone === 'error' ? 'alert' : 'status',
            },
            h('span', { className: 'dsh-lm-grow' }, message.text),
            h(
              'button',
              { type: 'button', className: 'dsh-lm-bar-close', onClick: () => setMessage(null), 'aria-label': '关闭提示' },
              '关闭',
            ),
          )

      const loadingBlock = data === null && loading
        ? h('div', { className: 'dsh-lm-card dsh-lm-center' }, h('span', { className: 'dsh-lm-muted' }, '正在读取本地模型状态…'))
        : null

      const emptyBlock = data !== null && models.length === 0
        ? h(
            'div',
            { className: 'dsh-lm-card dsh-lm-center' },
            h('div', { className: 'dsh-lm-empty-title' }, '还没有配置模型'),
            h(
              'div',
              { className: 'dsh-lm-muted' },
              '还没有模型：点下方「导入 / 新增模型」添加 GGUF 或 Ollama 模型，或点「刷新」重新读取配置。',
            ),
            uiButton('导入 / 新增模型', openImport, {
              variant: 'primary',
              disabled: busyAny,
              title: '打开导入向导：本机 GGUF 文件或从 Ollama 导入',
            }),
            uiButton(busy === 'reload' ? '刷新中…' : '刷新', onRefresh, {
              disabled: busyAny,
              title: '重新读取本地模型状态、显存探测与工具清单；工具清单需发送一条本地模型消息后才会更新',
            }),
          )
        : null

      const modelsRow = models.length > 0
        ? h(
            'div',
            { className: 'dsh-lm-models-row' },
            models.map((model) => {
              const active = selectedModel !== null && selectedModel.key === model.key
              const stateLabel = RUNTIME_LABELS[model.runtime.state] || (model.runtime.state ? model.runtime.state : '未知')
              const stateTone = RUNTIME_TONES[model.runtime.state] || 'neutral'
              const estimated = model.budget ? finiteNumber(model.budget.estimatedMiB) : null
              const measured = model.budget && model.budget.running === true
                ? finiteNumber(model.budget.measuredTotalMiB)
                : null
              const budgetLabel = model.budget && model.budget.running === true
                ? (measured !== null ? '实测占用 ' + measured + ' MiB' : '运行中 · 不做预计')
                : (estimated !== null ? '预计 ' + estimated + ' MiB' : '显存未知')
              const fits = model.budget ? model.budget.fits : null
              return h(
                'button',
                {
                  key: model.key,
                  type: 'button',
                  className: 'dsh-lm-model-tile' + (active ? ' is-active' : '') + (fits === false ? ' is-over' : ''),
                  'data-model-id': model.id || model.key,
                  'aria-pressed': active,
                  title: fits === false ? overBudgetMessage(model.budget.estimatedMiB, model.budget.freeMiB) : undefined,
                  onClick: () => {
                    guardAction('切换模型', () => {
                      if (model.id) {
                        setSelectedModelId(model.id)
                        setPresetEditor(null)
                      }
                    })
                  },
                },
                h(
                  'span',
                  { className: 'dsh-lm-tile-head' },
                  h('span', { className: 'dsh-lm-name', title: model.name }, model.name),
                  fits === false
                    ? pill('超限', 'danger')
                    : fits === true
                      ? pill('可容纳', 'info')
                      : null,
                ),
                h(
                  'span',
                  { className: 'dsh-lm-tile-meta' },
                  pill(stateLabel, stateTone),
                  model.id ? h('code', { className: 'dsh-lm-id' }, model.id) : null,
                ),
                h('span', { className: 'dsh-lm-muted dsh-lm-tile-stat', title: formatContext(model.contextWindow) + ' · ' + budgetLabel }, formatContext(model.contextWindow) + ' · ' + budgetLabel),
              )
            }),
            h(
              'button',
              {
                type: 'button',
                className: 'dsh-lm-tile-add',
                onClick: openImport,
                disabled: busyAny,
                title: '导入 GGUF / Ollama 模型到插件模型库',
              },
              '＋ 新增 / 导入',
            ),
          )
        : null

      const detailBlock = selectedModel !== null ? renderDetail(selectedModel) : null

      const whitelistCards = data !== null && wlModelId
        ? [renderWhitelistCard('tool'), renderWhitelistCard('section')]
        : []

      let statusText = ''
      let statusClass = 'dsh-lm-action-state'
      const selectedDirtyKinds = dirtyKindsFor(selectedModel)
      if (selectedDirtyKinds.length > 0) {
        statusText = '有未保存改动：' + selectedDirtyKinds.join('、')
        statusClass += ' is-dirty'
      } else if (wlModelId && savedAt[wlModelId]) {
        statusText = '已保存 · ' + (wlModel ? wlModel.label : wlModelId) + ' · ' + savedAt[wlModelId]
        statusClass += ' is-saved'
      } else if (catalog.updatedAt) {
        statusText = '采集于 ' + formatClock(catalog.updatedAt) + ' · 工具 ' + catalog.tools.length + ' 项 · 说明段 ' + catalog.sections.length + ' 项'
      } else {
        statusText = '尚未采集清单 · 点击「刷新」重试'
      }
      const saveDisabled = busyAny || !wlModelId || !wlDirty || wlDraft.allow.length === 0
      const actionBar = data !== null && wlModelId
        ? h(
            'div',
            { className: 'dsh-lm-action-bar' },
            uiButton(busy === 'whitelist-save' ? '保存中…' : '保存白名单', onSaveWhitelist, {
              variant: 'primary',
              disabled: saveDisabled,
              title: '保存当前模型的工具与说明段覆盖；保存后已打开的会话自动生效，无需重启 DSH',
            }),
            wlDraft.allow.length === 0
              ? h('span', { className: 'dsh-lm-warn-text', 'data-role': 'whitelist-empty-warning' }, '至少保留一个工具')
              : null,
            h('span', { className: statusClass, 'data-role': 'whitelist-status' }, statusText),
          )
        : null

      const previewModal = previewSection === null
        ? null
        : h(
            'div',
            {
              className: 'dsh-lm-modal-mask',
              onClick: (event) => {
                if (event.target === event.currentTarget) setPreviewSection(null)
              },
            },
            h(
              'div',
              {
                className: 'dsh-lm-modal',
                role: 'dialog',
                'aria-modal': 'true',
                'aria-label': '说明段预览：' + previewSection.name,
                'data-role': 'section-preview',
              },
              h(
                'div',
                { className: 'dsh-lm-modal-head' },
                h(
                  'div',
                  { className: 'dsh-lm-modal-title' },
                  h('code', null, previewSection.name),
                  previewSection.zh ? h('span', { className: 'dsh-lm-muted' }, previewSection.zh) : null,
                ),
                h('span', { className: 'dsh-lm-modal-meta' }, (previewSection.chars || previewSection.text.length) + ' 字'),
                h('button', { type: 'button', className: 'dsh-lm-btn sm', onClick: () => setPreviewSection(null) }, '关闭'),
              ),
              previewSection.text
                ? h('pre', { className: 'dsh-lm-modal-body' }, previewSection.text)
                : h('div', { className: 'dsh-lm-modal-empty' }, '尚未采集到该说明段的原文：用本地模型发一条消息后，再点「刷新」采集。'),
            ),
          )

      const downloadModal = !downloadOpen || engine === null
        ? null
        : h(
            'div',
            {
              className: 'dsh-lm-modal-mask',
              onClick: (event) => {
                if (event.target === event.currentTarget) setDownloadOpen(false)
              },
            },
            h(
              'div',
              {
                className: 'dsh-lm-modal',
                role: 'dialog',
                'aria-modal': 'true',
                'aria-label': '下载引擎',
                'data-role': 'engine-download',
              },
              h(
                'div',
                { className: 'dsh-lm-modal-head' },
                h(
                  'div',
                  { className: 'dsh-lm-modal-title' },
                  '下载并安装引擎',
                  h('span', { className: 'dsh-lm-muted' }, engineJob ? 'llama.cpp ' + (engineJob.version || '') + (engineJob.label ? ' · ' + engineJob.label : '') : 'llama.cpp 引擎'),
                ),
                engineJob ? h('span', { className: 'dsh-lm-modal-meta' }, JOB_LABELS[engineJob.state] || engineJob.state) : null,
                h('button', { type: 'button', className: 'dsh-lm-btn sm', onClick: () => setDownloadOpen(false) }, '关闭'),
              ),
              h(
                'div',
                { className: 'dsh-lm-modal-content' },
                engineJob && engineJob.state === 'done'
                  ? (() => {
                      const chosen = engine.backends.find((item) => item.id === engineJob.backend)
                      return h(
                        'div',
                        { className: 'dsh-lm-modal-body-col' },
                        h('div', { className: 'dsh-lm-banner dsh-lm-banner-success', 'data-role': 'engine-done' },
                          '引擎已就绪：' + (engineJob.exePath || engineJob.dir || '') +
                            (engineJob.enginePath ? '（已设为引擎路径）' : '（未覆盖现有引擎路径）') +
                            (engineJob.alreadyValid ? ' · 复用已有有效安装' : ''),
                        ),
                        h('div', { className: 'dsh-lm-muted' }, '后端：' + (chosen ? chosen.label : engineJob.backend) + ' · 目录：' + (engineJob.dir || '')),
                        h('div', { className: 'dsh-lm-foot' },
                          h('span', { className: 'dsh-lm-grow' }),
                          uiButton('完成', () => setDownloadOpen(false), { variant: 'primary' }),
                        ),
                      )
                    })()
                  : engineJob && (engineJobActive || engineJob.state === 'error')
                    ? (() => {
                        const percent = engineJob.percent === null ? 0 : engineJob.percent
                        const job = engineJob
                        return h(
                          'div',
                          { className: 'dsh-lm-modal-body-col' },
                          h(
                            'div',
                            { className: 'dsh-lm-row' },
                            h('span', { className: 'dsh-lm-label' }, String(percent) + '%'),
                            job.asset
                              ? h('span', { className: 'dsh-lm-muted dsh-lm-grow' }, '当前文件 ' + job.asset + ' · ' + formatBytes(job.received) + ' / ' + formatBytes(job.total))
                              : h('span', { className: 'dsh-lm-muted dsh-lm-grow' }, JOB_LABELS[job.state] || job.state),
                            job.state === 'downloading' && jobSpeed ? h('span', { className: 'dsh-lm-muted' }, '约 ' + jobSpeed) : null,
                          ),
                          h(
                            'div',
                            { className: 'dsh-lm-track' },
                            h('div', { className: 'dsh-lm-fill', style: { width: percent + '%' } }),
                          ),
                          h(
                            'div',
                            { className: 'dsh-lm-muted' },
                            '阶段：' + (JOB_LABELS[job.state] || job.state) +
                              ' · 已完成 ' + formatBytes(job.completedBytes) + ' / ' + formatBytes(job.totalBytes) +
                              (job.resumed ? ' · 已续传' : '') +
                              (job.direct ? ' · 直连' : ''),
                          ),
                          h('div', { className: 'dsh-lm-muted' }, '目标目录：' + (job.dir || ((engine.runtimeRoot || '') + (job.backend ? '\\\\' + job.backend : '')))),
                          job.state === 'error' && job.error
                            ? h(
                                'div',
                                { className: 'dsh-lm-banner dsh-lm-banner-error', role: 'alert', 'data-role': 'engine-error' },
                                (job.error.code ? '[' + job.error.code + '] ' : '') + job.error.message,
                              )
                            : null,
                          job.state === 'error'
                            ? h('div', { className: 'dsh-lm-muted' }, '可点「重试」重新下载（已下载部分会尝试续传）；若仍失败，也可把对应 zip 放到 ' + ((engine.runtimeRoot || '') + '/.downloads/') + ' 后重试，或改用其他后端。')
                            : h('div', { className: 'dsh-lm-muted' }, '下载期间可取消（已下载部分保留，下次可续传）；关闭弹窗不会中断下载，引擎卡会显示「查看下载进度」。'),
                          h(
                            'div',
                            { className: 'dsh-lm-foot' },
                            h('span', { className: 'dsh-lm-grow' }),
                            engineJobActive
                              ? uiButton('取消下载', cancelEngineInstall, { variant: 'danger', disabled: busyAny })
                              : uiButton('重试 ' + (job.label || job.backend), () => startEngineInstall(job.backend, job.version), { variant: 'primary', disabled: busyAny }),
                          ),
                        )
                      })()
                    : (() => {
                        const backends = engine.backends
                        const selected = backends.find((item) => item.id === downloadBackend) || backends[0] || null
                        return h(
                          'div',
                          { className: 'dsh-lm-modal-body-col' },
                          engineJob && engineJob.state === 'canceled'
                            ? h('div', { className: 'dsh-lm-muted' }, '上次下载已取消；可重新选择后端再开始（已下载部分会续传）。')
                            : null,
                          backends.length === 0
                            ? h('div', { className: 'dsh-lm-muted' }, '当前没有可用的引擎下载计划。')
                            : h(
                                'div',
                                { className: 'dsh-lm-backend-list' },
                                backends.map((backend) => h(
                                  'label',
                                  {
                                    key: backend.id,
                                    className: 'dsh-lm-backend' + (downloadBackend === backend.id ? ' is-on' : ''),
                                    'data-backend': backend.id,
                                  },
                                  h('input', {
                                    type: 'radio',
                                    name: 'engine-backend',
                                    checked: downloadBackend === backend.id,
                                    disabled: busyAny,
                                    onChange: () => setDownloadBackend(backend.id),
                                  }),
                                  h(
                                    'span',
                                    { className: 'dsh-lm-backend-body' },
                                    h(
                                      'span',
                                      { className: 'dsh-lm-backend-title' },
                                      backend.label,
                                      backend.recommended ? pill('推荐', 'success') : null,
                                    ),
                                    backend.note ? h('span', { className: 'dsh-lm-muted' }, backend.note) : null,
                                    h(
                                      'span',
                                      { className: 'dsh-lm-muted' },
                                      '下载 ' + formatBytes(backend.downloadBytes) +
                                        (backend.requiredFreeBytes !== null ? ' · 需空闲 ≥ ' + formatBytes(backend.requiredFreeBytes) : ''),
                                    ),
                                  ),
                                )),
                              ),
                          h(
                            'div',
                            { className: 'dsh-lm-muted' },
                            '从 GitHub（ggml-org/llama.cpp）下载并校验 sha256 后解压到 ' +
                              (engine.runtimeRoot || '插件运行时目录') +
                              '；仅在当前「引擎路径」为空或失效时才自动填入，不会覆盖你现有的有效引擎。',
                          ),
                          h(
                            'div',
                            { className: 'dsh-lm-foot' },
                            h('span', { className: 'dsh-lm-grow' }),
                            uiButton('取消', () => setDownloadOpen(false), { disabled: busyAny }),
                            uiButton(
                              busy === 'engine-install' ? '提交中…' : '确认下载' + (selected && selected.downloadBytes ? '（约 ' + formatBytes(selected.downloadBytes) + '）' : ''),
                              () => startEngineInstall(selected ? selected.id : '', ''),
                              { variant: 'primary', disabled: busyAny || !selected },
                            ),
                          ),
                        )
                      })(),
              ),
            ),
          )

      const importModal = (() => {
        if (!importOpen || wizard === null) return null
        const w = wizard
        const busyWizard = w.importBusy === true || w.inspectBusy === true
        const closeWizard = closeImport
        const steps = h(
          'div',
          { className: 'dsh-lm-steps' },
          ['1 选来源', '2 检查并确认', '3 导入结果'].map((label, index) => h(
            'span',
            {
              key: label,
              className: 'dsh-lm-step' + (w.step === index + 1 ? ' is-on' : '') + (w.step > index + 1 ? ' is-done' : ''),
            },
            label,
          )),
        )
        let bodyNode = null
        if (w.step === 1) {
          const isOllama = w.tab === 'ollama'
          const tabs = h(
            'div',
            { className: 'dsh-lm-tabbar' },
            h('button', {
              type: 'button',
              className: 'dsh-lm-tab' + (!isOllama ? ' is-on' : ''),
              onClick: () => patchWizard({ tab: 'gguf', error: null }),
            }, '本机 GGUF 文件'),
            h('button', {
              type: 'button',
              className: 'dsh-lm-tab' + (isOllama ? ' is-on' : ''),
              onClick: () => {
                patchWizard({ tab: 'ollama', error: null })
                if (!w.ollama && !w.scanBusy) scanOllama()
              },
            }, '从 Ollama 导入'),
          )
          const pickWizardFile = (field) => (event) => {
            const file = event && event.target && event.target.files ? event.target.files[0] : null
            const picked = filePathOf(file)
            if (!picked) {
              patchWizard({ error: '无法读取所选文件的完整路径；请重试「浏览…」，或直接粘贴路径' })
              return
            }
            patchWizard({ [field]: picked, error: null, dropNote: null, autoNote: null, ...(field === 'mmprojPath' ? { mmprojTouched: true } : {}) })
          }
          const applyDroppedFiles = (fileList) => {
            const parsed = parseDroppedModelPaths(fileList, { ggufPath: w.ggufPath, mmprojPath: w.mmprojPath })
            if (parsed.error) {
              patchWizard({ error: parsed.error, dropNote: null, autoNote: null })
              return
            }
            patchWizard({
              ggufPath: parsed.ggufPath,
              mmprojPath: parsed.mmprojPath,
              dropNote: parsed.note || null,
              error: null,
              autoNote: null,
              ...(parsed.mmprojPath !== w.mmprojPath ? { mmprojTouched: true } : {}),
            })
          }
          const ggufPane = h(
            'div',
            { className: 'dsh-lm-form' },
            h(
              'div',
              {
                className: 'dsh-lm-dropzone',
                'data-role': 'import-dropzone',
                onDragOver: (event) => { if (event && typeof event.preventDefault === 'function') event.preventDefault() },
                onDrop: (event) => {
                  if (event && typeof event.preventDefault === 'function') event.preventDefault()
                  applyDroppedFiles(event && event.dataTransfer ? event.dataTransfer.files : null)
                },
              },
              h('div', { className: 'dsh-lm-muted' }, '把 GGUF 文件（或 mmproj 视觉投影文件）拖到虚框内，或点「浏览…」选择；分片模型选第一片 -00001-of-0000N。检查时自动探测同目录 mmproj*.gguf 与全部分片。'),
              h(
                'div',
                { className: 'dsh-lm-field' },
                h('span', { className: 'dsh-lm-muted' }, 'GGUF 文件路径'),
                h(
                  'div',
                  { className: 'dsh-lm-row' },
                  h('input', {
                    id: 'import-gguf-path',
                    type: 'text',
                    className: 'dsh-lm-input dsh-lm-grow',
                    value: w.ggufPath,
                    placeholder: '例如 D://models//my-model-Q4_K_M.gguf',
                    onChange: (event) => patchWizard({ ggufPath: event && event.target ? event.target.value : '', error: null, dropNote: null, autoNote: null }),
                  }),
                  h(
                    'label',
                    { className: 'dsh-lm-btn sm dsh-lm-file-btn' },
                    '浏览…',
                    h('input', {
                      id: 'import-gguf-file',
                      type: 'file',
                      accept: '.gguf',
                      className: 'dsh-lm-file-input',
                      onChange: pickWizardFile('ggufPath'),
                    }),
                  ),
                ),
              ),
              h(
                'div',
                { className: 'dsh-lm-field' },
                h('span', { className: 'dsh-lm-muted' }, 'mmproj 视觉投影文件（可选，视觉模型需要）'),
                h(
                  'div',
                  { className: 'dsh-lm-row' },
                  h('input', {
                    id: 'import-mmproj-path',
                    type: 'text',
                    className: 'dsh-lm-input dsh-lm-grow',
                    value: w.mmprojPath,
                    placeholder: '留空则检查时自动探测同目录 mmproj*.gguf；明确清空后不会再自动填回',
                    onChange: (event) => patchWizard({ mmprojPath: event && event.target ? event.target.value : '', error: null, dropNote: null, autoNote: null, mmprojTouched: true }),
                  }),
                  h(
                    'label',
                    { className: 'dsh-lm-btn sm dsh-lm-file-btn' },
                    '浏览…',
                    h('input', {
                      id: 'import-mmproj-file',
                      type: 'file',
                      accept: '.gguf',
                      className: 'dsh-lm-file-input',
                      onChange: pickWizardFile('mmprojPath'),
                    }),
                  ),
                ),
              ),
            ),
            h('div', { className: 'dsh-lm-muted' }, '只读取文件头推导能力，不改源文件；导入时同盘硬链接（不占额外空间），跨盘自动复制。'),
            w.dropNote ? h('div', { className: 'dsh-lm-warn-text', 'data-role': 'import-drop-note' }, w.dropNote) : null,
            w.error ? h('div', { className: 'dsh-lm-banner dsh-lm-banner-error', role: 'alert' }, w.error) : null,
            h(
              'div',
              { className: 'dsh-lm-foot' },
              h('span', { className: 'dsh-lm-grow' }),
              uiButton('取消', closeWizard, { disabled: busyWizard }),
              uiButton(w.inspectBusy ? '检查中…' : '检查文件', inspectGguf, {
                variant: 'primary',
                disabled: busyWizard || String(w.ggufPath || '').trim().length === 0,
              }),
            ),
          )
          const ollama = w.ollama
          const ollamaPane = h(
            'div',
            { className: 'dsh-lm-form' },
            h(
              'div',
              { className: 'dsh-lm-row' },
              h(
                'span',
                { className: 'dsh-lm-muted dsh-lm-grow' },
                w.scanBusy
                  ? '正在扫描本机 Ollama 模型库…'
                  : ollama
                    ? '扫描到 ' + ollama.models.length + ' 个模型（只读扫描，不启动 Ollama、不调用其 API）'
                    : '点击「重新扫描」读取本机 Ollama 模型库',
              ),
              uiButton(w.scanBusy ? '扫描中…' : '重新扫描', scanOllama, { small: true, disabled: w.scanBusy }),
            ),
            w.scanError ? h('div', { className: 'dsh-lm-banner dsh-lm-banner-error', role: 'alert' }, w.scanError) : null,
            ollama && ollama.models.length > 0
              ? h(
                  'div',
                  { className: 'dsh-lm-source-list' },
                  ollama.models.map((entry) => h(
                    'button',
                    {
                      key: entry.id,
                      type: 'button',
                      className: 'dsh-lm-source' + (w.selectedEntry && w.selectedEntry.id === entry.id ? ' is-on' : ''),
                      'data-ollama-id': entry.id,
                      onClick: () => patchWizard({ selectedEntry: entry, error: null }),
                    },
                    h('span', { className: 'dsh-lm-grow' },
                      h('span', { className: 'dsh-lm-name' }, entry.ref || ((entry.name || '') + ':' + (entry.tag || ''))),
                      h('span', { className: 'dsh-lm-muted' }, ' · ' + formatBytes(entry.sizeBytes) + ' · ' + entry.id),
                    ),
                    entry.hasProjector ? pill('含视觉投影', 'success') : null,
                  )),
                )
              : ollama
                ? h('div', { className: 'dsh-lm-muted' }, '没有找到 Ollama 模型（~/.ollama/models/manifests）')
                : null,
            ollama && ollama.errors && ollama.errors.length > 0
              ? h('div', { className: 'dsh-lm-muted' }, '有 ' + ollama.errors.length + ' 个模型无法读取（清单损坏或 blob 缺失）')
              : null,
            w.error ? h('div', { className: 'dsh-lm-banner dsh-lm-banner-error', role: 'alert' }, w.error) : null,
            h(
              'div',
              { className: 'dsh-lm-foot' },
              h('span', { className: 'dsh-lm-grow' }),
              uiButton('取消', closeWizard, { disabled: busyWizard }),
              uiButton(w.inspectBusy ? '检查中…' : '检查所选', inspectOllama, {
                variant: 'primary',
                disabled: busyWizard || !w.selectedEntry,
              }),
            ),
          )
          bodyNode = h('div', { className: 'dsh-lm-modal-body-col' }, tabs, isOllama ? ollamaPane : ggufPane)
        } else if (w.step === 2 && w.inspection && w.form) {
          const insp = w.inspection
          const caps = insp.capabilities && typeof insp.capabilities === 'object' ? insp.capabilities : {}
          const meta = insp.metadata && typeof insp.metadata === 'object' ? insp.metadata : {}
          const form = w.form
          const updateForm = (patch) => patchWizard({ form: { ...form, ...patch }, error: null })
          const nativeCtx = finiteNumber(meta.contextLength)
          const ctxDraftNumber = Number(String(form.contextWindow === undefined || form.contextWindow === null ? '' : form.contextWindow).trim())
          const ctxOverNative = nativeCtx !== null && Number.isFinite(ctxDraftNumber) && ctxDraftNumber > nativeCtx
          const effectiveMmproj = w.useAutoMmproj === true && w.autoMmprojPath
            ? w.autoMmprojPath
            : (w.mmprojTouched === true ? String(w.mmprojPath || '').trim() : '')
          bodyNode = h(
            'div',
            { className: 'dsh-lm-modal-body-col' },
            h(
              'div',
              { className: 'dsh-lm-row' },
              h('span', { className: 'dsh-lm-label' }, '检查结果'),
              h(
                'span',
                { className: 'dsh-lm-muted' },
                (insp.kind === 'ollama' ? (w.selectedEntry ? w.selectedEntry.ref : 'Ollama 模型') : '本机 GGUF') +
                  ' · ' + formatBytes(insp.bytes) +
                  (insp.shard && insp.shard.sharded ? ' · 分片 ' + insp.shard.count + ' 个' : ''),
              ),
            ),
            h(
              'div',
              { className: 'dsh-lm-cap-grid' },
              meta.architecture ? pill('架构 ' + meta.architecture, 'info') : null,
              caps.thinking ? pill('思考 ' + caps.thinking, 'info') : null,
              caps.vision
                ? pill('视觉' + (caps.projectorType ? '（' + caps.projectorType + '）' : ''), 'success')
                : pill('纯文本', 'neutral'),
              caps.toolCall ? pill('工具调用标记', 'info') : null,
              meta.contextLength ? pill('原生上下文 ' + formatContext(meta.contextLength) + '（' + meta.contextLength + '）', 'neutral') : null,
            ),
            h(
              'div',
              { className: 'dsh-lm-grid' },
              h(
                'label',
                { className: 'dsh-lm-field' },
                h('span', { className: 'dsh-lm-muted' }, '模型 id（字母数字 . _ -，最长 64）'),
                h('input', {
                  id: 'import-id',
                  type: 'text',
                  className: 'dsh-lm-input',
                  value: form.id,
                  onChange: (event) => updateForm({ id: event && event.target ? event.target.value : '' }),
                }),
              ),
              h(
                'label',
                { className: 'dsh-lm-field' },
                h('span', { className: 'dsh-lm-muted' }, '显示名称'),
                h('input', {
                  id: 'import-name',
                  type: 'text',
                  className: 'dsh-lm-input',
                  value: form.name,
                  onChange: (event) => updateForm({ name: event && event.target ? event.target.value : '' }),
                }),
              ),
              h(
                'label',
                { className: 'dsh-lm-field' },
                h('span', { className: 'dsh-lm-muted' }, '上下文（' + CONTEXT_MIN + '–' + CONTEXT_MAX + '，按固定档位对齐）'),
                h(
                  'span',
                  { className: 'dsh-lm-muted', 'data-role': 'import-native-ctx' },
                  nativeCtx === null
                    ? '模型未声明原生上下文；默认按 32K 保守导入'
                    : '原生上下文 ' + formatContext(nativeCtx) + '（' + nativeCtx + '）；默认按稳妥值导入，可在此调高（受显存预算约束）',
                ),
                h('input', {
                  id: 'import-ctx',
                  type: 'number',
                  min: CONTEXT_MIN,
                  max: CONTEXT_MAX,
                  title: '范围 ' + CONTEXT_MIN + '–' + CONTEXT_MAX + '；保存时吸附到最近固定档位',
                  className: 'dsh-lm-input',
                  value: form.contextWindow,
                  onChange: (event) => updateForm({ contextWindow: event && event.target ? event.target.value : '' }),
                }),
                ctxOverNative
                  ? h(
                      'span',
                      { className: 'dsh-lm-warn-text', 'data-role': 'import-ctx-native-warn' },
                      '当前填写 ' + formatContext(ctxDraftNumber) + ' 超过模型原生上下文 ' + formatContext(nativeCtx) + '；超出部分可能输出质量下降。',
                    )
                  : null,
              ),
            ),
            h(
              'div',
              { className: 'dsh-lm-muted' },
              '入库方式：自动（同盘硬链接不占额外空间；跨盘自动流式复制，大文件可能需要数分钟）。导入后文件由模型库管理，删除模型时可选择同时删除库内文件。',
            ),
            w.autoNote ? h('div', { className: 'dsh-lm-warn-text', 'data-role': 'import-auto-mmproj' }, w.autoNote) : null,
            h(
              'div',
              { className: 'dsh-lm-muted', 'data-role': 'import-effective-mmproj' },
              effectiveMmproj
                ? '当前将启用视觉：' + effectiveMmproj + (w.mmprojTouched === true && w.useAutoMmproj !== true ? '（手动选择）' : '')
                : '当前按纯文本导入（不启用视觉）',
            ),
            (insp.autoDetectedMmproj || (Array.isArray(insp.autoMmprojSkippedSymlinks) && insp.autoMmprojSkippedSymlinks.length > 0))
              ? h(
                  'div',
                  { className: 'dsh-lm-row' },
                  insp.autoDetectedMmproj
                    ? h(
                        'label',
                        { className: 'dsh-lm-check' },
                        h('input', {
                          id: 'import-use-auto-mmproj',
                          type: 'checkbox',
                          checked: w.useAutoMmproj === true,
                          disabled: busyWizard,
                          onChange: (event) => toggleAutoMmproj(event && event.target && event.target.checked),
                        }),
                        h('span', null, '使用探测到的 mmproj（启用视觉；取消则按纯文本导入）'),
                      )
                    : h('span', { className: 'dsh-lm-muted' }, '未自动探测到可用的 mmproj 普通文件'),
                  h('span', { className: 'dsh-lm-grow' }),
                  h(
                    'label',
                    { className: 'dsh-lm-btn sm dsh-lm-file-btn' + (busyWizard ? ' is-disabled' : '') },
                    w.mmprojTouched && w.mmprojPath ? '更换…' : '手动选择 mmproj…',
                    h('input', {
                      id: 'import-step2-mmproj-file',
                      type: 'file',
                      accept: '.gguf',
                      className: 'dsh-lm-file-input',
                      disabled: busyWizard,
                      onChange: (event) => pickStep2Mmproj(event && event.target && event.target.files ? event.target.files[0] : null),
                    }),
                  ),
                )
              : null,
            w.error ? h('div', { className: 'dsh-lm-banner dsh-lm-banner-error', role: 'alert' }, w.error) : null,
            h(
              'div',
              { className: 'dsh-lm-foot' },
              h('span', { className: 'dsh-lm-grow' }),
              uiButton('上一步', () => patchWizard({ step: 1, error: null }), { disabled: busyWizard }),
              uiButton(w.importBusy ? '导入中…' : '开始导入', runImport, { variant: 'primary', disabled: busyWizard }),
            ),
          )
        } else if (w.step === 3 && w.result) {
          const r = w.result
          bodyNode = h(
            'div',
            { className: 'dsh-lm-modal-body-col' },
            h(
              'div',
              { className: 'dsh-lm-banner dsh-lm-banner-success', 'data-role': 'import-result' },
              '模型 ' + r.id + ' 已导入（' + (r.copied ? '已复制文件' : '硬链接，未复制文件') + '），已加入模型条并选中。',
            ),
            r.dir ? h('div', { className: 'dsh-lm-path' }, r.dir) : null,
            h('div', { className: 'dsh-lm-muted' }, '能力与上下文已按检查结果写入；之后可在详情卡「高级设置」调整，白名单会按新模型单独保存。'),
            h(
              'div',
              { className: 'dsh-lm-foot' },
              h('span', { className: 'dsh-lm-grow' }),
              uiButton('完成', finishImport, { variant: 'primary' }),
            ),
          )
        }
        return h(
          'div',
          {
            className: 'dsh-lm-modal-mask',
            onClick: (event) => {
              if (event.target === event.currentTarget) {
                if (!busyWizard) {
                  setImportOpen(false)
                  setWizard(null)
                }
              }
            },
          },
          h(
            'div',
            {
              className: 'dsh-lm-modal',
              role: 'dialog',
              'aria-modal': 'true',
              'aria-label': '导入模型',
              'data-role': 'import-wizard',
            },
            h(
              'div',
              { className: 'dsh-lm-modal-head' },
              h(
                'div',
                { className: 'dsh-lm-modal-title' },
                '导入模型',
                h('span', { className: 'dsh-lm-muted' }, '导入后加入模型条并入库托管'),
              ),
              h('button', {
                type: 'button',
                className: 'dsh-lm-btn sm',
                disabled: busyWizard,
                onClick: () => {
                  setImportOpen(false)
                  setWizard(null)
                },
              }, '关闭'),
            ),
            h('div', { className: 'dsh-lm-modal-content' }, steps, bodyNode),
          ),
        )
      })()

      const deleteModal = deleteTarget === null
        ? null
        : (() => {
            const model = deleteTarget
            const inLibrary = isLibraryModel(model)
            const deleting = typeof busy === 'string' && busy.indexOf('delete:') === 0
            return h(
              'div',
              {
                className: 'dsh-lm-modal-mask',
                onClick: (event) => {
                  if (event.target === event.currentTarget && !busyAny) setDeleteTarget(null)
                },
              },
              h(
                'div',
                {
                  className: 'dsh-lm-modal dsh-lm-modal-sm',
                  role: 'dialog',
                  'aria-modal': 'true',
                  'aria-label': '删除模型',
                  'data-role': 'delete-dialog',
                },
                h(
                  'div',
                  { className: 'dsh-lm-modal-head' },
                  h('div', { className: 'dsh-lm-modal-title' }, '删除模型 ' + model.name + '？'),
                  h('button', {
                    type: 'button',
                    className: 'dsh-lm-btn sm',
                    disabled: busyAny,
                    onClick: () => setDeleteTarget(null),
                  }, '关闭'),
                ),
                h(
                  'div',
                  { className: 'dsh-lm-modal-content' },
                  h('div', { className: 'dsh-lm-muted' }, '会先停止该模型（如果正在运行），再从 config.json 移除。'),
                  inLibrary
                    ? h(
                        'label',
                        { className: 'dsh-lm-check' },
                        h('input', {
                          id: 'delete-model-files',
                          type: 'checkbox',
                          checked: deleteFiles,
                          disabled: busyAny,
                          onChange: (event) => setDeleteFiles(!!(event && event.target && event.target.checked)),
                        }),
                        h('span', null, '同时删除模型库内文件（不可恢复）'),
                      )
                    : h('div', { className: 'dsh-lm-muted' }, '此模型不在插件模型库内，删除只移除配置项，磁盘上的原文件不会被删除。'),
                  inLibrary ? h('div', { className: 'dsh-lm-muted' }, '不勾选则只删配置项，模型文件保留在模型库中。') : null,
                  h(
                    'div',
                    { className: 'dsh-lm-foot' },
                    h('span', { className: 'dsh-lm-grow' }),
                    uiButton('取消', () => setDeleteTarget(null), { disabled: busyAny }),
                    uiButton(deleting ? '删除中…' : '删除', confirmDelete, { variant: 'danger', disabled: busyAny }),
                  ),
                ),
              ),
            )
          })()

      const unsavedModal = unsavedPrompt === null
        ? null
        : h(
            'div',
            {
              className: 'dsh-lm-modal-mask',
              onClick: (event) => {
                if (event.target === event.currentTarget && !busyAny) onUnsavedChoice('cancel')
              },
            },
            h(
              'div',
              {
                className: 'dsh-lm-modal dsh-lm-modal-sm',
                role: 'dialog',
                'aria-modal': 'true',
                'aria-label': '未保存的改动',
                'data-role': 'unsaved-dialog',
              },
              h(
                'div',
                { className: 'dsh-lm-modal-head' },
                h('div', { className: 'dsh-lm-modal-title' }, '有未保存的改动'),
              ),
              h(
                'div',
                { className: 'dsh-lm-modal-content' },
                h(
                  'div',
                  { className: 'dsh-lm-muted' },
                  '即将「' + unsavedPrompt.label + '」，但以下改动尚未保存：' + unsavedPrompt.kinds.join('、') + '。',
                ),
                h(
                  'div',
                  { className: 'dsh-lm-foot' },
                  h('span', { className: 'dsh-lm-grow' }),
                  uiButton('取消', () => onUnsavedChoice('cancel'), { disabled: busyAny }),
                  uiButton('放弃改动', () => onUnsavedChoice('discard'), { variant: 'danger', disabled: busyAny }),
                  uiButton(busy === 'unsaved-save' ? '保存中…' : '保存并继续', () => onUnsavedChoice('save'), {
                    variant: 'primary',
                    disabled: busyAny,
                  }),
                ),
              ),
            ),
          )

      return h(
        'div',
        { className: 'dsh-lm-page' },
        h('style', null, CSS_TEXT),
        header,
        engineCard,
        presetCard,
        messageBar,
        loadingBlock,
        emptyBlock,
        modelsRow,
        detailBlock,
        ...whitelistCards,
        actionBar,
        previewModal,
        downloadModal,
        importModal,
        deleteModal,
        unsavedModal,
      )
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        if (
          !ctx ||
          !ctx.slots ||
          typeof ctx.slots.inject !== 'function' ||
          typeof ctx.slots.register !== 'function'
        ) {
          if (typeof console !== 'undefined' && typeof console.warn === 'function') {
            console.warn('[dsh-local-models] 宿主没有提供 slots 服务，「本地模型」标签页未注册')
          }
          return
        }
        ctx.slots.inject('plugins.tab', () =>
          ctx.slots.register(
            { name: 'plugins.tab', id: 'local-models', order: 30, label: '本地模型' },
            LocalModelsTab,
          ),
        )
      },
    }
  },
}

// 宿主把模块加载器注入到 window；缺失时只报一句可读的警告，不让整段脚本求值抛错。
const localModelsLoader = typeof window !== 'undefined' ? window.__ModuleLoader__ : undefined
if (localModelsLoader && typeof localModelsLoader.load === 'function') {
  localModelsLoader.load(LOCAL_MODELS_MODULE)
} else if (typeof console !== 'undefined' && typeof console.warn === 'function') {
  console.warn('[dsh-local-models] 未找到 window.__ModuleLoader__.load，「本地模型」标签页未注册')
}
