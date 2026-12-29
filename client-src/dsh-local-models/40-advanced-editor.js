    // ── 高级模型设置编辑器（opt-in 聊天模板 / 图片 tokens / extraArgs）
    function ModelAdvancedEditor({ model, form, busyAny, onChange, onSave }) {
      const [openDrop, setOpenDrop] = React.useState(null)
      const [confirmStop, setConfirmStop] = React.useState(false)
      const [fileNote, setFileNote] = React.useState('')
      useDropOutsideClick(openDrop, setOpenDrop)
      const update = (key, value) => {
        setConfirmStop(false)
        setFileNote('')
        onChange({ ...form, [key]: value })
      }
      const prefix = 'local-models-adv-' + model.key + '-'
      // 标签保持单行省略，范围/步进等补充说明放 title 悬浮提示，避免同排输入框因标签换行而下沉。
      const field = (label, id, control, hint) =>
        h('label', { key: id, className: 'dsh-lm-field', title: hint || label }, h('span', { className: 'dsh-lm-muted' }, label), control)
      const fieldSelect = (label, id, control, hint) =>
        h('div', { key: id, className: 'dsh-lm-field', title: hint || label }, h('span', { className: 'dsh-lm-muted' }, label), control)
      const disabled = (extra) => busyAny || extra === true
      const numberInput = (key, min, max, step, extraDisabled, title, placeholder) =>
        h('input', {
          id: prefix + key,
          type: 'number',
          min,
          max,
          step: step === undefined ? 1 : step,
          value: form[key],
          placeholder,
          title,
          disabled: disabled(extraDisabled),
          className: 'dsh-lm-input' + (disabled(extraDisabled) ? ' is-disabled' : ''),
          onChange: (event) => update(key, event && event.target ? event.target.value : ''),
        })
      const textInput = (key, extraDisabled) =>
        h('input', {
          id: prefix + key,
          type: 'text',
          value: form[key],
          disabled: disabled(extraDisabled),
          className: 'dsh-lm-input' + (disabled(extraDisabled) ? ' is-disabled' : ''),
          onChange: (event) => update(key, event && event.target ? event.target.value : ''),
        })
      const selectInput = (key, options, extraDisabled) =>
        dropDown({
          id: prefix + key,
          value: form[key],
          options,
          disabled: disabled(extraDisabled),
          openId: openDrop,
          setOpenId: setOpenDrop,
          onChange: (value) => update(key, value),
        })
      const checkbox = (key, label, extraDisabled) =>
        h(
          'label',
          { className: 'dsh-lm-check' },
          h('input', {
            id: prefix + key,
            type: 'checkbox',
            checked: form[key] === true,
            disabled: disabled(extraDisabled),
            onChange: (event) => update(key, !!(event && event.target && event.target.checked)),
          }),
          h('span', null, label),
        )

      const submit = () => {
        setConfirmStop(false)
        onSave(advancedPatchFromForm(form))
      }
      const running = !!(model.runtime && model.runtime.state === 'running') && model.external !== true && !String(form.baseUrl || '').trim()
      const mmprojPath = String(form.mmproj || '').trim()
      const mmprojInvalid = mmprojPath.length > 0 && model.mmprojExists === false
      const visionActiveInvalid = mmprojInvalid && form.vision === true
      const onUnbindMmproj = () => {
        setConfirmStop(false)
        setFileNote('')
        onChange({ ...form, mmproj: '', vision: false })
      }
      const onPickMmproj = (event) => {
        const file = event && event.target && event.target.files ? event.target.files[0] : null
        const picked = filePathOf(file)
        if (!picked) {
          setFileNote('无法读取所选文件的完整路径；请重新选择，或确认文件选择器可用。')
          return
        }
        update('mmproj', picked)
      }
      const specBaseOptions = [
        ['', '关闭'],
        ['draft-mtp', 'draft-mtp（主模型内置 MTP 头）'],
        ['draft-dflash', 'draft-dflash（DFlash 块扩散草稿）'],
        ['draft-dspark', 'draft-dspark（DFlash + Markov 头）'],
        ['draft-simple', 'draft-simple（普通草稿模型）'],
        ['draft-eagle3', 'draft-eagle3（EAGLE-3 草稿）'],
        ['draft-dflash2', 'draft-dflash2'],
        ['draft-lilicorr', 'draft-lilicorr'],
        ['ngram-mod', 'ngram-mod（无需草稿模型）'],
        ['ngram-simple', 'ngram-simple（无需草稿模型）'],
        ['ngram-map-k', 'ngram-map-k'],
        ['ngram-map-k4v', 'ngram-map-k4v'],
        ['ngram-cache', 'ngram-cache'],
      ]
      const specOptions = form.specType && !specBaseOptions.some((item) => item[0] === form.specType)
        ? [...specBaseOptions, [form.specType, form.specType]]
        : specBaseOptions
      const saveLabel = busyAny
        ? '保存中…'
        : running
          ? (confirmStop ? '确认保存并停止模型' : '保存并停止模型')
          : '保存高级设置'

      return h(
        'details',
        { className: 'dsh-lm-details' },
        h('summary', null, '高级模型设置'),
        h(
          'div',
          { className: 'dsh-lm-adv-grid' },
          field('外部服务地址（baseUrl，留空=由插件托管）', prefix + 'baseUrl', textInput('baseUrl'), '填写已有 OpenAI 兼容服务地址（如 http://127.0.0.1:8080）；填写后本插件不启动/不结束进程，直接把请求路由过去'),
          field('外部模型名（可选，默认用模型 id）', prefix + 'remoteModel', textInput('remoteModel'), '外部 OpenAI 兼容端点请求体里的 model 字段；留空则使用本模型 id'),
          field('显示名', prefix + 'name', textInput('name'), '模型显示名称'),
          field('最大输出 tokens', prefix + 'maxTokens', numberInput('maxTokens', 256, 32768, 256, false, '范围 256–32768，步进 256，默认 4096'), '范围 256–32768，步进 256，默认 4096'),
          field(form.fit ? 'GPU 层数 -ngl（已由 --fit 接管）' : 'GPU 层数 -ngl', prefix + 'ngl', numberInput('ngl', 0, 99, 1, form.fit, form.fit ? '已开启自动显存适配 --fit，此项已禁用' : '范围 0–99，99=全部，默认 99'), form.fit ? '已开启自动显存适配 --fit，此项已禁用' : '范围 0–99，99=全部，默认 99'),
          field('并行槽数 -np', prefix + 'parallel', numberInput('parallel', 1, 8, 1, false, '范围 1–8，默认 1'), '范围 1–8，默认 1'),
          fieldSelect('思考模式', prefix + 'thinking', selectInput('thinking', THINKING_OPTIONS), '可切换 / 始终思考 / 不思考'),
          fieldSelect('Flash Attention', prefix + 'flashAttention', selectInput('flashAttention', [['on', '开启'], ['off', '关闭'], ['auto', '自动']]), '开启 / 关闭 / 自动，默认开启'),
          fieldSelect('KV 类型', prefix + 'kvType', selectInput('kvType', [['q8_0', 'q8_0（省显存）'], ['f16', 'f16（更高质量）']]), 'q8_0 省显存 / f16 更高质量'),
          h('div', { key: prefix + 'fit', className: 'dsh-lm-field' },
            h('span', { className: 'dsh-lm-muted' }, '显存适配'),
            checkbox('fit', '自动显存适配 --fit'),
          ),
          h(
            'div',
            { className: 'dsh-lm-adv-block' },
            h(
              'div',
              { className: 'dsh-lm-adv-block-head' },
              checkbox('vision', '视觉模型（需要 mmproj）', !form.vision && (mmprojPath.length === 0 || mmprojInvalid)),
              h('span', { className: 'dsh-lm-muted dsh-lm-grow dsh-lm-path', title: mmprojPath || '未绑定' }, mmprojPath ? (mmprojInvalid ? '绑定已失效：' + mmprojPath : '已绑定：' + mmprojPath) : '未绑定：先选择 mmproj 才能勾选视觉模型'),
              h(
                'label',
                { className: 'dsh-lm-btn sm dsh-lm-file-btn' + (busyAny ? ' is-disabled' : '') },
                mmprojPath ? '更换…' : '选择…',
                h('input', {
                  type: 'file',
                  accept: '.gguf',
                  className: 'dsh-lm-file-input',
                  disabled: busyAny,
                  onChange: onPickMmproj,
                }),
              ),
              mmprojInvalid
                ? uiButton('解除绑定', onUnbindMmproj, { small: true, disabled: busyAny, title: '解除失效的 mmproj 绑定并关闭视觉模型，按纯文本使用' })
                : null,
            ),
            form.vision
              ? h(
                  'div',
                  { className: 'dsh-lm-adv-tokens' },
                  field('图片最小 tokens（0–4096，步进 256，默认 0）', prefix + 'imageMinTokens', numberInput('imageMinTokens', 0, 4096, 256, false, '范围 0–4096，步进 256，默认 0（不限制）', '0')),
                  field('图片最大 tokens（0–8192，步进 256，默认 0）', prefix + 'imageMaxTokens', numberInput('imageMaxTokens', 0, 8192, 256, false, '范围 0–8192，步进 256，默认 0（不限制）', '0')),
                )
              : null,
            fileNote ? h('div', { className: 'dsh-lm-error-text' }, fileNote) : null,
            visionActiveInvalid
              ? h('div', { className: 'dsh-lm-error-text', 'data-role': 'mmproj-invalid' }, mmprojMissingMessage())
              : null,
            mmprojInvalid && !form.vision
              ? h('div', { className: 'dsh-lm-warn-text', 'data-role': 'mmproj-invalid-legacy' }, '历史绑定的 mmproj 文件已失效；当前未启用视觉，不影响纯文本使用，可点「解除绑定」清理。')
              : null,
            form.vision && !mmprojPath ? h('div', { className: 'dsh-lm-warn-text' }, '视觉模型缺少 mmproj：请先选择文件，或取消勾选视觉模型。') : null,
          ),
          field('MoE 放 CPU 层数 --n-cpu-moe（0=关闭）', prefix + 'nCpuMoe', numberInput('nCpuMoe', 0, 999, 1, form.cpuMoe, '前 N 层 MoE 专家权重放 CPU；与「全部 MoE 放 CPU」互斥', '0'), '前 N 层 MoE 专家权重放 CPU；0=关闭；与全部放 CPU 互斥'),
          field('MoE GPU 专家缓存 --moe-cache-mib（MiB）', prefix + 'moeCacheMiB', numberInput('moeCacheMiB', 0, 1048576, 256, false, '为留在 CPU 的 MoE 专家设 GPU 缓存大小（MiB），0=关闭', '0'), '为留在 CPU 的 MoE 专家设 GPU 缓存大小（MiB），0=关闭'),
          field('MoE 缓存未命中 CPU 计算比例 --moe-cache-cpu-share（0–1）', prefix + 'moeCacheCpuShare', numberInput('moeCacheCpuShare', 0, 1, 0.05, false, 'GPU 缓存满后未命中专家改由 CPU 计算的比例（0–1）；需先设 moeCacheMiB>0', '0'), 'GPU 缓存满后未命中专家改由 CPU 计算的比例（0–1）；需 moeCacheMiB>0'),
          h('div', { key: prefix + 'cpuMoe', className: 'dsh-lm-field', title: '--cpu-moe：全部 MoE 专家权重放 CPU；与 nCpuMoe>0 互斥' },
            h('span', { className: 'dsh-lm-muted' }, 'MoE 专家放置'),
            checkbox('cpuMoe', '全部 MoE 放 CPU --cpu-moe'),
          ),
          fieldSelect('投机解码 --spec-type', prefix + 'specType', selectInput('specType', specOptions), 'MTP / DFlash / DSpark / 普通草稿 / n-gram；需匹配模型或草稿文件'),
          field('草稿模型路径 -md（DFlash/EAGLE3/simple 必填）', prefix + 'specDraftModel', textInput('specDraftModel'), 'draft-simple/eagle3/dflash/dspark/dflash2/lilicorr 必填；draft-mtp 可空（用主模型内置 MTP 头）'),
          field('每轮最多草稿 tokens --spec-draft-n-max', prefix + 'specDraftMax', numberInput('specDraftMax', 1, 64, 1, false, '1–64，常用 2–8；DFlash 可 7–15', '3'), '1–64，常用 2–8；DFlash 可 7–15'),
          field('最少草稿 tokens --spec-draft-n-min', prefix + 'specDraftMin', numberInput('specDraftMin', 0, 64, 1, false, '0–64，默认 0', '0'), '0–64，默认 0'),
          field('草稿模型 GPU 层数 --spec-draft-ngl', prefix + 'specDraftNgl', numberInput('specDraftNgl', 0, 999, 1, false, '0–999；0=草稿模型放 CPU，显存紧时省显存', '0'), '0–999；0=草稿模型放 CPU'),
          field('草稿物理批大小 --spec-draft-n-ubatch', prefix + 'specDraftUbatch', numberInput('specDraftUbatch', 32, 4096, 32, false, '32–4096，调小省显存', '512'), '32–4096，调小省显存'),
          h('div', { key: prefix + 'specDraftCpuMoe', className: 'dsh-lm-field', title: '--spec-draft-cpu-moe：草稿模型是 MoE 时把专家权重放 CPU' },
            h('span', { className: 'dsh-lm-muted' }, '草稿 MoE 放置'),
            checkbox('specDraftCpuMoe', '草稿 MoE 放 CPU --spec-draft-cpu-moe'),
          ),
          field('主机提示缓存 --cache-ram（MiB，-1 不限 / 0 关闭）', prefix + 'cacheRamMiB', numberInput('cacheRamMiB', -1, 1048576, 256, false, '-1=不限 / 0=关闭；默认不传用 llama-server 默认 8192 MiB；主机内存紧张时调小', ''), '-1=不限 / 0=关闭；留空用 llama-server 默认 8192 MiB'),
          field('每路上下文检查点 --ctx-checkpoints（0 关闭）', prefix + 'ctxCheckpoints', numberInput('ctxCheckpoints', 0, 1024, 1, false, '每路保留的上下文检查点数量；越大占更多主机内存、前缀恢复命中更高', ''), '每路保留的上下文检查点数量；0=关闭；留空用默认'),
          h(
            'label',
            { key: prefix + 'extraArgs', className: 'dsh-lm-field wide' },
            h('span', { className: 'dsh-lm-muted' }, '额外 llama-server 参数（每行一组，如 --flag value 或 --flag=value；含空格的值可用引号）'),
            h('textarea', {
              id: prefix + 'extraArgs',
              placeholder: '例如：\n--cache-type-k q8_0\n--no-mmap',
              value: form.extraArgs,
              disabled: busyAny,
              className: 'dsh-lm-input dsh-lm-textarea' + (busyAny ? ' is-disabled' : ''),
              onChange: (event) => update('extraArgs', event && event.target ? event.target.value : ''),
            }),
          ),
        ),
        h(
          'div',
          { className: 'dsh-lm-row' },
          uiButton(saveLabel, () => {
            if (running && !confirmStop) {
              setConfirmStop(true)
              return
            }
            submit()
          }, {
            variant: running && confirmStop ? 'danger' : 'primary',
            disabled: busyAny || visionActiveInvalid,
            title: visionActiveInvalid ? mmprojMissingMessage() : (running ? '保存会先停止正在运行的模型' : undefined),
          }),
          confirmStop
            ? uiButton('取消', () => setConfirmStop(false), { disabled: busyAny })
            : null,
          running
            ? h('span', { className: 'dsh-lm-warn-text' }, confirmStop ? '再点一次确认：保存会先停止运行中的模型。' : '模型正在运行：保存会先停止它，下次启动按新参数生效。')
            : h('span', { className: 'dsh-lm-muted' }, '保存后下次启动按新参数生效。'),
        ),
      )
    }

