    // ── 67. 模型库磁盘管理卡片 ──
    function libraryRoleLabel(role) {
      if (role === 'model') return 'GGUF'
      if (role === 'shard') return '分片'
      if (role === 'mmproj') return 'mmproj'
      if (role === 'meta') return '配置快照'
      if (role === 'symlink') return '符号链接'
      return '其他'
    }

    function renderLibraryCard(props) {
      const { busy, busyAny, data, openAdopt, openRemoveOrphan } = props
      const disk = data === null ? null : data.libraryDisk
      if (!disk) return null
      const entries = disk.entries || []
      const external = disk.externalModels || []
      return h(
        'div',
        { className: 'dsh-lm-card', 'data-role': 'library-card' },
        h(
          'div',
          { className: 'dsh-lm-card-head' },
          h('div', { className: 'dsh-lm-card-title' }, '模型库磁盘管理'),
          pill('总占用 ' + formatBytes(disk.totalBytes), 'info'),
          pill('已配置目录 ' + disk.configuredCount, disk.configuredCount > 0 ? 'success' : 'neutral'),
          pill('孤儿目录 ' + disk.orphanCount, disk.orphanCount > 0 ? 'warning' : 'neutral', disk.orphanCount > 0 ? '未被任何模型配置引用的目录，可清理释放空间' : '无孤儿目录'),
          h('span', { className: 'dsh-lm-grow' }),
        ),
        h(
          'div',
          { className: 'dsh-lm-row' },
          h('span', { className: 'dsh-lm-muted' }, '模型库根目录：'),
          h('span', { className: 'dsh-lm-path' }, disk.root || '未设置'),
        ),
        disk.orphanCount > 0
          ? h('div', { className: 'dsh-lm-muted' }, '孤儿目录共占用 ' + formatBytes(disk.orphanBytes) + '；删除前会再次确认目录未被配置引用，删除后不可恢复。')
          : null,
        entries.length === 0
          ? h('div', { className: 'dsh-lm-muted' }, '模型库目录为空，或模型库尚未创建。')
          : h(
              'div',
              { className: 'dsh-lm-lib-list' },
              entries.map((entry) => {
                const removing = typeof busy === 'string' && busy === 'orphan:' + entry.id
                const modelLabel = entry.modelNames && entry.modelNames.length > 0 ? entry.modelNames.join('、') : ''
                return h(
                  'div',
                  {
                    key: entry.id,
                    className: 'dsh-lm-lib-entry' + (entry.orphan ? ' is-orphan' : ''),
                    'data-role': 'library-entry',
                    'data-library-id': entry.id,
                  },
                  h(
                    'div',
                    { className: 'dsh-lm-row' },
                    entry.configured
                      ? pill('已配置模型', 'success')
                      : pill('孤儿目录', 'warning'),
                    h('span', { className: 'dsh-lm-name' }, entry.id),
                    modelLabel ? h('span', { className: 'dsh-lm-muted' }, '→ ' + modelLabel) : null,
                    h('span', { className: 'dsh-lm-grow' }),
                    h('span', { className: 'dsh-lm-muted' }, (entry.fileCount || 0) + ' 个文件 · ' + formatBytes(entry.totalBytes)),
                    entry.orphan
                      ? uiButton(removing ? '删除中…' : '删除孤儿目录', () => openRemoveOrphan(entry), {
                          variant: 'danger',
                          small: true,
                          disabled: busyAny,
                        })
                      : null,
                  ),
                  h(
                    'div',
                    { className: 'dsh-lm-row' },
                    h('span', { className: 'dsh-lm-path' }, entry.dir || ''),
                  ),
                  h(
                    'div',
                    { className: 'dsh-lm-row' },
                    entry.hasGguf
                      ? pill(entry.shardCount > 1 ? '分片 × ' + entry.shardCount : '主模型文件', 'neutral')
                      : pill('缺少主 GGUF', 'danger'),
                    entry.hasMmproj ? pill('含 mmproj', 'neutral') : null,
                    entry.brokenMeta ? pill('model.json 缺失或损坏', 'warning') : null,
                    entry.metaId && entry.metaId !== entry.id
                      ? h('span', { className: 'dsh-lm-muted' }, 'model.json 记录的 id 为 ' + entry.metaId)
                      : null,
                    entry.metaName ? h('span', { className: 'dsh-lm-muted' }, '名称：' + entry.metaName) : null,
                    entry.symlinkCount > 0 ? pill('含 ' + entry.symlinkCount + ' 个符号链接（不跟随）', 'warning') : null,
                  ),
                  entry.files && entry.files.length > 0
                    ? h(
                        'div',
                        { className: 'dsh-lm-lib-files' },
                        entry.files.map((file) => h(
                          'div',
                          { key: file.name, className: 'dsh-lm-lib-file' },
                          h('span', { className: 'dsh-lm-pill' }, libraryRoleLabel(file.role)),
                          h('span', { className: 'dsh-lm-path dsh-lm-grow' }, file.name),
                          h('span', { className: 'dsh-lm-muted' }, file.symlink ? '符号链接' : formatBytes(file.sizeBytes)),
                        )),
                      )
                    : null,
                )
              }),
            ),
        h(
          'div',
          { className: 'dsh-lm-lib-external', 'data-role': 'library-external' },
          h('div', { className: 'dsh-lm-row' }, h('span', { className: 'dsh-lm-label' }, '未入库的外部模型'), h('span', { className: 'dsh-lm-muted' }, '文件不在模型库目录内，可一键移入统一管理')),
          external.length === 0
            ? h('div', { className: 'dsh-lm-muted' }, '所有已配置模型都在模型库内。')
            : external.map((model) => {
                const adopting = typeof busy === 'string' && busy === 'adopt:' + model.id
                return h(
                  'div',
                  { key: model.id, className: 'dsh-lm-lib-external-row', 'data-role': 'library-external-model', 'data-model-id': model.id },
                  h(
                    'div',
                    { className: 'dsh-lm-row' },
                    h('span', { className: 'dsh-lm-name' }, model.name),
                    h('span', { className: 'dsh-lm-id' }, model.id),
                    model.contextWindow !== null ? pill('上下文 ' + formatContext(model.contextWindow), 'neutral') : null,
                    model.mmproj ? pill('含 mmproj', 'neutral') : null,
                    h('span', { className: 'dsh-lm-grow' }),
                    uiButton(adopting ? '移入中…' : '移入模型库', () => openAdopt(model), {
                      variant: 'primary',
                      small: true,
                      disabled: busyAny,
                      title: '把外部模型文件搬进模型库并更新配置路径',
                    }),
                  ),
                  h('div', { className: 'dsh-lm-path' }, model.gguf || ''),
                )
              }),
        ),
      )
    }
