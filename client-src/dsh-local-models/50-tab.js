    // ── 主面板：引擎卡、模型条与详情、白名单、向导与弹窗
    // 跨挂载记住上一次成功探测到的 GPU：面板刚打开或后端刚重启时，
    // 首帧后端可能返回 gpu=null，此时先用它把上下文档位框住，避免预算瞬间放开到无穷再回落。
    let lastGoodGpuCache = null
    function LocalModelsTab() {
      const [data, setData] = React.useState(null)
      const [loading, setLoading] = React.useState(true)
      const [message, setMessage] = React.useState(null)
      const [busy, setBusy] = React.useState(null)
      const [offline, setOffline] = React.useState(false)
      const [drafts, setDrafts] = React.useState({})
      const [idleDraft, setIdleDraft] = React.useState('')
      const [selectedModelId, setSelectedModelId] = React.useState(null)
      const [wlDrafts, setWlDrafts] = React.useState({})
      const [savedAt, setSavedAt] = React.useState({})
      const [toolQuery, setToolQuery] = React.useState('')
      const [sectionQuery, setSectionQuery] = React.useState('')
      const [onlyChecked, setOnlyChecked] = React.useState(false)
      const [panelView, setPanelView] = React.useState('models')
      const [modelPane, setModelPane] = React.useState('run')
      const COLLAPSED_KEY = 'dsh-lm:collapsed'
      const [collapsed, setCollapsed] = React.useState(() => {
        try { return JSON.parse(sessionStorage.getItem(COLLAPSED_KEY)) || {} } catch { return {} }
      })
      React.useEffect(() => {
        try { sessionStorage.setItem(COLLAPSED_KEY, JSON.stringify(collapsed)) } catch { /* ignore */ }
      }, [collapsed])
      const [presetEditor, setPresetEditor] = React.useState(null)
      const [previewSection, setPreviewSection] = React.useState(null)
      const [engineDraft, setEngineDraft] = React.useState('')
      const [autoStartDraft, setAutoStartDraft] = React.useState(true)
      const [prewarmDraft, setPrewarmDraft] = React.useState(true)
      const [engineSettingsOpen, setEngineSettingsOpen] = React.useState(true)
      const [openMenu, setOpenMenu] = React.useState(null)
      const [downloadOpen, setDownloadOpen] = React.useState(false)
      const [downloadBackend, setDownloadBackend] = React.useState('')
      const [jobSpeed, setJobSpeed] = React.useState(null)
      const [importOpen, setImportOpen] = React.useState(false)
      const [wizard, setWizard] = React.useState(null)
      const [deleteTarget, setDeleteTarget] = React.useState(null)
      const [ctxConfirmKey, setCtxConfirmKey] = React.useState(null)
      const [ctxHotKey, setCtxHotKey] = React.useState(null)
      const [deleteFiles, setDeleteFiles] = React.useState(false)
      const [adoptTarget, setAdoptTarget] = React.useState(null)
      const [adoptTransfer, setAdoptTransfer] = React.useState('auto')
      const [adoptRemoveSource, setAdoptRemoveSource] = React.useState(false)
      const [orphanTarget, setOrphanTarget] = React.useState(null)
      const [advForms, setAdvForms] = React.useState({})
      const [unsavedPrompt, setUnsavedPrompt] = React.useState(null)
      // 一键实测可用吞吐下限（token/s），面板可填，默认 30；实测起服后测速低于此值即判不可行。
      const [probeMinTps, setProbeMinTps] = React.useState('30')
      const pendingActionRef = React.useRef(null)
      const importHandledRef = React.useRef(null)

      const busyRef = React.useRef(null)
      const seqRef = React.useRef(0)
      const mountedRef = React.useRef(false)
      const idleDirtyRef = React.useRef(false)
      const engineDirtyRef = React.useRef(false)
      const autoStartDirtyRef = React.useRef(false)
      const prewarmDirtyRef = React.useRef(false)
      const speedRef = React.useRef(null)
      const lastForceAtRef = React.useRef(0)
      useDropOutsideClick(openMenu, setOpenMenu)

      const loadState = React.useCallback(async (options) => {
        const opts = options || {}
        const silent = opts.silent === true
        const manual = opts.manual === true
        let forceGpu = opts.force === true || manual
        if (forceGpu) {
          const now = Date.now()
          if (now - lastForceAtRef.current < FORCE_PROBE_MIN_MS) forceGpu = false
          else lastForceAtRef.current = now
        }
        if (manual) {
          if (busyRef.current !== null) return
          busyRef.current = 'reload'
          setBusy('reload')
        }
        const seq = ++seqRef.current
        try {
          const payload = await call('state', forceGpu ? { force: true } : {})
          if (!mountedRef.current) return
          if (!payload.state || typeof payload.state !== 'object') {
            throw new Error('接口返回缺少 state 字段')
          }
          if (seq !== seqRef.current) return
          errorTemplates = payload.state.errorTemplates && typeof payload.state.errorTemplates === 'object'
            ? payload.state.errorTemplates
            : {}
          const nextState = normalizeState(payload.state)
          if (nextState.gpu && Number.isFinite(nextState.gpu.totalMiB) && nextState.gpu.totalMiB > 0) {
            lastGoodGpuCache = nextState.gpu
          } else if (!nextState.gpu && lastGoodGpuCache) {
            nextState.gpu = { ...lastGoodGpuCache }
          }
          setData(nextState)
          setOffline(false)
          if (manual && !forceGpu) {
            setMessage({ tone: 'success', text: '已刷新状态（显存探测处于节流窗口内，沿用最近一次实时结果）' })
          }
        } catch (error) {
          if (!mountedRef.current) return
          if (silent) {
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
        const win = typeof window !== 'undefined' ? window : null
        const refreshOnFocus = () => {
          if (mountedRef.current && !(typeof document !== 'undefined' && document.hidden)) {
            loadState({ silent: true, force: true })
          }
        }
        const doc = typeof document !== 'undefined' ? document : null
        const onVisibility = () => {
          if (doc && !doc.hidden) refreshOnFocus()
        }
        if (win && typeof win.addEventListener === 'function') win.addEventListener('focus', refreshOnFocus)
        if (doc && typeof doc.addEventListener === 'function') doc.addEventListener('visibilitychange', onVisibility)
        return () => {
          mountedRef.current = false
          clearInterval(timer)
          if (win && typeof win.removeEventListener === 'function') win.removeEventListener('focus', refreshOnFocus)
          if (doc && typeof doc.removeEventListener === 'function') doc.removeEventListener('visibilitychange', onVisibility)
        }
      }, [loadState])

      // 模型列表变化时：为还没有草稿的模型初始化上下文输入框；
      // 已保存值被外部更新（如一键实测回填）且草稿原本干净（等于旧保存值）时跟随新值，
      // 编辑中的草稿不覆盖。不这样会出现「实测已回填 32K」但输入框还停在旧的 30K 自定义。
      const lastSavedCtxRef = React.useRef({})
      React.useEffect(() => {
        if (data === null) return
        const prevSaved = lastSavedCtxRef.current || {}
        const nextSaved = {}
        for (const model of data.models) {
          nextSaved[model.key] = model.contextWindow === null ? '' : String(model.contextWindow)
        }
        lastSavedCtxRef.current = nextSaved
        setDrafts((prev) => {
          const previous = prev || {}
          const next = {}
          let changed = false
          const seen = {}
          for (const model of data.models) {
            seen[model.key] = true
            const savedText = nextSaved[model.key]
            if (!Object.prototype.hasOwnProperty.call(previous, model.key)) {
              next[model.key] = savedText
              changed = true
              continue
            }
            const prevDraft = previous[model.key]
            const oldSaved = prevSaved[model.key]
            if (oldSaved !== undefined && savedText !== oldSaved && prevDraft === oldSaved) {
              next[model.key] = savedText
              changed = true
            } else {
              next[model.key] = prevDraft
            }
          }
          for (const key of Object.keys(previous)) {
            if (!seen[key]) changed = true
          }
          return changed ? next : prev
        })
      }, [data])

      // 一键实测结束（done/canceled/error）：清掉之前「显存不足，无法启动」残留的错误横幅，
      // 避免实测回填后下面显示「可容纳 7241 / 空闲 7899」而顶部还挂着旧的 8580 无法启动。
      const lastProbeStateRef = React.useRef(null)
      React.useEffect(() => {
        const job = data !== null && data !== undefined ? data.probeJob : null
        const state = job && typeof job.state === 'string' ? job.state : null
        const prev = lastProbeStateRef.current
        lastProbeStateRef.current = state
        if (prev !== null && prev !== state && ACTIVE_PROBE_JOB_STATES.indexOf(prev) >= 0 && (state === 'done' || state === 'canceled' || state === 'error')) {
          setMessage(null)
        }
      }, [data])

      React.useEffect(() => {
        if (data === null) return
        if (idleDirtyRef.current) return
        const next = data.idleMinutes === null ? '' : String(data.idleMinutes)
        setIdleDraft((prev) => (prev === next ? prev : next))
      }, [data])

      React.useEffect(() => {
        if (data === null) return
        if (!engineDirtyRef.current) {
          const next = data.engine ? data.engine.path : ''
          setEngineDraft((prev) => (prev === next ? prev : next))
        }
        if (!autoStartDirtyRef.current) {
          const next = data.autoStartOnRequest !== false
          setAutoStartDraft((prev) => (prev === next ? prev : next))
        }
        if (!prewarmDirtyRef.current) {
          const next = data.prewarmEngine !== false
          setPrewarmDraft((prev) => (prev === next ? prev : next))
        }
      }, [data])

      React.useEffect(() => {
        const job = data !== null && data.engine ? data.engine.job : null
        if (!job || job.state !== 'downloading' || job.completedBytes === null || job.id === null) {
          speedRef.current = null
          setJobSpeed((prev) => (prev === null ? prev : null))
          return
        }
        const now = Date.now()
        const prev = speedRef.current
        if (prev && prev.id === job.id && now > prev.at && job.completedBytes >= prev.bytes) {
          const bytesPerSec = ((job.completedBytes - prev.bytes) * 1000) / (now - prev.at)
          if (bytesPerSec > 0) setJobSpeed(formatBytes(bytesPerSec) + '/s')
        }
        speedRef.current = { id: job.id, bytes: job.completedBytes, at: now }
      }, [data])

      const models = data === null ? [] : data.models
      const engine = data === null ? null : data.engine
      const engineJob = engine ? engine.job : null
      const engineJobActive = !!(engineJob && ACTIVE_JOB_STATES.indexOf(engineJob.state) >= 0)
      const modelIds = models.map((model) => model.id).filter(Boolean)
      const fallbackSelectedId = data !== null && data.engine.runningModelId && modelIds.includes(data.engine.runningModelId)
        ? data.engine.runningModelId
        : (modelIds[0] || null)
      const activeSelectedId = selectedModelId && modelIds.includes(selectedModelId) ? selectedModelId : fallbackSelectedId
      const selectedModel = models.find((model) => model.id === activeSelectedId) || models[0] || null

      const whitelist = data === null ? EMPTY_WHITELIST : data.whitelist
      // 选中模型必须是白名单的归属：自定义模型不在旧 whitelist.models 里时按真实 id 建占位，
      // 绝不回退到 whitelist.models[0]（否则会误改 4B 的白名单）。
      const knownWl = selectedModel ? whitelist.models.find((item) => item.id === selectedModel.id) : null
      const wlModel = selectedModel
        ? (knownWl || (selectedModel.id
            ? {
                id: selectedModel.id,
                label: selectedModel.name || selectedModel.id,
                profileId: selectedModel.profileId || '',
                defaultAllow: [],
                defaultKeepMeta: [],
              }
            : null))
        : (whitelist.models[0] || null)
      const wlModelId = wlModel ? wlModel.id : null
      const catalog = whitelist.catalog
      const wlOverride = data !== null && wlModelId ? data.toolProfiles[wlModelId] : undefined

      const defaultDraftFor = (modelId) => {
        const meta = whitelist.models.find((item) => item.id === modelId)
        const override = data !== null ? data.toolProfiles[modelId] : undefined
        const allow = override && Array.isArray(override.allow) && override.allow.length > 0
          ? override.allow.map(String)
          : (meta ? meta.defaultAllow.map(String) : [])
        const keepMeta = override && Array.isArray(override.keepMeta)
          ? override.keepMeta.map(String)
          : (meta ? meta.defaultKeepMeta.map(String) : [])
        // 工作区指令注入（AGENTS.md）：默认不发给本地模型；只有显式保存为 keep 才保留。
        const agentInstructions = override && override.agentInstructions === 'keep' ? 'keep' : 'hide'
        return { allow, keepMeta, agentInstructions, dirty: false }
      }

      // 选中模型的已保存覆盖/默认值变化时同步到草稿；用户正在编辑（dirty）则不覆盖。
      React.useEffect(() => {
        if (data === null || !wlModelId) return
        const meta = whitelist.models.find((item) => item.id === wlModelId)
        if (!meta) return
        const base = defaultDraftFor(wlModelId)
        setWlDrafts((prev) => {
          const cur = prev[wlModelId]
          if (!cur) return { ...prev, [wlModelId]: { allow: base.allow, keepMeta: base.keepMeta, agentInstructions: base.agentInstructions, dirty: false } }
          if (cur.dirty) return prev
          if (sameSet(cur.allow, base.allow) && sameSet(cur.keepMeta, base.keepMeta) && cur.agentInstructions === base.agentInstructions) return prev
          return { ...prev, [wlModelId]: { allow: base.allow, keepMeta: base.keepMeta, agentInstructions: base.agentInstructions, dirty: false } }
        })
      }, [data, wlModelId])

      const wlDraft = wlModelId
        ? (wlDrafts[wlModelId] || defaultDraftFor(wlModelId))
        : { allow: [], keepMeta: [], agentInstructions: 'hide', dirty: false }
      const wlDirty = wlDraft.dirty === true

      // ---- 未保存改动统一拦截 ----
      const advFormOf = (model) => advForms[model.key] || advancedFormFor(model)
      const isAdvDirty = (model) => advancedFormDirty(model, advFormOf(model))
      const ctxDraftText = (model) => {
        if (!model) return ''
        if (drafts[model.key] === undefined) return model.contextWindow === null ? '' : String(model.contextWindow)
        return String(drafts[model.key] === null ? '' : drafts[model.key])
      }
      const isCtxDirty = (model) => {
        if (!model) return false
        const configured = model.contextWindow === null ? '' : String(model.contextWindow)
        return ctxDraftText(model).trim() !== configured
      }
      const dirtyKindsFor = (model) => {
        const kinds = []
        if (!model) return kinds
        if (isCtxDirty(model)) kinds.push('上下文')
        if (isAdvDirty(model)) kinds.push('高级模型设置')
        if (wlModelId === model.id && wlDirty) kinds.push('白名单')
        return kinds
      }
      const discardUnsaved = () => {
        const model = selectedModel
        if (!model) return
        setDrafts((prev) => {
          return dropDraftEntry(prev, model.key)
        })
        setAdvForms((prev) => {
          return dropDraftEntry(prev, model.key)
        })
        if (wlDirty && wlModelId) {
          const base = defaultDraftFor(wlModelId)
          setWlDrafts((prev) => ({ ...prev, [wlModelId]: { allow: base.allow, keepMeta: base.keepMeta, agentInstructions: base.agentInstructions, dirty: false } }))
        }
      }
      const saveUnsavedNow = async () => {
        const model = selectedModel
        const savedParts = []
        try {
          if (!model) return
          if (!model.id) throw new Error('模型缺少 id，无法保存')
          const kinds = dirtyKindsFor(model)
          const ctxDirty = kinds.indexOf('上下文') >= 0
          const advDirty = kinds.indexOf('高级模型设置') >= 0
          const advPatch = advDirty ? advancedPatchFromForm(advFormOf(model)) : null
          // 启用视觉时，已绑定 mmproj 文件失效不允许把旧路径原样保存回去；纯文本模型不受影响。
          assertMmprojValid(model, advPatch)
          let ctxValue = model.contextWindow
          if (ctxDirty) {
            const value = normalizeContextWindow(ctxDraftText(model))
            if (value === null) throw new Error('上下文长度需为数字，范围 ' + CONTEXT_MIN + '–' + CONTEXT_MAX + '，无法保存并继续')
            ctxValue = value
          }
          if (ctxDirty || advDirty) {
            let merged = modelForSave(model.raw, model.id, ctxValue)
            if (advDirty) {
              const patch = advPatch
              if (patch.vision && !patch.mmproj) throw new Error('视觉模型需要 mmproj 文件，无法保存并继续')
              merged = { ...merged, ...patch }
            }
            await call('save-model', { model: merged })
            if (ctxDirty) savedParts.push('上下文')
            if (advDirty) savedParts.push('高级模型设置')
            if (mountedRef.current) {
              if (ctxDirty) setDrafts((prev) => ({ ...(prev || {}), [model.key]: String(ctxValue) }))
              if (advDirty) {
                setAdvForms((prev) => {
            return dropDraftEntry(prev, model.key)
                })
              }
            }
          }
          if (kinds.indexOf('白名单') >= 0 && wlModelId) {
            if (wlDraft.allow.length === 0) throw new Error('至少保留一个工具')
            const payload = { allow: [...wlDraft.allow], keepMeta: [...wlDraft.keepMeta], agentInstructions: wlDraft.agentInstructions === 'keep' ? 'keep' : 'hide' }
            await call('save-settings', { toolProfiles: { [wlModelId]: payload } })
            savedParts.push('白名单')
            if (mountedRef.current) {
              setWlDrafts((prev) => ({ ...prev, [wlModelId]: { allow: payload.allow, keepMeta: payload.keepMeta, agentInstructions: payload.agentInstructions, dirty: false } }))
              setSavedAt((prev) => ({ ...prev, [wlModelId]: nowClock() }))
            }
          }
        } catch (error) {
          if (error && typeof error === 'object') error.__savedParts = savedParts
          throw error
        }
      }
      const guardAction = (label, action) => {
        const kinds = dirtyKindsFor(selectedModel)
        if (kinds.length === 0) {
          action()
          return
        }
        pendingActionRef.current = action
        setUnsavedPrompt({ label, kinds })
      }
      const onUnsavedChoice = async (choice) => {
        const info = unsavedPrompt
        const action = pendingActionRef.current
        pendingActionRef.current = null
        setUnsavedPrompt(null)
        if (!info || choice === 'cancel') return
        if (choice === 'discard') {
          discardUnsaved()
          if (typeof action === 'function') action()
          return
        }
        if (choice === 'save') {
          if (busyRef.current !== null) return
          busyRef.current = 'unsaved-save'
          setBusy('unsaved-save')
          setMessage(null)
          try {
            await saveUnsavedNow()
            if (mountedRef.current) {
              setMessage({ tone: 'success', text: '已保存未保存的改动' })
              await loadState({ silent: true })
            }
          } catch (error) {
            const parts = Array.isArray(error && error.__savedParts) ? error.__savedParts : []
            const text = parts.length > 0
              ? '部分保存失败：' + parts.join('、') + '已保存；' + describeError(error) + '。其余改动仍保留，请重试。'
              : describeError(error)
            if (mountedRef.current) setMessage({ tone: 'error', text })
            if (mountedRef.current) await loadState({ silent: true })
            if (busyRef.current === 'unsaved-save') {
              busyRef.current = null
              if (mountedRef.current) setBusy(null)
            }
            return
          }
          if (busyRef.current === 'unsaved-save') {
            busyRef.current = null
            if (mountedRef.current) setBusy(null)
          }
          if (typeof action === 'function') action()
        }
      }

      const mutateWl = (updater) => {
        if (!wlModelId) return
        setWlDrafts((prev) => {
          const base = prev[wlModelId] || defaultDraftFor(wlModelId)
          const agentInstructions = base.agentInstructions === 'keep' ? 'keep' : 'hide'
          const next = updater({ allow: [...base.allow], keepMeta: [...base.keepMeta], agentInstructions, dirty: base.dirty })
          return {
            ...prev,
            [wlModelId]: { allow: next.allow, keepMeta: next.keepMeta, agentInstructions: next.agentInstructions === 'keep' ? 'keep' : 'hide', dirty: true },
          }
        })
      }

      const setToolChecked = (name, on) => {
        mutateWl((cur) => {
          const set = new Set(cur.allow)
          if (on) set.add(name)
          else set.delete(name)
          return { ...cur, allow: [...set] }
        })
      }

      const setSectionChecked = (name, on) => {
        mutateWl((cur) => {
          const set = new Set(cur.keepMeta)
          if (on) set.add(name)
          else set.delete(name)
          return { ...cur, keepMeta: [...set] }
        })
      }

      const setGroupTools = (items, on) => {
        mutateWl((cur) => {
          const set = new Set(cur.allow)
          for (const item of items) {
            if (item.locked) continue
            if (on) set.add(item.name)
            else set.delete(item.name)
          }
          return { ...cur, allow: [...set] }
        })
      }

      const setGroupSections = (items, on) => {
        mutateWl((cur) => {
          const set = new Set(cur.keepMeta)
          for (const item of items) {
            if (on) set.add(item.name)
            else set.delete(item.name)
          }
          return { ...cur, keepMeta: [...set] }
        })
      }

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
          await loadState(ok ? {} : { silent: true })
          if (busyRef.current === key) {
            busyRef.current = null
            if (mountedRef.current) setBusy(null)
          }
        },
        [loadState],
      )

      const onRefresh = () => {
        if (busyRef.current !== null) return
        guardAction('刷新', () => {
          setMessage(null)
          loadState({ manual: true })
        })
      }

      const onStart = (model) => {
        guardAction('启动模型', () => {
          runTask('start:' + model.key, async () => {
            if (!model.id) throw new Error('模型缺少 id，无法启动')
            await call('start', { id: model.id })
            return { message: '已启动：' + model.name }
          })
        })
      }

      const onStop = (model) => {
        runTask('stop:' + model.key, async () => {
          if (!model.id) throw new Error('模型缺少 id，无法停止')
          await call('stop', { id: model.id })
          return { message: '已停止：' + model.name }
        })
      }

      const onSaveModel = (model) => {
        runTask('save:' + model.key, async () => {
          if (!model.id) throw new Error('模型缺少 id，无法保存')
          const text = String(drafts[model.key] === undefined ? '' : drafts[model.key]).trim()
          const value = normalizeContextWindow(text)
          if (value === null) {
            throw new Error('上下文长度需为数字，范围 ' + CONTEXT_MIN + '–' + CONTEXT_MAX)
          }
          await call('save-model', { model: modelForSave(model.raw, model.id, value) })
          if (mountedRef.current) {
            setDrafts((prev) => ({ ...(prev || {}), [model.key]: String(value) }))
          }
          return { message: '已保存上下文：' + model.name + ' → ' + value }
        })
      }

      const isLibraryModel = (model) => {
        if (model && model.inLibrary === true) return true
        const id = model && model.id ? String(model.id) : ''
        const gguf = model && model.gguf ? String(model.gguf).replace(/\\/g, '/') : ''
        if (!id || !gguf) return false
        return gguf.toLowerCase().indexOf('/local-models/models/' + id.toLowerCase() + '/') >= 0
      }

      // 一键实测：真实起停 llama-server 二分求出「用了绝不超」的最大上下文。
      // start 立即返回 probing 快照并后台跑；进度由面板每 POLL_MS 轮询 state 的 probeJob 带回，无需单独定时器。
      const onProbeContext = (model) => {
        if (!model.id) {
          setMessage({ tone: 'error', text: '模型缺少 id，无法实测' })
          return
        }
        runTask('probe:' + model.key, async () => {
          const tpsNum = Number(String(probeMinTps).trim())
          const payload = { id: model.id }
          if (Number.isFinite(tpsNum) && tpsNum > 0) payload.minTokensPerSec = tpsNum
          const res = await call('models-probe', payload)
          const job = res && res.probeJob
          if (mountedRef.current && job && typeof job === 'object') {
            setData((prev) => (prev && typeof prev === 'object' ? { ...prev, probeJob: job } : prev))
          }
          return { message: '开始实测：' + model.name + '（逐档真机验证，请稍候）' }
        })
      }

      const cancelProbe = async () => {
        try {
          const res = await call('models-probe-cancel', {})
          if (res && res.state) setData(normalizeState(res.state))
        } catch (error) {
          setMessage({ tone: 'error', text: describeError(error) })
        }
      }

      const onDelete = (model) => {
        if (busyRef.current !== null) return
        setDeleteFiles(false)
        setDeleteTarget(model)
      }

      const confirmDelete = () => {
        const model = deleteTarget
        if (!model) return
        if (!model.id) {
          setMessage({ tone: 'error', text: '模型缺少 id，无法删除' })
          setDeleteTarget(null)
          return
        }
        const id = model.id
        const removeFiles = deleteFiles === true && isLibraryModel(model)
        runTask('delete:' + model.key, async () => {
          await call('delete-model', removeFiles ? { id, removeFiles: true } : { id })
          if (mountedRef.current) {
            setDeleteTarget(null)
            setDeleteFiles(false)
            setDrafts((prev) => {
                return dropDraftEntry(prev, model.key)
            })
          }
          return { message: '已删除：' + model.name }
        })
      }

      // ---- 模型库磁盘管理：移入外部模型 / 清理孤儿目录 ----
      const openAdopt = (model) => {
        if (busyRef.current !== null || !model) return
        setAdoptTransfer('auto')
        setAdoptRemoveSource(false)
        setAdoptTarget(model)
      }

      const confirmAdopt = () => {
        const model = adoptTarget
        if (!model) return
        const id = model.id ? String(model.id) : ''
        if (!id) {
          setMessage({ tone: 'error', text: '模型缺少 id，无法移入模型库' })
          setAdoptTarget(null)
          return
        }
        const transfer = adoptTransfer === 'copy' || adoptTransfer === 'link' ? adoptTransfer : 'auto'
        const removeSource = adoptRemoveSource === true
        runTask('adopt:' + id, async () => {
          const result = await call('library-adopt-model', { id, transfer, removeSource })
          if (mountedRef.current) {
            setAdoptTarget(null)
            setAdoptTransfer('auto')
            setAdoptRemoveSource(false)
          }
          const removedCount = result && result.adopted && Number(result.adopted.removedSourceFiles)
          const sourceNote = !removeSource
            ? ''
            : Number.isFinite(removedCount) && removedCount > 0
              ? '（外部原文件已删除）'
              : '（未能删除外部原文件，请手动清理）'
          return { message: '已移入模型库：' + model.name + sourceNote }
        })
      }

      const openRemoveOrphan = (entry) => {
        if (busyRef.current !== null || !entry) return
        setOrphanTarget(entry)
      }

      const confirmRemoveOrphan = () => {
        const entry = orphanTarget
        if (!entry) return
        const id = entry.id ? String(entry.id) : ''
        if (!id) {
          setMessage({ tone: 'error', text: '孤儿目录缺少 id，无法删除' })
          setOrphanTarget(null)
          return
        }
        runTask('orphan:' + id, async () => {
          await call('library-remove-orphan', { id, confirm: true })
          if (mountedRef.current) setOrphanTarget(null)
          return { message: '已删除孤儿目录：' + id + '（释放 ' + formatBytes(entry.totalBytes) + '）' }
        })
      }

      // ---- 引擎托管下载 ----
      const openDownload = () => {
        const backends = data && data.engine ? data.engine.backends : []
        const preferred = backends.find((item) => item.recommended) || backends[0]
        setDownloadBackend(preferred ? preferred.id : '')
        setDownloadOpen(true)
      }

      const startEngineInstall = (backendId, version) => {
        if (!backendId) {
          setMessage({ tone: 'error', text: '没有可用的引擎后端' })
          return
        }
        runTask('engine-install', async () => {
          const payload = { backend: backendId, confirm: true }
          if (version) payload.version = version
          await call('engine-install', payload)
          return { message: '已开始下载引擎：' + backendId }
        })
      }

      const cancelEngineInstall = () => {
        runTask('engine-cancel', async () => {
          await call('engine-cancel', {})
          return { message: '已取消引擎下载' }
        })
      }

      // ---- 模型导入向导 ----
      const patchWizard = (patch) => {
        setWizard((prev) => {
          if (!prev) return prev
          const next = typeof patch === 'function' ? patch(prev) : patch
          return { ...prev, ...next }
        })
      }

      const openImport = () => {
        setOpenMenu(null)
        setWizard({
          step: 1,
          tab: 'gguf',
          ggufPath: '',
          mmprojPath: '',
          ollama: null,
          scanBusy: false,
          scanError: null,
          selectedEntry: null,
          inspectBusy: false,
          inspection: null,
          form: null,
          importBusy: false,
          importCtx: null,
          error: null,
          dropNote: null,
          autoNote: null,
          mmprojTouched: false,
          useAutoMmproj: false,
          result: null,
        })
        setImportOpen(true)
      }

      const closeImport = () => {
        if (wizard && wizard.inspectBusy === true) return
        setImportOpen(false)
        setWizard(null)
        setOpenMenu(null)
      }

      const scanOllama = async () => {
        patchWizard({ scanBusy: true, scanError: null })
        try {
          const payload = await call('models-scan-ollama', {})
          if (!mountedRef.current) return
          const ollama = payload.ollama && typeof payload.ollama === 'object'
            ? {
                root: asString(payload.ollama.root),
                models: Array.isArray(payload.ollama.models) ? payload.ollama.models : [],
                errors: Array.isArray(payload.ollama.errors) ? payload.ollama.errors : [],
              }
            : { root: '', models: [], errors: [] }
          patchWizard({ scanBusy: false, ollama })
        } catch (error) {
          if (!mountedRef.current) return
          patchWizard({ scanBusy: false, scanError: describeError(error) })
        }
      }

      const acceptInspection = (inspection) => {
        const insp = inspection && typeof inspection === 'object' ? inspection : {}
        const suggested = insp.suggested && typeof insp.suggested === 'object' ? insp.suggested : {}
        const capabilities = insp.capabilities && typeof insp.capabilities === 'object' ? insp.capabilities : {}
        const isOllama = insp.kind === 'ollama'
        const defaultId = isOllama ? asString(insp.id) : (asString(insp.suggestedName) || '')
        const defaultName = isOllama ? (asString(insp.ref) || asString(insp.name)) : (asString(insp.suggestedName) || defaultId)
        const profileId = capabilities.vision ? 'vision-ocr' : (capabilities.thinking === 'always' ? 'long-reason' : 'text-code')
        const ctx = suggested.contextWindow ? String(suggested.contextWindow) : '32768'
        const useAutoMmproj = insp.autoDetectedMmproj === true && wizard && wizard.mmprojTouched !== true
        const candidateCount = Array.isArray(insp.autoMmprojCandidates) ? insp.autoMmprojCandidates.length : 0
        const autoNotes = []
        if (useAutoMmproj) {
          autoNotes.push('已自动探测同目录 mmproj 视觉投影文件：' + ((insp.files && insp.files.mmproj) || ''))
          if (candidateCount > 1) autoNotes.push('同目录发现 ' + candidateCount + ' 个候选，默认取第一个；可在下方取消视觉或手动更换')
        }
        if (Array.isArray(insp.autoMmprojSkippedSymlinks) && insp.autoMmprojSkippedSymlinks.length > 0) {
          autoNotes.push('同目录 mmproj 符号链接已跳过（不支持符号链接）：' + insp.autoMmprojSkippedSymlinks.join('、') + '；可手动选择普通文件')
        }
        patchWizard({
          step: 2,
          inspection: insp,
          inspectBusy: false,
          error: null,
          useAutoMmproj,
          autoMmprojPath: useAutoMmproj ? ((insp.files && insp.files.mmproj) || '') : '',
          autoNote: autoNotes.length > 0 ? autoNotes.join('；') : null,
          form: { id: defaultId, name: defaultName, profileId, contextWindow: ctx, suggestedContext: ctx, suggestedMaxTokens: suggested.maxTokens || '' },
        })
      }

      const inspectGguf = async () => {
        const path = String(wizard && wizard.ggufPath ? wizard.ggufPath : '').trim()
        if (!path) {
          patchWizard({ error: '缺少 GGUF 文件路径' })
          return
        }
        const mmprojPath = String(wizard && wizard.mmprojPath ? wizard.mmprojPath : '').trim()
        const norm = (value) => String(value || '').replace(/\\/g, '/').toLowerCase()
        const known = (data && data.models ? data.models : []).find((item) => norm(item.gguf) === norm(path))
        // 已「解除绑定」并关闭视觉的库内模型，重新检查时视为明确清空，不再自动探测填回。
        const explicitOptOut = (wizard && wizard.mmprojTouched === true) ||
          (!!known && known.vision !== true && !(known.raw && known.raw.mmproj))
        const payload = mmprojPath
          ? { kind: 'gguf', path, mmprojPath }
          : { kind: 'gguf', path, autoDetectMmproj: explicitOptOut ? false : true }
        patchWizard({ inspectBusy: true, error: null, mmprojTouched: explicitOptOut })
        try {
          const res = await call('models-inspect', payload)
          if (!mountedRef.current) return
          acceptInspection(res.inspection)
        } catch (error) {
          if (!mountedRef.current) return
          patchWizard({ inspectBusy: false, error: describeError(error) })
        }
      }

      const inspectOllama = async () => {
        const entry = wizard ? wizard.selectedEntry : null
        if (!entry || !entry.id) {
          patchWizard({ error: '请先选择一个 Ollama 模型' })
          return
        }
        patchWizard({ inspectBusy: true, error: null })
        try {
          const payload = await call('models-inspect', { kind: 'ollama', id: entry.id })
          if (!mountedRef.current) return
          acceptInspection(payload.inspection)
        } catch (error) {
          if (!mountedRef.current) return
          patchWizard({ inspectBusy: false, error: describeError(error) })
        }
      }

      const runImport = async () => {
        if (!wizard || !wizard.inspection || !wizard.form) return
        const insp = wizard.inspection
        const form = wizard.form
        const id = String(form.id || '').trim()
        if (!id) {
          patchWizard({ error: '模型 id 不能为空' })
          return
        }
        const ctxText = String(form.contextWindow === undefined || form.contextWindow === null ? '' : form.contextWindow).trim()
        const rawCtx = Number(ctxText)
        if (ctxText === '' || !Number.isFinite(rawCtx) || rawCtx < CONTEXT_MIN || rawCtx > CONTEXT_MAX) {
          patchWizard({ error: '上下文需在 ' + CONTEXT_MIN + '–' + CONTEXT_MAX + ' 之间' })
          return
        }
        const ctxValue = normalizeContextWindow(rawCtx)
        const name = String(form.name || '').trim()
        const profileId = form.profileId || undefined
        const explicitPath = String(wizard.mmprojPath || '').trim()
        let mmprojPath
        if (wizard.mmprojTouched === true && explicitPath.length > 0) mmprojPath = explicitPath
        else if (wizard.useAutoMmproj === true && wizard.autoMmprojPath) mmprojPath = wizard.autoMmprojPath
        else if (wizard.mmprojTouched === true) mmprojPath = undefined
        else mmprojPath = insp.files && insp.files.mmproj ? insp.files.mmproj : undefined
        const payload = insp.kind === 'ollama'
          ? {
              kind: 'ollama',
              entry: wizard.selectedEntry,
              id,
              name: name || undefined,
              profileId,
            }
          : {
              kind: 'gguf',
              path: insp.path || String(wizard.ggufPath || '').trim(),
              mmprojPath,
              autoDetectMmproj: false,
              id,
              name: name || undefined,
              profileId,
            }
        patchWizard({ importBusy: true, error: null, importCtx: ctxValue })
        importHandledRef.current = null
        try {
          const payloadRes = await call('models-import', payload)
          if (!mountedRef.current) return
          const job = payloadRes && payloadRes.importJob
          if (job && typeof job === 'object') {
            setData((prev) => (prev && typeof prev === 'object' ? { ...prev, importJob: job } : prev))
          }
        } catch (error) {
          if (!mountedRef.current) return
          patchWizard({ importBusy: false, importCtx: undefined, error: describeError(error) })
        }
      }

      // 轮询带回的导入任务终态收尾：done 进结果页（目标上下文不符时补一次 save-model），error/canceled 回填第二步。
      React.useEffect(() => {
        if (data === null) return
        const job = data.importJob
        if (!job) return
        if (ACTIVE_IMPORT_JOB_STATES.indexOf(job.state) >= 0) {
          importHandledRef.current = null
          return
        }
        if (job.state !== 'done' && job.state !== 'error' && job.state !== 'canceled') return
        if (importHandledRef.current === job.id) return
        if (!wizard || wizard.importBusy !== true) return
        importHandledRef.current = job.id

        const finishImportJob = async () => {
          if (job.state === 'done') {
            const result = job.result && typeof job.result === 'object' ? job.result : {}
            let model = result.model || null
            const wantCtx = wizard.importCtx
            if (model && wantCtx !== undefined && wantCtx !== null && Number(model.contextWindow) !== wantCtx) {
              try {
                const adjusted = { ...model, contextWindow: wantCtx }
                const saved = await call('save-model', { model: adjusted })
                if (saved && saved.state) setData(normalizeState(saved.state))
                model = adjusted
              } catch (error) {
                // 上下文微调失败不阻断收尾，保留导入时的模型配置。
              }
            }
            if (result.id) setSelectedModelId(result.id)
            patchWizard({
              importBusy: false,
              importCtx: undefined,
              step: 3,
              result: { id: result.id || '', dir: result.dir || '', copied: result.copied === true, kind: result.kind, name: result.name },
              model,
            })
          } else if (job.state === 'canceled') {
            patchWizard({ importBusy: false, importCtx: undefined, step: 2, error: '导入已取消' })
          } else {
            const text = job.error && job.error.message ? job.error.message : '导入失败'
            patchWizard({ importBusy: false, importCtx: undefined, step: 2, error: text })
          }
        }
        finishImportJob()
      }, [data, wizard])

      const cancelImport = async () => {
        try {
          const res = await call('models-import-cancel', {})
          if (res && res.state) setData(normalizeState(res.state))
        } catch (error) {
          patchWizard({ error: describeError(error) })
        }
      }

      const toggleAutoMmproj = (checked) => {
        const cur = wizard
        if (!cur) return
        patchWizard({
          useAutoMmproj: checked === true,
          mmprojTouched: checked === true ? false : true,
          mmprojPath: checked === true ? '' : (cur.mmprojPath || ''),
          form: cur.form ? { ...cur.form, profileId: checked === true ? 'vision-ocr' : 'text-code' } : null,
          error: null,
        })
      }

      const pickStep2Mmproj = (file) => {
        const picked = filePathOf(file)
        const cur = wizard
        if (!picked || !cur) return
        patchWizard({
          mmprojTouched: true,
          useAutoMmproj: false,
          mmprojPath: picked,
          autoNote: null,
          form: cur.form ? { ...cur.form, profileId: 'vision-ocr' } : null,
          error: null,
        })
      }

      const finishImport = () => {
        const result = wizard ? wizard.result : null
        setImportOpen(false)
        setWizard(null)
        setOpenMenu(null)
        if (result) setMessage({ tone: 'success', text: '已导入模型：' + (result.name || result.id) })
      }

      const onSwitchEngine = (item) => {
        if (!item || !item.exePath) return
        runTask('engine-switch', async () => {
          await call('save-settings', { enginePath: item.exePath })
          engineDirtyRef.current = false
          if (mountedRef.current) setEngineDraft(item.exePath)
          return { message: '已切换到托管引擎：' + (item.label || item.backend) }
        })
      }

      const onSaveSettings = () => {
        runTask('settings', async () => {
          const text = String(idleDraft === undefined || idleDraft === null ? '' : idleDraft).trim()
          const value = Number(text)
          if (text === '' || !Number.isInteger(value) || value < 0) {
            throw new Error('空闲卸载分钟数需为非负整数')
          }
          const enginePath = String(engineDraft === undefined || engineDraft === null ? '' : engineDraft).trim()
          await call('save-settings', {
            enginePath,
            autoStartOnRequest: autoStartDraft !== false,
            prewarmEngine: prewarmDraft !== false,
            idleMinutes: value,
          })
          idleDirtyRef.current = false
          engineDirtyRef.current = false
          autoStartDirtyRef.current = false
          prewarmDirtyRef.current = false
          if (mountedRef.current) setIdleDraft(String(value))
          return { message: '已保存引擎与运行设置：空闲卸载 ' + value + ' 分钟' }
        })
      }

      const onSaveAdvanced = (model, patch) => {
        runTask('advanced:' + model.key, async () => {
          if (!model.id) throw new Error('模型缺少 id，无法保存')
          const external = String(patch.baseUrl ?? model.baseUrl ?? '').trim().length > 0
          if (patch.vision && !patch.mmproj && !external) throw new Error('视觉模型需要 mmproj 文件')
          assertMmprojValid(model, patch)
          const base = modelForSave(model.raw, model.id, model.contextWindow)
          await call('save-model', { model: { ...base, ...patch } })
          if (mountedRef.current) {
            setAdvForms((prev) => {
                return dropDraftEntry(prev, model.key)
            })
          }
          return { message: '已保存高级设置：' + model.name }
        })
      }

      // ---- 白名单：保存 / 恢复默认 ----
      const onSaveWhitelist = () => {
        if (!wlModelId) return
        if (wlDraft.allow.length === 0) {
          setMessage({ tone: 'error', text: '至少保留一个工具' })
          return
        }
        if (!wlDirty) return
        const payload = {
          allow: [...wlDraft.allow],
          keepMeta: [...wlDraft.keepMeta],
          agentInstructions: wlDraft.agentInstructions === 'keep' ? 'keep' : 'hide',
        }
        runTask('whitelist-save', async () => {
          await call('save-settings', { toolProfiles: { [wlModelId]: payload } })
          setWlDrafts((prev) => ({
            ...prev,
            [wlModelId]: { allow: payload.allow, keepMeta: payload.keepMeta, agentInstructions: payload.agentInstructions, dirty: false },
          }))
          setSavedAt((prev) => ({ ...prev, [wlModelId]: nowClock() }))
          return { message: '已保存工具与说明白名单：' + (wlModel ? wlModel.label : wlModelId) }
        })
      }

      const onResetWhitelist = () => {
        if (!wlModelId) return
        const meta = whitelist.models.find((item) => item.id === wlModelId)
        const defaults = {
          allow: meta ? meta.defaultAllow.map(String) : [],
          keepMeta: meta ? meta.defaultKeepMeta.map(String) : [],
          agentInstructions: 'hide',
        }
        runTask('whitelist-reset', async () => {
          await call('save-settings', { toolProfiles: { [wlModelId]: null } })
          setWlDrafts((prev) => ({
            ...prev,
            [wlModelId]: { allow: defaults.allow, keepMeta: defaults.keepMeta, agentInstructions: defaults.agentInstructions, dirty: false },
          }))
          setSavedAt((prev) => {
            const next = { ...prev }
            delete next[wlModelId]
            return next
          })
          return { message: '已恢复默认白名单：' + (wlModel ? wlModel.label : wlModelId) }
        })
      }

      // ---- 白名单：预设 ----
      const applyToolPreset = (preset) => {
        if (!wlModelId) return
        if (catalog.tools.length === 0) {
          setMessage({ tone: 'error', text: '尚未采集到工具清单，无法应用预设' })
          return
        }
        const available = catalog.tools.filter((item) => !item.locked).map((item) => item.name)
        const availableSet = new Set(available)
        const list = preset.all === true
          ? available
          : (preset.tools || []).filter((name) => availableSet.has(name))
        if (list.length === 0) {
          setMessage({ tone: 'error', text: '预设「' + preset.name + '」没有当前可用的工具' })
          return
        }
        setMessage(null)
        mutateWl((cur) => ({ ...cur, allow: [...list] }))
      }

      const applySectionPreset = (preset) => {
        if (!wlModelId) return
        const items = catalog.sections
        let list
        if (preset.mode === 'all') list = items.map((item) => item.name)
        else if (preset.mode === 'none') list = []
        else if (typeof preset.test === 'function') list = items.filter((item) => preset.test(item)).map((item) => item.name)
        else list = (preset.sections || []).filter((name) => items.some((item) => item.name === name))
        setMessage(null)
        mutateWl((cur) => ({ ...cur, keepMeta: [...list] }))
      }

      const openPresetEditor = (kind, mode, preset) => {
        setPresetEditor({ kind, mode, id: preset ? preset.id : null, name: preset ? preset.name : '' })
      }

      const submitPresetEditor = () => {
        if (!presetEditor) return
        const { kind, mode, id } = presetEditor
        const name = String(presetEditor.name || '').trim()
        const builtinNames = (kind === 'tool' ? TOOL_PRESETS : SECTION_PRESETS).map((item) => item.name)
        if (name.length === 0) {
          setMessage({ tone: 'error', text: '预设名称不能为空' })
          return
        }
        if (name.length > PRESET_NAME_MAX) {
          setMessage({ tone: 'error', text: '预设名称最多 ' + PRESET_NAME_MAX + ' 个字' })
          return
        }
        if (builtinNames.includes(name)) {
          setMessage({ tone: 'error', text: '预设名称与内置预设重复：' + name })
          return
        }
        const sourceList = kind === 'tool' ? whitelist.toolPresets : whitelist.sectionPresets
        runTask('preset-' + kind, async () => {
          const currentList = sourceList.map((item) => (
            kind === 'tool'
              ? { id: item.id, name: item.name, tools: [...item.tools] }
              : { id: item.id, name: item.name, sections: [...item.sections] }
          ))
          let nextList
          if (mode === 'rename') {
            const index = currentList.findIndex((item) => item.id === id)
            if (index < 0) throw new Error('预设不存在或已被删除')
            if (currentList.some((item, idx) => idx !== index && item.name === name)) {
              throw new Error('已有同名预设：' + name)
            }
            nextList = currentList.map((item, idx) => (idx === index ? { ...item, name } : item))
          } else {
            const values = kind === 'tool' ? [...wlDraft.allow] : [...wlDraft.keepMeta]
            if (kind === 'tool' && values.length === 0) {
              throw new Error('至少勾选一个工具才能保存为工具预设')
            }
            const sameIndex = currentList.findIndex((item) => item.name === name)
            const presetId = sameIndex >= 0 ? currentList[sameIndex].id : makePresetId(kind === 'tool' ? 'tp' : 'sp')
            const item = kind === 'tool'
              ? { id: presetId, name, tools: values }
              : { id: presetId, name, sections: values }
            nextList = sameIndex >= 0
              ? currentList.map((entry, idx) => (idx === sameIndex ? item : entry))
              : [...currentList, item]
            if (nextList.length > 30) throw new Error('预设数量最多 30 个')
          }
          await call('save-settings', kind === 'tool' ? { toolPresets: nextList } : { sectionPresets: nextList })
          setPresetEditor(null)
          return { message: (mode === 'rename' ? '已重命名预设：' : '已保存预设：') + name }
        })
      }

      const deletePreset = (kind, preset) => {
        if (busyRef.current !== null) return
        const sourceList = kind === 'tool' ? whitelist.toolPresets : whitelist.sectionPresets
        const nextList = sourceList
          .filter((item) => item.id !== preset.id)
          .map((item) => (
            kind === 'tool'
              ? { id: item.id, name: item.name, tools: [...item.tools] }
              : { id: item.id, name: item.name, sections: [...item.sections] }
          ))
        if (presetEditor && presetEditor.id === preset.id) setPresetEditor(null)
        runTask('preset-delete', async () => {
          await call('save-settings', kind === 'tool' ? { toolPresets: nextList } : { sectionPresets: nextList })
          return { message: '已删除预设：' + preset.name }
        })
      }

      const busyAny = busy !== null

      const header = h(
        'div',
        { className: 'dsh-lm-header' },
        h(
          'div',
          { className: 'dsh-lm-header-main' },
          h('h2', { className: 'dsh-lm-h1' }, '本地模型'),
          h('p', { className: 'dsh-lm-sub' }, 'llama.cpp 引擎与本地 GGUF 模型'),
        ),
        offline ? h('span', { className: 'dsh-lm-offline' }, '连接中断，正在重试…') : null,
        uiButton(busy === 'reload' ? '刷新中…' : '刷新', onRefresh, {
          disabled: busyAny,
          title: '重新读取本地模型状态、显存探测与工具清单；工具清单需发送一条本地模型消息后才会更新',
        }),
      )

      const engineCard = renderEngineCard({
        data, engine, engineDraft, engineJobActive, engineSettingsOpen, autoStartDraft, prewarmDraft, idleDraft,
        busy, busyAny, engineDirtyRef, autoStartDirtyRef, prewarmDirtyRef, idleDirtyRef,
        setEngineDraft, setAutoStartDraft, setPrewarmDraft, setIdleDraft, setEngineSettingsOpen,
        onSaveSettings, onSwitchEngine, openDownload,
      })

      const presetInfo = data && data.preset ? data.preset : null
      const presetCard = presetInfo === null
        ? null
        : h(
            'div',
            { className: 'dsh-lm-card', id: 'local-models-preset-card' },
            h(
              'div',
              { className: 'dsh-lm-row' },
              h('span', { className: 'dsh-lm-label' }, '「' + (presetInfo.name || '本地模型') + '」会话 preset'),
              pill(presetInfo.registered ? '已注册' : '未注册', presetInfo.registered ? 'success' : 'warning'),
            ),
            h(
              'div',
              { className: 'dsh-lm-muted', 'data-role': 'preset-note' },
              presetInfo.registered
                ? '插件已注册「本地模型」preset，并按当前配置里的每个本地模型自动生成压缩策略（headroomTokens / maxTokens）。新建或空白会话选中本地模型（local-native）时会自动切到此 preset，切回云端模型时自动还原；不修改全局默认 preset。'
                : '插件未能注册会话 preset（需要 DSH 提供 agentPresets 服务）' + (presetInfo.error ? '：' + presetInfo.error : '') + '。',
            ),
          )

      const messageBar = message === null
        ? null
        : h(
            'div',
            {
              className: 'dsh-lm-banner ' + (message.tone === 'error' ? 'dsh-lm-banner-error' : 'dsh-lm-banner-success'),
              role: message.tone === 'error' ? 'alert' : 'status',
            },
            h('span', { className: 'dsh-lm-grow' }, message.text),
            h(
              'button',
              { type: 'button', className: 'dsh-lm-bar-close', onClick: () => setMessage(null), 'aria-label': '关闭提示' },
              '关闭',
            ),
          )

      const loadingBlock = renderLoadingBlock({ data, loading })

      const emptyBlock = renderEmptyBlock({ data, models, busy, busyAny, openImport, onRefresh })

      const modelsRow = renderModelsRow({
        models, selectedModel, busyAny, guardAction, openImport, setSelectedModelId, setPresetEditor,
      })

      const detailBlock = selectedModel !== null
        ? renderDetailCard({
            model: selectedModel,
            advFormOf, busy, busyAny, ctxConfirmKey, ctxHotKey, dirtyKindsFor, drafts,
            onDelete, onSaveAdvanced, onSaveModel, onStart, onStop, openMenu,
            probeJob: data === null ? null : data.probeJob, onProbeContext, cancelProbe,
            probeMinTps, setProbeMinTps,
            setAdvForms, setCtxConfirmKey, setCtxHotKey, setDrafts, setOpenMenu,
          })
        : null

      const whitelistProps = {
        applySectionPreset, applyToolPreset, busyAny, catalog, collapsed, deletePreset, mutateWl,
        onlyChecked, onResetWhitelist, openMenu, openPresetEditor, presetEditor, sectionQuery,
        setCollapsed, setGroupSections, setGroupTools, setOnlyChecked, setOpenMenu, setPresetEditor,
        setPreviewSection, setSectionChecked, setSectionQuery, setToolChecked, setToolQuery,
        submitPresetEditor, toolQuery, whitelist, wlDraft, wlModel, wlModelId,
      }
      const whitelistCards = data !== null && wlModelId
        ? [
            renderWhitelistCard({ ...whitelistProps, kind: 'tool' }),
            renderWhitelistCard({ ...whitelistProps, kind: 'section' }),
          ]
        : []

      let statusText = ''
      let statusClass = 'dsh-lm-action-state'
      const selectedDirtyKinds = dirtyKindsFor(selectedModel)
      if (selectedDirtyKinds.length > 0) {
        statusText = '有未保存改动：' + selectedDirtyKinds.join('、')
        statusClass += ' is-dirty'
      } else if (wlModelId && savedAt[wlModelId]) {
        statusText = '已保存 · ' + (wlModel ? wlModel.label : wlModelId) + ' · ' + savedAt[wlModelId]
        statusClass += ' is-saved'
      } else if (catalog.updatedAt) {
        statusText = '采集于 ' + formatClock(catalog.updatedAt) + ' · 工具 ' + catalog.tools.length + ' 项 · 说明段 ' + catalog.sections.length + ' 项'
      } else {
        statusText = '尚未采集清单 · 点击「刷新」重试'
      }
      const saveDisabled = busyAny || !wlModelId || !wlDirty || wlDraft.allow.length === 0
      const actionBar = data !== null && wlModelId
        ? h(
            'div',
            { className: 'dsh-lm-action-bar' },
            uiButton(busy === 'whitelist-save' ? '保存中…' : '保存白名单', onSaveWhitelist, {
              variant: 'primary',
              disabled: saveDisabled,
              title: '保存当前模型的工具与说明段覆盖；保存后已打开的会话自动生效，无需重启 DSH',
            }),
            wlDraft.allow.length === 0
              ? h('span', { className: 'dsh-lm-warn-text', 'data-role': 'whitelist-empty-warning' }, '至少保留一个工具')
              : null,
            h('span', { className: statusClass, 'data-role': 'whitelist-status' }, statusText),
          )
        : null

      const previewModal = renderPreviewModal({ previewSection, setPreviewSection })

      const downloadModal = renderDownloadModal({
        busy, busyAny, cancelEngineInstall, downloadBackend, downloadOpen, engine, engineJob,
        engineJobActive, jobSpeed, setDownloadBackend, setDownloadOpen, startEngineInstall,
      })

      const importJob = data === null ? null : data.importJob
      const importJobActive = !!(importJob && ACTIVE_IMPORT_JOB_STATES.indexOf(importJob.state) >= 0)

      const importModal = renderImportWizard({
        closeImport, importOpen, wizard, patchWizard, scanOllama, inspectGguf, inspectOllama,
        runImport, toggleAutoMmproj, pickStep2Mmproj, finishImport, setImportOpen, setWizard,
        importJob, importJobActive, cancelImport,
      })

      const deleteModal = renderDeleteModal({
        busy, busyAny, confirmDelete, deleteFiles, deleteTarget, isLibraryModel, setDeleteFiles, setDeleteTarget,
      })

      const unsavedModal = renderUnsavedModal({ busy, busyAny, onUnsavedChoice, unsavedPrompt })

      const libraryCard = renderLibraryCard({
        busy, busyAny, data, openAdopt, openRemoveOrphan,
      })

      const historyCard = renderHistoryCard({ data })

      const adoptModal = renderAdoptModal({
        adoptRemoveSource, adoptTarget, adoptTransfer, busy, busyAny, confirmAdopt,
        libraryDisk: data === null ? null : data.libraryDisk,
        setAdoptRemoveSource, setAdoptTarget, setAdoptTransfer,
      })

      const orphanModal = renderOrphanModal({
        busy, busyAny, confirmRemoveOrphan, orphanTarget, setOrphanTarget,
      })

      const panelNavItems = [
        { id: 'engine', label: '引擎' },
        { id: 'models', label: '模型' },
        { id: 'library', label: '模型库' },
        { id: 'history', label: '历史' },
      ]
      const panelNav = h(
        'div',
        { className: 'dsh-lm-tabbar dsh-lm-panel-nav', role: 'tablist', 'aria-label': '本地面板分页', 'aria-orientation': 'horizontal' },
        panelNavItems.map((item) => h(
          'button',
          {
            key: item.id,
            type: 'button',
            role: 'tab',
            className: 'dsh-lm-tab' + (panelView === item.id ? ' is-on' : ''),
            'aria-selected': panelView === item.id,
            'data-panel-view': item.id,
            onClick: () => setPanelView(item.id),
          },
          item.label,
        )),
      )
      const modelNav = selectedModel === null
        ? null
        : h(
            'div',
            { className: 'dsh-lm-tabbar dsh-lm-model-nav', role: 'tablist', 'aria-label': '当前模型配置分页', 'aria-orientation': 'horizontal' },
            [
              { id: 'run', label: '运行与上下文' },
              { id: 'access', label: '工具权限' },
            ].map((item) => h(
              'button',
              {
                key: item.id,
                type: 'button',
                role: 'tab',
                className: 'dsh-lm-tab' + (modelPane === item.id ? ' is-on' : ''),
                'aria-selected': modelPane === item.id,
                'data-model-tab': item.id,
                onClick: () => setModelPane(item.id),
              },
              item.label,
            )),
          )

      return h(
        'div',
        { className: 'dsh-lm-page' },
        h('style', null, CSS_TEXT),
        header,
        panelNav,
        messageBar,
        h(
          'div',
          { className: 'dsh-lm-view', 'data-panel-pane': 'models', hidden: panelView !== 'models' },
          loadingBlock,
          emptyBlock,
          modelsRow,
          modelNav,
          h(
            'div',
            { className: 'dsh-lm-view', 'data-model-pane': 'run', hidden: modelPane !== 'run' },
            detailBlock,
            presetCard,
          ),
          h(
            'div',
            { className: 'dsh-lm-view', 'data-model-pane': 'access', hidden: modelPane !== 'access' },
            ...whitelistCards,
            actionBar,
          ),
        ),
        h(
          'div',
          { className: 'dsh-lm-view', 'data-panel-pane': 'engine', hidden: panelView !== 'engine' },
          engineCard,
        ),
        h(
          'div',
          { className: 'dsh-lm-view', 'data-panel-pane': 'library', hidden: panelView !== 'library' },
          libraryCard,
        ),
        h(
          'div',
          { className: 'dsh-lm-view', 'data-panel-pane': 'history', hidden: panelView !== 'history' },
          historyCard,
        ),
        previewModal,
        downloadModal,
        importModal,
        deleteModal,
        adoptModal,
        orphanModal,
        unsavedModal,
      )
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
