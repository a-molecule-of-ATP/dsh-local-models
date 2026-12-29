    // ── 通用 UI 原子：下拉、按钮、显存预算条
    function groupItems(items) {
      const groups = []
      const byKey = new Map()
      for (const item of items) {
        const key = item.sourceId + '\u0000' + item.kind
        let group = byKey.get(key)
        if (!group) {
          group = { sourceId: item.sourceId, sourceLabel: item.sourceLabel, kind: item.kind, ownerSource: item.ownerSource || '', items: [] }
          byKey.set(key, group)
          groups.push(group)
        } else {
          if (typeof item.sourceLabel === 'string' && item.sourceLabel && (!group.sourceLabel || (group.sourceLabel.startsWith('插件 · ') && !item.sourceLabel.startsWith('插件 · ')))) {
            group.sourceLabel = item.sourceLabel
          }
          const rank = { declared: 4, mcp: 3, inferred: 2, static: 1 }
          if (item.ownerSource && (rank[item.ownerSource] || 0) > (rank[group.ownerSource] || 0)) group.ownerSource = item.ownerSource
        }
        group.items.push(item)
      }
      return groups
    }

    const pluginIconCache = new Map()

    function PluginSourceIcon(props) {
      const pkgName = props && typeof props.pkgName === 'string' ? props.pkgName : ''
      const [src, setSrc] = React.useState(() => (pkgName && pluginIconCache.get(pkgName)) || '')
      React.useEffect(() => {
        let alive = true
        if (!pkgName || !/^(@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/i.test(pkgName)) return undefined
        if (pluginIconCache.has(pkgName)) {
          setSrc(pluginIconCache.get(pkgName))
          return undefined
        }
        fetch(BRIDGE + '/plugin-icon', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ package: pkgName }),
        })
          .then((response) => response.json())
          .then((data) => {
            const icon = data && data.ok && typeof data.icon === 'string' ? data.icon : ''
            pluginIconCache.set(pkgName, icon)
            if (alive) setSrc(icon)
          })
          .catch(() => { pluginIconCache.set(pkgName, '') })
        return () => { alive = false }
      }, [pkgName])
      if (!src) return h('span', { className: 'dsh-lm-dot third', 'aria-hidden': 'true' })
      return h('img', {
        className: 'dsh-lm-group-icon',
        src,
        width: 14,
        height: 14,
        alt: '',
        'aria-hidden': 'true',
        loading: 'lazy',
      })
    }

    function sourceMark(group, size) {
      const kind = group && group.kind
      if (kind === 'native') {
        if (HostFishLogo) return h(HostFishLogo, { size: size || 14, className: 'dsh-lm-brand-logo' })
        return h('span', { className: 'dsh-lm-dot native', 'aria-hidden': 'true' })
      }
      return h(PluginSourceIcon, { pkgName: (group && group.sourceId) || '' })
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
      if (budget && budget.external === true) {
        const free = finiteNumber(budget.freeMiB)
        const total = finiteNumber(budget.totalMiB)
        return h(
          'div',
          { className: 'dsh-lm-budget', 'data-role': 'budget-external' },
          h(
            'div',
            { className: 'dsh-lm-row' },
            h('span', { className: 'dsh-lm-label' }, '显存预算'),
            pill('外部服务 · 不校验预算', 'info'),
            free !== null || total !== null
              ? h('span', { className: 'dsh-lm-muted' }, (free !== null ? '空闲 ' + free + ' MiB' : '') + (free !== null && total !== null ? ' / ' : '') + (total !== null ? '总计 ' + total + ' MiB' : ''))
              : null,
          ),
          h('div', { className: 'dsh-lm-muted' }, budget.note || '外部进程由外部程序管理：本插件不启动/不结束它，也不对其做显存预算校验。'),
        )
      }
      if (budget && budget.running === true) {
        const measured = finiteNumber(budget.measuredTotalMiB)
        const used = finiteNumber(budget.estimatedMiB) ?? measured
        const free = finiteNumber(budget.freeMiB)
        const total = finiteNumber(budget.totalMiB)
        const usagePct = total !== null && total > 0 && used !== null ? Math.round((used / total) * 100) : null
        const pillText = measured !== null
          ? '运行中 · 实测占用 ' + measured + ' MiB' + (usagePct !== null ? '（' + usagePct + '%）' : '')
          : used !== null
            ? '运行中 · 实测校准占用 ' + used + ' MiB' + (usagePct !== null ? '（' + usagePct + '%）' : '')
            : '运行中 · 暂未取到实测占用'
        const head = h(
          'div',
          { className: 'dsh-lm-row' },
          h('span', { className: 'dsh-lm-label' }, '显存预算'),
          pill(pillText, used !== null ? 'info' : 'neutral'),
          budget.calibrated === true
            ? pill('实测校准', 'info', budget.calibrationSource === 'gpu-process'
                ? '已按运行中 llama-server 进程实测显存校准'
                : '已按 llama-server 启动日志实测 buffer 校准')
            : null,
          used !== null
            ? h(
                'span',
                { className: 'dsh-lm-muted' },
                '已用 ' + used + ' MiB' +
                  (free !== null ? ' / 空闲 ' + free + ' MiB' : '') +
                  (total !== null ? ' / 总计 ' + total + ' MiB' : ''),
              )
            : null,
        )
        if (used === null) {
          return h(
            'div',
            { className: 'dsh-lm-budget', 'data-role': 'budget-running' },
            head,
            h('div', { className: 'dsh-lm-muted' }, budget.note || '模型运行中，暂未取到实测显存；停止后再按实时空闲估算启动预算。'),
          )
        }
        const weights = finiteNumber(budget.weightsMiB)
        const kv = finiteNumber(budget.kvMiB)
        const runtime = finiteNumber(budget.runtimeMiB)
        const knownParts = weights !== null && kv !== null && runtime !== null
        const other = total !== null && free !== null ? Math.max(0, total - used - free) : 0
        const scale = total !== null && total > 0 ? total : Math.max(1, used + (free ?? 0))
        const segPct = (part) => Math.min(100, Math.max(0, (part / scale) * 100))
        const round1 = (n) => Math.round(n * 10) / 10
        return h(
          'div',
          { className: 'dsh-lm-budget', 'data-role': 'budget-running' },
          head,
          h(
            'div',
            { className: 'dsh-lm-track', role: 'img', 'aria-label': '显存使用情况：权重 / KV / 计算与运行 / 其他占用 / 空闲' },
            knownParts
              ? h('div', { className: 'dsh-lm-seg weights', title: '权重 ' + weights + ' MiB', style: { width: Math.round(segPct(weights)) + '%' } })
              : null,
            knownParts
              ? h('div', { className: 'dsh-lm-seg kv', title: 'KV 缓存 ' + kv + ' MiB', style: { width: Math.round(segPct(kv)) + '%' } })
              : null,
            knownParts
              ? h('div', { className: 'dsh-lm-seg runtime', title: '计算与运行 ' + runtime + ' MiB', style: { width: Math.round(segPct(runtime)) + '%' } })
              : null,
            other > 0
              ? h('div', { className: 'dsh-lm-seg other', title: '其他占用 ' + round1(other) + ' MiB', style: { width: Math.round(segPct(other)) + '%' } })
              : null,
          ),
          h(
            'div',
            { className: 'dsh-lm-muted' },
            knownParts
              ? '权重 ' + weights + ' MiB · KV ' + kv + ' MiB · 计算与运行 ' + runtime + ' MiB = 实测占用 ' + used + ' MiB'
                + (total !== null ? ' · 其他占用 ' + round1(other) + ' MiB' : '')
                + (free !== null ? ' · 空闲 ' + free + ' MiB' : '')
                + (total !== null ? ' · 总计 ' + total + ' MiB' : '')
                + (budget.architectureNote ? ' · ' + budget.architectureNote : '')
              : '实测占用 ' + used + ' MiB' +
                (free !== null ? ' · 空闲 ' + free + ' MiB' : '') +
                (total !== null ? ' · 总计 ' + total + ' MiB' : ''),
          ),
          budget.note
            ? h('div', { className: 'dsh-lm-muted' }, budget.note)
            : null,
          budget.semanticNote
            ? h('div', { className: 'dsh-lm-muted' }, '语义参数：' + budget.semanticNote)
            : null,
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
        budget.suggestedContextWindow >= CONTEXT_MIN &&
        budget.suggestedContextWindow !== contextWindow
      const runtimeParts = []
      const driver = finiteNumber(budget.driverMiB)
      const compute = finiteNumber(budget.computeMiB)
      const vision = finiteNumber(budget.visionMiB)
      if (driver !== null) runtimeParts.push('驱动 ' + driver)
      if (compute !== null) runtimeParts.push('计算 ' + compute)
      if (vision !== null && vision > 0) runtimeParts.push('视觉 ' + vision)
      const moeCache = finiteNumber(budget.moeCacheMiB)
      if (moeCache !== null && moeCache > 0) runtimeParts.push('MoE 缓存 ' + moeCache)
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
            title: '按当前实时空闲显存估算：权重 + KV + 计算与运行开销（驱动 / 计算缓冲 / 视觉）+ 安全余量（WDDM 约 8%）。运行中 llama-server 的占用已从实时空闲扣除，不再加回；启动新模型时直接按此刻剩余空闲显存校验，显存允许时可同时驻留多个模型。未实测校准时启动判定含约 2.5% 显存容差，首次启动后按 llama-server 日志实测校准。',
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
        budget.semanticNote
          ? h('div', { className: 'dsh-lm-muted' }, '语义参数：' + budget.semanticNote)
          : null,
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

