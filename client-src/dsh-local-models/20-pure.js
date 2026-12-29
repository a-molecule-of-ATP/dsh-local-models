    // ── 纯函数区：错误文案、上下文档位、state 归一化与数据校验
    function describeError(error) {
      if (error && error.code) {
        const text = serverErrorText(error.code, error.params)
        if (text) return text
      }
      if (error && typeof error.message === 'string' && error.message) return error.message
      if (typeof error === 'string' && error) return error
      return '未知错误'
    }

    function timeoutFor(route) {
      if (route === 'state') return TIMEOUT_STATE_MS
      if (route === 'start') return TIMEOUT_START_MS
      if (route === 'models-import') return TIMEOUT_IMPORT_MS
      return TIMEOUT_DEFAULT_MS
    }

    /** 调一条 bridge 路由；HTTP 非 2xx、ok:false、超时、网络失败都抛中文 Error。 */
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
        const attachErrorInfo = (error) => {
          if (payload && typeof payload.code === 'string' && payload.code.length > 0) {
            error.code = payload.code
            error.params = payload.params && typeof payload.params === 'object' ? payload.params : {}
          }
          return error
        }
        if (!response.ok) {
          const detail =
            payload && typeof payload.error === 'string' && payload.error
              ? payload.error
              : 'HTTP ' + response.status
          throw attachErrorInfo(new Error(detail))
        }
        if (!payload || typeof payload !== 'object') {
          throw new Error('接口返回了无法解析的数据（' + route + '）')
        }
        if (payload.ok === false) {
          throw attachErrorInfo(
            new Error(
              typeof payload.error === 'string' && payload.error ? payload.error : '操作失败（' + route + '）',
            ),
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

    // 后端三态存在性字段：true=存在、false=不存在、null=未设置/未探测；不可把 null 折成 false。
    function nullableBool(value) {
      return value === true ? true : value === false ? false : null
    }

    function sameSet(a, b) {
      const left = Array.isArray(a) ? a : []
      const right = Array.isArray(b) ? b : []
      if (left.length !== right.length) return false
      const set = new Set(left)
      for (const item of right) if (!set.has(item)) return false
      return true
    }

    // 删除某个模型对应的草稿条目；原对象未持有该 key 时保持引用不变，避免无谓重渲染。
    function dropDraftEntry(prev, modelKey) {
      if (!prev || !Object.prototype.hasOwnProperty.call(prev, modelKey)) return prev
      const next = { ...prev }
      delete next[modelKey]
      return next
    }

    function formatContext(value) {
      const num = finiteNumber(value)
      if (num === null) return '未设上下文'
      if (num >= 1048576) return Math.round((num / 1048576) * 10) / 10 + 'M'
      if (num >= 1024) return Math.round(num / 1024) + 'K'
      return String(num)
    }

    function formatTokens(value) {
      return String(value).replace(/\B(?=(\d{3})+(?!\d))/g, ',')
    }

    /** 上下文长度归一到 4K–1M、256 步进；不强制吸附到档位，允许「自定义」值。 */
    function normalizeContextWindow(value) {
      const raw = String(value ?? '').trim()
      if (raw === '') return null
      const num = Number(raw)
      if (!Number.isFinite(num)) return null
      const clamped = Math.min(CONTEXT_MAX, Math.max(CONTEXT_MIN, num))
      return Math.round(clamped / CONTEXT_STEP) * CONTEXT_STEP
    }

    /** 规格步进曲线：≤32K 每 2K；32–64K 每 4K；64–128K 每 8K；128–256K 每 16K；>256K 每 64K/128K。 */
    function contextBaseSteps() {
      const steps = []
      for (let v = 4096; v <= 32768; v += 2048) steps.push(v)
      for (let v = 36864; v <= 65536; v += 4096) steps.push(v)
      for (let v = 73728; v <= 131072; v += 8192) steps.push(v)
      for (let v = 147456; v <= 262144; v += 16384) steps.push(v)
      for (let v = 327680; v <= 524288; v += 65536) steps.push(v)
      for (let v = 655360; v <= 1048576; v += 131072) steps.push(v)
      return steps
    }
    const CONTEXT_BASE_STEPS = contextBaseSteps()

    function nextContextStepAbove(value) {
      for (const step of CONTEXT_BASE_STEPS) if (step > value) return step
      return CONTEXT_MAX
    }

    /**
     * 动态生成档位：
     * - slider_max：fit_max 之上留两档超限展示；fit 充足时取 native_max 后一档展示扩展模式；
     * - 强制并入常用锚点、fit_max、native_max、slider_max 与当前档位，去重排序后限制在 18 档内。
     */
    function buildContextTiers(options) {
      const opts = options && typeof options === 'object' ? options : {}
      const nativeNum = opts.nativeMax === null || opts.nativeMax === undefined ? NaN : Number(opts.nativeMax)
      const nativeMax = Number.isFinite(nativeNum) && nativeNum > 0 ? Math.trunc(nativeNum) : null
      const fitNum = opts.fitMax === null || opts.fitMax === undefined ? NaN : Number(opts.fitMax)
      const fitRaw = Number.isFinite(fitNum) ? fitNum : null
      const fitAligned = fitRaw !== null && fitRaw >= CONTEXT_MIN ? Math.min(CONTEXT_MAX, Math.floor(fitRaw / 1024) * 1024) : null
      const nativeCap = nativeMax !== null ? nextContextStepAbove(nativeMax) : null
      let sliderMax
      if (fitRaw !== null && fitRaw < CONTEXT_MIN) {
        sliderMax = 8192
      } else if (fitAligned !== null) {
        const fitCap = nextContextStepAbove(nextContextStepAbove(fitAligned))
        if (nativeCap !== null && fitAligned >= nativeMax) sliderMax = nativeCap
        else if (nativeCap !== null && fitCap >= nativeCap) sliderMax = nativeCap
        else sliderMax = fitCap
      } else {
        sliderMax = nativeCap !== null ? nativeCap : CONTEXT_MAX
      }
      const currentNum = opts.current === null || opts.current === undefined ? NaN : Number(opts.current)
      // 当前配置值高于（按可用显存收缩后的）滑轨上限时，把滑轨上限扩到当前值并强制并入档位表；
      // 否则当前 24K 会被钉在 8K 末端、标成「自定义」并落到错误的 8K 刻度下，滑块也无法再选回当前值。
      // 只在"当前值超出原上限"时才并入；原本就在滑轨内的自定义值（如 36096）仍保持「自定义」语义。
      let extendedForCurrent = false
      if (Number.isFinite(currentNum) && currentNum >= CONTEXT_MIN && currentNum <= CONTEXT_MAX && currentNum > sliderMax) {
        sliderMax = currentNum
        extendedForCurrent = true
      }
      sliderMax = Math.min(CONTEXT_MAX, Math.max(CONTEXT_MIN, sliderMax))
      const forced = new Set([CONTEXT_MIN, sliderMax])
      for (const anchor of CONTEXT_ANCHORS) if (anchor <= sliderMax) forced.add(anchor)
      if (fitAligned !== null && fitAligned <= sliderMax) forced.add(fitAligned)
      if (nativeMax !== null && nativeMax >= CONTEXT_MIN && nativeMax <= sliderMax) forced.add(nativeMax)
      if (extendedForCurrent) forced.add(currentNum)
      if (Number.isFinite(currentNum)) {
        let nearestBase = CONTEXT_MIN
        let bestDist = Infinity
        for (const step of CONTEXT_BASE_STEPS) {
          if (step > sliderMax) break
          const dist = Math.abs(step - currentNum)
          if (dist < bestDist) {
            nearestBase = step
            bestDist = dist
          }
        }
        if (bestDist <= 2048) forced.add(nearestBase)
      }
      const merged = Array.from(new Set([...CONTEXT_BASE_STEPS.filter((v) => v <= sliderMax), ...forced]))
        .filter((v) => v >= CONTEXT_MIN && v <= sliderMax)
        .sort((a, b) => a - b)
      if (merged.length <= CONTEXT_TIER_LIMIT) return merged
      const mandatory = Array.from(forced).filter((v) => v >= CONTEXT_MIN && v <= sliderMax).sort((a, b) => a - b)
      const out = new Set(mandatory)
      const optional = merged.filter((v) => !out.has(v))
      const slots = Math.max(0, CONTEXT_TIER_LIMIT - out.size)
      if (optional.length <= slots) {
        for (const value of optional) out.add(value)
      } else if (slots > 0) {
        for (let i = 0; i < slots; i++) {
          const idx = Math.round(((i + 0.5) / slots) * (optional.length - 1))
          out.add(optional[Math.min(optional.length - 1, idx)])
        }
      }
      return Array.from(out).sort((a, b) => a - b)
    }

    /** 最近档位索引。 */
    function contextTierIndex(value, tiers) {
      const list = Array.isArray(tiers) && tiers.length > 0 ? tiers : [CONTEXT_DEFAULT]
      const num = Number(String(value ?? '').trim())
      if (!Number.isFinite(num)) return Math.max(0, list.indexOf(CONTEXT_DEFAULT))
      let best = 0
      let bestDist = Infinity
      for (let i = 0; i < list.length; i++) {
        const dist = Math.abs(list[i] - num)
        if (dist < bestDist) {
          best = i
          bestDist = dist
        }
      }
      return best
    }

    function nearestContextTier(value, tiers) {
      const list = Array.isArray(tiers) && tiers.length > 0 ? tiers : [CONTEXT_DEFAULT]
      return list[contextTierIndex(value, list)]
    }

    /** 滑块位置（档位索引）；自定义值按相邻档位在 token 空间线性插值，thumb 落点不跳档。 */
    function contextSliderPos(value, tiers) {
      const list = Array.isArray(tiers) && tiers.length > 0 ? tiers : [CONTEXT_DEFAULT]
      const num = Number(String(value ?? '').trim())
      if (!Number.isFinite(num)) return Math.max(0, list.indexOf(CONTEXT_DEFAULT))
      const exact = list.indexOf(num)
      if (exact >= 0) return exact
      for (let i = 1; i < list.length; i++) {
        if (num <= list[i]) {
          const lo = list[i - 1]
          const hi = list[i]
          const frac = Math.max(0, Math.min(1, (num - lo) / (hi - lo)))
          return Math.round((i - 1 + frac) * 1000) / 1000
        }
      }
      return list.length - 1
    }

    function formatClock(value) {
      const date = new Date(value)
      if (Number.isNaN(date.getTime())) return ''
      const pad = (num) => String(num).padStart(2, '0')
      return pad(date.getHours()) + ':' + pad(date.getMinutes())
    }

    function nowClock() {
      const date = new Date()
      const pad = (num) => String(num).padStart(2, '0')
      return pad(date.getHours()) + ':' + pad(date.getMinutes())
    }

    function formatBytes(value) {
      const n = Number(value)
      if (!Number.isFinite(n) || n <= 0) return '0 B'
      if (n >= 1024 * 1024 * 1024) return (n / 1024 / 1024 / 1024).toFixed(1).replace(/\.0$/, '') + ' GiB'
      if (n >= 1024 * 1024) return Math.round(n / 1024 / 1024) + ' MiB'
      if (n >= 1024) return Math.round(n / 1024) + ' KiB'
      return Math.round(n) + ' B'
    }

    function formatDateTime(iso) {
      if (typeof iso !== 'string' || iso.length === 0) return ''
      const date = new Date(iso)
      if (Number.isNaN(date.getTime())) return ''
      const pad = (num) => String(num).padStart(2, '0')
      return pad(date.getMonth() + 1) + '-' + pad(date.getDate()) + ' ' + pad(date.getHours()) + ':' + pad(date.getMinutes())
    }

    function normalizeJob(raw) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
      const state = asString(raw.state)
      if (!state) return null
      const error = raw.error && typeof raw.error === 'object'
        ? { code: asString(raw.error.code) || null, message: asString(raw.error.message) }
        : null
      return {
        id: finiteNumber(raw.id),
        state,
        version: asString(raw.version),
        backend: asString(raw.backend),
        label: asString(raw.label),
        asset: raw.asset === null || raw.asset === undefined ? '' : asString(raw.asset),
        received: finiteNumber(raw.received),
        total: finiteNumber(raw.total),
        completedBytes: finiteNumber(raw.completedBytes),
        totalBytes: finiteNumber(raw.totalBytes),
        percent: finiteNumber(raw.percent) === null ? 0 : Math.max(0, Math.min(100, finiteNumber(raw.percent))),
        resumed: raw.resumed === true,
        direct: raw.direct === true,
        via: asString(raw.via),
        dir: asString(raw.dir),
        exePath: asString(raw.exePath),
        enginePath: asString(raw.enginePath),
        alreadyValid: raw.alreadyValid === true,
        error,
        startedAt: asString(raw.startedAt),
        finishedAt: asString(raw.finishedAt),
      }
    }

    function normalizeImportJob(raw) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
      const state = asString(raw.state)
      if (!state) return null
      const error = raw.error && typeof raw.error === 'object'
        ? { code: asString(raw.error.code) || null, message: asString(raw.error.message) }
        : null
      return {
        id: finiteNumber(raw.id),
        seq: finiteNumber(raw.seq),
        state,
        kind: asString(raw.kind),
        modelId: asString(raw.modelId),
        name: asString(raw.name),
        asset: raw.asset === null || raw.asset === undefined ? '' : asString(raw.asset),
        received: finiteNumber(raw.received),
        total: finiteNumber(raw.total),
        completedBytes: finiteNumber(raw.completedBytes),
        totalBytes: finiteNumber(raw.totalBytes),
        percent: finiteNumber(raw.percent) === null ? 0 : Math.max(0, Math.min(100, finiteNumber(raw.percent))),
        copied: raw.copied === true,
        dir: asString(raw.dir),
        result: raw.result && typeof raw.result === 'object' && !Array.isArray(raw.result) ? raw.result : null,
        error,
        startedAt: asString(raw.startedAt),
        finishedAt: asString(raw.finishedAt),
      }
    }

    function normalizeProbeJob(raw) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
      const state = asString(raw.state)
      if (!state) return null
      const error = raw.error && typeof raw.error === 'object'
        ? { code: asString(raw.error.code) || null, message: asString(raw.error.message) }
        : null
      const tiers = Array.isArray(raw.tiers)
        ? raw.tiers.map((t) => finiteNumber(t)).filter((t) => t !== null)
        : []
      return {
        id: finiteNumber(raw.id),
        seq: finiteNumber(raw.seq),
        state,
        modelId: asString(raw.modelId),
        tiers,
        currentContext: finiteNumber(raw.currentContext),
        bestContext: finiteNumber(raw.bestContext),
        tested: finiteNumber(raw.tested) ?? 0,
        total: finiteNumber(raw.total) ?? tiers.length,
        steps: finiteNumber(raw.steps) ?? 0,
        error,
        startedAt: asString(raw.startedAt),
        finishedAt: asString(raw.finishedAt),
      }
    }

    function makePresetId(prefix) {
      return prefix + '-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6)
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
        profileId: asString(source.profileId),
        gguf: asString(source.gguf),
        baseUrl: asString(source.baseUrl),
        remoteModel: asString(source.remoteModel),
        external: source.external === true || asString(source.baseUrl).length > 0,
        vision: source.vision === true,
        thinking: asString(source.thinking),
        contextWindow: finiteNumber(source.contextWindow),
        nativeContextLength: finiteNumber(source.nativeContextLength),
        maxTokens: finiteNumber(source.maxTokens),
        ngl: finiteNumber(source.ngl),
        fit: source.fit === true,
        flashAttention: asString(source.flashAttention),
        kvType: asString(source.kvType),
        parallel: finiteNumber(source.parallel),
        imageMinTokens: finiteNumber(source.imageMinTokens),
        imageMaxTokens: finiteNumber(source.imageMaxTokens),
        inLibrary: source.inLibrary === true,
        mmprojExists: nullableBool(source.mmprojExists),
        budget: source.budget && typeof source.budget === 'object' ? source.budget : null,
        runtime: {
          state: typeof runtimeRaw.state === 'string' && runtimeRaw.state ? runtimeRaw.state : 'stopped',
          external: runtimeRaw.external === true,
          baseUrl: asString(runtimeRaw.baseUrl),
          pid: finiteNumber(runtimeRaw.pid),
          port: finiteNumber(runtimeRaw.port),
          contextWindow: finiteNumber(runtimeRaw.contextWindow),
          startedAt: runtimeRaw.startedAt === undefined || runtimeRaw.startedAt === null ? null : runtimeRaw.startedAt,
          lastError: typeof runtimeRaw.lastError === 'string' && runtimeRaw.lastError ? runtimeRaw.lastError : null,
        },
      }
    }

    function normalizeWhitelist(raw) {
      const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
      const models = Array.isArray(source.models)
        ? source.models.map((item) => {
            if (!item || typeof item !== 'object') return null
            const id = asString(item.id)
            if (!id) return null
            return {
              id,
              label: asString(item.label) || id,
              profileId: asString(item.profileId),
              defaultAllow: Array.isArray(item.defaultAllow) ? item.defaultAllow.map(String).filter(Boolean) : [],
              defaultKeepMeta: Array.isArray(item.defaultKeepMeta) ? item.defaultKeepMeta.map(String).filter(Boolean) : [],
            }
          }).filter(Boolean)
        : []
      const catRaw = source.catalog && typeof source.catalog === 'object' && !Array.isArray(source.catalog) ? source.catalog : {}
      const normalizeItems = (list, isTool) => {
        if (!Array.isArray(list)) return []
        return list.map((item) => {
          if (!item || typeof item !== 'object') return null
          const name = asString(item.name)
          if (!name) return null
          const base = {
            name,
            zh: asString(item.zh),
            sourceId: asString(item.sourceId) || '其他',
            sourceLabel: asString(item.sourceLabel) || '未归类',
            kind: asString(item.kind) === 'native' ? 'native' : 'plugin',
          }
          if (isTool) {
            return {
              ...base,
              installed: item.installed === true,
              visible: item.visible === true,
              locked: item.locked === true,
            }
          }
          return { ...base, chars: finiteNumber(item.chars) || 0, text: asString(item.text) }
        }).filter(Boolean)
      }
      const normalizePresets = (list, field) => {
        if (!Array.isArray(list)) return []
        return list.map((item) => {
          if (!item || typeof item !== 'object') return null
          const name = asString(item.name)
          if (!name || !Array.isArray(item[field])) return null
          return {
            id: asString(item.id),
            name,
            [field]: item[field].map(String).filter(Boolean),
          }
        }).filter(Boolean)
      }
      return {
        models,
        catalog: {
          updatedAt: asString(catRaw.updatedAt) || null,
          tools: normalizeItems(catRaw.tools, true),
          sections: normalizeItems(catRaw.sections, false),
        },
        toolPresets: normalizePresets(source.toolPresets, 'tools'),
        sectionPresets: normalizePresets(source.sectionPresets, 'sections'),
      }
    }

    const EMPTY_WHITELIST = {
      models: [],
      catalog: { updatedAt: null, tools: [], sections: [] },
      toolPresets: [],
      sectionPresets: [],
    }

    function normalizeRunParams(raw) {
      const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
      return {
        contextWindow: finiteNumber(source.contextWindow),
        maxTokens: finiteNumber(source.maxTokens),
        kvType: asString(source.kvType),
        parallel: finiteNumber(source.parallel),
        flashAttention: asString(source.flashAttention),
        fit: source.fit === true,
        ngl: finiteNumber(source.ngl),
        vision: source.vision === true,
        extraArgs: Array.isArray(source.extraArgs) ? source.extraArgs.map(String).filter(Boolean) : [],
        cpuMoe: source.cpuMoe === true,
        nCpuMoe: finiteNumber(source.nCpuMoe),
        moeCacheMiB: finiteNumber(source.moeCacheMiB),
        moeCacheCpuShare: finiteNumber(source.moeCacheCpuShare),
        specType: asString(source.specType),
        specDraftModel: asString(source.specDraftModel),
        specDraftMax: finiteNumber(source.specDraftMax),
        specDraftMin: finiteNumber(source.specDraftMin),
        specDraftNgl: finiteNumber(source.specDraftNgl),
        specDraftUbatch: finiteNumber(source.specDraftUbatch),
        specDraftCpuMoe: source.specDraftCpuMoe === true,
        cacheRamMiB: finiteNumber(source.cacheRamMiB),
        ctxCheckpoints: finiteNumber(source.ctxCheckpoints),
      }
    }

    function normalizeRunHistory(raw) {
      if (!Array.isArray(raw)) return []
      const statuses = ['running', 'stopped', 'crashed', 'failed']
      return raw.map((item) => {
        if (!item || typeof item !== 'object' || Array.isArray(item)) return null
        const modelId = asString(item.modelId)
        if (!modelId) return null
        return {
          id: asString(item.id),
          modelId,
          modelName: asString(item.modelName) || modelId,
          origin: asString(item.origin) || 'manual',
          status: statuses.indexOf(asString(item.status)) >= 0 ? asString(item.status) : 'stopped',
          stopReason: asString(item.stopReason) || null,
          error: asString(item.error) || null,
          startedAt: asString(item.startedAt) || null,
          endedAt: asString(item.endedAt) || null,
          durationMs: finiteNumber(item.durationMs),
          params: normalizeRunParams(item.params),
          peakVramMiB: finiteNumber(item.peakVramMiB),
          requestCount: finiteNumber(item.requestCount) || 0,
          ttftMs: finiteNumber(item.ttftMs),
          avgTtftMs: finiteNumber(item.avgTtftMs),
          tokensPerSec: finiteNumber(item.tokensPerSec),
          avgTokensPerSec: finiteNumber(item.avgTokensPerSec),
          inputTokens: finiteNumber(item.inputTokens) || 0,
          outputTokens: finiteNumber(item.outputTokens) || 0,
          totalTokens: finiteNumber(item.totalTokens) || 0,
          lastRequestAt: asString(item.lastRequestAt) || null,
        }
      }).filter(Boolean)
    }

    function normalizeLibraryDisk(raw) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
      const filesOf = (entry) => (Array.isArray(entry && entry.files) ? entry.files : [])
        .filter((file) => file && typeof file === 'object' && !Array.isArray(file) && asString(file.name))
        .map((file) => ({
          name: asString(file.name),
          role: asString(file.role) || 'other',
          sizeBytes: finiteNumber(file.sizeBytes) || 0,
          symlink: file.symlink === true,
        }))
      const entries = Array.isArray(raw.entries)
        ? raw.entries.filter((entry) => entry && typeof entry === 'object' && !Array.isArray(entry) && asString(entry.id)).map((entry) => ({
            id: asString(entry.id),
            dir: asString(entry.dir),
            totalBytes: finiteNumber(entry.totalBytes) || 0,
            fileCount: finiteNumber(entry.fileCount) || 0,
            files: filesOf(entry),
            configured: entry.configured === true,
            orphan: entry.orphan === true,
            modelIds: Array.isArray(entry.modelIds) ? entry.modelIds.map(String).filter(Boolean) : [],
            modelNames: Array.isArray(entry.modelNames) ? entry.modelNames.map(String).filter(Boolean) : [],
            metaId: asString(entry.metaId) || null,
            metaName: asString(entry.metaName) || null,
            brokenMeta: entry.brokenMeta === true,
            hasGguf: entry.hasGguf === true,
            hasMmproj: entry.hasMmproj === true,
            shardCount: finiteNumber(entry.shardCount) || 0,
            modelFileCount: finiteNumber(entry.modelFileCount) || 0,
            symlinkCount: finiteNumber(entry.symlinkCount) || 0,
          }))
        : []
      const externalModels = Array.isArray(raw.externalModels)
        ? raw.externalModels.filter((model) => model && typeof model === 'object' && !Array.isArray(model) && asString(model.id)).map((model) => ({
            id: asString(model.id),
            name: asString(model.name) || asString(model.id),
            gguf: asString(model.gguf),
            mmproj: asString(model.mmproj) || null,
            contextWindow: finiteNumber(model.contextWindow),
          }))
        : []
      return {
        root: asString(raw.root),
        exists: raw.exists === true,
        totalBytes: finiteNumber(raw.totalBytes) || 0,
        configuredCount: finiteNumber(raw.configuredCount) || 0,
        orphanCount: finiteNumber(raw.orphanCount) || 0,
        orphanBytes: finiteNumber(raw.orphanBytes) || 0,
        entries,
        externalModels,
      }
    }

    function formatDurationMs(ms) {
      const num = finiteNumber(ms)
      if (num === null || num < 0) return '—'
      if (num < 1000) return Math.round(num) + ' ms'
      if (num < 60000) return (Math.round(num / 100) / 10) + ' s'
      const totalSec = Math.round(num / 1000)
      const minutes = Math.floor(totalSec / 60)
      const seconds = totalSec % 60
      if (minutes >= 60) return Math.floor(minutes / 60) + ' 小时 ' + (minutes % 60) + ' 分'
      return minutes + ' 分 ' + String(seconds).padStart(2, '0') + ' 秒'
    }

    function formatRate(value) {
      const num = finiteNumber(value)
      if (num === null || num <= 0) return '—'
      return (num >= 100 ? String(Math.round(num)) : String(Math.round(num * 10) / 10)) + ' tok/s'
    }

    function formatMiBText(value) {
      const num = finiteNumber(value)
      if (num === null) return '—'
      return (Math.round(num * 10) / 10) + ' MiB'
    }

    function runParamsSummary(params) {
      const p = params && typeof params === 'object' ? params : {}
      const parts = []
      if (p.contextWindow !== null && p.contextWindow !== undefined) parts.push('ctx ' + formatContext(p.contextWindow))
      if (p.maxTokens !== null && p.maxTokens !== undefined) parts.push('max ' + p.maxTokens)
      if (p.kvType) parts.push('kv ' + p.kvType)
      if (p.parallel !== null && p.parallel !== undefined) parts.push('np ' + p.parallel)
      if (p.flashAttention) parts.push('fa ' + p.flashAttention)
      if (p.fit === true) parts.push('fit 开')
      if (p.ngl !== null && p.ngl !== undefined) parts.push('ngl ' + p.ngl)
      if (p.vision === true) parts.push('vision')
      if (Array.isArray(p.extraArgs) && p.extraArgs.length > 0) parts.push('extra ' + p.extraArgs.length + ' 项')
      if (p.cpuMoe === true) parts.push('cpuMoe')
      if (finiteNumber(p.nCpuMoe) !== null && finiteNumber(p.nCpuMoe) > 0) parts.push('nCpuMoe ' + finiteNumber(p.nCpuMoe))
      if (finiteNumber(p.moeCacheMiB) !== null && finiteNumber(p.moeCacheMiB) > 0) parts.push('moeCache ' + finiteNumber(p.moeCacheMiB) + ' MiB')
      if (finiteNumber(p.moeCacheCpuShare) !== null && finiteNumber(p.moeCacheCpuShare) > 0) parts.push('moeShare ' + finiteNumber(p.moeCacheCpuShare))
      if (p.specType) parts.push('spec ' + p.specType)
      if (p.specDraftModel) parts.push('draft ' + String(p.specDraftModel).split(/[\\/]/).pop())
      if (finiteNumber(p.specDraftMax) !== null) parts.push('draftMax ' + finiteNumber(p.specDraftMax))
      if (finiteNumber(p.specDraftMin) !== null && finiteNumber(p.specDraftMin) > 0) parts.push('draftMin ' + finiteNumber(p.specDraftMin))
      if (finiteNumber(p.specDraftNgl) !== null) parts.push('draftNgl ' + finiteNumber(p.specDraftNgl))
      if (finiteNumber(p.specDraftUbatch) !== null) parts.push('draftUbatch ' + finiteNumber(p.specDraftUbatch))
      if (p.specDraftCpuMoe === true) parts.push('draftCpuMoe')
      if (finiteNumber(p.cacheRamMiB) !== null) parts.push('cacheRam ' + finiteNumber(p.cacheRamMiB) + ' MiB')
      if (finiteNumber(p.ctxCheckpoints) !== null) parts.push('checkpoints ' + finiteNumber(p.ctxCheckpoints))
      return parts.length > 0 ? parts.join(' · ') : '默认参数'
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
      const managed = Array.isArray(engineRaw.managed)
        ? engineRaw.managed.filter((item) => item && typeof item === 'object' && !Array.isArray(item)).map((item) => ({
            version: asString(item.version),
            backend: asString(item.backend),
            label: asString(item.label),
            dirName: asString(item.dirName),
            dir: asString(item.dir),
            exePath: asString(item.exePath),
            valid: item.valid === true,
            installedAt: asString(item.installedAt),
          }))
        : []
      const backends = Array.isArray(engineRaw.backends)
        ? engineRaw.backends.filter((item) => item && typeof item === 'object' && !Array.isArray(item) && asString(item.id)).map((item) => ({
            id: asString(item.id),
            label: asString(item.label) || asString(item.id),
            dirName: asString(item.dirName),
            recommended: item.recommended === true,
            note: asString(item.note),
            downloadBytes: finiteNumber(item.downloadBytes),
            requiredFreeBytes: finiteNumber(item.requiredFreeBytes),
          }))
        : []
      return {
        engine: {
          path: asString(engineRaw.path),
          exists: engineRaw.exists === true,
          runningModelId: typeof engineRaw.runningModelId === 'string' && engineRaw.runningModelId ? engineRaw.runningModelId : null,
          runningModelIds: Array.isArray(engineRaw.runningModelIds)
            ? engineRaw.runningModelIds.map((item) => asString(item)).filter(Boolean)
            : (typeof engineRaw.runningModelId === 'string' && engineRaw.runningModelId ? [engineRaw.runningModelId] : []),
          runtimeRoot: asString(engineRaw.runtimeRoot),
          managed,
          job: normalizeJob(engineRaw.job),
          backends,
        },
        idleMinutes: finiteNumber(source.idleMinutes),
        autoStartOnRequest:
          typeof source.autoStartOnRequest === 'boolean' ? source.autoStartOnRequest : null,
        prewarmLastModel: source.prewarmLastModel === true,
        toolProfiles: source.toolProfiles && typeof source.toolProfiles === 'object' && !Array.isArray(source.toolProfiles)
          ? source.toolProfiles
          : {},
        whitelist: source.whitelist === undefined ? EMPTY_WHITELIST : normalizeWhitelist(source.whitelist),
        importJob: normalizeImportJob(source.importJob),
        probeJob: normalizeProbeJob(source.probeJob),
        gpu: source.gpu && typeof source.gpu === 'object'
          ? {
              name: asString(source.gpu.name),
              totalMiB: finiteNumber(source.gpu.totalMiB),
              freeMiB: finiteNumber(source.gpu.freeMiB),
              ...(typeof source.gpu.backend === 'string' ? { backend: source.gpu.backend } : {}),
              ...(typeof source.gpu.vendor === 'string' ? { vendor: source.gpu.vendor } : {}),
              ...(source.gpu.unifiedMemory === true ? { unifiedMemory: true } : {}),
            }
          : null,
        preset: source.preset && typeof source.preset === 'object' && !Array.isArray(source.preset)
          ? {
              id: asString(source.preset.id) || 'local-models',
              name: asString(source.preset.name) || '本地模型',
              registered: source.preset.registered === true,
              error: asString(source.preset.error) || null,
            }
          : { id: 'local-models', name: '本地模型', registered: false, error: null },
        runHistory: normalizeRunHistory(source.runHistory),
        libraryDisk: normalizeLibraryDisk(source.libraryDisk),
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

    /** 高级模型设置草稿的初始值（与保存 patch 字段一一对应）。 */
    function advancedFormFor(model) {
      const raw = model && model.raw ? model.raw : {}
      return {
        name: raw.name === undefined ? (model && model.name) || '' : String(raw.name),
        baseUrl: raw.baseUrl === undefined || raw.baseUrl === null ? '' : String(raw.baseUrl),
        remoteModel: raw.remoteModel === undefined || raw.remoteModel === null ? '' : String(raw.remoteModel),
        mmproj: raw.mmproj === undefined || raw.mmproj === null ? '' : String(raw.mmproj),
        maxTokens: raw.maxTokens === undefined || raw.maxTokens === null ? '' : String(raw.maxTokens),
        vision: raw.vision === true,
        thinking: raw.thinking || 'toggle',
        profileId: asString(raw.profileId) || (raw.vision === true ? 'vision-ocr' : 'text-code'),
        ngl: raw.ngl === undefined || raw.ngl === null ? '99' : String(raw.ngl),
        fit: raw.fit === true,
        flashAttention: raw.flashAttention || 'on',
        kvType: raw.kvType || 'q8_0',
        parallel: raw.parallel === undefined || raw.parallel === null ? '1' : String(raw.parallel),
        imageMinTokens: raw.imageMinTokens === undefined || raw.imageMinTokens === null ? '' : String(raw.imageMinTokens),
        imageMaxTokens: raw.imageMaxTokens === undefined || raw.imageMaxTokens === null ? '' : String(raw.imageMaxTokens),
        extraArgs: Array.isArray(raw.extraArgs) ? raw.extraArgs.join('\n') : '',
        cpuMoe: raw.cpuMoe === true,
        nCpuMoe: raw.nCpuMoe === undefined || raw.nCpuMoe === null ? '' : String(raw.nCpuMoe),
        moeCacheMiB: raw.moeCacheMiB === undefined || raw.moeCacheMiB === null ? '' : String(raw.moeCacheMiB),
        moeCacheCpuShare: raw.moeCacheCpuShare === undefined || raw.moeCacheCpuShare === null ? '' : String(raw.moeCacheCpuShare),
        specType: asString(raw.specType),
        specDraftModel: raw.specDraftModel === undefined || raw.specDraftModel === null ? '' : String(raw.specDraftModel),
        specDraftMax: raw.specDraftMax === undefined || raw.specDraftMax === null ? '' : String(raw.specDraftMax),
        specDraftMin: raw.specDraftMin === undefined || raw.specDraftMin === null ? '' : String(raw.specDraftMin),
        specDraftNgl: raw.specDraftNgl === undefined || raw.specDraftNgl === null ? '' : String(raw.specDraftNgl),
        specDraftUbatch: raw.specDraftUbatch === undefined || raw.specDraftUbatch === null ? '' : String(raw.specDraftUbatch),
        specDraftCpuMoe: raw.specDraftCpuMoe === true,
        cacheRamMiB: raw.cacheRamMiB === undefined || raw.cacheRamMiB === null ? '' : String(raw.cacheRamMiB),
        ctxCheckpoints: raw.ctxCheckpoints === undefined || raw.ctxCheckpoints === null ? '' : String(raw.ctxCheckpoints),
      }
    }

    /** 把额外参数文本切成 argv：每行可写 `--flag value` 或 `--flag=value`，支持引号包裹含空格的值。 */
    function splitExtraArgsText(text) {
      const out = []
      for (const line of String(text || '').split(/\r?\n/)) {
        let cur = ''
        let quote = null
        let has = false
        for (let i = 0; i < line.length; i += 1) {
          const ch = line[i]
          if (quote !== null) {
            if (ch === quote) quote = null
            else if (ch === '\\' && quote === '"' && i + 1 < line.length) { cur += line[i + 1]; i += 1 }
            else cur += ch
            has = true
          } else if (ch === '"' || ch === "'") {
            quote = ch
            has = true
          } else if (/\s/.test(ch)) {
            if (has) { out.push(cur); cur = ''; has = false }
          } else if (ch === '\\' && i + 1 < line.length) {
            cur += line[i + 1]; i += 1; has = true
          } else {
            cur += ch; has = true
          }
        }
        if (has) out.push(cur)
      }
      return out.filter((item) => item.length > 0)
    }

    /** 把高级设置草稿转成 save-model 需要的补丁（路径与未改字段由外层模型对象保留）。 */
    function advancedPatchFromForm(form) {
      return {
        name: form.name,
        baseUrl: String(form.baseUrl || '').trim() === '' ? null : String(form.baseUrl).trim(),
        remoteModel: String(form.remoteModel || '').trim() === '' ? null : String(form.remoteModel).trim(),
        mmproj: String(form.mmproj || '').trim().length > 0 ? form.mmproj.trim() : null,
        maxTokens: Number(form.maxTokens),
        vision: form.vision,
        thinking: form.thinking,
        profileId: form.profileId,
        ngl: Number(form.ngl),
        fit: form.fit,
        flashAttention: form.flashAttention,
        kvType: form.kvType,
        parallel: Number(form.parallel),
        imageMinTokens: form.imageMinTokens === '' ? null : Number(form.imageMinTokens),
        imageMaxTokens: form.imageMaxTokens === '' ? null : Number(form.imageMaxTokens),
        extraArgs: splitExtraArgsText(form.extraArgs),
        cpuMoe: form.cpuMoe === true,
        nCpuMoe: String(form.nCpuMoe ?? '').trim() === '' ? null : Number(form.nCpuMoe),
        moeCacheMiB: String(form.moeCacheMiB ?? '').trim() === '' ? null : Number(form.moeCacheMiB),
        moeCacheCpuShare: String(form.moeCacheCpuShare ?? '').trim() === '' ? null : Number(form.moeCacheCpuShare),
        specType: String(form.specType || '').trim() === '' ? null : String(form.specType).trim(),
        specDraftModel: String(form.specDraftModel || '').trim() === '' ? null : String(form.specDraftModel).trim(),
        specDraftMax: String(form.specDraftMax ?? '').trim() === '' ? null : Number(form.specDraftMax),
        specDraftMin: String(form.specDraftMin ?? '').trim() === '' ? null : Number(form.specDraftMin),
        specDraftNgl: String(form.specDraftNgl ?? '').trim() === '' ? null : Number(form.specDraftNgl),
        specDraftUbatch: String(form.specDraftUbatch ?? '').trim() === '' ? null : Number(form.specDraftUbatch),
        specDraftCpuMoe: form.specDraftCpuMoe === true,
        cacheRamMiB: String(form.cacheRamMiB ?? '').trim() === '' ? null : Number(form.cacheRamMiB),
        ctxCheckpoints: String(form.ctxCheckpoints ?? '').trim() === '' ? null : Number(form.ctxCheckpoints),
      }
    }

    function advancedFormDirty(model, form) {
      return JSON.stringify(form) !== JSON.stringify(advancedFormFor(model))
    }

    /** 仅当模型启用视觉时，已绑定但文件丢失的 mmproj 才强拦截；纯文本模型允许忽略旧绑定。 */
    function assertMmprojValid(model, patch) {
      const current = String((model.raw && model.raw.mmproj) || '')
      const next = patch && patch.mmproj !== undefined ? String(patch.mmproj || '') : current
      const vision = patch && patch.vision !== undefined ? patch.vision === true : model.vision === true
      if (vision && model.mmprojExists === false && next === current && next.length > 0) {
        throw new Error(mmprojMissingMessage())
      }
    }

    /** Electron 文件对象的本地路径（兼容旧 File.path 与 webUtils.getPathForFile）。 */
    function filePathOf(file) {
      if (!file) return ''
      if (typeof file.path === 'string' && file.path.length > 0) return file.path
      try {
        const w = typeof window !== 'undefined' ? window : null
        const utils = w && (w.webUtils || w.__webUtils || (w.electron && w.electron.webUtils))
        if (utils && typeof utils.getPathForFile === 'function') {
          const value = utils.getPathForFile(file)
          if (typeof value === 'string' && value.length > 0) return value
        }
      } catch { /* ignore */ }
      return ''
    }

    /** 与后端 start() 共用 lib/error-codes.js 的错误码与文案模板（由 /state 下发）。 */
    function overBudgetMessage(estimatedMiB, freeMiB) {
      return serverErrorText(ERROR_CODES.VRAM_INSUFFICIENT, { estimatedMiB, freeMiB }) ||
        '显存不足，无法启动（预计 ' + estimatedMiB + ' MiB，当前空闲 ' + freeMiB + ' MiB）'
    }
    function mmprojMissingMessage() {
      return serverErrorText(ERROR_CODES.MMPROJ_MISSING) || '已绑定的 mmproj 文件不存在，请更换或解除绑定'
    }

    /** 拖拽文件分流：非 .gguf 忽略，mmproj 单独取，分片只取第一片。 */
    function parseDroppedModelPaths(paths, current = {}) {
      const accepted = []
      const ignored = []
      for (const raw of Array.from(paths || [])) {
        const p = filePathOf(raw)
        if (!p) {
          ignored.push('(无本地路径)')
          continue
        }
        const base = String(p).split(/[\\/]/).pop() || ''
        if (!/\.gguf$/i.test(base)) {
          ignored.push(base)
          continue
        }
        accepted.push({ path: p, base })
      }
      if (accepted.length === 0) {
        return { error: '仅支持 .gguf 文件（mmproj 也需为 .gguf）' + (ignored.length > 0 ? '；已忽略：' + ignored.join('、') : '') }
      }
      const mmproj = accepted.find((item) => /mmproj/i.test(item.base))
      const mains = accepted.filter((item) => item !== mmproj)
      const shardRe = /-(\d+)-of-(\d+)\.gguf$/i
      const shards = mains.filter((item) => shardRe.test(item.base))
      let chosen = null
      let shardNote = ''
      if (shards.length > 0) {
        shards.sort((a, b) => Number(a.base.match(shardRe)[1]) - Number(b.base.match(shardRe)[1]))
        const first = shards[0]
        const firstIndex = Number(first.base.match(shardRe)[1])
        const total = Number(first.base.match(shardRe)[2])
        const firstBase = first.base.replace(shardRe, (_, __, t) => '-00001-of-' + t + '.gguf')
        const dirPart = first.path.slice(0, first.path.length - first.base.length)
        chosen = { path: dirPart + firstBase, base: firstBase }
        shardNote = firstIndex > 1
          ? '拖入的是第 ' + firstIndex + ' 片，已定位同组第一片 ' + firstBase + '（共 ' + total + ' 片；检查时会核对全部分片是否完整）'
          : '分片模型已选第一片 ' + firstBase + '（共 ' + total + ' 片，检查时会核对全部分片是否完整）'
      } else if (mains.length > 0) {
        chosen = mains[0]
        if (mains.length > 1) shardNote = '已选 ' + chosen.base + '，忽略其余 ' + (mains.length - 1) + ' 个 GGUF 文件'
      }
      const ggufPath = chosen ? chosen.path : (current.ggufPath || '')
      const mmprojPath = mmproj ? mmproj.path : (current.mmprojPath || '')
      if (!ggufPath) return { error: '拖入的文件只有 mmproj，缺少主 GGUF 模型文件' }
      const notes = []
      if (ignored.length > 0) notes.push('已忽略非 .gguf 文件：' + ignored.join('、'))
      if (shardNote) notes.push(shardNote)
      return { ggufPath, mmprojPath, note: notes.join('；') }
    }

