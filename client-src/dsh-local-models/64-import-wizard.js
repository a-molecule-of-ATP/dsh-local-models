    // ── 64. 导入模型向导（GGUF 本机文件 / Ollama 三步骤；状态由 LocalModelsTab 持有） ──
    function renderImportWizard(props) {
      const {
        closeImport, importOpen, wizard, patchWizard, scanOllama, inspectGguf, inspectOllama,
        runImport, toggleAutoMmproj, pickStep2Mmproj, finishImport, setImportOpen, setWizard,
        importJob, importJobActive, cancelImport,
      } = props
      if (!importOpen || wizard === null) return null
      const w = wizard
      const busyWizard = w.importBusy === true || w.inspectBusy === true
      const busyInspect = w.inspectBusy === true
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
          w.importBusy && importJob ? h(
            'div',
            { className: 'dsh-lm-modal-body-col', 'data-role': 'import-progress' },
            h(
              'div',
              { className: 'dsh-lm-row' },
              h('span', { className: 'dsh-lm-label' }, importJob.percent + '%'),
              importJob.asset
                ? h('span', { className: 'dsh-lm-muted dsh-lm-grow' }, '当前文件 ' + importJob.asset + ' · ' + formatBytes(importJob.received) + ' / ' + formatBytes(importJob.total))
                : h('span', { className: 'dsh-lm-muted dsh-lm-grow' }, IMPORT_JOB_LABELS[importJob.state] || importJob.state),
            ),
            h(
              'div',
              { className: 'dsh-lm-track' },
              h('div', { className: 'dsh-lm-fill', style: { width: importJob.percent + '%' } }),
            ),
            h(
              'div',
              { className: 'dsh-lm-muted' },
              '阶段：' + (IMPORT_JOB_LABELS[importJob.state] || importJob.state) +
                ' · 已完成 ' + formatBytes(importJob.completedBytes) + ' / ' + formatBytes(importJob.totalBytes),
            ),
          ) : null,
          w.error ? h('div', { className: 'dsh-lm-banner dsh-lm-banner-error', role: 'alert' }, w.error) : null,
          h(
            'div',
            { className: 'dsh-lm-foot' },
            h('span', { className: 'dsh-lm-grow' }),
            uiButton('上一步', () => patchWizard({ step: 1, error: null }), { disabled: busyWizard }),
            importJobActive
              ? uiButton('取消导入', cancelImport, { variant: 'danger', disabled: busyInspect })
              : null,
            importJobActive
              ? uiButton('导入中 ' + importJob.percent + '%', runImport, { variant: 'primary', disabled: true })
              : uiButton('开始导入', runImport, { variant: 'primary', disabled: busyWizard }),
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
              if (!busyInspect) {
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
              disabled: busyInspect,
              onClick: () => {
                setImportOpen(false)
                setWizard(null)
              },
            }, '关闭'),
          ),
          h('div', { className: 'dsh-lm-modal-content' }, steps, bodyNode),
        ),
      )
    }

