    // ── 61. 模型条与空态（纯渲染函数；状态由 LocalModelsTab 持有） ──
    function renderLoadingBlock(props) {
      const { data, loading } = props
      return data === null && loading
        ? h('div', { className: 'dsh-lm-card dsh-lm-center' }, h('span', { className: 'dsh-lm-muted' }, '正在读取本地模型状态…'))
        : null
    }

    function renderEmptyBlock(props) {
      const { data, models, busy, busyAny, openImport, onRefresh } = props
      return data !== null && models.length === 0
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
    }

    function renderModelsRow(props) {
      const { models, selectedModel, busyAny, guardAction, openImport, setSelectedModelId, setPresetEditor } = props
      return models.length > 0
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
                ? (measured !== null ? '实测占用 ' + measured + ' MiB' : (estimated !== null ? '实测占用 ' + estimated + ' MiB（校准）' : '运行中 · 不做预计'))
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
    }

