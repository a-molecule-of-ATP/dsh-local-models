    // ── 63. 白名单卡片（工具 / 说明段共用；状态由 LocalModelsTab 持有） ──
    function renderWhitelistCard(props) {
      const {
        kind, applySectionPreset, applyToolPreset, busyAny, catalog, collapsed, deletePreset, mutateWl,
        onlyChecked, onResetWhitelist, openMenu, openPresetEditor, presetEditor, sectionQuery,
        setCollapsed, setGroupSections, setGroupTools, setOnlyChecked, setOpenMenu, setPresetEditor,
        setPreviewSection, setSectionChecked, setSectionQuery, setToolChecked, setToolQuery,
        submitPresetEditor, toolQuery, whitelist, wlDraft, wlModel, wlModelId,
      } = props
      if (!wlModelId || !wlModel) return null
      const isTool = kind === 'tool'
      const selectedNames = isTool ? wlDraft.allow : wlDraft.keepMeta
      const selectedSet = new Set(selectedNames)
      const catalogItems = isTool ? catalog.tools : catalog.sections
      const catalogNames = new Set(catalogItems.map((item) => item.name))
      const missingItems = selectedNames
        .filter((name) => !catalogNames.has(name))
        .map((name) => (isTool
          ? { name, zh: '当前环境没有此工具（已失效）', sourceId: MISSING_GROUP_ID, sourceLabel: '已选', kind: 'plugin', installed: false, visible: false, locked: false, missing: true }
          : { name, zh: '当前环境没有此说明段（已失效）', sourceId: MISSING_GROUP_ID, sourceLabel: '已选', kind: 'plugin', chars: 0, text: '', missing: true }))
      const removeMissing = () => {
        if (missingItems.length === 0) return
        const dead = new Set(missingItems.map((item) => item.name))
        if (isTool) mutateWl((cur) => ({ ...cur, allow: cur.allow.filter((name) => !dead.has(name)) }))
        else mutateWl((cur) => ({ ...cur, keepMeta: cur.keepMeta.filter((name) => !dead.has(name)) }))
      }
      const allItems = [...catalogItems, ...missingItems]
      const groups = groupItems(allItems)
      const usedGroups = groups.filter((group) => group.items.length > 0)
      const realGroupCount = usedGroups.filter((group) => group.sourceId !== MISSING_GROUP_ID).length
      const query = (isTool ? toolQuery : sectionQuery).trim().toLowerCase()
      const searching = query.length > 0
      const itemMatches = (item) => {
        if (isTool && onlyChecked && !selectedSet.has(item.name)) return false
        if (!searching) return true
        return item.name.toLowerCase().includes(query) ||
          (item.zh || '').toLowerCase().includes(query) ||
          (item.sourceId || '').toLowerCase().includes(query) ||
          (item.sourceLabel || '').toLowerCase().includes(query)
      }
      const visibleGroups = []
      for (const group of usedGroups) {
        const matched = group.items.filter(itemMatches)
        if (matched.length === 0) continue
        visibleGroups.push({ group, matched })
      }
      const groupKeyOf = (group) => kind + ':' + group.sourceId
      const isChineseLocale = () => {
        try {
          const lang = (typeof navigator !== 'undefined' && navigator.language) || (typeof document !== 'undefined' && document.documentElement && document.documentElement.lang) || 'zh'
          return /^zh/i.test(String(lang))
        } catch { return true }
      }
      const EN_GROUP_TITLES = { 'DSH 核心': 'DSH Core', '其他': 'Other', '其他已装插件': 'Other Plugins', '已选': 'Selected', '已失效（当前环境没有）': 'Unavailable' }
      const ownerSourceLabel = (group) => {
        const source = group.ownerSource || ''
        if (!source || group.kind === 'native') return null
        const zh = isChineseLocale()
        const map = {
          declared: zh ? '声明' : 'declared',
          mcp: 'MCP',
          inferred: zh ? '推断' : 'inferred',
          static: zh ? '词典' : 'static',
        }
        const text = map[source]
        if (!text) return null
        const tip = {
          declared: '来自插件 package.json 的 dsh.tools 显式声明',
          mcp: '来自 MCP 工具命名 mcp__<server>__<tool>',
          inferred: '根据插件源码里的 name 字面量推断',
          static: '来自内置静态/自动学习词典',
        }[source] || ''
        return h('span', { className: 'dsh-lm-pill', title: tip }, text)
      }
      const groupTitleOf = (group) => {
        const id = group.sourceId || ''
        const hasCjk = /[\u4e00-\u9fff]/.test(id)
        const label = group.sourceLabel || ''
        if (!isChineseLocale()) {
          if (!hasCjk) return id
          return EN_GROUP_TITLES[id] || (group.kind === 'native' ? 'DSH Built-in' : 'Plugins')
        }
        if (hasCjk) return id
        const title = label || id
        if (!title || title === id || title.includes(id)) return title || id
        return `${title} (${id})`
      }
      const defaultCollapsedFor = (group, index) => {
        if (group.sourceId === MISSING_GROUP_ID) return false
        return index !== 0
      }
      const isCollapsedFor = (group, index) => {
        if (searching) return false
        const value = collapsed[groupKeyOf(group)]
        return value === undefined ? defaultCollapsedFor(group, index) : value === true
      }
      const toggleGroup = (group, index) => {
        if (searching) return
        const key = groupKeyOf(group)
        const current = isCollapsedFor(group, index)
        setCollapsed((prev) => ({ ...prev, [key]: !current }))
      }
      const setAllCollapsed = (value) => {
        setCollapsed((prev) => {
          const next = { ...prev }
          for (const group of usedGroups) next[groupKeyOf(group)] = value
          return next
        })
      }
      const allCollapsedNow = usedGroups.length > 0 && usedGroups.every((group, index) => isCollapsedFor(group, index))
      const applyGroupCheck = (group, checked) => {
        if (isTool) setGroupTools(group.items, checked)
        else setGroupSections(group.items, checked)
      }
      const renderItems = (items) => {
        if (isTool) {
          return h('div', { className: 'dsh-lm-tools-grid' }, items.map((item) => {
            const on = selectedSet.has(item.name)
            const locked = item.locked === true
            return h(
              'label',
              {
                key: item.name,
                className: 'dsh-lm-tool' + (on ? ' is-on' : '') + (locked ? ' is-locked' : ''),
                title: item.name + (item.zh ? ' — ' + item.zh : ''),
                'data-tool': item.name,
              },
              h('input', {
                type: 'checkbox',
                checked: locked ? true : on,
                disabled: busyAny || locked,
                'aria-label': '允许工具：' + item.name,
                onChange: (event) => setToolChecked(item.name, !!(event && event.target && event.target.checked)),
              }),
              h(
                'span',
                { className: 'dsh-lm-tool-body' },
                h(
                  'span',
                  { className: 'dsh-lm-tool-line' },
                  h('code', null, item.name),
                  locked ? h('span', { className: 'dsh-lm-tag' }, '宿主自注册 · 不可移除', lockIcon()) : null,
                ),
                item.zh ? h('span', { className: 'dsh-lm-zh' }, item.zh) : null,
              ),
            )
          }))
        }
        return h('div', { className: 'dsh-lm-sec-grid' }, items.map((item) => {
          const on = selectedSet.has(item.name)
          const text = typeof item.text === 'string' ? item.text : ''
          const hasPreview = !item.missing && (item.chars > 0 || text.length > 0)
          return h(
            'div',
            {
              key: item.name,
              className: 'dsh-lm-sec-row' + (on ? ' is-on' : ''),
              title: item.name + (item.zh ? ' — ' + item.zh : ''),
              'data-section': item.name,
            },
            h(
              'label',
              { className: 'dsh-lm-sec-label' },
              h('input', {
                type: 'checkbox',
                checked: on,
                disabled: busyAny,
                'aria-label': '保留说明段：' + item.name,
                onChange: (event) => setSectionChecked(item.name, !!(event && event.target && event.target.checked)),
              }),
              h('code', null, item.name),
              item.zh ? h('span', { className: 'dsh-lm-zh' }, item.zh) : null,
              item.chars > 0 ? h('span', { className: 'dsh-lm-sec-chars' }, item.chars + ' 字') : null,
            ),
            hasPreview
              ? h('button', {
                  type: 'button',
                  className: 'dsh-lm-sec-preview',
                  title: '预览该说明段的原文（置空前采集）',
                  'data-preview': item.name,
                  onClick: () => setPreviewSection({ name: item.name, zh: item.zh || '', chars: item.chars || 0, text }),
                }, '预览')
              : item.missing
                ? null
                : h('button', {
                    type: 'button',
                    className: 'dsh-lm-sec-empty',
                    'data-empty-section': item.name,
                    'data-role': 'empty-section',
                    title: '条件性 / 动态说明段：本次拼装时宿主未产出正文（例如未进入计划模式、未配置 MCP 服务器、对应工具未启用）',
                    'aria-label': '查看说明段「' + item.name + '」为何本次为空',
                    onClick: () => setPreviewSection({ name: item.name, zh: item.zh || '', chars: item.chars || 0, text: '', empty: true }),
                  }, '本次为空'),
          )
        }))
      }
      const groupNodes = visibleGroups.map(({ group, matched }, index) => {
        const collapsedNow = isCollapsedFor(group, index)
        const selectedInGroup = group.items.filter((item) => selectedSet.has(item.name)).length
        const checkable = group.items.filter((item) => !item.locked)
        const selectedCheckable = checkable.filter((item) => selectedSet.has(item.name)).length
        const allOn = checkable.length > 0 && selectedCheckable === checkable.length
        const someOn = selectedCheckable > 0
        const indeterminate = someOn && !allOn
        const stateAttr = allOn ? 'all' : indeterminate ? 'some' : 'none'
        const dotClass = 'dsh-lm-dot ' + (group.kind === 'native' ? 'native' : 'third')
        return h(
          'div',
          {
            key: kind + ':' + group.sourceId,
            className: 'dsh-lm-group' + (collapsedNow ? ' is-collapsed' : ''),
            'data-group': group.sourceId,
            'data-kind': kind,
          },
          h(
            'div',
            { className: 'dsh-lm-group-head' },
            h(
              'button',
              {
                type: 'button',
                className: 'dsh-lm-group-toggle',
                'aria-expanded': !collapsedNow,
                'aria-label': (collapsedNow ? '展开分组：' : '收起分组：') + groupTitleOf(group),
                title: group.sourceLabel || group.sourceId,
                onClick: () => toggleGroup(group, index),
              },
              h('span', { className: 'dsh-lm-chevron' }, '▸'),
              h('span', { className: dotClass, 'aria-hidden': 'true' }),
              h('span', { className: 'dsh-lm-group-title' + (group.kind === 'native' ? ' native' : '') }, groupTitleOf(group)),
              ownerSourceLabel(group),
            ),
            h(
              'label',
              {
                className: 'dsh-lm-group-check',
                title: '整组全选 / 清空',
                'data-state': stateAttr,
                'data-group-check': group.sourceId,
              },
              h('input', {
                type: 'checkbox',
                checked: allOn,
                disabled: busyAny || checkable.length === 0,
                'aria-label': '整组全选：' + groupTitleOf(group),
                ref: (node) => {
                  if (node && typeof node === 'object') node.indeterminate = indeterminate
                },
                onChange: (event) => applyGroupCheck(group, !!(event && event.target && event.target.checked)),
              }),
            ),
            group.sourceId === MISSING_GROUP_ID && selectedInGroup > 0
              ? uiButton('移除失效项', removeMissing, { small: true, title: '把这些当前环境不存在的工具从白名单中移除（保存白名单后写入配置）' })
              : null,
            h('span', { className: 'dsh-lm-group-count' }, selectedInGroup + ' / ' + group.items.length),
          ),
          h('div', { className: 'dsh-lm-group-body' }, renderItems(matched)),
        )
      })

      const cardId = isTool ? 'local-models-tools-card' : 'local-models-sections-card'
      const title = isTool ? '允许的工具' : '保留的说明段'
      const hintText = isTool
        ? '按模型限制可见工具；组头复选框可整组全选 / 清空；工具自带的说明段（单个或共享的 tool:* 段）会随勾选自动保留 / 撤回，不在说明段卡片里单独列出'
        : '插件独立注册到系统提示词的说明段；取消勾选 = 置空文本撤回；点「预览」看采集到的原文；工具说明段（tool:*）已和工具绑定，不在本卡列出；底部开关控制宿主注入的工作区指令（AGENTS.md）'
      const instructionRow = isTool
        ? null
        : h(
            'label',
            {
              className: 'dsh-lm-instr-row' + (wlDraft.agentInstructions === 'keep' ? ' is-on' : ''),
              title: '宿主 @deepseek-ai/dsh-agent-instructions 会在对话里注入 ~/.dsh/AGENTS.md、项目 AGENTS.md 等 <system-reminder> 工作区指令；默认不发给本地模型，勾选后保留',
            },
            h('input', {
              type: 'checkbox',
              checked: wlDraft.agentInstructions === 'keep',
              disabled: busyAny,
              'data-role': 'agent-instructions-toggle',
              'aria-label': '保留工作区指令注入（AGENTS.md）',
              onChange: (event) => mutateWl((cur) => ({
                ...cur,
                agentInstructions: event && event.target && event.target.checked ? 'keep' : 'hide',
              })),
            }),
            h('span', { className: 'dsh-lm-instr-label' }, '保留工作区指令注入'),
            h('span', { className: 'dsh-lm-muted' }, 'AGENTS.md / CLAUDE.md 等宿主注入的 <system-reminder> 消息；取消勾选 = 不发给本地模型（默认）'),
          )
      const userPresets = isTool ? whitelist.toolPresets : whitelist.sectionPresets
      const builtins = isTool ? TOOL_PRESETS : SECTION_PRESETS
      let hintNode = null
      if (isTool && catalog.tools.length === 0) {
        hintNode = h('div', { className: 'dsh-lm-empty-hint', 'data-role': 'tool-catalog-hint' },
          '尚未采集到工具清单：点击「刷新」重试。')
      } else if (!isTool && catalog.sections.length === 0) {
        hintNode = h('div', { className: 'dsh-lm-empty-hint', 'data-role': 'section-catalog-hint' },
          '尚未采集到说明段清单：先用本地模型发一条消息，再点「刷新」。')
      }

      const presetEditorNode = presetEditor && presetEditor.kind === kind
        ? h(
            'div',
            { className: 'dsh-lm-row' },
            h(
              'span',
              { className: 'dsh-lm-preset-edit' },
              h('input', {
                id: 'local-models-preset-name',
                type: 'text',
                className: 'dsh-lm-preset-input',
                value: presetEditor.name,
                maxLength: PRESET_NAME_MAX,
                placeholder: '预设名称（最多 32 字）',
                'aria-label': '预设名称',
                onChange: (event) => {
                  const value = event && event.target ? event.target.value : ''
                  setPresetEditor((prev) => (prev ? { ...prev, name: value } : prev))
                },
              }),
              uiButton('保存预设', submitPresetEditor, { small: true, variant: 'primary' }),
              uiButton('取消', () => setPresetEditor(null), { small: true }),
            ),
          )
        : null

      const menuKey = 'preset:' + kind
      const menuOpen = openMenu === menuKey
      const presetMenu = h(
        'div',
        { className: 'dsh-lm-menu-wrap', onClick: stopMenuClick },
        uiButton('预设 ▾', () => setOpenMenu(menuOpen ? null : menuKey), {
          small: true,
          title: '预设组合：应用、另存、重命名或删除；恢复默认也在这里',
        }),
        menuOpen
          ? h(
              'div',
              { className: 'dsh-lm-menu', role: 'menu' },
              h('div', { className: 'dsh-lm-menu-label' }, '内置预设'),
              builtins.map((preset) => h(
                'button',
                {
                  key: 'builtin:' + preset.name,
                  type: 'button',
                  role: 'menuitem',
                  className: 'dsh-lm-menu-item',
                  'data-preset-name': preset.name,
                  onClick: () => {
                    setOpenMenu(null)
                    if (isTool) applyToolPreset(preset)
                    else applySectionPreset(preset)
                  },
                },
                preset.name,
              )),
              userPresets.length > 0 ? h('div', { className: 'dsh-lm-menu-sep' }) : null,
              userPresets.length > 0 ? h('div', { className: 'dsh-lm-menu-label' }, '我的预设') : null,
              userPresets.map((preset) => h(
                'div',
                { key: 'user:' + preset.id, className: 'dsh-lm-menu-item' },
                h('button', {
                  type: 'button',
                  role: 'menuitem',
                  className: 'dsh-lm-menu-apply',
                  'data-preset-name': preset.name,
                  onClick: () => {
                    setOpenMenu(null)
                    if (isTool) applyToolPreset(preset)
                    else applySectionPreset(preset)
                  },
                }, preset.name),
                h('button', {
                  type: 'button',
                  className: 'dsh-lm-menu-icon',
                  title: '重命名预设：' + preset.name,
                  'aria-label': '重命名预设：' + preset.name,
                  onClick: () => {
                    setOpenMenu(null)
                    openPresetEditor(kind, 'rename', preset)
                  },
                }, '✎'),
                h('button', {
                  type: 'button',
                  className: 'dsh-lm-menu-icon',
                  title: '删除预设：' + preset.name,
                  'aria-label': '删除预设：' + preset.name,
                  onClick: () => {
                    setOpenMenu(null)
                    deletePreset(kind, preset)
                  },
                }, '×'),
              )),
              h('div', { className: 'dsh-lm-menu-sep' }),
              h('button', {
                type: 'button',
                role: 'menuitem',
                className: 'dsh-lm-menu-item',
                onClick: () => {
                  setOpenMenu(null)
                  openPresetEditor(kind, 'create', null)
                },
              }, '＋ 保存当前为预设…'),
              isTool
                ? h('button', {
                    type: 'button',
                    role: 'menuitem',
                    className: 'dsh-lm-menu-item danger',
                    onClick: () => {
                      setOpenMenu(null)
                      mutateWl((cur) => ({ ...cur, allow: [] }))
                    },
                  }, '清空全部勾选')
                : null,
              h('div', { className: 'dsh-lm-menu-sep' }),
              h('button', {
                type: 'button',
                role: 'menuitem',
                className: 'dsh-lm-menu-item danger',
                onClick: () => {
                  setOpenMenu(null)
                  onResetWhitelist()
                },
              }, '恢复默认（删除此模型覆盖）'),
            )
          : null,
      )

      const searchRow = h(
        'div',
        { className: 'dsh-lm-row' },
        h('input', {
          id: 'local-models-' + kind + '-search',
          type: 'text',
          className: 'dsh-lm-input dsh-lm-grow',
          value: isTool ? toolQuery : sectionQuery,
          placeholder: isTool
            ? '搜索工具名或中文释义，例如 read / 读取 / 浏览器'
            : '搜索说明段，例如 identity / 身份 / file',
          'aria-label': isTool ? '搜索工具' : '搜索说明段',
          onChange: (event) => {
            const value = event && event.target ? event.target.value : ''
            if (isTool) setToolQuery(value)
            else setSectionQuery(value)
          },
        }),
        h('span', { className: 'dsh-lm-muted' }, '共 ' + catalogItems.length + ' 项 · ' + realGroupCount + ' 个来源'),
        isTool
          ? uiButton(onlyChecked ? '显示全部工具' : '只看已勾选', () => setOnlyChecked((prev) => !prev), { small: true })
          : null,
        uiButton(allCollapsedNow ? '全部展开' : '全部折叠', () => setAllCollapsed(!allCollapsedNow), { small: true }),
      )

      return h(
        'div',
        { key: 'whitelist-' + kind, className: 'dsh-lm-card', id: cardId },
        h(
          'div',
          { className: 'dsh-lm-card-head' },
          h('h3', { className: 'dsh-lm-title' }, title),
          h('span', { className: 'dsh-lm-pill info', 'data-role': kind + '-model-chip' }, wlModel.label),
          h('span', { className: 'dsh-lm-grow' }),
          presetMenu,
          h('button', { type: 'button', className: 'dsh-lm-hint', title: hintText, 'aria-label': hintText }, 'i'),
          h('span', { className: 'dsh-lm-pill ok', 'data-role': kind + '-summary' }, '已选 ' + selectedSet.size + ' 项'),
        ),
        presetEditorNode,
        hintNode,
        searchRow,
        groupNodes,
        instructionRow ? h('div', { className: 'dsh-lm-instr-foot' }, instructionRow) : null,
      )
    }

