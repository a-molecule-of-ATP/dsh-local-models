    // ── 65. 引擎卡与引擎下载弹窗（状态由 LocalModelsTab 持有） ──
    function renderEngineCard(props) {
      const {
        data, engine, engineDraft, engineJobActive, engineSettingsOpen, autoStartDraft, prewarmDraft, idleDraft,
        busy, busyAny, engineDirtyRef, autoStartDirtyRef, prewarmDirtyRef, idleDirtyRef,
        setEngineDraft, setAutoStartDraft, setPrewarmDraft, setIdleDraft, setEngineSettingsOpen,
        onSaveSettings, onSwitchEngine, openDownload,
      } = props
      return engine === null
        ? null
        : (() => {
            const normPath = (value) => String(value || '').replace(/\\/g, '/').toLowerCase()
            const activeManaged = (engine.managed || []).find((item) => normPath(item.exePath) === normPath(engine.path))
            const activeModelsText = engine.runningModelIds && engine.runningModelIds.length > 0
              ? engine.runningModelIds.join('、')
              : (engine.runningModelId || '')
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
                  (activeModelsText ? ' · 运行中：' + activeModelsText : '')
                : '设备：未探测到显存信息' + (activeModelsText ? ' · 运行中：' + activeModelsText : ''),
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
                    activeManaged && normPath(activeManaged.exePath) === normPath(item.exePath)
                      ? pill('使用中', 'info')
                      : item.valid && typeof onSwitchEngine === 'function'
                        ? uiButton('使用此引擎', () => onSwitchEngine(item), {
                            small: true,
                            disabled: busyAny,
                            title: '把当前实际生效引擎切换为该托管引擎并保存 enginePath',
                          })
                        : null,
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
                      h(
                        'label',
                        { className: 'dsh-lm-check' },
                        h('input', {
                          id: 'local-models-prewarm',
                          type: 'checkbox',
                          checked: prewarmDraft,
                          disabled: busyAny,
                          onChange: (event) => {
                            prewarmDirtyRef.current = true
                            setPrewarmDraft(!!(event && event.target && event.target.checked))
                          },
                        }),
                        h('span', null, 'DSH 启动时预热引擎'),
                      ),
                      h('span', { className: 'dsh-lm-muted' }, '后台运行引擎设备探测预热可执行文件与 GPU 后端；不加载模型、不占显存'),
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
    }

    function renderDownloadModal(props) {
      const {
        busy, busyAny, cancelEngineInstall, downloadBackend, downloadOpen, engine, engineJob,
        engineJobActive, jobSpeed, setDownloadBackend, setDownloadOpen, startEngineInstall,
      } = props
      return !downloadOpen || engine === null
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
    }

