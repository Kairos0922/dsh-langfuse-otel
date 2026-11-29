/**
 * Browser half of dsh-langfuse-otel.
 *
 * Registers the bundle's configuration page on the Plugins screen. The page
 * edits the Host's volatile Config fields through `ctx.configForms`, so a user
 * never edits environment files or profile YAML by hand.
 */
window.__ModuleLoader__.load({
  id: 'dsh-langfuse-otel',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useCallback, useEffect, useState } = React

    const ENTRY_ID = 'langfuse-trace'
    const CLOUD_URL = 'https://cloud.langfuse.com'

    const TEXT = {
      en: {
        title: 'Langfuse connection',
        intro: 'Send one Langfuse trace per agent turn, with model, token usage, latency, and tool calls.',
        baseUrl: 'Base URL',
        baseUrlHint: `Use ${CLOUD_URL} for Langfuse Cloud, or your self-hosted origin such as http://localhost:3000.`,
        publicKey: 'Public key',
        secretKey: 'Secret key',
        secretHint: 'Write-only. Leave blank to keep the saved secret key.',
        environment: 'Environment',
        environmentHint: 'Groups traces in Langfuse; lowercase letters, digits, - and _ (max 40).',
        enabled: 'Export traces',
        save: 'Save changes',
        saving: 'Saving…',
        saved: 'Saved. New turns will appear in Langfuse.',
        noChanges: 'No changes to save.',
        invalidUrl: 'Enter a full http(s) URL, for example https://cloud.langfuse.com.',
        invalidEnvironment: 'Use lowercase letters, digits, - and _ only (max 40, must not start with "langfuse").',
        failed: 'The Host rejected the change. Check the values and try again.',
        loading: 'Loading configuration…',
        unavailable: 'This DSH deployment does not expose plugin settings.',
        keysHint: 'Create API keys in Langfuse under Settings → API Keys.',
        disabledHint: 'Export is off; turn it on to send traces.',
      },
      zh: {
        title: 'Langfuse 连接',
        intro: '每个 Agent 回合向 Langfuse 发送一条 trace，包含模型、token 用量、耗时与工具调用。',
        baseUrl: '服务地址',
        baseUrlHint: `Langfuse Cloud 填 ${CLOUD_URL}；自部署填你的地址，例如 http://localhost:3000。`,
        publicKey: 'Public key',
        secretKey: 'Secret key',
        secretHint: '只写字段；留空表示保留已保存的 secret key。',
        environment: '环境',
        environmentHint: '用于在 Langfuse 中分组；仅小写字母、数字、- 和 _（最多 40 字符）。',
        enabled: '启用轨迹上报',
        save: '保存',
        saving: '保存中…',
        saved: '已保存，新回合会出现在 Langfuse 中。',
        noChanges: '没有需要保存的修改。',
        invalidUrl: '请填写完整的 http(s) 地址，例如 https://cloud.langfuse.com。',
        invalidEnvironment: '只能包含小写字母、数字、- 和 _（最多 40 字符，且不能以 "langfuse" 开头）。',
        failed: 'Host 拒绝了这次修改，请检查后重试。',
        loading: '正在读取配置…',
        unavailable: '当前 DSH 部署未提供插件设置。',
        keysHint: '在 Langfuse 的 Settings → API Keys 中创建密钥。',
        disabledHint: '上报已关闭，开启后才会发送轨迹。',
      },
    }

    const styles = {
      section: {
        display: 'flex',
        flexDirection: 'column',
        gap: 14,
        color: 'var(--dsw-alias-label-primary)',
        fontSize: 13,
        lineHeight: 1.5,
      },
      title: { fontSize: 15, fontWeight: 600, margin: 0 },
      intro: { margin: 0, color: 'var(--dsw-alias-label-secondary)' },
      field: { display: 'flex', flexDirection: 'column', gap: 6, maxWidth: 560 },
      label: { fontWeight: 500 },
      hint: { color: 'var(--dsw-alias-label-secondary)', fontSize: 12 },
      input: {
        width: '100%',
        boxSizing: 'border-box',
        padding: '8px 10px',
        borderRadius: 8,
        border: '1px solid var(--dsw-alias-border-l1)',
        background: 'var(--dsw-alias-bg-layer-1)',
        color: 'var(--dsw-alias-label-primary)',
        font: 'inherit',
        outline: 'none',
      },
      row: { display: 'flex', alignItems: 'center', gap: 8 },
      footer: { display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' },
      button: {
        border: '1px solid transparent',
        borderRadius: 8,
        padding: '8px 14px',
        background: 'var(--dsw-alias-brand-primary)',
        color: '#fff',
        font: 'inherit',
        fontWeight: 500,
        cursor: 'pointer',
      },
      buttonDisabled: { opacity: 0.5, cursor: 'default' },
      error: { color: 'var(--dsw-alias-state-error-primary)', margin: 0 },
      ok: { color: 'var(--dsw-alias-state-success-primary)', margin: 0 },
      muted: { color: 'var(--dsw-alias-label-secondary)', margin: 0 },
      divider: { height: 1, background: 'var(--dsw-alias-border-l1)', border: 0, margin: '2px 0' },
    }

    function Field(props) {
      return h('label', { style: styles.field }, [
        h('span', { key: 'label', style: styles.label }, props.label),
        h('input', {
          key: 'input',
          type: props.type ?? 'text',
          value: props.value,
          placeholder: props.placeholder,
          autoComplete: props.autoComplete ?? 'off',
          spellCheck: false,
          disabled: props.disabled === true,
          onChange: event => props.onChange(event.target.value),
          style: styles.input,
        }),
        props.hint === undefined ? null : h('span', { key: 'hint', style: styles.hint }, props.hint),
      ])
    }

    function SettingsPage(props) {
      const form = props.configForm
      const text = TEXT[props.lang] ?? TEXT.en
      const [snapshot, setSnapshot] = useState(() => form.getSnapshot())
      const [ready, setReady] = useState(false)
      const [baseUrl, setBaseUrl] = useState('')
      const [publicKey, setPublicKey] = useState('')
      const [secretKey, setSecretKey] = useState('')
      const [environment, setEnvironment] = useState('development')
      const [enabled, setEnabled] = useState(true)
      const [busy, setBusy] = useState(false)
      const [notice, setNotice] = useState(undefined)

      useEffect(() => form.subscribe(() => setSnapshot(form.getSnapshot())), [form])

      useEffect(() => {
        if (ready || snapshot.status !== 'ready' || snapshot.value === undefined) return
        const value = snapshot.value
        setBaseUrl(typeof value.baseUrl === 'string' ? value.baseUrl : '')
        setPublicKey(typeof value.publicKey === 'string' ? value.publicKey : '')
        setEnvironment(typeof value.environment === 'string' && value.environment !== '' ? value.environment : 'development')
        setEnabled(value.enabled !== false)
        setReady(true)
      }, [snapshot, ready])

      const save = useCallback(async () => {
        const value = snapshot.value ?? {}
        const ops = []
        const trimmedBase = baseUrl.trim()
        const trimmedPublic = publicKey.trim()
        const trimmedSecret = secretKey.trim()
        const trimmedEnv = environment.trim()

        if (trimmedBase !== '') {
          let parsed
          try {
            parsed = new URL(trimmedBase)
          } catch {
            setNotice({ kind: 'error', text: text.invalidUrl })
            return
          }
          if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
            setNotice({ kind: 'error', text: text.invalidUrl })
            return
          }
        }
        if (trimmedEnv !== '' && !/^(?!langfuse)[a-z0-9-_]{1,40}$/.test(trimmedEnv)) {
          setNotice({ kind: 'error', text: text.invalidEnvironment })
          return
        }

        if (trimmedBase !== (typeof value.baseUrl === 'string' ? value.baseUrl : '')) {
          ops.push(trimmedBase === ''
            ? { op: 'unset', path: ['baseUrl'] }
            : { op: 'set', path: ['baseUrl'], value: trimmedBase })
        }
        if (trimmedPublic !== (typeof value.publicKey === 'string' ? value.publicKey : '')) {
          ops.push(trimmedPublic === ''
            ? { op: 'unset', path: ['publicKey'] }
            : { op: 'set', path: ['publicKey'], value: trimmedPublic })
        }
        if (trimmedSecret !== '') ops.push({ op: 'set', path: ['secretKey'], value: trimmedSecret })
        if (trimmedEnv !== (typeof value.environment === 'string' ? value.environment : 'development')) {
          ops.push(trimmedEnv === ''
            ? { op: 'unset', path: ['environment'] }
            : { op: 'set', path: ['environment'], value: trimmedEnv })
        }
        if (enabled !== (value.enabled !== false)) ops.push({ op: 'set', path: ['enabled'], value: enabled })

        if (ops.length === 0) {
          setNotice({ kind: 'muted', text: text.noChanges })
          return
        }

        setBusy(true)
        setNotice(undefined)
        try {
          const accepted = await form.mutate(ops)
          if (accepted) {
            setSecretKey('')
            setNotice({ kind: 'ok', text: text.saved })
          } else {
            setNotice({ kind: 'error', text: text.failed })
          }
        } catch {
          setNotice({ kind: 'error', text: text.failed })
        } finally {
          setBusy(false)
        }
      }, [form, snapshot.value, baseUrl, publicKey, secretKey, environment, enabled, text])

      if (snapshot.status === 'loading') return h('p', { style: styles.muted }, text.loading)
      if (snapshot.status === 'unavailable') return h('p', { style: styles.muted }, text.unavailable)

      const writable = snapshot.writable !== false
      return h('section', { style: styles.section }, [
        h('h3', { key: 'title', style: styles.title }, text.title),
        h('p', { key: 'intro', style: styles.intro }, text.intro),
        h('p', { key: 'keys', style: styles.hint }, text.keysHint),
        h(Field, {
          key: 'base',
          label: text.baseUrl,
          value: baseUrl,
          placeholder: CLOUD_URL,
          hint: text.baseUrlHint,
          disabled: !writable || busy,
          onChange: setBaseUrl,
        }),
        h(Field, {
          key: 'public',
          label: text.publicKey,
          value: publicKey,
          placeholder: 'pk-lf-...',
          disabled: !writable || busy,
          onChange: setPublicKey,
        }),
        h(Field, {
          key: 'secret',
          label: text.secretKey,
          value: secretKey,
          placeholder: 'sk-lf-...',
          type: 'password',
          hint: text.secretHint,
          disabled: !writable || busy,
          onChange: setSecretKey,
        }),
        h(Field, {
          key: 'env',
          label: text.environment,
          value: environment,
          placeholder: 'development',
          hint: text.environmentHint,
          disabled: !writable || busy,
          onChange: setEnvironment,
        }),
        h('label', { key: 'enabled', style: styles.row }, [
          h('input', {
            key: 'checkbox',
            type: 'checkbox',
            checked: enabled,
            disabled: !writable || busy,
            onChange: event => setEnabled(event.target.checked),
          }),
          h('span', { key: 'label' }, text.enabled),
        ]),
        enabled ? null : h('p', { key: 'disabled', style: styles.muted }, text.disabledHint),
        h('hr', { key: 'divider', style: styles.divider }),
        h('div', { key: 'footer', style: styles.footer }, [
          h('button', {
            key: 'save',
            type: 'button',
            onClick: save,
            disabled: !writable || busy,
            style: { ...styles.button, ...(writable && !busy ? {} : styles.buttonDisabled) },
          }, busy ? text.saving : text.save),
          notice === undefined ? null : h('p', {
            key: 'notice',
            style: notice.kind === 'error' ? styles.error : notice.kind === 'ok' ? styles.ok : styles.muted,
          }, notice.text),
        ]),
      ])
    }

    return {
      inject: ['slots', 'configForms', 'locale'],
      apply(ctx) {
        const active = ctx.locale.getSnapshot().active
        const lang = typeof active === 'string' && active.toLowerCase().startsWith('zh') ? 'zh' : 'en'
        const configForm = ctx.configForms.get(ENTRY_ID)
        ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({
          name: 'plugins.bundle.config',
          key: 'dsh-langfuse-otel',
          inject: () => ({ configForm, lang }),
        }, SettingsPage))
      },
    }
  },
})
