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
      const running = !!(model.runtime && model.runtime.state === 'running')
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
          field('显示名', prefix + 'name', textInput('name'), '模型显示名称'),
          field('最大输出 tokens', prefix + 'maxTokens', numberInput('maxTokens', 256, 32768, 256, false, '范围 256–32768，步进 256，默认 4096'), '范围 256–32768，步进 256，默认 4096'),
          field(form.fit ? 'GPU 层数 -ngl（已由 --fit 接管）' : 'GPU 层数 -ngl', prefix + 'ngl', numberInput('ngl', 0, 99, 1, form.fit, form.fit ? '已开启自动显存适配 --fit，此项已禁用' : '范围 0–99，99=全部，默认 99'), form.fit ? '已开启自动显存适配 --fit，此项已禁用' : '范围 0–99，99=全部，默认 99'),
          field('并行槽数 -np', prefix + 'parallel', numberInput('parallel', 1, 16, 1, false, '范围 1–16，默认 1'), '范围 1–16，默认 1'),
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
                  field('图片最小 tokens（0–8192，步进 256，默认 0）', prefix + 'imageMinTokens', numberInput('imageMinTokens', 0, 8192, 256, false, '范围 0–8192，步进 256，默认 0（不限制）', '0')),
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
          h(
            'div',
            { key: prefix + 'chatTemplateFile', className: 'dsh-lm-field wide' },
            h('span', { className: 'dsh-lm-muted' }, '聊天模板覆盖（opt-in，默认关闭；留空用 GGUF 内嵌模板）'),
            h('input', {
              id: prefix + 'chatTemplateFile',
              type: 'text',
              placeholder: 'builtin:r1-tool-calls 或 .jinja 模板文件完整路径',
              value: form.chatTemplateFile,
              disabled: busyAny,
              className: 'dsh-lm-input' + (busyAny ? ' is-disabled' : ''),
              onChange: (event) => update('chatTemplateFile', event && event.target ? event.target.value : ''),
            }),
            model.nativeToolTemplate === false
              ? h(
                  'div',
                  { className: 'dsh-lm-row', 'data-role': 'native-tool-template-warning' },
                  h('span', { className: 'dsh-lm-warn-text' }, '内嵌模板未声明 tools：模型可能无法发起真实工具调用（只在正文模拟）。启用内置补丁仅追加启动参数 --chat-template-file，不修改 GGUF。'),
                  form.chatTemplateFile !== 'builtin:r1-tool-calls'
                    ? uiButton('填入 R1 工具模板补丁', () => update('chatTemplateFile', 'builtin:r1-tool-calls'), { small: true, disabled: busyAny })
                    : null,
                )
              : null,
            String(form.chatTemplateFile || '').trim().length > 0 &&
            model.chatTemplateFileExists === false &&
            String(model.chatTemplateFile || '').trim() === String(form.chatTemplateFile || '').trim()
              ? h('div', { className: 'dsh-lm-error-text', 'data-role': 'chat-template-missing' }, '所选聊天模板文件不存在；启动前需修正路径。')
              : null,
          ),
          h(
            'label',
            { key: prefix + 'extraArgs', className: 'dsh-lm-field wide' },
            h('span', { className: 'dsh-lm-muted' }, '额外 llama-server 参数（每行一个，须以 -- 开头）'),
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

