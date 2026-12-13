import {useCallback, useEffect, useRef, useState, type FormEvent} from 'react'
import * as api from './api.ts'
import {Brand, Glyph, Problem, reason, Status} from './ui.tsx'
import {Workspace} from './workspace.tsx'

function Login({sso, notice, success}: {sso: boolean; notice?: string; success: () => void}) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const identity = {required: true, maxLength: 48, pattern: '[a-z0-9_\\-]{1,48}', autoCapitalize: 'none',
    title: '请输入 1 至 48 位小写英文字母、数字、短横线或下划线'}
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy) return
    const fields = event.currentTarget.elements
    const value = (key: string) => (fields.namedItem(key) as HTMLInputElement).value
    const password = fields.namedItem('password') as HTMLInputElement
    setError('')
    setBusy(true)
    try {
      await api.login(value('organization'), value('username'), password.value)
      success()
    } catch (error) {
      setError(reason(error))
      setBusy(false)
    } finally {
      password.value = ''
    }
  }
  const denied = sso && new URLSearchParams(window.location.search).get('sso') === 'denied'
  return <main className="login-page">
    <section className="login">
      <Brand/>
      <h1>{sso ? '登录企业工作台' : '登录团队工作台'}</h1>
      {denied ? <p className="form-error" role="alert">企业身份验证失败或账号尚未授权，请重新登录或联系管理员。</p>
        : notice && <p className="form-error" role="alert">{notice}</p>}
      {sso ? <>
        <p className="login-help">通过所在组织的身份验证后，即可访问你的数字员工和私聊记录。</p>
        <a className="primary" href="/auth/login">使用企业账号登录<Glyph name="right" size={16}/></a>
      </> : <form onSubmit={submit}>
        <fieldset disabled={busy}>
          <label className="field">组织标识<input {...identity} name="organization" autoComplete="organization" placeholder="请输入组织标识"/></label>
          <label className="field">账号<input {...identity} name="username" autoComplete="username" placeholder="请输入账号"/></label>
          <label className="field">密码<input type="password" required name="password" autoComplete="current-password" maxLength={256} placeholder="请输入密码"/></label>
          {error && <div role="alert" className="form-error">{error}</div>}
          <button className="primary" type="submit">{busy ? '正在登录…' : '登录'}</button>
        </fieldset>
      </form>}
    </section>
  </main>
}

type Screen =
  | {kind: 'busy'; message: string}
  | {kind: 'login'; sso: boolean; notice?: string}
  | {kind: 'problem'; error: unknown; retry: () => void}
  | {kind: 'ready'; data: api.Workspace}

export function Application() {
  const [screen, setScreen] = useState<Screen>({kind: 'busy', message: '正在打开硅基空间…'})
  const account = useRef({generation: 0, sso: false})
  const channel = useRef<BroadcastChannel | null>(null)

  const expire = useCallback((session?: api.Session) => {
    if (session) account.current.sso = session.auth === 'oidc'
    account.current.generation++
    api.clearSession()
    setScreen({kind: 'login', sso: account.current.sso, notice: '登录状态已变更，请重新登录。'})
  }, [])

  const boot = useCallback(async function initialize() {
    const generation = ++account.current.generation
    setScreen({kind: 'busy', message: '正在打开硅基空间…'})
    try {
      const data = await api.initialize(expire)
      if (generation !== account.current.generation) return
      account.current.sso = data.session.auth === 'oidc'
      setScreen({kind: 'ready', data})
    } catch (error) {
      if (generation !== account.current.generation) return
      if (!api.needsLogin(error)) return setScreen({kind: 'problem', error, retry: initialize})
      account.current.sso = error instanceof api.ApiError && error.code === 'SSO_REQUIRED'
      setScreen({kind: 'login', sso: account.current.sso})
    }
  }, [expire])

  useEffect(() => {
    const changes = typeof window.BroadcastChannel === 'function' ? new window.BroadcastChannel('sispace-sources') : null
    channel.current = changes
    changes?.addEventListener('message', event => {
      if (event.data === 'identity') expire()
    })
    void boot()
    return () => {
      account.current.generation++
      changes?.close()
      api.clearSession()
    }
  }, [boot, expire])

  function logout() {
    const generation = ++account.current.generation
    const request = api.beginLogout()
    channel.current?.postMessage('identity')
    async function attempt() {
      setScreen({kind: 'busy', message: '正在退出…'})
      try {
        await request()
      } catch (error) {
        if (generation !== account.current.generation) return
        if (!api.needsLogin(error)) return setScreen({kind: 'problem', error: new Error('暂时无法确认退出，请重试。'), retry: attempt})
      }
      if (generation === account.current.generation) setScreen({kind: 'login', sso: account.current.sso})
    }
    void attempt()
  }

  const update = useCallback((session: api.Session, apply: (current: api.Workspace) => api.Workspace) => {
    setScreen(current => current.kind === 'ready' && current.data.session === session
      ? {kind: 'ready', data: apply(current.data)} : current)
  }, [])
  switch (screen.kind) {
    case 'busy': return <main className="boot"><Status>{screen.message}</Status></main>
    case 'problem': return <main className="boot"><Problem error={screen.error} retry={screen.retry}/></main>
    case 'login': return <Login sso={screen.sso} notice={screen.notice} success={() => {
      channel.current?.postMessage('identity')
      void boot()
    }}/>
    case 'ready': return <Workspace data={screen.data} update={update} logout={logout} changes={channel.current}/>
  }
}
