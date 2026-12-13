import type {DraftSource, Message, Question, Thread} from '../contracts.ts'

export function sameSources(a: DraftSource[], b: DraftSource[]) {
  return a.length === b.length && a.every(r => b.some(s => r.turn === s.turn && r.revision === s.revision))
}

export function selectable(item: Message) {
  const ref = item.selectable
  return item.role === 'user' && !item.redacted && ref && ref.turn === item.id &&
    /^[0-9a-f-]{36}-u$/.test(ref.turn) && /^[0-9a-f]{64}$/.test(ref.revision)
    ? {turn: ref.turn, revision: ref.revision} : undefined
}

export function validVersion(item: Message, messages: Message[]) {
  const v = item.draft
  if (!v || item.role !== 'assistant' || item.redacted || item.id !== v.revision + '-a' ||
    !/^[0-9a-f-]{36}$/.test(v.draft) || !/^[0-9a-f-]{36}$/.test(v.revision) ||
    !Array.isArray(v.sources) || !v.sources.length || v.sources.length > 6 ||
    new Set(v.sources.map(r => r?.turn)).size !== v.sources.length) return false
  return v.sources.every(r => r && messages.some(m => m.id === r.turn && selectable(m)?.revision === r.revision && !!r.revision))
}

function matchesDraft(messages: Message[], question: Question) {
  const d = question.draft
  const reply = messages.at(-1)!
  const v = reply.draft
  if (!d || !v || !validVersion(reply, messages.slice(0,-2)) || messages.at(-2)?.text !== question.text ||
    messages.at(-2)?.id !== v.revision + '-u') return false
  if (d.action === 'create') return v.draft === v.revision && sameSources(d.sources, v.sources)
  if (v.draft !== d.draft || v.revision === d.revision) return false
  // replace may redact the parent. revise must preserve the last visible version's sources.
  const parent = messages.slice(0,-2).findLast(m => m.draft?.draft === d.draft)
  return d.action === 'replace'
    ? messages.some(m => m.id === d.revision + '-a') && sameSources(d.sources, v.sources)
    : parent?.draft?.revision === d.revision && sameSources(parent.draft.sources, v.sources)
}

// Validate the authoritative envelope before it can replace a provisional reply.
// An incomplete or misrouted frame is not evidence that the operation failed.
export function matches(thread: Thread | undefined, question: Question): thread is Thread {
  return !!thread && typeof thread.id === 'string' && !!thread.id && typeof thread.title === 'string'
    && thread.employeeId === question.employeeId
    && (!question.conversationId || thread.id === question.conversationId)
    && Array.isArray(thread.messages) && thread.messages.length >= 2
    && thread.messages.length % 2 === 0
    && thread.messages.every((message,index) => typeof message?.id === 'string' && !!message.id &&
      typeof message.text === 'string' && (index % 2 === 0 ? message.role === 'user' :
        message.role === 'assistant' && Array.isArray(message.sources) &&
        message.sources.every(source => typeof source?.id === 'string' &&
          typeof source.title === 'string' && typeof source.content === 'string')))
    && (question.draft ? matchesDraft(thread.messages, question)
      : thread.messages.some((message,i) => message.role === 'user' && message.text === question.text && !thread.messages[i+1].draft))
}

export type StreamEnd = {thread: Thread} | {error: {code: string; message: string; dateChange?: unknown}}

export async function readTurn(
  response: Response, question: Question, signal: AbortSignal, append: (delta: string) => void,
): Promise<StreamEnd> {
  if (!response.body || response.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/x-ndjson') {
    throw new Error('未收到预期的回复流')
  }
  signal.throwIfAborted()
  const reader = response.body.getReader()
  const decoder = new TextDecoder('utf-8', {fatal: true})
  // Cancel the reader as well as fetch so a pending read cannot reintroduce a preview.
  const cancel = () => { void reader.cancel().catch(() => {}) }
  signal.addEventListener('abort', cancel, {once: true})
  let partial = ''
  try {
    for (;;) {
      const {done, value} = await reader.read()
      signal.throwIfAborted()
      partial += decoder.decode(value, {stream: !done})
      const lines = partial.split('\n')
      partial = done ? '' : lines.pop()!
      for (const line of lines) {
        signal.throwIfAborted()
        if (!line.trim()) continue
        const frame = JSON.parse(line)
        if (frame?.type === 'delta' && typeof frame.text === 'string') {
          append(frame.text)
        } else if (frame?.type === 'done' && matches(frame.thread, question)) {
          return {thread: frame.thread}
        } else if (frame?.type === 'error' && typeof frame.error?.code === 'string' && typeof frame.error.message === 'string') {
          return {error: frame.error}
        } else throw new Error('无法验证回复')
      }
      if (done) throw new Error('未收到最终回复')
    }
  } finally {
    signal.removeEventListener('abort', cancel)
    cancel()
    reader.releaseLock()
  }
}
