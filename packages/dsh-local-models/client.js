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
    const POLL_MS = 2000
    // fetch 没有默认超时：/state 给 15s，/start 要等引擎就绪（宿主最多等 120s）给 150s，其余 60s。
    const TIMEOUT_STATE_MS = 15000
    const TIMEOUT_START_MS = 150000
    const TIMEOUT_DEFAULT_MS = 60000
    const PRESET_NAME_MAX = 32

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
    const MISSING_GROUP_ID = '未在当前清单中的已选项'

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
.dsh-lm-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr)); gap: 10px 14px; padding: 2px 0 0; }
.dsh-lm-field { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
.dsh-lm-field.wide { grid-column: 1 / -1; }
.dsh-lm-check { display: inline-flex; align-items: center; gap: 8px; cursor: pointer; font-size: 13px; }
.dsh-lm-check input { appearance: none; -webkit-appearance: none; width: 15px; height: 15px; margin: 0; flex: none; border-radius: 4px; border: 1.5px solid color-mix(in srgb, var(--dsw-alias-label-primary) 32%, transparent); background: color-mix(in srgb, var(--dsw-alias-label-primary) 9%, transparent); position: relative; cursor: pointer; transition: background 140ms, border-color 140ms; }
.dsh-lm-check:hover input { border-color: color-mix(in srgb, var(--dsw-alias-label-primary) 55%, transparent); background: color-mix(in srgb, var(--dsw-alias-label-primary) 14%, transparent); }
.dsh-lm-check input:checked { background: var(--dsw-alias-link); border-color: var(--dsw-alias-link); }
.dsh-lm-check input:checked::after { content: ""; position: absolute; left: 4px; top: 0.5px; width: 4px; height: 8px; border: solid var(--dsw-alias-label-primary-foreground, #fff); border-width: 0 2px 2px 0; transform: rotate(45deg); }
.dsh-lm-budget { display: flex; flex-direction: column; gap: 5px; }
.dsh-lm-track { height: 8px; width: 100%; border-radius: 999px; overflow: hidden; background: color-mix(in srgb, var(--dsw-alias-label-primary) 10%, transparent); }
.dsh-lm-fill { height: 100%; border-radius: 999px; background: var(--dsw-alias-link); }
.dsh-lm-fill.danger { background: var(--dsw-alias-state-error-primary); }
.dsh-lm-fill.neutral { background: var(--dsw-alias-label-secondary); }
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
.dsh-lm-models-row { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 8px; }
.dsh-lm-model-tile { display: flex; flex-direction: column; gap: 6px; align-items: stretch; padding: 10px 12px; text-align: left; font: inherit; color: inherit; border: 1px solid var(--dsw-alias-border-l1); border-radius: 11px; background: var(--dsw-alias-card-fill); cursor: pointer; transition: border-color 140ms, background 140ms, box-shadow 140ms; }
.dsh-lm-model-tile:hover { background: color-mix(in srgb, var(--dsw-alias-label-primary) 4%, var(--dsw-alias-card-fill)); }
.dsh-lm-model-tile.is-active { border-color: transparent; background: color-mix(in srgb, var(--dsw-alias-link) 9%, transparent); box-shadow: inset 2px 0 0 var(--dsw-alias-link); }
.dsh-lm-tile-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.dsh-lm-tile-meta { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
@media (max-width: 760px) { .dsh-lm-models-row { grid-template-columns: 1fr; } }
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
.dsh-lm-settings-body { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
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
`

    function describeError(error) {
      if (error && typeof error.message === 'string' && error.message) return error.message
      if (typeof error === 'string' && error) return error
      return '未知错误'
    }

    function timeoutFor(route) {
      if (route === 'state') return TIMEOUT_STATE_MS
      if (route === 'start') return TIMEOUT_START_MS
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
        if (!response.ok) {
          const detail =
            payload && typeof payload.error === 'string' && payload.error
              ? payload.error
              : 'HTTP ' + response.status
          throw new Error(detail)
        }
        if (!payload || typeof payload !== 'object') {
          throw new Error('接口返回了无法解析的数据（' + route + '）')
        }
        if (payload.ok === false) {
          throw new Error(
            typeof payload.error === 'string' && payload.error ? payload.error : '操作失败（' + route + '）',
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
      if (num >= 1024) return Math.round(num / 1024) + 'K'
      return String(num)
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
        maxTokens: finiteNumber(source.maxTokens),
        ngl: finiteNumber(source.ngl),
        fit: source.fit === true,
        flashAttention: asString(source.flashAttention),
        kvType: asString(source.kvType),
        parallel: finiteNumber(source.parallel),
        imageMinTokens: finiteNumber(source.imageMinTokens),
        imageMaxTokens: finiteNumber(source.imageMaxTokens),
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
      return {
        engine: {
          path: asString(engineRaw.path),
          exists: engineRaw.exists === true,
          runningModelId: typeof engineRaw.runningModelId === 'string' && engineRaw.runningModelId ? engineRaw.runningModelId : null,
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

    function pill(text, tone) {
      return h('span', { className: 'dsh-lm-pill' + (tone && tone !== 'neutral' ? ' ' + tone : '') }, text)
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
        const close = () => setOpenId(null)
        const onKey = (event) => { if (event && event.key === 'Escape') close() }
        doc.addEventListener('click', close)
        doc.addEventListener('keydown', onKey)
        return () => {
          doc.removeEventListener('click', close)
          doc.removeEventListener('keydown', onKey)
        }
      }, [openId])
    }

    /** 显存预算块（纯渲染函数，直接调用而非组件）。 */
    function renderBudget(budget, contextWindow, onApplySuggestion) {
      if (!budget || budget.estimatedMiB === null || budget.estimatedMiB === undefined) {
        return h('div', { className: 'dsh-lm-budget' },
          h('div', { className: 'dsh-lm-muted' }, '显存预算：' + ((budget && budget.note) || '暂时无法估算')))
      }
      const free = finiteNumber(budget.freeMiB)
      const total = finiteNumber(budget.totalMiB)
      const pct = free !== null && free > 0
        ? Math.min(100, Math.max(0, Math.round((budget.estimatedMiB / free) * 100)))
        : 0
      const tone = budget.fits === false ? 'danger' : budget.fits === true ? 'info' : 'neutral'
      const fillClass = tone === 'danger' ? 'dsh-lm-fill danger' : tone === 'info' ? 'dsh-lm-fill' : 'dsh-lm-fill neutral'
      const canSuggest = budget.fits === false && budget.suggestedContextWindow &&
        budget.suggestedContextWindow !== contextWindow
      const liveFree = finiteNumber(budget.liveFreeMiB)
      const basisFree = finiteNumber(budget.basisFreeMiB)
      const showBasisNote = liveFree !== null && basisFree !== null && liveFree !== basisFree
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
            title: '按没有本地模型运行时的空闲显存估算：切换模型时会先停止当前模型，再启动新模型。',
            'aria-label': '显存预算按空闲显存基线估算',
          }, 'i'),
          pill(budget.fits === false ? '超出空闲显存' : budget.fits === true ? '可容纳' : '未探测到 GPU', tone),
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
          { className: 'dsh-lm-track' },
          h('div', { className: fillClass, style: { width: pct + '%' } }),
        ),
        h(
          'div',
          { className: 'dsh-lm-muted' },
          '权重 ' + (budget.weightsMiB ?? '?') + ' MiB · KV ' + (budget.kvMiB ?? '?') +
            ' MiB · 安全余量 ' + (budget.safetyMiB ?? '?') + ' MiB' +
            (budget.architectureNote ? ' · ' + budget.architectureNote : ''),
        ),
        showBasisNote
          ? h('div', { className: 'dsh-lm-muted' }, '实时空闲 ' + liveFree + ' MiB，已加回当前运行模型占用 ' + (basisFree - liveFree) + ' MiB')
          : null,
        budget.note ? h('div', { className: 'dsh-lm-error-text' }, budget.note) : null,
        canSuggest
          ? uiButton('应用建议上下文 ' + budget.suggestedContextWindow, onApplySuggestion, {
              title: '把建议值填入上面的上下文输入框，再点保存',
            })
          : null,
      )
    }

    function ModelAdvancedEditor({ model, contextDraft, busyAny, onSave }) {
      const raw = model.raw || {}
      const [form, setForm] = React.useState(() => ({
        name: raw.name === undefined ? model.name : String(raw.name),
        gguf: raw.gguf === undefined ? '' : String(raw.gguf),
        mmproj: raw.mmproj === undefined || raw.mmproj === null ? '' : String(raw.mmproj),
        maxTokens: raw.maxTokens === undefined || raw.maxTokens === null ? '' : String(raw.maxTokens),
        vision: raw.vision === true,
        thinking: raw.thinking || 'toggle',
        ngl: raw.ngl === undefined || raw.ngl === null ? '99' : String(raw.ngl),
        fit: raw.fit === true,
        flashAttention: raw.flashAttention || 'on',
        kvType: raw.kvType || 'q8_0',
        parallel: raw.parallel === undefined || raw.parallel === null ? '1' : String(raw.parallel),
        imageMinTokens: raw.imageMinTokens === undefined || raw.imageMinTokens === null ? '' : String(raw.imageMinTokens),
        imageMaxTokens: raw.imageMaxTokens === undefined || raw.imageMaxTokens === null ? '' : String(raw.imageMaxTokens),
        extraArgs: Array.isArray(raw.extraArgs) ? raw.extraArgs.join('\n') : '',
      }))
      const [openDrop, setOpenDrop] = React.useState(null)
      useDropOutsideClick(openDrop, setOpenDrop)
      const update = (key, value) => setForm((prev) => ({ ...prev, [key]: value }))
      const prefix = 'local-models-adv-' + model.key + '-'
      const field = (label, id, control) =>
        h('label', { key: id, className: 'dsh-lm-field' }, h('span', { className: 'dsh-lm-muted' }, label), control)
      const fieldSelect = (label, id, control) =>
        h('div', { key: id, className: 'dsh-lm-field' }, h('span', { className: 'dsh-lm-muted' }, label), control)
      const disabled = (extra) => busyAny || extra === true
      const numberInput = (key, suffix, min, step, extraDisabled) =>
        h('input', {
          id: prefix + key,
          type: 'number',
          min,
          step: step === undefined ? 1 : step,
          value: form[key],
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
        const patch = {
          name: form.name,
          gguf: form.gguf,
          mmproj: form.mmproj.trim().length > 0 ? form.mmproj : null,
          maxTokens: Number(form.maxTokens),
          vision: form.vision,
          thinking: form.thinking,
          ngl: Number(form.ngl),
          fit: form.fit,
          flashAttention: form.flashAttention,
          kvType: form.kvType,
          parallel: Number(form.parallel),
          imageMinTokens: form.imageMinTokens === '' ? null : Number(form.imageMinTokens),
          imageMaxTokens: form.imageMaxTokens === '' ? null : Number(form.imageMaxTokens),
          extraArgs: form.extraArgs.split(/\r?\n/).map((line) => line.trim()).filter((line) => line.length > 0),
        }
        onSave(patch)
      }

      return h(
        'details',
        { className: 'dsh-lm-details' },
        h('summary', null, '高级模型设置'),
        h(
          'div',
          { className: 'dsh-lm-grid' },
          field('显示名', prefix + 'name', textInput('name')),
          field('GGUF 路径', prefix + 'gguf', textInput('gguf')),
          field('mmproj 路径（视觉模型必填）', prefix + 'mmproj', textInput('mmproj')),
          field('最大输出 tokens', prefix + 'maxTokens', numberInput('maxTokens', '', 256)),
          field('GPU 层数 -ngl', prefix + 'ngl', numberInput('ngl', '', 0, 1, form.fit)),
          field('并行槽数 -np', prefix + 'parallel', numberInput('parallel', '', 1)),
          fieldSelect('思考模式', prefix + 'thinking', selectInput('thinking', [['toggle', '可切换（Qwen）'], ['always', '始终思考（R1）'], ['none', '不思考']])),
          fieldSelect('Flash Attention', prefix + 'flashAttention', selectInput('flashAttention', [['on', 'on'], ['off', 'off'], ['auto', 'auto']])),
          fieldSelect('KV 类型', prefix + 'kvType', selectInput('kvType', [['q8_0', 'q8_0（省显存）'], ['f16', 'f16（更高质量）']])),
          h('div', { className: 'dsh-lm-row dsh-lm-adv-checks' },
            checkbox('vision', '视觉模型（需要 mmproj）'),
            checkbox('fit', '自动显存适配 --fit（开启后忽略 -ngl）'),
          ),
          form.vision ? field('图片最小 tokens', prefix + 'imageMinTokens', numberInput('imageMinTokens', '', 0)) : null,
          form.vision ? field('图片最大 tokens', prefix + 'imageMaxTokens', numberInput('imageMaxTokens', '', 0)) : null,
          h(
            'label',
            { key: prefix + 'extraArgs', className: 'dsh-lm-field wide' },
            h('span', { className: 'dsh-lm-muted' }, '额外 llama-server 参数（每行一个，须以 -- 开头）'),
            h('textarea', {
              id: prefix + 'extraArgs',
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
          uiButton(busyAny ? '保存中…' : '保存高级设置', submit, {
            variant: 'primary',
            disabled: busyAny,
          }),
          h('span', { className: 'dsh-lm-muted' }, '保存后若模型正在运行，会先停止；下次启动按新参数生效。'),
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

      const busyRef = React.useRef(null)
      const seqRef = React.useRef(0)
      const mountedRef = React.useRef(false)
      const idleDirtyRef = React.useRef(false)
      const engineDirtyRef = React.useRef(false)
      const autoStartDirtyRef = React.useRef(false)
      useDropOutsideClick(openMenu, setOpenMenu)

      const loadState = React.useCallback(async (options) => {
        const opts = options || {}
        const silent = opts.silent === true
        const manual = opts.manual === true
        if (manual) {
          if (busyRef.current !== null) return
          busyRef.current = 'reload'
          setBusy('reload')
        }
        const seq = ++seqRef.current
        try {
          const payload = await call('state', {})
          if (!mountedRef.current) return
          if (!payload.state || typeof payload.state !== 'object') {
            throw new Error('接口返回缺少 state 字段')
          }
          if (seq !== seqRef.current) return
          setData(normalizeState(payload.state))
          setOffline(false)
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
        return () => {
          mountedRef.current = false
          clearInterval(timer)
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

      const models = data === null ? [] : data.models
      const engine = data === null ? null : data.engine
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
        setMessage(null)
        loadState({ manual: true })
      }

      const onStart = (model) => {
        runTask('start:' + model.key, async () => {
          if (!model.id) throw new Error('模型缺少 id，无法启动')
          await call('start', { id: model.id })
          return { message: '已启动：' + model.name }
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
          const value = Number(text)
          if (text === '' || !Number.isInteger(value) || value <= 0) {
            throw new Error('上下文长度需为正整数')
          }
          await call('save-model', { model: modelForSave(model.raw, model.id, value) })
          if (mountedRef.current) {
            setDrafts((prev) => ({ ...(prev || {}), [model.key]: String(value) }))
          }
          return { message: '已保存上下文：' + model.name + ' → ' + value }
        })
      }

      const onDelete = (model) => {
        if (busyRef.current !== null) return
        const caption = model.name + (model.id ? '（' + model.id + '）' : '')
        if (typeof window !== 'undefined' && typeof window.confirm === 'function') {
          const confirmed = window.confirm(
            '确定删除模型「' +
              caption +
              '」吗？\n只会移除配置；若正在运行会先停止，磁盘上的 GGUF 文件不会被删除。',
          )
          if (!confirmed) return
        }
        runTask('delete:' + model.key, async () => {
          if (!model.id) throw new Error('模型缺少 id，无法删除')
          await call('delete-model', { id: model.id })
          if (mountedRef.current) {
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
          const base = modelForSave(model.raw, model.id, model.contextWindow)
          await call('save-model', { model: { ...base, ...patch } })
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
        const changed = draft.trim() !== configuredText
        const canStart = runtime.state !== 'running' && runtime.state !== 'starting' && runtime.state !== 'stopping'
        const canStop = runtime.state !== 'stopped' && runtime.state !== 'stopping'
        const runtimeBits = []
        if (runtime.port !== null) runtimeBits.push('端口 ' + runtime.port)
        if (runtime.pid !== null) runtimeBits.push('PID ' + runtime.pid)
        const metaBits = []
        if (model.vision) metaBits.push('支持图片')
        if (model.thinking) metaBits.push('思考：' + model.thinking)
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
              disabled: busyAny || !canStart,
            }),
            uiButton(labelFor('stop:' + model.key, '停止', '停止中…'), () => onStop(model), {
              disabled: busyAny || !canStop,
            }),
            h(
              'div',
              { className: 'dsh-lm-menu-wrap' },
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
          renderBudget(model.budget, model.contextWindow, () => {
            if (model.budget && model.budget.suggestedContextWindow) {
              setDrafts((prev) => ({ ...(prev || {}), [model.key]: String(model.budget.suggestedContextWindow) }))
            }
          }),
          h(
            'div',
            { className: 'dsh-lm-row' },
            h('label', { className: 'dsh-lm-label', htmlFor: 'local-models-ctx-' + model.key }, '上下文 (-c)'),
            h('input', {
              id: 'local-models-ctx-' + model.key,
              type: 'number',
              step: 1024,
              min: 1,
              value: draft,
              className: 'dsh-lm-input narrow' + (busyAny ? ' is-disabled' : ''),
              disabled: busyAny,
              onChange: (event) => {
                const value = event && event.target ? event.target.value : ''
                setDrafts((prev) => ({ ...(prev || {}), [model.key]: value }))
              },
            }),
            changed
              ? uiButton(labelFor('save:' + model.key, '保存', '保存中…'), () => onSaveModel(model), {
                  variant: 'primary',
                  disabled: busyAny,
                  title: '保存上下文长度到配置',
                })
              : null,
            runtime.contextWindow !== null
              ? h('span', { className: 'dsh-lm-muted' }, '实际 -c：' + runtime.contextWindow)
              : null,
          ),
          h(ModelAdvancedEditor, {
            key: 'adv:' + model.key,
            model,
            contextDraft: draft,
            busyAny,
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
            ? { name, zh: '', sourceId: MISSING_GROUP_ID, sourceLabel: '已选', kind: 'plugin', installed: false, visible: false, locked: false, missing: true }
            : { name, zh: '', sourceId: MISSING_GROUP_ID, sourceLabel: '已选', kind: 'plugin', chars: 0, text: '', missing: true }))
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
              h('span', { className: 'dsh-lm-group-count' }, selectedInGroup + ' / ' + group.items.length),
            ),
            h('div', { className: 'dsh-lm-group-body' }, renderItems(matched)),
          )
        })

        const cardId = isTool ? 'local-models-tools-card' : 'local-models-sections-card'
        const title = isTool ? '允许的工具' : '保留的说明段'
        const hintText = isTool
          ? '按模型限制可见工具；组头复选框可整组全选 / 清空；勾选后自动保留对应的 tool:<name> 说明段'
          : '插件独立注册到系统提示词的说明段；取消勾选 = 置空文本撤回；点「预览」看采集到的原文；工具对应的 tool:<name> 段跟随工具勾选自动保留'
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
          { className: 'dsh-lm-menu-wrap' },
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
          title: '立即重新读取本地模型状态',
        }),
      )

      const engineCard = engine === null
        ? null
        : h(
            'div',
            { className: 'dsh-lm-card' },
            h(
              'div',
              { className: 'dsh-lm-row' },
              h('span', { className: 'dsh-lm-label' }, '引擎路径'),
              h('input', {
                id: 'local-models-engine-path',
                type: 'text',
                value: engineDraft,
                disabled: busyAny,
                className: 'dsh-lm-input dsh-lm-engine-path' + (busyAny ? ' is-disabled' : ''),
                'aria-label': 'llama-server.exe 路径',
                onChange: (event) => {
                  engineDirtyRef.current = true
                  setEngineDraft(event && event.target ? event.target.value : '')
                },
              }),
              engine.exists ? pill('正常', 'success') : pill('未找到', 'danger'),
            ),
            h(
              'div',
              { className: 'dsh-lm-muted' },
              data.gpu
                ? 'GPU：' + (data.gpu.name || '未知设备') +
                  (data.gpu.totalMiB !== null ? ' · 总计 ' + data.gpu.totalMiB + ' MiB' : '') +
                  (data.gpu.freeMiB !== null ? ' · 空闲 ' + data.gpu.freeMiB + ' MiB' : '') +
                  (engine.runningModelId ? ' · 当前接管：' + engine.runningModelId : '')
                : 'GPU：未探测到 NVIDIA 显存信息' + (engine.runningModelId ? ' · 当前接管：' + engine.runningModelId : ''),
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
                    h('label', { className: 'dsh-lm-label', htmlFor: 'local-models-idle-minutes' }, '空闲卸载'),
                    h('input', {
                      id: 'local-models-idle-minutes',
                      type: 'number',
                      step: 1,
                      min: 0,
                      value: idleDraft,
                      className: 'dsh-lm-input narrow' + (busyAny ? ' is-disabled' : ''),
                      disabled: busyAny,
                      onChange: (event) => {
                        idleDirtyRef.current = true
                        setIdleDraft(event && event.target ? event.target.value : '')
                      },
                    }),
                    h('span', { className: 'dsh-lm-muted' }, '分钟'),
                    h(
                      'span',
                      { className: 'dsh-lm-muted' },
                      data.idleMinutes === null
                        ? '空闲超过该时长后自动停止引擎进程'
                        : '当前生效：' + data.idleMinutes + ' 分钟',
                    ),
                  )
                : null,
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
              '还没有模型：稍后可从模型条「＋ 新增 / 导入」添加 GGUF 或 Ollama 模型，或点「刷新」重新读取配置。',
            ),
            uiButton(busy === 'reload' ? '刷新中…' : '刷新', onRefresh, {
              disabled: busyAny,
              title: '重新读取本地模型状态',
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
              const budgetLabel = estimated !== null ? '预计 ' + estimated + ' MiB' : '显存未知'
              return h(
                'button',
                {
                  key: model.key,
                  type: 'button',
                  className: 'dsh-lm-model-tile' + (active ? ' is-active' : ''),
                  'data-model-id': model.id || model.key,
                  'aria-pressed': active,
                  onClick: () => {
                    if (model.id) {
                      setSelectedModelId(model.id)
                      setPresetEditor(null)
                    }
                  },
                },
                h(
                  'span',
                  { className: 'dsh-lm-tile-head' },
                  h('span', { className: 'dsh-lm-name' }, model.name),
                  pill(stateLabel, stateTone),
                ),
                h(
                  'span',
                  { className: 'dsh-lm-tile-meta' },
                  model.id ? h('code', { className: 'dsh-lm-id' }, model.id) : null,
                  h('span', { className: 'dsh-lm-muted' }, formatContext(model.contextWindow) + ' · ' + budgetLabel),
                ),
              )
            }),
          )
        : null

      const detailBlock = selectedModel !== null ? renderDetail(selectedModel) : null

      const whitelistCards = data !== null && wlModelId
        ? [renderWhitelistCard('tool'), renderWhitelistCard('section')]
        : []

      let statusText = ''
      let statusClass = 'dsh-lm-action-state'
      if (wlDirty) {
        statusText = '有未保存改动'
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

      return h(
        'div',
        { className: 'dsh-lm-page' },
        h('style', null, CSS_TEXT),
        header,
        engineCard,
        messageBar,
        loadingBlock,
        emptyBlock,
        modelsRow,
        detailBlock,
        ...whitelistCards,
        actionBar,
        previewModal,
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
