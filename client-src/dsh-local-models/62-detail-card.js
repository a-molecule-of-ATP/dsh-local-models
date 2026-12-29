    // ── 62. 模型详情卡（显存预算 / 上下文滑轨 / 高级设置入口；状态由 LocalModelsTab 持有） ──
    function renderDetailCard(props) {
      const {
        model, advFormOf, busy, busyAny, ctxConfirmKey, ctxHotKey, dirtyKindsFor, drafts,
        onDelete, onSaveAdvanced, onSaveModel, onStart, onStop, openMenu,
        probeJob, onProbeContext, cancelProbe,
        probeMinTps, setProbeMinTps,
        setAdvForms, setCtxConfirmKey, setCtxHotKey, setDrafts, setOpenMenu,
      } = props
      const external = model.external === true || (typeof model.baseUrl === 'string' && model.baseUrl.length > 0)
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
        const weightsMiB = finiteNumber(budgetInfo.weightsMiB)
        if (weightsMiB === null || kvPerToken === null) return null
        const runtimeMiB = finiteNumber(budgetInfo.runtimeMiB) ?? 0
        const safetyMiB = finiteNumber(budgetInfo.safetyMiB) ?? 0
        // free 尚未就绪（强制重探测窗口）时以总计显存保守框住，避免档位瞬间放开到无穷再回落闪烁
        const boundMiB = finiteNumber(budgetInfo.freeMiB) ?? finiteNumber(budgetInfo.totalMiB)
        if (boundMiB === null) return null
        const availableMiB = boundMiB - weightsMiB - runtimeMiB - safetyMiB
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
      const curveIntercept = finiteNumber(budgetInfo && budgetInfo.curveInterceptMiB)
      const curveSlopePer1k = finiteNumber(budgetInfo && budgetInfo.curveSlopeMiBPer1k)
      const previewBudget = (() => {
        if (!budgetInfo || budgetInfo.running === true || draftValue === null) return budgetInfo
        if (budgetInfo.freeMiB === null || budgetInfo.freeMiB === undefined) return budgetInfo
        const freeMiB = budgetInfo.freeMiB
        const weightsMiB = finiteNumber(budgetInfo.weightsMiB) ?? 0
        // 有实测曲线时按曲线口径折算，与后端预算条、推荐值保持一致，
        // 避免拖动档位又跳回静态估算、出现「推荐能用却报超预算」的自相矛盾。
        if (curveIntercept !== null && curveSlopePer1k !== null && curveSlopePer1k > 0) {
          const estimatedMiB = Math.round(curveIntercept + (curveSlopePer1k / 1024) * draftValue)
          const kvMiB = Math.max(0, estimatedMiB - weightsMiB - baseRuntimeMiB - baseSafetyMiB)
          const fits = estimatedMiB <= freeMiB
          const headroomMiB = freeMiB - estimatedMiB
          return {
            ...budgetInfo,
            kvMiB,
            estimatedMiB,
            fits,
            strictFits: fits,
            headroomMiB,
            toleranceMiB: 0,
            note: fits ? undefined : '预计超出空闲显存 ' + Math.abs(headroomMiB) + ' MiB（按实测曲线）',
            suggestedContextWindow: fits ? null : budgetInfo.suggestedContextWindow,
          }
        }
        if (kvPerToken === null) return budgetInfo
        const kvMiB = Math.ceil(kvPerToken * draftValue)
        const tolerance = finiteNumber(budgetInfo.toleranceMiB) ?? 0
        const estimatedMiB = weightsMiB + kvMiB + baseRuntimeMiB + baseSafetyMiB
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
      const probeOwn = !!(probeJob && model.id && probeJob.modelId === model.id)
      const probeActive = !!(probeOwn && ACTIVE_PROBE_JOB_STATES.indexOf(probeJob.state) >= 0)
      const probeNotice = (() => {
        if (!probeOwn || probeActive) return null
        if (probeJob.state === 'canceled') return '实测已取消，可重新发起。'
        if (probeJob.state === 'error') return '实测失败：' + ((probeJob.error && probeJob.error.message) || '未知错误')
        if (probeJob.state === 'done') {
          if (probeJob.bestContext === null) return (probeJob.error && probeJob.error.message) || '当前可用显存没有任何档位能装下，已停止回填。'
          const base = '实测完成：可用最大上下文 ' + formatContext(probeJob.bestContext) + '，已回填本模型并保存。'
          return probeJob.envWarning ? base + '\n' + probeJob.envWarning : base
        }
        return null
      })()
      const canStart = runtime.state !== 'running' && runtime.state !== 'starting' && runtime.state !== 'stopping'
      const fitsFalse = !!(model.budget && model.budget.fits === false)
      const mmprojMissing = !external && !!(model.vision === true && model.mmprojExists === false && model.raw && model.raw.mmproj)
      const legacyMmprojMissing = !external && !!(model.vision !== true && model.mmprojExists === false && model.raw && model.raw.mmproj)
      const canStop = runtime.state !== 'stopped' && runtime.state !== 'stopping'
      const startTitle = fitsFalse
        ? overBudgetMessage(model.budget.estimatedMiB, model.budget.freeMiB)
        : mmprojMissing
          ? mmprojMissingMessage()
          : external
            ? '检查外部 OpenAI 兼容服务是否可达并重新接入（不会启动子进程）'
            : (dirtyKindsFor(model).length > 0 ? '有未保存改动，启动前会询问是否保存' : undefined)
      const runtimeBits = []
      if (runtime.port !== null) runtimeBits.push('端口 ' + runtime.port)
      if (runtime.pid !== null) runtimeBits.push('PID ' + runtime.pid)
      const metaBits = []
      if (external) metaBits.push('外部服务：' + model.baseUrl)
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
          external ? pill('外部服务', 'info') : null,
          runtimeBits.length > 0 ? h('span', { className: 'dsh-lm-muted' }, runtimeBits.join(' · ')) : null,
          h('span', { className: 'dsh-lm-grow' }),
          uiButton(labelFor('start:' + model.key, '启动', '启动中…'), () => onStart(model), {
            variant: 'primary',
            disabled: busyAny || !canStart || fitsFalse || mmprojMissing,
            title: startTitle,
          }),
          uiButton(labelFor('stop:' + model.key, '停止', '停止中…'), () => onStop(model), {
            disabled: busyAny || !canStop,
            title: external ? '外部模型：停止只解除本插件接入，不会结束外部进程' : undefined,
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
          ? h('div', { className: 'dsh-lm-warn-text', 'data-role': 'budget-over' }, overBudgetMessage(model.budget.estimatedMiB, model.budget.freeMiB) + (
              previewBudget && previewBudget.suggestedContextWindow && previewBudget.suggestedContextWindow >= CONTEXT_MIN && previewBudget.suggestedContextWindow !== (draftValue === null ? model.contextWindow : draftValue)
                ? ' 可点击上方建议上下文降低占用后保存，或换更小模型。'
                : ' 请换用更小的模型或关闭占用显存的程序后重试。'
            ))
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
            h(
              'div',
              { className: 'dsh-lm-ctx-tools' },
              h(
                'label',
                { className: 'dsh-lm-probe-tps' },
                h('span', { className: 'dsh-lm-muted' }, '可用线≥'),
                h('input', {
                  type: 'number',
                  min: 5,
                  max: 300,
                  step: 5,
                  value: probeMinTps,
                  disabled: busyAny || probeActive,
                  'aria-label': '一键实测可用吞吐下限（token/s）',
                  title: '实测可用线（token/s）：一键实测每起一档都会真发请求测生成速度，低于此值的档位判为「太慢、不可用」，不进推荐。填你能接受的最低生成速度。\n建议：流畅对话 25~40；能用即可、不太急 15~25；追求很快 40 以上（线越高越保守，推荐值会相应变小）。默认 30。',
                  className: 'dsh-lm-input narrow' + ((busyAny || probeActive) ? ' is-disabled' : ''),
                  onChange: (event) => setProbeMinTps(event && event.target ? String(event.target.value) : ''),
                }),
                h('span', { className: 'dsh-lm-muted' }, 't/s'),
              ),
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
              probeActive
                ? uiButton(
                    '实测中 ' + (probeJob.tested || 0) + '/' + (probeJob.total || probeJob.tiers.length),
                    () => {},
                    { small: true, disabled: true, title: '正在逐档真机起停 llama-server，求出绝不超预算的最大上下文' },
                  )
                : uiButton(
                    '一键实测',
                    () => onProbeContext(model),
                    {
                      small: true,
                      disabled: busyAny,
                      title: '真实启动 llama-server 逐档二分，探出「真用了绝不超预算」的最大上下文并自动回填保存（会先停止运行中的模型）',
                    },
                  ),
              probeActive
                ? uiButton('取消实测', () => cancelProbe(), { small: true, variant: 'danger', disabled: busyAny })
                : null,
            ),
            changed
              ? h(
                  'div',
                  { className: 'dsh-lm-ctx-save' },
                  h('span', { className: 'dsh-lm-ctx-dirty', 'data-role': 'ctx-dirty' }, '● 未保存改动'),
                  uiButton(
                    '撤销',
                    () => {
                      setCtxConfirmKey(null)
                      setDrafts((prev) => dropDraftEntry(prev, model.key))
                    },
                    { small: true, disabled: busyAny, title: '恢复到上次保存的上下文长度' },
                  ),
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
                )
              : null,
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
          probeOwn && probeActive
            ? h(
                'div',
                { className: 'dsh-lm-ctx-preview', 'data-role': 'probe-progress', 'aria-live': 'polite' },
                h(
                  'div',
                  { className: 'dsh-lm-row' },
                  h('span', { className: 'dsh-lm-label' }, Math.round(((probeJob.tested || 0) / Math.max(1, probeJob.total || probeJob.tiers.length)) * 100) + '%'),
                  h('span', { className: 'dsh-lm-muted dsh-lm-grow' }, probeJob.currentContext !== null ? '正在实测 ' + formatContext(probeJob.currentContext) + ' 档（' + (probeJob.tested || 0) + '/' + (probeJob.total || probeJob.tiers.length) + '）' : '准备实测…'),
                ),
                h(
                  'div',
                  { className: 'dsh-lm-track' },
                  h('div', { className: 'dsh-lm-fill', style: { width: Math.round(((probeJob.tested || 0) / Math.max(1, probeJob.total || probeJob.tiers.length)) * 100) + '%' } }),
                ),
                probeJob.bestContext !== null ? h('div', { className: 'dsh-lm-muted' }, '已探明可用最大：' + formatContext(probeJob.bestContext)) : null,
              )
            : (probeOwn && probeNotice
              ? h('div', { className: 'dsh-lm-ctx-preview', 'data-role': 'probe-notice', 'aria-live': 'polite' }, probeNotice)
              : null),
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

