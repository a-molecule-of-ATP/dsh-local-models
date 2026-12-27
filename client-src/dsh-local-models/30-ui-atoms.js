    // ── 通用 UI 原子：下拉、按钮、显存预算条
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

