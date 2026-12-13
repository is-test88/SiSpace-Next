import * as api from './api.ts'

// Refresh protected data under the original CSRF binding, never by adopting the cookie
// from another tab. A failed verification also hides prior data until access is confirmed.
export function watchAccess(
  session: api.Session, signal: AbortSignal,
  suspend: () => (next: api.Workspace) => void,
  failed: (error: unknown, retry: () => void) => void,
) {
  let revision = session.revision
  let resume: ((next: api.Workspace) => void) | undefined
  let pending = false
  async function check() {
    if (pending || signal.aborted) return
    pending = true
    try {
      const current = api.isTeam(session) ? await api.access() : undefined
      const nextRevision = current?.revision ?? revision
      if (signal.aborted || (!resume && nextRevision === revision)) return
      resume ??= suspend()
      const data = await api.readWorkspace(session)
      if (current?.models) {
        data.session = {...session, revision: current.revision, models: current.models, defaultModelId: current.defaultModelId}
      }
      if (signal.aborted) return
      resume(data)
      revision = nextRevision
      resume = undefined
    } catch (error) {
      if (signal.aborted) return
      resume ??= suspend()
      failed(error, check)
    } finally {
      pending = false
    }
  }
  function refresh() {
    if (signal.aborted) return
    resume ??= suspend()
    void check()
  }
  if (!api.isTeam(session)) return refresh
  const timer = window.setInterval(check, 5000)
  signal.addEventListener('abort', () => window.clearInterval(timer), {once: true})
  window.addEventListener('focus', check, {signal})
  document.addEventListener('visibilitychange', () => { if (!document.hidden) void check() }, {signal})
  window.addEventListener('pagehide', () => { resume ??= suspend() }, {signal})
  window.addEventListener('pageshow', event => { if (event.persisted) void check() }, {signal})
  if (!revision) void check()
  return refresh
}
