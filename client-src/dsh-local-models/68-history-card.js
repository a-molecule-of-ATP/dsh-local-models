    // ── 68. 运行性能历史记录卡片（按时间列表 + 按参数分组对比） ──
    function historyStopReasonLabel(reason) {
      const map = {
        user: '手动停止',
        switch: '切换模型',
        config: '保存配置',
        delete: '删除模型',
        idle: '空闲自动停止',
        shutdown: 'DSH 退出',
        probe: '上下文探测',
        'start-failed': '启动失败',
        crashed: '进程崩溃',
        unknown: '未知原因',
      }
      return map[reason] || reason || '未知原因'
    }

    function historyStatusCell(record) {
      if (record.status === 'running') {
        return h('div', { className: 'dsh-lm-history-status' }, pill('运行中', 'info'))
      }
      if (record.status === 'crashed') {
        return h(
          'div',
          { className: 'dsh-lm-history-status' },
          pill('异常退出', 'danger'),
          h('div', { className: 'dsh-lm-history-error', title: record.error || '' }, record.error || 'llama-server 意外退出'),
        )
      }
      if (record.status === 'failed') {
        return h(
          'div',
          { className: 'dsh-lm-history-status' },
          pill('启动失败', 'danger'),
          h('div', { className: 'dsh-lm-history-error', title: record.error || '' }, record.error || '启动过程失败'),
        )
      }
      return h(
        'div',
        { className: 'dsh-lm-history-status' },
        pill('已停止', 'neutral'),
        h('div', { className: 'dsh-lm-muted' }, historyStopReasonLabel(record.stopReason)),
      )
    }

    function historyParamsKey(record) {
      const p = record.params || {}
      return JSON.stringify([
        record.modelId,
        p.contextWindow ?? null,
        p.maxTokens ?? null,
        p.kvType ?? '',
        p.parallel ?? null,
        p.flashAttention ?? '',
        p.fit === true,
        p.ngl ?? null,
        p.vision === true,
        Array.isArray(p.extraArgs) ? p.extraArgs : [],
        p.cpuMoe === true,
        p.nCpuMoe ?? null,
        p.moeCacheMiB ?? null,
        p.moeCacheCpuShare ?? null,
        p.specType ?? '',
        p.specDraftModel ?? '',
        p.specDraftMax ?? null,
        p.specDraftMin ?? null,
        p.specDraftNgl ?? null,
        p.specDraftUbatch ?? null,
        p.specDraftCpuMoe === true,
        p.cacheRamMiB ?? null,
        p.ctxCheckpoints ?? null,
      ])
    }

    function aggregateHistoryByParams(runs) {
      const groups = new Map()
      for (const record of runs) {
        if (record.status === 'running') continue
        const key = historyParamsKey(record)
        let group = groups.get(key)
        if (!group) {
          group = {
            key,
            modelId: record.modelId,
            modelName: record.modelName,
            params: record.params,
            count: 0,
            requestCount: 0,
            speedSum: 0,
            speedN: 0,
            ttftSum: 0,
            ttftN: 0,
            peakVramMiB: null,
            lastAt: '',
            lastStatus: record.status,
          }
          groups.set(key, group)
        }
        group.count += 1
        group.requestCount += Number(record.requestCount) || 0
        const speed = record.avgTokensPerSec !== null && record.avgTokensPerSec !== undefined
          ? record.avgTokensPerSec
          : record.tokensPerSec
        if (speed !== null && speed !== undefined && Number(speed) > 0) {
          group.speedSum += Number(speed)
          group.speedN += 1
        }
        const ttft = record.avgTtftMs !== null && record.avgTtftMs !== undefined
          ? record.avgTtftMs
          : record.ttftMs
        if (ttft !== null && ttft !== undefined && Number(ttft) >= 0) {
          group.ttftSum += Number(ttft)
          group.ttftN += 1
        }
        if (record.peakVramMiB !== null && record.peakVramMiB !== undefined) {
          group.peakVramMiB = group.peakVramMiB === null
            ? Number(record.peakVramMiB)
            : Math.max(group.peakVramMiB, Number(record.peakVramMiB))
        }
        const at = record.endedAt || record.startedAt || ''
        if (at >= group.lastAt) {
          group.lastAt = at
          group.lastStatus = record.status
        }
      }
      return Array.from(groups.values())
        .map((group) => ({
          ...group,
          avgSpeed: group.speedN > 0 ? group.speedSum / group.speedN : null,
          avgTtft: group.ttftN > 0 ? group.ttftSum / group.ttftN : null,
        }))
        .sort((a, b) => String(b.lastAt).localeCompare(String(a.lastAt)))
    }

    function renderHistoryCard(props) {
      const { data } = props
      const runs = data === null ? [] : (data.runHistory || [])
      const comparisons = aggregateHistoryByParams(runs)
      const sortedRuns = runs.slice().sort((a, b) => {
        const at = String(b.startedAt || b.endedAt || '')
        const bt = String(a.startedAt || a.endedAt || '')
        return at.localeCompare(bt)
      })
      return h(
        'div',
        { className: 'dsh-lm-card', 'data-role': 'history-card' },
        h(
          'div',
          { className: 'dsh-lm-card-head' },
          h('div', { className: 'dsh-lm-card-title' }, '运行性能历史记录'),
          pill('最近 ' + runs.length + ' 次', 'neutral', '最多保留 200 条，本面板展示最近 50 条'),
          h('span', { className: 'dsh-lm-grow' }),
        ),
        h(
          'div',
          { className: 'dsh-lm-muted' },
          '每次启动记录启动参数、上下文档位、首字延迟（TTFT）、生成速度、显存峰值、token 用量与异常退出原因；随页面状态刷新自动更新。',
        ),
        runs.length === 0
          ? h('div', { className: 'dsh-lm-muted', 'data-role': 'history-empty' }, '暂无运行记录：启动一次模型并发起对话后，这里会出现性能数据。')
          : [
              h(
                'div',
                { key: 'table', className: 'dsh-lm-table-wrap' },
                h(
                  'table',
                  { className: 'dsh-lm-table', 'data-role': 'history-table' },
                  h(
                    'thead',
                    null,
                    h(
                      'tr',
                      null,
                      h('th', null, '时间'),
                      h('th', null, '模型'),
                      h('th', null, '状态 / 停止原因'),
                      h('th', null, '启动参数'),
                      h('th', null, '请求数'),
                      h('th', null, 'TTFT'),
                      h('th', null, '生成速度'),
                      h('th', null, '显存峰值'),
                      h('th', null, '输入 / 输出 tokens'),
                      h('th', null, '用时'),
                    ),
                  ),
                  h(
                    'tbody',
                    null,
                    sortedRuns.map((record) => {
                      const when = record.endedAt || record.startedAt
                      const ttft = record.avgTtftMs !== null && record.avgTtftMs !== undefined ? record.avgTtftMs : record.ttftMs
                      const speed = record.avgTokensPerSec !== null && record.avgTokensPerSec !== undefined
                        ? record.avgTokensPerSec
                        : record.tokensPerSec
                      return h(
                        'tr',
                        { key: record.id || (record.modelId + ':' + record.startedAt), 'data-role': 'history-row', 'data-run-id': record.id },
                        h('td', { title: when ? new Date(when).toLocaleString() : '' }, formatDateTime(when) || '—'),
                        h(
                          'td',
                          null,
                          h('div', null, record.modelName),
                          h('div', { className: 'dsh-lm-id' }, record.modelId),
                        ),
                        h('td', null, historyStatusCell(record)),
                        h('td', { className: 'dsh-lm-history-params' }, runParamsSummary(record.params)),
                        h('td', null, String(record.requestCount || 0)),
                        h('td', null, formatDurationMs(ttft)),
                        h('td', null, formatRate(speed)),
                        h('td', null, formatMiBText(record.peakVramMiB)),
                        h('td', null, String(record.inputTokens || 0) + ' / ' + String(record.outputTokens || 0)),
                        h('td', null, formatDurationMs(record.durationMs)),
                      )
                    }),
                  ),
                ),
              ),
              h(
                'div',
                { key: 'compare', className: 'dsh-lm-history-compare', 'data-role': 'history-compare' },
                h('div', { className: 'dsh-lm-label' }, '按参数分组对比'),
                comparisons.length === 0
                  ? h('div', { className: 'dsh-lm-muted' }, '还没有已结束的运行可供对比。')
                  : h(
                      'div',
                      { className: 'dsh-lm-table-wrap' },
                      h(
                        'table',
                        { className: 'dsh-lm-table', 'data-role': 'history-compare-table' },
                        h(
                          'thead',
                          null,
                          h(
                            'tr',
                            null,
                            h('th', null, '模型'),
                            h('th', null, '参数组合'),
                            h('th', null, '次数'),
                            h('th', null, '请求数'),
                            h('th', null, '平均速度'),
                            h('th', null, '平均 TTFT'),
                            h('th', null, '显存峰值'),
                            h('th', null, '最近运行'),
                          ),
                        ),
                        h(
                          'tbody',
                          null,
                          comparisons.map((group) => h(
                            'tr',
                            { key: group.key, 'data-role': 'history-compare-row' },
                            h('td', null, group.modelName),
                            h('td', { className: 'dsh-lm-history-params' }, runParamsSummary(group.params)),
                            h('td', null, String(group.count)),
                            h('td', null, String(group.requestCount)),
                            h('td', null, formatRate(group.avgSpeed)),
                            h('td', null, formatDurationMs(group.avgTtft)),
                            h('td', null, formatMiBText(group.peakVramMiB)),
                            h(
                              'td',
                              null,
                              formatDateTime(group.lastAt) || '—',
                              group.lastStatus === 'crashed'
                                ? ' · 异常退出'
                                : group.lastStatus === 'failed'
                                  ? ' · 启动失败'
                                  : ' · 已停止',
                            ),
                          )),
                        ),
                      ),
                    ),
              ),
            ],
      )
    }
