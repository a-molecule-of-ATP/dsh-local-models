    // ── 样式区：.dsh-lm-* 作用域，仅使用顶部说明中的 --dsw-alias-* 令牌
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
.dsh-lm-probe-tps { display: inline-flex; align-items: center; gap: 4px; margin-right: 8px; font-size: 12px; }
.dsh-lm-ctx-tools { display: inline-flex; align-items: center; gap: 6px; flex: none; }
.dsh-lm-ctx-save { display: inline-flex; align-items: center; gap: 6px; flex: none; padding-left: 10px; margin-left: 2px; border-left: 1px solid var(--dsw-alias-border-l1); }
.dsh-lm-ctx-preview { white-space: pre-line; }
.dsh-lm-probe-tps .dsh-lm-input { width: 52px; height: 28px; padding: 0 6px; font-size: 12px; text-align: center; }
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
.dsh-lm-seg.other { background: color-mix(in srgb, var(--dsw-alias-label-secondary) 45%, transparent); }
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
.dsh-lm-ctx-head { display: flex; align-items: center; gap: 6px 8px; flex-wrap: wrap; min-height: 32px; }
.dsh-lm-ctx-preview { min-height: 17px; line-height: 17px; font-size: 12px; }
.dsh-lm-ctx-title { display: inline-flex; align-items: center; gap: 4px; white-space: nowrap; }
.dsh-lm-ctx-info { cursor: help; color: var(--dsw-alias-label-secondary); font-size: 12px; }
.dsh-lm-ctx-value { display: inline-flex; align-items: baseline; gap: 4px; font-variant-numeric: tabular-nums; white-space: nowrap; }
.dsh-lm-ctx-value strong { font-size: 14px; font-weight: 600; color: var(--dsw-alias-label-primary); }
.dsh-lm-ctx-dirty { font-size: 12px; color: var(--dsw-alias-state-warn-primary); white-space: nowrap; }
.dsh-lm-ctx-rail { position: relative; isolation: isolate; padding-bottom: 30px; }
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
.dsh-lm-group-icon { width: 14px; height: 14px; flex: none; border-radius: 3px; object-fit: contain; display: inline-block; }
.dsh-lm-brand-logo { flex: none; display: inline-block; color: var(--dsw-alias-link); }
.dsh-lm-group-count { font-size: 11.5px; color: var(--dsw-alias-label-secondary); white-space: nowrap; }
.dsh-lm-group-check { margin-left: auto; display: inline-flex; align-items: center; padding: 2px 3px; border-radius: 7px; cursor: pointer; user-select: none; }
.dsh-lm-group-check:hover { background: color-mix(in srgb, var(--dsw-alias-label-primary) 6%, transparent); }
.dsh-lm-group-check input { appearance: none; -webkit-appearance: none; width: 15px; height: 15px; margin: 0; flex: none; border-radius: 4px; border: 1.5px solid color-mix(in srgb, var(--dsw-alias-label-primary) 32%, transparent); background: color-mix(in srgb, var(--dsw-alias-label-primary) 9%, transparent); position: relative; cursor: pointer; transition: background 140ms, border-color 140ms; }
.dsh-lm-group-check:hover input { border-color: color-mix(in srgb, var(--dsw-alias-label-primary) 55%, transparent); }
.dsh-lm-group-check input:checked, .dsh-lm-group-check input:indeterminate { background: var(--dsw-alias-link); border-color: var(--dsw-alias-link); }
.dsh-lm-group-check input:checked::after { content: ""; position: absolute; left: 4px; top: 0.5px; width: 4px; height: 8px; border: solid var(--dsw-alias-label-primary-foreground, #fff); border-width: 0 2px 2px 0; transform: rotate(45deg); }
.dsh-lm-group-check input:indeterminate::after { content: ""; position: absolute; left: 3px; top: 5px; width: 7px; height: 2px; border-radius: 1px; background: var(--dsw-alias-label-primary-foreground, #fff); }
.dsh-lm-group.is-collapsed .dsh-lm-group-body { display: none; }
.dsh-lm-group-body { padding: 0 2px 2px; container-type: inline-size; }
.dsh-lm-tools-grid { display: grid; grid-template-columns: minmax(0, 1fr); gap: 6px; }
@container (min-width: 430px) { .dsh-lm-tools-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
@container (min-width: 660px) { .dsh-lm-tools-grid { grid-template-columns: repeat(3, minmax(0, 1fr)); } }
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
.dsh-lm-tool input, .dsh-lm-sec-row input, .dsh-lm-instr-row input { appearance: none; -webkit-appearance: none; width: 15px; height: 15px; margin: 2px 0 0 0; flex: none; border-radius: 5px; border: 1.5px solid color-mix(in srgb, var(--dsw-alias-label-primary) 34%, transparent); background: color-mix(in srgb, var(--dsw-alias-label-primary) 7%, transparent); position: relative; cursor: pointer; transition: background 140ms, border-color 140ms; }
.dsh-lm-tool:hover input:not(:checked):not(:disabled), .dsh-lm-sec-row:hover input:not(:checked):not(:disabled), .dsh-lm-instr-row:hover input:not(:checked):not(:disabled) { border-color: color-mix(in srgb, var(--dsw-alias-label-primary) 55%, transparent); background: color-mix(in srgb, var(--dsw-alias-label-primary) 14%, transparent); }
.dsh-lm-tool input:checked, .dsh-lm-sec-row input:checked, .dsh-lm-instr-row input:checked { background: var(--dsw-alias-link); border-color: var(--dsw-alias-link); }
.dsh-lm-tool input:checked::after, .dsh-lm-sec-row input:checked::after, .dsh-lm-instr-row input:checked::after { content: ""; position: absolute; left: 4px; top: 0.5px; width: 4px; height: 8px; border: solid var(--dsw-alias-label-primary-foreground); border-width: 0 2px 2px 0; transform: rotate(45deg); }
.dsh-lm-tool input:disabled { cursor: default; }
.dsh-lm-sec-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(330px, 1fr)); gap: 6px; }
.dsh-lm-sec-row { display: flex; align-items: center; gap: 6px; min-height: 34px; padding: 6px 10px; border: 1px solid var(--dsw-alias-border-l1); border-radius: 10px; background: var(--dsw-alias-card-fill); min-width: 0; transition: background 140ms, border-color 140ms, box-shadow 140ms; }
.dsh-lm-sec-row input { margin-top: 0; }
.dsh-lm-instr-row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; padding: 7px 10px; border: 1px solid var(--dsw-alias-border-l1); border-radius: 10px; background: var(--dsw-alias-card-fill); font-size: 12px; cursor: pointer; user-select: none; transition: background 140ms, border-color 140ms, box-shadow 140ms; }
.dsh-lm-instr-foot { border-top: 1px dashed var(--dsw-alias-border-l1); padding-top: 10px; }
.dsh-lm-instr-row input { margin-top: 0; }
.dsh-lm-instr-row:hover { background: color-mix(in srgb, var(--dsw-alias-label-primary) 4%, var(--dsw-alias-card-fill)); }
.dsh-lm-instr-row.is-on { border-color: transparent; background: color-mix(in srgb, var(--dsw-alias-link) 9%, transparent); box-shadow: inset 2px 0 0 var(--dsw-alias-link); }
.dsh-lm-instr-row.is-on:hover { background: color-mix(in srgb, var(--dsw-alias-link) 11%, transparent); }
.dsh-lm-instr-row input:disabled { cursor: default; }
.dsh-lm-instr-label { color: var(--dsw-alias-label-primary); font-weight: 500; }
.dsh-lm-sec-row.is-on { border-color: transparent; background: color-mix(in srgb, var(--dsw-alias-link) 9%, transparent); box-shadow: inset 2px 0 0 var(--dsw-alias-link); }
.dsh-lm-sec-label { display: flex; align-items: center; gap: 8px; flex: 1 1 auto; min-width: 0; cursor: pointer; }
.dsh-lm-sec-preview { flex: none; font: inherit; font-size: 11px; line-height: 1.4; padding: 2px 8px; border-radius: 999px; cursor: pointer; color: var(--dsw-alias-label-secondary); background: transparent; border: 1px solid var(--dsw-alias-border-l2); }
.dsh-lm-sec-preview:hover { color: var(--dsw-alias-label-primary); border-color: var(--dsw-alias-label-secondary); }
.dsh-lm-sec-empty { flex: none; font: inherit; font-size: 10.5px; line-height: 1.4; padding: 2px 7px; border-radius: 999px; color: var(--dsw-alias-label-secondary); background: transparent; border: 1px dashed var(--dsw-alias-border-l2); white-space: nowrap; cursor: pointer; }
.dsh-lm-sec-empty:hover { color: var(--dsw-alias-label-primary); border-color: var(--dsw-alias-label-secondary); }
.dsh-lm-sec-preview:focus-visible, .dsh-lm-sec-empty:focus-visible, .dsh-lm-group-toggle:focus-visible { outline: 2px solid var(--dsw-alias-link); outline-offset: 2px; border-radius: 999px; }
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
.dsh-lm-view { display: flex; flex-direction: column; gap: 14px; min-width: 0; }
.dsh-lm-view[hidden] { display: none; }
.dsh-lm-panel-nav, .dsh-lm-model-nav { max-width: 100%; scrollbar-width: none; }
.dsh-lm-panel-nav::-webkit-scrollbar, .dsh-lm-model-nav::-webkit-scrollbar { display: none; }
.dsh-lm-panel-nav { display: flex; width: 100%; flex: 0 0 auto; gap: 24px; padding: 0; overflow-x: auto; border: 0; border-bottom: 1px solid var(--dsw-alias-border-l1); border-radius: 0; background: transparent; }
.dsh-lm-panel-nav .dsh-lm-tab { position: relative; flex: 0 0 auto; min-width: 0; padding: 9px 1px 11px; border-radius: 0; background: transparent; font-size: 13px; text-align: left; white-space: nowrap; }
.dsh-lm-panel-nav .dsh-lm-tab:hover { color: var(--dsw-alias-label-primary); background: transparent; }
.dsh-lm-panel-nav .dsh-lm-tab.is-on { background: transparent; box-shadow: none; }
.dsh-lm-panel-nav .dsh-lm-tab.is-on::after { content: ""; position: absolute; right: 0; bottom: -1px; left: 0; height: 2px; border-radius: 999px; background: var(--dsw-alias-link); }
.dsh-lm-model-nav { width: max-content; flex: 0 0 auto; margin-top: -2px; overflow-x: auto; }
.dsh-lm-model-nav .dsh-lm-tab { flex: 0 0 auto; white-space: nowrap; }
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
.dsh-lm-table-wrap { overflow: auto; max-height: 360px; border: 1px solid var(--dsw-alias-border-l1); border-radius: 9px; }
.dsh-lm-table { width: 100%; border-collapse: collapse; font-size: 12px; }
.dsh-lm-table th { position: sticky; top: 0; z-index: 1; text-align: left; padding: 6px 8px; font-weight: 600; white-space: nowrap; background: var(--dsw-alias-bg-layer-2); border-bottom: 1px solid var(--dsw-alias-border-l2); }
.dsh-lm-table td { padding: 6px 8px; vertical-align: top; border-bottom: 1px solid var(--dsw-alias-border-l1); }
.dsh-lm-table tr:last-child td { border-bottom: 0; }
.dsh-lm-history-status { display: flex; flex-direction: column; gap: 3px; align-items: flex-start; }
.dsh-lm-history-error { max-width: 190px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 11.5px; color: var(--dsw-alias-state-error-primary); }
.dsh-lm-history-params { max-width: 250px; font-size: 11.5px; color: var(--dsw-alias-label-secondary); overflow-wrap: anywhere; }
.dsh-lm-history-compare { display: flex; flex-direction: column; gap: 6px; }
.dsh-lm-lib-list { display: flex; flex-direction: column; gap: 8px; }
.dsh-lm-lib-entry { display: flex; flex-direction: column; gap: 5px; padding: 10px 12px; border: 1px solid var(--dsw-alias-border-l1); border-radius: 10px; background: color-mix(in srgb, var(--dsw-alias-label-primary) 3%, transparent); }
.dsh-lm-lib-entry.is-orphan { border-color: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 45%, var(--dsw-alias-border-l1)); }
.dsh-lm-lib-files { display: flex; flex-direction: column; gap: 3px; padding: 6px 8px; border-radius: 8px; background: color-mix(in srgb, var(--dsw-alias-label-primary) 4%, transparent); }
.dsh-lm-lib-file { display: flex; align-items: center; gap: 6px; font-size: 11.5px; }
.dsh-lm-lib-external { display: flex; flex-direction: column; gap: 6px; border-top: 1px solid var(--dsw-alias-border-l1); padding-top: 8px; }
.dsh-lm-lib-external-row { display: flex; flex-direction: column; gap: 3px; padding: 8px 10px; border-radius: 9px; border: 1px solid var(--dsw-alias-border-l1); }
.dsh-lm-choice-list { display: flex; flex-direction: column; gap: 6px; }
.dsh-lm-choice { width: 100%; text-align: left; font: inherit; font-size: 12.5px; cursor: pointer; padding: 7px 10px; border-radius: 9px; border: 1px solid var(--dsw-alias-border-l2); background: var(--dsw-alias-card-fill); color: var(--dsw-alias-label-primary); }
.dsh-lm-choice:hover { background: var(--dsw-alias-bg-layer-2); }
.dsh-lm-choice.is-on { border-color: transparent; background: color-mix(in srgb, var(--dsw-alias-link) 9%, transparent); box-shadow: inset 2px 0 0 var(--dsw-alias-link); }
.dsh-lm-choice:disabled { opacity: .5; cursor: not-allowed; }
`

