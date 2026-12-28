    // ── 66. 弹窗：说明段预览 / 删除模型 / 未保存改动三选一（状态由 LocalModelsTab 持有） ──
    function renderPreviewModal(props) {
      const { previewSection, setPreviewSection } = props
      return previewSection === null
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
                : h('div', { className: 'dsh-lm-modal-empty' }, previewSection.empty
                  ? '本次拼装没有正文：这是条件性 / 动态说明段，本次未进入对应场景（如计划模式、MCP 服务器、相关工具未启用），宿主没有产出内容。'
                  : '尚未采集到该说明段的原文：用本地模型发一条消息后，再点「刷新」采集。'),
            ),
          )
    }

    function renderDeleteModal(props) {
      const { busy, busyAny, confirmDelete, deleteFiles, deleteTarget, isLibraryModel, setDeleteFiles, setDeleteTarget } = props
      if (deleteTarget === null) return null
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
    }

    function renderUnsavedModal(props) {
      const { busy, busyAny, onUnsavedChoice, unsavedPrompt } = props
      return unsavedPrompt === null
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
    }

