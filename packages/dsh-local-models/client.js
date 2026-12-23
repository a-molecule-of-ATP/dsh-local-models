/**
 * dsh-local-models 客户端面板（Phase 1）。
 *
 * 挂在 DSH Web「插件」页的 `plugins.tab` 槽位上，作为「本地模型」标签页出现。
 * 浏览器里拿不到 cordis 服务，所有读写都走宿主注册的 HTTP bridge（全部 POST，
 * JSON）：`/api/dsh-local-models/<route>`，路由与响应形状见 docs/CONTRACT-phase1.md §2。
 *
 * 功能（只做 Phase 1 最小可用，不做导入向导 / 引擎下载）：
 *   - 顶部标题 + 引擎路径与是否存在（正常 / 未找到）
 *   - 模型卡：名称、id、上下文 -c 可编辑保存、运行状态（含端口 / PID）、启动 / 停止 / 删除
 *   - 空态提示 + 刷新
 *   - 全局设置：空闲卸载分钟数（idleMinutes）可改保存
 *   - 挂载即拉 /state，之后每 2 秒轮询一次（页面不可见时跳过），操作成功后重拉
 *   - 所有请求带 AbortController 超时：state 15s、start 150s、其它 60s
 *
 * 约定：
 *   - 样式只用内联样式 + 宿主 CSS 变量（--card、--muted、--border、--foreground、
 *     --muted-foreground、--status-* / --status-*-surface、--border-radius-md/lg），
 *     不写死颜色、不用渐变与阴影。
 *   - 不用 JSX，全部 React.createElement；不引入宿主 UI 组件包，只用 require('react')。
 *   - 容错：state 缺字段、接口失败、宿主没给 slots 都不能让页面白屏。
 *   - 文案只有中文。
 */

const LOCAL_MODELS_MODULE = {
  id: 'dsh-local-models',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    // DSH 0.3 实际提供的是 --dsw-alias-* / --dsw-radius-* 变量；旧的
    // --card / --foreground 等变量并不存在，会让原生控件退回白底白字。
    // 下拉全部改为宿主 DOM 渲染的自定义菜单，不再依赖原生 <select> 弹层与 color-scheme。

    const BRIDGE = '/api/dsh-local-models'
    const POLL_MS = 2000
    // 与 dsh-local-profile 的 DEFAULT_PROFILES 对齐；面板只保存覆盖值，留空即恢复默认。
    const TOOL_PROFILE_MODELS = [
      { id: 'qwen3.5-4b', label: '4B 视觉 OCR' },
      { id: 'deepseek-r1-8b', label: 'R1 长文推理' },
      { id: 'qwen3.5-9b', label: '9B 中文与代码' },
    ]
    const TOOL_PROFILE_DEFAULTS = {
      'qwen3.5-4b': ['read_image', 'read', 'grep', 'glob', 'im_read', 'im_history'],
      'deepseek-r1-8b': ['read', 'grep', 'glob', 'im_read', 'im_history', 'web_fetch', 'read_mcp_resource'],
      'qwen3.5-9b': ['read', 'grep', 'glob', 'im_read', 'im_history', 'web_fetch', 'read_mcp_resource', 'skill'],
    }
    const TOOL_PROFILE_KEEP_META_DEFAULT = ['context:file-reference']
    const TOOL_PROFILE_ALLOWED = new Set([
      'read_image', 'read', 'grep', 'glob', 'im_read', 'im_history',
      'web_fetch', 'read_mcp_resource', 'skill',
    ])
    // fetch 没有默认超时：/state 给 15s，/start 要等引擎就绪（宿主最多等 120s）给 150s，其余 60s。
    const TIMEOUT_STATE_MS = 15000
    const TIMEOUT_START_MS = 150000
    const TIMEOUT_DEFAULT_MS = 60000

    const RUNTIME_LABELS = {
      stopped: '已停止',
      starting: '启动中',
      running: '运行中',
      stopping: '停止中',
      error: '出错',
    }
    const RUNTIME_TONES = {
      stopped: 'neutral',
      starting: 'warning',
      running: 'success',
      stopping: 'warning',
      error: 'danger',
    }
    const TONE_COLORS = {
      success: {
        color: 'var(--dsw-alias-state-success-primary)',
        background: 'var(--dsw-alias-bg-l2)',
        borderColor: 'var(--dsw-alias-state-success-primary)',
      },
      warning: {
        color: 'var(--dsw-alias-state-warn-primary)',
        background: 'var(--dsw-alias-bg-l2)',
        borderColor: 'var(--dsw-alias-state-warn-primary)',
      },
      danger: {
        color: 'var(--dsw-alias-state-error-primary)',
        background: 'var(--dsw-alias-bg-l2)',
        borderColor: 'var(--dsw-alias-state-error-primary)',
      },
      info: {
        color: 'var(--dsw-alias-brand-primary)',
        background: 'var(--dsw-alias-bg-l2)',
        borderColor: 'var(--dsw-alias-brand-primary)',
      },
      neutral: {
        color: 'var(--dsw-alias-label-secondary)',
        background: 'var(--dsw-alias-bg-l2)',
        borderColor: 'var(--dsw-alias-border-l2)',
      },
    }

    const S = {
      page: {
        display: 'flex',
        flexDirection: 'column',
        gap: '16px',
        padding: '20px 24px',
        boxSizing: 'border-box',
        width: '100%',
        maxWidth: '960px',
        color: 'var(--dsw-alias-label-primary)',
        fontSize: '13px',
        lineHeight: 1.5,
      },
      headerRow: {
        display: 'flex',
        alignItems: 'flex-start',
        gap: '12px',
        flexWrap: 'wrap',
      },
      header: { display: 'flex', flexDirection: 'column', gap: '2px', minWidth: 0 },
      grow: { flex: '1 1 auto' },
      title: {
        margin: 0,
        fontSize: '20px',
        fontWeight: 600,
        color: 'var(--dsw-alias-label-primary)',
        lineHeight: 1.3,
      },
      subtitle: { margin: 0, fontSize: '13px', color: 'var(--dsw-alias-label-secondary)' },
      offline: { fontSize: '12px', color: 'var(--dsw-alias-state-warn-primary)', alignSelf: 'center' },
      card: {
        display: 'flex',
        flexDirection: 'column',
        gap: '10px',
        boxSizing: 'border-box',
        padding: '12px 16px',
        background: 'var(--dsw-alias-card-fill)',
        border: '1px solid var(--dsw-alias-border-l2)',
        borderRadius: 'var(--dsw-radius-lg)',
      },
      cardTitle: { fontSize: '14px', fontWeight: 600, color: 'var(--dsw-alias-label-primary)' },
      list: { display: 'flex', flexDirection: 'column', gap: '12px' },
      row: {
        display: 'flex',
        alignItems: 'center',
        gap: '8px',
        flexWrap: 'wrap',
        minWidth: 0,
      },
      name: { fontSize: '15px', fontWeight: 600, color: 'var(--dsw-alias-label-primary)' },
      idChip: {
        fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
        fontSize: '12px',
        padding: '1px 6px',
        color: 'var(--dsw-alias-label-secondary)',
        background: 'var(--dsw-alias-bg-l2)',
        borderRadius: 'var(--dsw-radius-md)',
      },
      muted: { fontSize: '12px', color: 'var(--dsw-alias-label-secondary)' },
      label: { fontSize: '13px', color: 'var(--dsw-alias-label-primary)' },
      path: {
        fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
        fontSize: '12px',
        color: 'var(--dsw-alias-label-secondary)',
        overflowWrap: 'anywhere',
        wordBreak: 'break-all',
      },
      pill: {
        display: 'inline-flex',
        alignItems: 'center',
        padding: '1px 8px',
        fontSize: '12px',
        lineHeight: 1.5,
        whiteSpace: 'nowrap',
        border: '1px solid transparent',
        borderRadius: 'var(--dsw-radius-md)',
      },
      button: {
        font: 'inherit',
        fontSize: '13px',
        lineHeight: 1.4,
        padding: '4px 12px',
        color: 'var(--dsw-alias-label-primary)',
        background: 'var(--dsw-alias-bg-l2)',
        border: '1px solid var(--dsw-alias-border-l2)',
        borderRadius: 'var(--dsw-radius-md)',
        cursor: 'pointer',
        whiteSpace: 'nowrap',
      },
      buttonPrimary: { fontWeight: 600 },
      buttonDanger: {
        color: 'var(--dsw-alias-state-error-primary)',
        borderColor: 'var(--dsw-alias-state-error-primary)',
      },
      buttonDisabled: { opacity: 0.5, cursor: 'not-allowed' },
      input: {
        font: 'inherit',
        fontSize: '13px',
        width: '120px',
        boxSizing: 'border-box',
        padding: '4px 8px',
        color: 'var(--dsw-alias-label-primary)',
        background: 'var(--dsw-alias-bg-base)',
        border: '1px solid var(--dsw-alias-border-l2)',
        borderRadius: 'var(--dsw-radius-md)',
      },
      textarea: {
        font: 'inherit',
        fontSize: '13px',
        width: '100%',
        minHeight: '72px',
        boxSizing: 'border-box',
        padding: '6px 8px',
        color: 'var(--dsw-alias-label-primary)',
        background: 'var(--dsw-alias-bg-base)',
        border: '1px solid var(--dsw-alias-border-l2)',
        borderRadius: 'var(--dsw-radius-md)',
        resize: 'vertical',
      },
      errorText: {
        fontSize: '12px',
        color: 'var(--dsw-alias-state-error-primary)',
        whiteSpace: 'pre-wrap',
        overflowWrap: 'anywhere',
      },
      errorBar: {
        display: 'flex',
        alignItems: 'center',
        gap: '8px',
        padding: '8px 12px',
        fontSize: '13px',
        color: 'var(--dsw-alias-state-error-primary)',
        background: 'var(--dsw-alias-bg-l2)',
        border: '1px solid var(--dsw-alias-state-error-primary)',
        borderRadius: 'var(--dsw-radius-md)',
        overflowWrap: 'anywhere',
      },
      successBar: {
        display: 'flex',
        alignItems: 'center',
        gap: '8px',
        padding: '8px 12px',
        fontSize: '13px',
        color: 'var(--dsw-alias-state-success-primary)',
        background: 'var(--dsw-alias-bg-l2)',
        border: '1px solid var(--dsw-alias-state-success-primary)',
        borderRadius: 'var(--dsw-radius-md)',
        overflowWrap: 'anywhere',
      },
      barClose: {
        font: 'inherit',
        fontSize: '12px',
        padding: '0 4px',
        color: 'inherit',
        background: 'transparent',
        border: 'none',
        cursor: 'pointer',
        textDecoration: 'underline',
        whiteSpace: 'nowrap',
      },
      emptyCard: { alignItems: 'center', padding: '28px 16px', textAlign: 'center', gap: '8px' },
      emptyTitle: { fontSize: '15px', fontWeight: 600, color: 'var(--dsw-alias-label-primary)' },
      fieldGrid: {
        display: 'grid',
        gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))',
        gap: '10px 14px',
        padding: '10px 0',
      },
      field: { display: 'flex', flexDirection: 'column', gap: '4px', minWidth: 0 },
      inputWide: {
        font: 'inherit',
        fontSize: '13px',
        width: '100%',
        boxSizing: 'border-box',
        padding: '4px 8px',
        color: 'var(--dsw-alias-label-primary)',
        background: 'var(--dsw-alias-bg-base)',
        border: '1px solid var(--dsw-alias-border-l2)',
        borderRadius: 'var(--dsw-radius-md)',
      },
      select: {
        font: 'inherit',
        fontSize: '13px',
        width: '100%',
        boxSizing: 'border-box',
        padding: '4px 8px',
        color: 'var(--dsw-alias-label-primary)',
        background: 'var(--dsw-alias-bg-base)',
        border: '1px solid var(--dsw-alias-border-l2)',
        borderRadius: 'var(--dsw-radius-md)',
      },
      dropWrap: { position: 'relative', width: '100%', minWidth: 0 },
      dropTrigger: {
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: '8px',
        textAlign: 'left',
        cursor: 'pointer',
      },
      dropMenu: {
        position: 'absolute',
        top: 'calc(100% + 2px)',
        left: 0,
        right: 0,
        zIndex: 9999,
        boxSizing: 'border-box',
        padding: '4px',
        background: 'var(--dsw-alias-bg-l2)',
        color: 'var(--dsw-alias-label-primary)',
        border: '1px solid var(--dsw-alias-border-l2)',
        borderRadius: 'var(--dsw-radius-md)',
        maxHeight: '240px',
        overflowY: 'auto',
      },
      dropOption: {
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: '8px',
        padding: '6px 8px',
        color: 'var(--dsw-alias-label-primary)',
        borderRadius: 'var(--dsw-radius-sm)',
        cursor: 'pointer',
        fontSize: '13px',
        whiteSpace: 'nowrap',
      },
      dropOptionHover: { background: 'var(--dsw-alias-interactive-bg-hover)' },
      dropOptionSelected: { color: 'var(--dsw-alias-brand-primary)', fontWeight: 600 },
      dropChevron: { flex: 'none', fontSize: '10px', color: 'var(--dsw-alias-label-secondary)' },
      textarea: {
        font: 'inherit',
        fontSize: '12px',
        width: '100%',
        boxSizing: 'border-box',
        minHeight: '64px',
        padding: '6px 8px',
        color: 'var(--dsw-alias-label-primary)',
        background: 'var(--dsw-alias-bg-base)',
        border: '1px solid var(--dsw-alias-border-l2)',
        borderRadius: 'var(--dsw-radius-md)',
        resize: 'vertical',
      },
      budgetTrack: {
        height: '8px',
        width: '100%',
        background: 'var(--dsw-alias-bg-l2)',
        borderRadius: '999px',
        overflow: 'hidden',
      },
      budgetFill: { height: '100%', borderRadius: '999px' },
      details: { borderTop: '1px solid var(--dsw-alias-border-l2)', paddingTop: '8px' },
      summary: { cursor: 'pointer', color: 'var(--dsw-alias-label-secondary)', fontSize: '12px' },
    }

    function describeError(error) {
      if (error && typeof error.message === 'string' && error.message) return error.message
      if (typeof error === 'string' && error) return error
      return '未知错误'
    }

    function timeoutFor(route) {
      if (route === 'state') return TIMEOUT_STATE_MS
      if (route === 'start') return TIMEOUT_START_MS
      return TIMEOUT_DEFAULT_MS
    }

    /**
     * 调一条 bridge 路由。成功后返回 payload；HTTP 非 2xx、payload.ok === false、
     * 超时、网络失败都抛带中文信息的 Error。
     */
    async function call(route, body) {
      const limitMs = timeoutFor(route)
      const controller = typeof AbortController === 'function' ? new AbortController() : null
      const timer = controller === null ? null : setTimeout(() => controller.abort(), limitMs)
      const aborted = (error) => {
        if (error && error.name === 'AbortError') return true
        return controller !== null && controller.signal.aborted === true
      }
      const timeoutError = () => {
        const error = new Error('请求超时（' + Math.round(limitMs / 1000) + ' 秒未响应）：' + route)
        error.timeout = true
        return error
      }
      try {
        if (typeof fetch !== 'function') throw new Error('当前环境不支持 fetch，无法访问本地模型接口')
        let response
        try {
          response = await fetch(BRIDGE + '/' + route, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body === undefined ? {} : body),
            ...(controller === null ? {} : { signal: controller.signal }),
          })
        } catch (error) {
          if (aborted(error)) throw timeoutError()
          throw new Error('无法连接本地模型接口（' + route + '）：' + describeError(error))
        }
        let rawText = ''
        try {
          rawText = await response.text()
        } catch (error) {
          if (aborted(error)) throw timeoutError()
          rawText = ''
        }
        let payload = null
        if (rawText) {
          try {
            payload = JSON.parse(rawText)
          } catch (error) {
            payload = null
          }
        }
        if (!response.ok) {
          const detail =
            payload && typeof payload.error === 'string' && payload.error
              ? payload.error
              : 'HTTP ' + response.status
          throw new Error(detail)
        }
        if (!payload || typeof payload !== 'object') {
          throw new Error('接口返回了无法解析的数据（' + route + '）')
        }
        if (payload.ok === false) {
          throw new Error(
            typeof payload.error === 'string' && payload.error ? payload.error : '操作失败（' + route + '）',
          )
        }
        return payload
      } finally {
        if (timer !== null) clearTimeout(timer)
      }
    }

    function finiteNumber(value) {
      return typeof value === 'number' && Number.isFinite(value) ? value : null
    }

    function asString(value) {
      return typeof value === 'string' ? value : ''
    }

    function normalizeModel(raw, index) {
      if (!raw || typeof raw !== 'object') return null
      const source = Array.isArray(raw) ? {} : raw
      const runtimeRaw =
        source.runtime && typeof source.runtime === 'object' && !Array.isArray(source.runtime)
          ? source.runtime
          : {}
      const id = asString(source.id)
      const name = asString(source.name)
      return {
        raw: source,
        key: id !== '' ? id : '__model_' + index,
        id,
        name: name !== '' ? name : id !== '' ? id : '未命名模型',
        gguf: asString(source.gguf),
        vision: source.vision === true,
        thinking: asString(source.thinking),
        contextWindow: finiteNumber(source.contextWindow),
        maxTokens: finiteNumber(source.maxTokens),
        ngl: finiteNumber(source.ngl),
        fit: source.fit === true,
        flashAttention: asString(source.flashAttention),
        kvType: asString(source.kvType),
        parallel: finiteNumber(source.parallel),
        imageMinTokens: finiteNumber(source.imageMinTokens),
        imageMaxTokens: finiteNumber(source.imageMaxTokens),
        budget: source.budget && typeof source.budget === 'object' ? source.budget : null,
        runtime: {
          state: typeof runtimeRaw.state === 'string' && runtimeRaw.state ? runtimeRaw.state : 'stopped',
          pid: finiteNumber(runtimeRaw.pid),
          port: finiteNumber(runtimeRaw.port),
          contextWindow: finiteNumber(runtimeRaw.contextWindow),
          startedAt: runtimeRaw.startedAt === undefined || runtimeRaw.startedAt === null ? null : runtimeRaw.startedAt,
          lastError: typeof runtimeRaw.lastError === 'string' && runtimeRaw.lastError ? runtimeRaw.lastError : null,
        },
      }
    }

    function normalizeState(raw) {
      const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
      const engineRaw =
        source.engine && typeof source.engine === 'object' && !Array.isArray(source.engine) ? source.engine : {}
      const models = []
      if (Array.isArray(source.models)) {
        for (let index = 0; index < source.models.length; index += 1) {
          const model = normalizeModel(source.models[index], index)
          if (model !== null) models.push(model)
        }
      }
      return {
        engine: {
          path: asString(engineRaw.path),
          exists: engineRaw.exists === true,
          runningModelId: typeof engineRaw.runningModelId === 'string' && engineRaw.runningModelId ? engineRaw.runningModelId : null,
        },
        idleMinutes: finiteNumber(source.idleMinutes),
        autoStartOnRequest:
          typeof source.autoStartOnRequest === 'boolean' ? source.autoStartOnRequest : null,
        toolProfiles: source.toolProfiles && typeof source.toolProfiles === 'object' && !Array.isArray(source.toolProfiles)
          ? source.toolProfiles
          : {},
        gpu: source.gpu && typeof source.gpu === 'object'
          ? {
              name: asString(source.gpu.name),
              totalMiB: finiteNumber(source.gpu.totalMiB),
              freeMiB: finiteNumber(source.gpu.freeMiB),
            }
          : null,
        models,
      }
    }

    /** 保存模型时提交整张配置对象：复制原对象、去掉只读的 runtime、改 contextWindow。 */
    function modelForSave(raw, id, contextWindow) {
      const copy = {}
      if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
        for (const key of Object.keys(raw)) {
          if (key === 'runtime') continue
          copy[key] = raw[key]
        }
      }
      if (typeof copy.id !== 'string' || copy.id === '') copy.id = id
      copy.contextWindow = contextWindow
      return copy
    }

    function toneStyle(base, tone) {
      return { ...base, ...(TONE_COLORS[tone] || TONE_COLORS.neutral) }
    }

    function pill(text, tone) {
      return h('span', { style: toneStyle(S.pill, tone) }, text)
    }

    function uiButton(label, onClick, options) {
      const opts = options || {}
      const style = { ...S.button }
      if (opts.variant === 'primary') Object.assign(style, S.buttonPrimary)
      if (opts.variant === 'danger') Object.assign(style, S.buttonDanger)
      if (opts.disabled) Object.assign(style, S.buttonDisabled)
      const props = {
        type: 'button',
        style,
        onClick,
        disabled: !!opts.disabled,
      }
      if (typeof opts.title === 'string' && opts.title) props.title = opts.title
      if (typeof opts.label === 'string' && opts.label) props['aria-label'] = opts.label
      return h('button', props, label)
    }

    /**
     * 自定义下拉：菜单是宿主 DOM，颜色走 --dsw-alias-*，
     * 不用原生 <select> 弹层（Windows 上会白底白字）。
     * openId/setOpenId 由所属组件持有，同一组件同时只展开一个菜单。
     */
    function dropDown({ id, value, options, disabled, openId, setOpenId, onChange, width }) {
      const open = openId === id
      const current = options.find(([item]) => String(item) === String(value))
      const triggerStyle = { ...S.select, ...S.dropTrigger, ...(disabled ? S.buttonDisabled : null) }
      const stopBubble = (event) => {
        if (event && typeof event.stopPropagation === 'function') event.stopPropagation()
      }
      return h(
        'div',
        { style: width ? { ...S.dropWrap, width } : S.dropWrap, onClick: stopBubble },
        h(
          'button',
          {
            id,
            type: 'button',
            disabled: !!disabled,
            'aria-haspopup': 'listbox',
            'aria-expanded': open,
            style: triggerStyle,
            onClick: () => setOpenId(open ? null : id),
          },
          h('span', null, current ? current[1] : ''),
          h('span', { style: S.dropChevron }, open ? '▴' : '▾'),
        ),
        open
          ? h(
              'div',
              { role: 'listbox', style: S.dropMenu },
              options.map(([item, text]) => {
                const selected = String(item) === String(value)
                return h(
                  'div',
                  {
                    key: String(item),
                    role: 'option',
                    'aria-selected': selected,
                    style: { ...S.dropOption, ...(selected ? S.dropOptionSelected : null) },
                    onClick: () => {
                      setOpenId(null)
                      onChange(String(item))
                    },
                  },
                  h('span', null, text),
                  selected ? h('span', { style: S.dropChevron }, '✓') : null,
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
        const close = () => setOpenId(null)
        const onKey = (event) => { if (event && event.key === 'Escape') close() }
        doc.addEventListener('click', close)
        doc.addEventListener('keydown', onKey)
        return () => {
          doc.removeEventListener('click', close)
          doc.removeEventListener('keydown', onKey)
        }
      }, [openId])
    }

    function BudgetBar({ budget, contextWindow, onApplySuggestion }) {
      if (!budget || budget.estimatedMiB === null || budget.estimatedMiB === undefined) {
        return h('div', { style: S.muted }, '显存预算：' + (budget?.note || '暂时无法估算'))
      }
      const free = budget.freeMiB
      const total = budget.totalMiB
      const pct = free !== null && free !== undefined && free > 0
        ? Math.min(100, Math.max(0, Math.round((budget.estimatedMiB / free) * 100)))
        : 0
      const tone = budget.fits === false ? 'danger' : budget.fits === true ? 'info' : 'neutral'
      const fillColor = tone === 'danger'
        ? 'var(--dsw-alias-state-error-primary)'
        : tone === 'info'
          ? 'var(--dsw-alias-brand-primary)'
          : 'var(--dsw-alias-label-secondary)'
      const canSuggest = budget.fits === false && budget.suggestedContextWindow &&
        budget.suggestedContextWindow !== contextWindow
      return h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: '5px' } },
        h(
          'div',
          { style: S.row },
          h('span', { style: S.label }, '显存预算'),
          pill(
            budget.fits === false ? '超出空闲显存' : budget.fits === true ? '可容纳' : '未探测到 GPU',
            tone,
          ),
          h(
            'span',
            { style: S.muted },
            '预计 ' + budget.estimatedMiB + ' MiB' +
              (free !== null && free !== undefined ? ' / 空闲 ' + free + ' MiB' : '') +
              (total !== null && total !== undefined ? ' / 总计 ' + total + ' MiB' : ''),
          ),
        ),
        h(
          'div',
          { style: S.budgetTrack },
          h('div', { style: { ...S.budgetFill, width: pct + '%', background: fillColor } }),
        ),
        h(
          'div',
          { style: S.muted },
          '权重 ' + (budget.weightsMiB ?? '?') + ' MiB · KV ' + (budget.kvMiB ?? '?') +
            ' MiB · 安全余量 ' + (budget.safetyMiB ?? '?') + ' MiB' +
            (budget.architectureNote ? ' · ' + budget.architectureNote : ''),
        ),
        budget.note ? h('div', { style: S.errorText }, budget.note) : null,
        canSuggest
          ? uiButton('应用建议上下文 ' + budget.suggestedContextWindow, onApplySuggestion, {
              disabled: false,
              title: '把建议值填入上面的上下文输入框，再点保存',
            })
          : null,
      )
    }

    function ModelAdvancedEditor({ model, contextDraft, busyAny, onSave }) {
      const raw = model.raw || {}
      const [form, setForm] = React.useState(() => ({
        name: raw.name === undefined ? model.name : String(raw.name),
        gguf: raw.gguf === undefined ? '' : String(raw.gguf),
        mmproj: raw.mmproj === undefined || raw.mmproj === null ? '' : String(raw.mmproj),
        maxTokens: raw.maxTokens === undefined || raw.maxTokens === null ? '' : String(raw.maxTokens),
        vision: raw.vision === true,
        thinking: raw.thinking || 'toggle',
        ngl: raw.ngl === undefined || raw.ngl === null ? '99' : String(raw.ngl),
        fit: raw.fit === true,
        flashAttention: raw.flashAttention || 'on',
        kvType: raw.kvType || 'q8_0',
        parallel: raw.parallel === undefined || raw.parallel === null ? '1' : String(raw.parallel),
        imageMinTokens: raw.imageMinTokens === undefined || raw.imageMinTokens === null ? '' : String(raw.imageMinTokens),
        imageMaxTokens: raw.imageMaxTokens === undefined || raw.imageMaxTokens === null ? '' : String(raw.imageMaxTokens),
        extraArgs: Array.isArray(raw.extraArgs) ? raw.extraArgs.join('\n') : '',
      }))
      const [openDrop, setOpenDrop] = React.useState(null)
      useDropOutsideClick(openDrop, setOpenDrop)
      const update = (key, value) => setForm((prev) => ({ ...prev, [key]: value }))
      const prefix = 'local-models-adv-' + model.key + '-'
      const field = (label, id, control) =>
        h('label', { key: id, style: S.field }, h('span', { style: S.muted }, label), control)
      const fieldSelect = (label, id, control) =>
        h('div', { key: id, style: S.field }, h('span', { style: S.muted }, label), control)
      const numberInput = (key, suffix, min, step, disabled) =>
        h('input', {
          id: prefix + key,
          type: 'number',
          min,
          step: step === undefined ? 1 : step,
          value: form[key],
          disabled: busyAny || disabled === true,
          style: { ...S.inputWide, ...(busyAny || disabled === true ? S.buttonDisabled : null) },
          onChange: (event) => update(key, event && event.target ? event.target.value : ''),
        })
      const textInput = (key, disabled) =>
        h('input', {
          id: prefix + key,
          type: 'text',
          value: form[key],
          disabled: busyAny || disabled === true,
          style: { ...S.inputWide, ...(busyAny || disabled === true ? S.buttonDisabled : null) },
          onChange: (event) => update(key, event && event.target ? event.target.value : ''),
        })
      const selectInput = (key, options, disabled) =>
        dropDown({
          id: prefix + key,
          value: form[key],
          options,
          disabled: busyAny || disabled === true,
          openId: openDrop,
          setOpenId: setOpenDrop,
          onChange: (value) => update(key, value),
        })
      const checkbox = (key, label, disabled) =>
        h(
          'label',
          { style: { ...S.row, cursor: 'pointer' } },
          h('input', {
            id: prefix + key,
            type: 'checkbox',
            checked: form[key] === true,
            disabled: busyAny || disabled === true,
            style: { accentColor: 'var(--dsw-alias-brand-primary, var(--dsw-alias-label-primary))', cursor: 'pointer' },
            onChange: (event) => update(key, !!(event && event.target && event.target.checked)),
          }),
          h('span', { style: S.label }, label),
        )

      const submit = () => {
        const patch = {
          name: form.name,
          gguf: form.gguf,
          mmproj: form.mmproj.trim().length > 0 ? form.mmproj : null,
          maxTokens: Number(form.maxTokens),
          vision: form.vision,
          thinking: form.thinking,
          ngl: Number(form.ngl),
          fit: form.fit,
          flashAttention: form.flashAttention,
          kvType: form.kvType,
          parallel: Number(form.parallel),
          imageMinTokens: form.imageMinTokens === '' ? null : Number(form.imageMinTokens),
          imageMaxTokens: form.imageMaxTokens === '' ? null : Number(form.imageMaxTokens),
          extraArgs: form.extraArgs.split(/\r?\n/).map((line) => line.trim()).filter((line) => line.length > 0),
        }
        const ctx = Number(contextDraft)
        if (Number.isInteger(ctx) && ctx > 0) patch.contextWindow = ctx
        onSave(patch)
      }

      return h(
        'details',
        { style: S.details },
        h('summary', { style: S.summary }, '高级模型设置'),
        h(
          'div',
          { style: S.fieldGrid },
          field('显示名', prefix + 'name', textInput('name')),
          field('GGUF 路径', prefix + 'gguf', textInput('gguf')),
          field('mmproj 路径（视觉模型必填）', prefix + 'mmproj', textInput('mmproj')),
          field('最大输出 tokens', prefix + 'maxTokens', numberInput('maxTokens', '', 256)),
          field('GPU 层数 -ngl', prefix + 'ngl', numberInput('ngl', '', 0, 1, form.fit)),
          field('并行槽数 -np', prefix + 'parallel', numberInput('parallel', '', 1)),
          fieldSelect('思考模式', prefix + 'thinking', selectInput('thinking', [['toggle', '可切换（Qwen）'], ['always', '始终思考（R1）'], ['none', '不思考']])),
          fieldSelect('Flash Attention', prefix + 'flashAttention', selectInput('flashAttention', [['on', 'on'], ['off', 'off'], ['auto', 'auto']])),
          fieldSelect('KV 类型', prefix + 'kvType', selectInput('kvType', [['q8_0', 'q8_0（省显存）'], ['f16', 'f16（更高质量）']])),
          checkbox('vision', '视觉模型（需要 mmproj）'),
          checkbox('fit', '自动显存适配 --fit（开启后忽略 -ngl）'),
          form.vision ? field('图片最小 tokens', prefix + 'imageMinTokens', numberInput('imageMinTokens', '', 0)) : null,
          form.vision ? field('图片最大 tokens', prefix + 'imageMaxTokens', numberInput('imageMaxTokens', '', 0)) : null,
          h(
            'label',
            { key: prefix + 'extraArgs', style: { ...S.field, gridColumn: '1 / -1' } },
            h('span', { style: S.muted }, '额外 llama-server 参数（每行一个，须以 -- 开头）'),
            h('textarea', {
              id: prefix + 'extraArgs',
              value: form.extraArgs,
              disabled: busyAny,
              style: { ...S.textarea, ...(busyAny ? S.buttonDisabled : null) },
              onChange: (event) => update('extraArgs', event && event.target ? event.target.value : ''),
            }),
          ),
        ),
        h(
          'div',
          { style: S.row },
          uiButton(busyAny ? '保存中…' : '保存高级设置', submit, {
            variant: 'primary',
            disabled: busyAny,
          }),
          h('span', { style: S.muted }, '保存后若模型正在运行，会先停止；下次启动按新参数生效。'),
        ),
      )
    }

    function EngineSettingsForm({ data, busyAny, onSave }) {
      const [engineDraft, setEngineDraft] = React.useState(data?.engine?.path || '')
      const [autoStart, setAutoStart] = React.useState(data?.autoStartOnRequest !== false)
      return h(
        'div',
        { style: { ...S.card, marginTop: '10px' } },
        h('div', { style: S.cardTitle }, '引擎与自动启动'),
        h(
          'div',
          { style: S.fieldGrid },
          h(
            'label',
            { style: { ...S.field, gridColumn: '1 / -1' } },
            h('span', { style: S.muted }, 'llama-server.exe 路径'),
            h('input', {
              id: 'local-models-engine-path',
              type: 'text',
              value: engineDraft,
              disabled: busyAny,
              style: { ...S.inputWide, ...(busyAny ? S.buttonDisabled : null) },
              onChange: (event) => setEngineDraft(event && event.target ? event.target.value : ''),
            }),
          ),
          h(
            'label',
            { style: { ...S.row, cursor: 'pointer' } },
            h('input', {
              id: 'local-models-auto-start',
              type: 'checkbox',
              checked: autoStart,
              disabled: busyAny,
              style: { accentColor: 'var(--dsw-alias-brand-primary, var(--dsw-alias-label-primary))', cursor: 'pointer' },
              onChange: (event) => setAutoStart(!!(event && event.target && event.target.checked)),
            }),
            h('span', { style: S.label }, '首条消息自动启动模型'),
          ),
        ),
        uiButton(busyAny ? '保存中…' : '保存引擎设置', () => onSave({ enginePath: engineDraft, autoStartOnRequest: autoStart }), {
          variant: 'primary',
          disabled: busyAny,
        }),
      )
    }

    function LocalModelsTab() {
      const [data, setData] = React.useState(null)
      const [loading, setLoading] = React.useState(true)
      const [message, setMessage] = React.useState(null)
      const [busy, setBusy] = React.useState(null)
      const [offline, setOffline] = React.useState(false)
      const [drafts, setDrafts] = React.useState({})
      const [idleDraft, setIdleDraft] = React.useState('')
      const [toolModelDraft, setToolModelDraft] = React.useState('deepseek-r1-8b')
      const [toolAllowDraft, setToolAllowDraft] = React.useState('')
      const [toolMetaDraft, setToolMetaDraft] = React.useState('')
      const [toolMenuOpen, setToolMenuOpen] = React.useState(null)
      useDropOutsideClick(toolMenuOpen, setToolMenuOpen)

      const busyRef = React.useRef(null)
      const seqRef = React.useRef(0)
      const mountedRef = React.useRef(false)
      const idleDirtyRef = React.useRef(false)
      const toolDirtyRef = React.useRef(false)

      const loadState = React.useCallback(async (options) => {
        const opts = options || {}
        const silent = opts.silent === true
        const manual = opts.manual === true
        if (manual) {
          if (busyRef.current !== null) return
          busyRef.current = 'reload'
          setBusy('reload')
        }
        const seq = ++seqRef.current
        try {
          const payload = await call('state', {})
          if (!mountedRef.current) return
          if (!payload.state || typeof payload.state !== 'object') {
            throw new Error('接口返回缺少 state 字段')
          }
          // 有更新的请求已经发出（例如轮询）：丢弃这次较旧的结果。
          if (seq !== seqRef.current) return
          setData(normalizeState(payload.state))
          setOffline(false)
        } catch (error) {
          if (!mountedRef.current) return
          if (silent) {
            // 轮询失败只标记连接状态，不弹错误条，避免每 2 秒刷一条。
            setOffline(true)
          } else {
            setMessage({ tone: 'error', text: '读取状态失败：' + describeError(error) })
            setOffline(true)
          }
        } finally {
          if (mountedRef.current) {
            if (manual && busyRef.current === 'reload') {
              busyRef.current = null
              setBusy(null)
            }
            if (!silent) setLoading(false)
          }
        }
      }, [])

      React.useEffect(() => {
        mountedRef.current = true
        loadState({})
        const timer = setInterval(() => {
          if (typeof document !== 'undefined' && document.hidden) return
          loadState({ silent: true })
        }, POLL_MS)
        return () => {
          mountedRef.current = false
          clearInterval(timer)
        }
      }, [loadState])

      // 模型列表变化时，为还没有草稿的模型初始化上下文输入框；不覆盖正在编辑的值。
      React.useEffect(() => {
        if (data === null) return
        setDrafts((prev) => {
          const previous = prev || {}
          const next = {}
          let changed = false
          const seen = {}
          for (const model of data.models) {
            seen[model.key] = true
            if (Object.prototype.hasOwnProperty.call(previous, model.key)) {
              next[model.key] = previous[model.key]
            } else {
              next[model.key] = model.contextWindow === null ? '' : String(model.contextWindow)
              changed = true
            }
          }
          for (const key of Object.keys(previous)) {
            if (!seen[key]) changed = true
          }
          return changed ? next : prev
        })
      }, [data])

      // 空闲分钟数：用户正在编辑时不覆盖；否则跟随宿主状态。
      React.useEffect(() => {
        if (data === null) return
        if (idleDirtyRef.current) return
        const next = data.idleMinutes === null ? '' : String(data.idleMinutes)
        setIdleDraft((prev) => (prev === next ? prev : next))
      }, [data])

      // 工具白名单：用户正在编辑时不覆盖，否则跟随宿主状态与所选模型。
      React.useEffect(() => {
        if (data === null || toolDirtyRef.current) return
        const override = data.toolProfiles[toolModelDraft]
        const allow = override && Array.isArray(override.allow) && override.allow.length > 0
          ? override.allow
          : (TOOL_PROFILE_DEFAULTS[toolModelDraft] || [])
        const meta = override && Array.isArray(override.keepMeta) && override.keepMeta.length > 0
          ? override.keepMeta
          : TOOL_PROFILE_KEEP_META_DEFAULT
        setToolAllowDraft(allow.join('\n'))
        setToolMetaDraft(meta.join('\n'))
      }, [data, toolModelDraft])

      const runTask = React.useCallback(
        async (key, work) => {
          if (busyRef.current !== null) return
          busyRef.current = key
          setBusy(key)
          setMessage(null)
          let ok = false
          try {
            const outcome = await work()
            if (mountedRef.current) {
              ok = true
              if (outcome && typeof outcome.message === 'string' && outcome.message) {
                setMessage({ tone: 'success', text: outcome.message })
              }
            }
          } catch (error) {
            if (mountedRef.current) {
              setMessage({ tone: 'error', text: describeError(error) })
            }
          }
          // 成功后按契约重新拉 /state（失败会显示错误条）；失败时静默刷新，尽量反映半成功状态。
          await loadState(ok ? {} : { silent: true })
          if (busyRef.current === key) {
            busyRef.current = null
            if (mountedRef.current) setBusy(null)
          }
        },
        [loadState],
      )

      const onRefresh = React.useCallback(() => {
        if (busyRef.current !== null) return
        setMessage(null)
        loadState({ manual: true })
      }, [loadState])

      const onStart = React.useCallback(
        (model) => {
          runTask('start:' + model.key, async () => {
            if (!model.id) throw new Error('模型缺少 id，无法启动')
            await call('start', { id: model.id })
            return { message: '已启动：' + model.name }
          })
        },
        [runTask],
      )

      const onStop = React.useCallback(
        (model) => {
          runTask('stop:' + model.key, async () => {
            if (!model.id) throw new Error('模型缺少 id，无法停止')
            await call('stop', { id: model.id })
            return { message: '已停止：' + model.name }
          })
        },
        [runTask],
      )

      const onSaveModel = React.useCallback(
        (model) => {
          runTask('save:' + model.key, async () => {
            if (!model.id) throw new Error('模型缺少 id，无法保存')
            const text = String(drafts[model.key] === undefined ? '' : drafts[model.key]).trim()
            const value = Number(text)
            if (text === '' || !Number.isInteger(value) || value <= 0) {
              throw new Error('上下文长度需为正整数')
            }
            await call('save-model', { model: modelForSave(model.raw, model.id, value) })
            if (mountedRef.current) {
              setDrafts((prev) => ({ ...(prev || {}), [model.key]: String(value) }))
            }
            return { message: '已保存上下文：' + model.name + ' → ' + value }
          })
        },
        [drafts, runTask],
      )

      const onDelete = React.useCallback(
        (model) => {
          if (busyRef.current !== null) return
          const caption = model.name + (model.id ? '（' + model.id + '）' : '')
          if (typeof window !== 'undefined' && typeof window.confirm === 'function') {
            const confirmed = window.confirm(
              '确定删除模型「' +
                caption +
                '」吗？\n只会移除配置；若正在运行会先停止，磁盘上的 GGUF 文件不会被删除。',
            )
            if (!confirmed) return
          }
          runTask('delete:' + model.key, async () => {
            if (!model.id) throw new Error('模型缺少 id，无法删除')
            await call('delete-model', { id: model.id })
            if (mountedRef.current) {
              setDrafts((prev) => {
                if (!prev || !Object.prototype.hasOwnProperty.call(prev, model.key)) return prev
                const next = { ...prev }
                delete next[model.key]
                return next
              })
            }
            return { message: '已删除：' + model.name }
          })
        },
        [runTask],
      )

      const onSaveSettings = React.useCallback(() => {
        runTask('settings', async () => {
          const text = String(idleDraft === undefined || idleDraft === null ? '' : idleDraft).trim()
          const value = Number(text)
          if (text === '' || !Number.isInteger(value) || value < 0) {
            throw new Error('空闲卸载分钟数需为非负整数')
          }
          await call('save-settings', { idleMinutes: value })
          idleDirtyRef.current = false
          if (mountedRef.current) setIdleDraft(String(value))
          return { message: '已保存全局设置：空闲卸载 ' + value + ' 分钟' }
        })
      }, [idleDraft, runTask])

      const onSaveAdvanced = React.useCallback(
        (model, patch) => {
          runTask('advanced:' + model.key, async () => {
            if (!model.id) throw new Error('模型缺少 id，无法保存')
            const base = modelForSave(model.raw, model.id, model.contextWindow)
            await call('save-model', { model: { ...base, ...patch } })
            return { message: '已保存高级设置：' + model.name }
          })
        },
        [runTask],
      )

      const onSaveEngine = React.useCallback(
        (patch) => {
          runTask('engine', async () => {
            await call('save-settings', patch)
            return { message: '已保存引擎与自动启动设置' }
          })
        },
        [runTask],
      )

      const parseToolList = (text) => String(text || '')
        .split(/[\s,，;；]+/)
        .map((item) => item.trim())
        .filter(Boolean)

      const onSaveToolProfile = React.useCallback(() => {
        runTask('tool-profile', async () => {
          const allow = parseToolList(toolAllowDraft)
          if (allow.length === 0) throw new Error('工具白名单不能为空')
          const bad = allow.filter((name) => !TOOL_PROFILE_ALLOWED.has(name))
          if (bad.length > 0) throw new Error('不支持的工具：' + bad.join('、'))
          const keepMeta = parseToolList(toolMetaDraft)
          await call('save-settings', {
            toolProfiles: {
              [toolModelDraft]: { allow, ...(keepMeta.length > 0 ? { keepMeta } : {}) },
            },
          })
          toolDirtyRef.current = false
          return { message: '已保存工具白名单：' + toolModelDraft }
        })
      }, [toolModelDraft, toolAllowDraft, toolMetaDraft, runTask])

      const onResetToolProfile = React.useCallback(() => {
        runTask('tool-profile-reset', async () => {
          await call('save-settings', { toolProfiles: { [toolModelDraft]: null } })
          toolDirtyRef.current = false
          return { message: '已恢复默认工具白名单：' + toolModelDraft }
        })
      }, [toolModelDraft, runTask])

      const busyAny = busy !== null

      const renderModelCard = (model) => {
        const runtime = model.runtime
        const stateLabel = RUNTIME_LABELS[runtime.state] || (runtime.state ? runtime.state : '未知')
        const stateTone = RUNTIME_TONES[runtime.state] || 'neutral'
        const configuredText = model.contextWindow === null ? '' : String(model.contextWindow)
        const draft =
          drafts[model.key] === undefined ? configuredText : String(drafts[model.key] === null ? '' : drafts[model.key])
        const changed = draft.trim() !== configuredText
        const canStart =
          runtime.state !== 'running' && runtime.state !== 'starting' && runtime.state !== 'stopping'
        const canStop = runtime.state !== 'stopped' && runtime.state !== 'stopping'

        const runtimeBits = []
        if (runtime.port !== null) runtimeBits.push('端口 ' + runtime.port)
        if (runtime.pid !== null) runtimeBits.push('PID ' + runtime.pid)

        const metaBits = []
        if (model.vision) metaBits.push('支持图片')
        if (model.thinking) metaBits.push('思考：' + model.thinking)
        if (model.maxTokens !== null) metaBits.push('最大输出：' + model.maxTokens)

        const labelFor = (key, idleLabel, busyLabel) => (busy === key ? busyLabel : idleLabel)

        const headRow = h(
          'div',
          { style: S.row },
          h('span', { style: S.name }, model.name),
          model.id ? h('code', { style: S.idChip }, model.id) : h('span', { style: S.muted }, '（缺少 id）'),
          h('span', { style: S.grow }),
          runtimeBits.length > 0 ? h('span', { style: S.muted }, runtimeBits.join(' · ')) : null,
          pill(stateLabel, stateTone),
        )

        const pathRow = model.gguf ? h('div', { style: S.path, title: model.gguf }, 'GGUF：' + model.gguf) : null

        const metaRow = metaBits.length > 0 ? h('div', { style: S.muted }, metaBits.join(' · ')) : null

        const budgetRow = h(BudgetBar, {
          budget: model.budget,
          contextWindow: model.contextWindow,
          onApplySuggestion: () => {
            if (model.budget && model.budget.suggestedContextWindow) {
              setDrafts((prev) => ({ ...(prev || {}), [model.key]: String(model.budget.suggestedContextWindow) }))
            }
          },
        })

        const contextRow = h(
          'div',
          { style: S.row },
          h('label', { style: S.label, htmlFor: 'local-models-ctx-' + model.key }, '上下文 (-c)'),
          h('input', {
            id: 'local-models-ctx-' + model.key,
            type: 'number',
            step: 1024,
            min: 1,
            value: draft,
            style: { ...S.input, ...(busyAny ? S.buttonDisabled : null) },
            disabled: busyAny,
            onChange: (event) => {
              const value = event && event.target ? event.target.value : ''
              setDrafts((prev) => ({ ...(prev || {}), [model.key]: value }))
            },
          }),
          uiButton(labelFor('save:' + model.key, '保存', '保存中…'), () => onSaveModel(model), {
            variant: 'primary',
            disabled: busyAny || !changed,
            title: changed ? '保存上下文长度到配置' : '上下文未修改',
          }),
          runtime.contextWindow !== null
            ? h('span', { style: S.muted }, '实际 -c：' + runtime.contextWindow)
            : null,
        )

        const advancedEditor = h(ModelAdvancedEditor, {
          model,
          contextDraft: draft,
          busyAny,
          onSave: (patch) => onSaveAdvanced(model, patch),
        })

        const runtimeErrorRow = runtime.lastError
          ? h('div', { style: S.errorText }, '最近错误：' + runtime.lastError)
          : null

        const actionRow = h(
          'div',
          { style: S.row },
          uiButton(labelFor('start:' + model.key, '启动', '启动中…'), () => onStart(model), {
            variant: 'primary',
            disabled: busyAny || !canStart,
          }),
          uiButton(labelFor('stop:' + model.key, '停止', '停止中…'), () => onStop(model), {
            disabled: busyAny || !canStop,
          }),
          h('span', { style: S.grow }),
          uiButton(labelFor('delete:' + model.key, '删除', '删除中…'), () => onDelete(model), {
            variant: 'danger',
            disabled: busyAny,
          }),
        )

        return h(
          'div',
          { key: model.key, style: S.card },
          headRow,
          pathRow,
          metaRow,
          budgetRow,
          contextRow,
          advancedEditor,
          runtimeErrorRow,
          actionRow,
        )
      }

      const models = data === null ? [] : data.models
      const engine = data === null ? null : data.engine

      const header = h(
        'div',
        { style: S.headerRow },
        h(
          'div',
          { style: { ...S.header, ...S.grow } },
          h('h2', { style: S.title }, '本地模型'),
          h('p', { style: S.subtitle }, 'llama.cpp 引擎与本地 GGUF 模型'),
        ),
        offline ? h('span', { style: S.offline }, '连接中断，正在重试…') : null,
        uiButton(busy === 'reload' ? '刷新中…' : '刷新', onRefresh, {
          disabled: busyAny,
          title: '立即重新读取本地模型状态',
        }),
      )

      const engineCard =
        engine === null
          ? null
          : h(
              'div',
              { style: S.card },
              h(
                'div',
                { style: S.row },
                h('span', { style: S.label }, '引擎路径'),
                engine.path
                  ? h('span', { style: { ...S.path, ...S.grow } }, engine.path)
                  : h('span', { style: S.muted }, '（未配置引擎路径）'),
                engine.exists ? pill('正常', 'success') : pill('未找到', 'danger'),
                engine.runningModelId
                  ? h('span', { style: S.muted }, '当前接管：' + engine.runningModelId)
                  : null,
              ),
              data.gpu
                ? h(
                    'div',
                    { style: S.muted },
                    'GPU：' + (data.gpu.name || '未知设备') +
                      (data.gpu.totalMiB !== null ? ' · 总计 ' + data.gpu.totalMiB + ' MiB' : '') +
                      (data.gpu.freeMiB !== null ? ' · 空闲 ' + data.gpu.freeMiB + ' MiB' : ''),
                  )
                : h('div', { style: S.muted }, 'GPU：未探测到 NVIDIA 显存信息'),
            )

      const engineSettingsCard =
        data === null
          ? null
          : h(EngineSettingsForm, { data, busyAny, onSave: onSaveEngine })

      const messageBar =
        message === null
          ? null
          : h(
              'div',
              {
                style: message.tone === 'error' ? S.errorBar : S.successBar,
                role: message.tone === 'error' ? 'alert' : 'status',
              },
              h('span', { style: S.grow }, message.text),
              h(
                'button',
                { type: 'button', style: S.barClose, onClick: () => setMessage(null), 'aria-label': '关闭提示' },
                '关闭',
              ),
            )

      const loadingBlock =
        data === null && loading
          ? h('div', { style: { ...S.card, ...S.emptyCard } }, h('span', { style: S.muted }, '正在读取本地模型状态…'))
          : null

      const emptyBlock =
        data !== null && models.length === 0
          ? h(
              'div',
              { style: { ...S.card, ...S.emptyCard } },
              h('div', { style: S.emptyTitle }, '还没有配置模型'),
              h(
                'div',
                { style: S.muted },
                '可以通过帖子/脚本写入配置，或调用 API（POST /api/dsh-local-models/save-model）添加模型，然后点「刷新」。',
              ),
              uiButton(busy === 'reload' ? '刷新中…' : '刷新', onRefresh, {
                disabled: busyAny,
                title: '重新读取本地模型状态',
              }),
            )
          : null

      const listBlock =
        models.length > 0 ? h('div', { style: S.list }, models.map((model) => renderModelCard(model))) : null

      const settingsCard =
        data === null
          ? null
          : h(
              'div',
              { style: S.card },
              h(
                'div',
                { style: S.row },
                h('span', { style: S.cardTitle }, '全局设置'),
                data.autoStartOnRequest === null
                  ? null
                  : h(
                      'span',
                      { style: S.muted },
                      '按需自动启动：' + (data.autoStartOnRequest ? '开启' : '关闭'),
                    ),
              ),
              h(
                'div',
                { style: S.row },
                h('label', { style: S.label, htmlFor: 'local-models-idle-minutes' }, '空闲卸载'),
                h('input', {
                  id: 'local-models-idle-minutes',
                  type: 'number',
                  step: 1,
                  min: 0,
                  value: idleDraft,
                  style: { ...S.input, ...(busyAny ? S.buttonDisabled : null) },
                  disabled: busyAny,
                  onChange: (event) => {
                    idleDirtyRef.current = true
                    setIdleDraft(event && event.target ? event.target.value : '')
                  },
                }),
                h('span', { style: S.muted }, '分钟'),
                uiButton(busy === 'settings' ? '保存中…' : '保存', onSaveSettings, {
                  variant: 'primary',
                  disabled: busyAny,
                  title: '保存空闲卸载分钟数',
                }),
                h(
                  'span',
                  { style: S.muted },
                  data.idleMinutes === null
                    ? '空闲超过该时长后自动停止引擎进程'
                    : '当前生效：' + data.idleMinutes + ' 分钟',
                ),
              ),
            )

      const toolProfilesCard =
        data === null
          ? null
          : h(
              'div',
              { style: S.card },
              h('div', { style: S.row }, h('span', { style: S.cardTitle }, '工具与说明白名单')),
              h(
                'div',
                { style: S.row },
                h('span', { style: S.label }, '本地模型'),
                dropDown({
                  id: 'local-models-tool-profile-model',
                  value: toolModelDraft,
                  options: TOOL_PROFILE_MODELS.map((item) => [item.id, item.label]),
                  disabled: busyAny,
                  openId: toolMenuOpen,
                  setOpenId: setToolMenuOpen,
                  width: '220px',
                  onChange: (value) => {
                    toolDirtyRef.current = false
                    setToolModelDraft(value)
                  },
                }),
                h(
                  'span',
                  { style: S.muted },
                  data.toolProfiles[toolModelDraft] ? '当前：已自定义' : '当前：默认',
                ),
              ),
              h(
                'label',
                { style: S.field },
                h('span', { style: S.label }, '允许的工具（每行一个，逗号/空格分隔也可）'),
                h('textarea', {
                  id: 'local-models-tool-profile-allow',
                  value: toolAllowDraft,
                  disabled: busyAny,
                  style: { ...S.textarea, ...(busyAny ? S.buttonDisabled : null) },
                  onChange: (event) => {
                    toolDirtyRef.current = true
                    setToolAllowDraft(event && event.target ? event.target.value : '')
                  },
                }),
              ),
              h(
                'label',
                { style: S.field },
                h('span', { style: S.label }, '保留的元信息段（每行一个）'),
                h('textarea', {
                  id: 'local-models-tool-profile-meta',
                  value: toolMetaDraft,
                  disabled: busyAny,
                  style: { ...S.textarea, ...(busyAny ? S.buttonDisabled : null) },
                  onChange: (event) => {
                    toolDirtyRef.current = true
                    setToolMetaDraft(event && event.target ? event.target.value : '')
                  },
                }),
              ),
              h(
                'div',
                { style: S.row },
                uiButton(busy === 'tool-profile' ? '保存中…' : '保存白名单', onSaveToolProfile, {
                  variant: 'primary',
                  disabled: busyAny,
                  title: '保存后已打开的会话自动生效，无需重启 DSH',
                }),
                uiButton(busy === 'tool-profile-reset' ? '恢复中…' : '恢复默认', onResetToolProfile, {
                  disabled: busyAny,
                  title: '删除该模型的覆盖值，回到代码默认白名单',
                }),
                h('span', { style: S.muted }, '只控制模型可见的工具与说明段，不改写工具定义 schema'),
              ),
            )

      return h('div', { style: S.page }, header, engineCard, engineSettingsCard, messageBar, loadingBlock, emptyBlock, listBlock, settingsCard, toolProfilesCard)
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        if (
          !ctx ||
          !ctx.slots ||
          typeof ctx.slots.inject !== 'function' ||
          typeof ctx.slots.register !== 'function'
        ) {
          if (typeof console !== 'undefined' && typeof console.warn === 'function') {
            console.warn('[dsh-local-models] 宿主没有提供 slots 服务，「本地模型」标签页未注册')
          }
          return
        }
        ctx.slots.inject('plugins.tab', () =>
          ctx.slots.register(
            { name: 'plugins.tab', id: 'local-models', order: 30, label: '本地模型' },
            LocalModelsTab,
          ),
        )
      },
    }
  },
}

// 宿主把模块加载器注入到 window；缺失时只报一句可读的警告，不让整段脚本求值抛错。
const localModelsLoader = typeof window !== 'undefined' ? window.__ModuleLoader__ : undefined
if (localModelsLoader && typeof localModelsLoader.load === 'function') {
  localModelsLoader.load(LOCAL_MODELS_MODULE)
} else if (typeof console !== 'undefined' && typeof console.warn === 'function') {
  console.warn('[dsh-local-models] 未找到 window.__ModuleLoader__.load，「本地模型」标签页未注册')
}
