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

    function renderAdoptModal(props) {
      const {
        adoptRemoveSource, adoptTarget, adoptTransfer, busy, busyAny, confirmAdopt,
        libraryDisk, setAdoptRemoveSource, setAdoptTarget, setAdoptTransfer,
      } = props
      if (adoptTarget === null) return null
      const target = adoptTarget
      const adopting = typeof busy === 'string' && busy.indexOf('adopt:') === 0
      const root = libraryDisk && libraryDisk.root ? String(libraryDisk.root) : '模型库'
      const transferOptions = [
        ['auto', '自动（硬链接优先，失败回退复制）'],
        ['copy', '复制（占用更多磁盘，不影响源文件）'],
        ['link', '硬链接（最快、不占额外空间，跨盘会失败）'],
      ]
      return h(
        'div',
        {
          className: 'dsh-lm-modal-mask',
          onClick: (event) => {
            if (event.target === event.currentTarget && !busyAny) setAdoptTarget(null)
          },
        },
        h(
          'div',
          {
            className: 'dsh-lm-modal dsh-lm-modal-sm',
            role: 'dialog',
            'aria-modal': 'true',
            'aria-label': '移入模型库',
            'data-role': 'adopt-dialog',
          },
          h(
            'div',
            { className: 'dsh-lm-modal-head' },
            h('div', { className: 'dsh-lm-modal-title' }, '把模型移入模型库：' + target.name + '？'),
            h('button', {
              type: 'button',
              className: 'dsh-lm-btn sm',
              disabled: busyAny,
              onClick: () => setAdoptTarget(null),
            }, '关闭'),
          ),
          h(
            'div',
            { className: 'dsh-lm-modal-content' },
            h('div', { className: 'dsh-lm-muted' }, '会把外部模型文件搬进插件模型库目录，并更新配置中的路径；之后可在「模型库磁盘」里统一管理。'),
            h('div', { className: 'dsh-lm-muted' }, '源路径：' + target.gguf),
            h('div', { className: 'dsh-lm-muted' }, '目标目录：' + root + (root.slice(-1) === '/' || root.slice(-1) === '\\' ? '' : '/') + target.id + '/'),
            target.mmproj ? h('div', { className: 'dsh-lm-muted' }, '同时移入视觉投影文件：' + target.mmproj) : null,
            h('div', { className: 'dsh-lm-muted' }, '搬运方式'),
            h(
              'div',
              { className: 'dsh-lm-choice-list', 'data-role': 'adopt-transfer' },
              transferOptions.map(([value, label]) => h(
                'button',
                {
                  key: value,
                  type: 'button',
                  className: 'dsh-lm-choice' + (adoptTransfer === value ? ' is-on' : ''),
                  'aria-pressed': adoptTransfer === value,
                  disabled: busyAny,
                  onClick: () => setAdoptTransfer(value),
                },
                label,
              )),
            ),
            h(
              'label',
              { className: 'dsh-lm-check' },
              h('input', {
                id: 'adopt-remove-source',
                type: 'checkbox',
                checked: adoptRemoveSource === true,
                disabled: busyAny,
                onChange: (event) => setAdoptRemoveSource(!!(event && event.target && event.target.checked)),
              }),
              h('span', null, '入库成功后删除外部原文件（不可恢复）'),
            ),
            adoptRemoveSource === true
              ? h('div', { className: 'dsh-lm-warn-text', 'data-role': 'adopt-remove-warning' }, '注意：会直接删除源 GGUF / mmproj 文件，删除后无法通过本插件恢复。')
              : null,
            h(
              'div',
              { className: 'dsh-lm-foot' },
              h('span', { className: 'dsh-lm-grow' }),
              uiButton('取消', () => setAdoptTarget(null), { disabled: busyAny }),
              uiButton(adopting ? '移入中…' : '确认移入', confirmAdopt, { variant: 'primary', disabled: busyAny }),
            ),
          ),
        ),
      )
    }

    function renderOrphanModal(props) {
      const { busy, busyAny, confirmRemoveOrphan, orphanTarget, setOrphanTarget } = props
      if (orphanTarget === null) return null
      const target = orphanTarget
      const removing = typeof busy === 'string' && busy.indexOf('orphan:') === 0
      return h(
        'div',
        {
          className: 'dsh-lm-modal-mask',
          onClick: (event) => {
            if (event.target === event.currentTarget && !busyAny) setOrphanTarget(null)
          },
        },
        h(
          'div',
          {
            className: 'dsh-lm-modal dsh-lm-modal-sm',
            role: 'dialog',
            'aria-modal': 'true',
            'aria-label': '删除孤儿目录',
            'data-role': 'orphan-dialog',
          },
          h(
            'div',
            { className: 'dsh-lm-modal-head' },
            h('div', { className: 'dsh-lm-modal-title' }, '删除孤儿目录 ' + target.id + '？'),
            h('button', {
              type: 'button',
              className: 'dsh-lm-btn sm',
              disabled: busyAny,
              onClick: () => setOrphanTarget(null),
            }, '关闭'),
          ),
          h(
            'div',
            { className: 'dsh-lm-modal-content' },
            h('div', { className: 'dsh-lm-muted' }, '该目录没有被任何已配置模型引用，共 ' + (target.fileCount || 0) + ' 个文件，占用 ' + formatBytes(target.totalBytes) + '。'),
            h('div', { className: 'dsh-lm-path' }, target.dir),
            h('div', { className: 'dsh-lm-warn-text', 'data-role': 'orphan-remove-warning' }, '删除后不可恢复；会移除整个目录及其中的 GGUF / mmproj / model.json 等文件。'),
            h(
              'div',
              { className: 'dsh-lm-foot' },
              h('span', { className: 'dsh-lm-grow' }),
              uiButton('取消', () => setOrphanTarget(null), { disabled: busyAny }),
              uiButton(removing ? '删除中…' : '删除孤儿目录', confirmRemoveOrphan, { variant: 'danger', disabled: busyAny }),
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

