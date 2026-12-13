import {useLayoutEffect, useRef, useState, type ReactNode} from 'react'
import type {Employee, Message} from '../contracts.ts'
import {Avatar, Glyph, type Icon} from './ui.tsx'

type Prompt = [Icon, string, string]

function prompts(name: string): Prompt[] {
  if (/\bER\b|员工关系/i.test(name)) return [
    ['discuss', '绩效沟通', '员工不认可绩效目标，怎么沟通？'],
    ['note', '记录要点', '怎么记录与员工的沟通过程？'],
    ['edit', '回复草稿', '员工不认可绩效目标，怎么给主管拟一段回复？'],
  ]
  if (/\bIT\b/i.test(name)) return [
    ['discuss', '会议室投屏', '会议室投屏连接失败，怎么排查？'],
    ['note', '远程办公', 'VPN 连接不上，怎么办？'],
    ['edit', '问题反馈', '反馈 VPN 连接问题时，需要提供哪些信息？'],
  ]
  return [
    ['discuss', '常见问题', '知识库里有哪些常见问题？'],
    ['note', '操作步骤', '请从知识库中找出具体的操作步骤。'],
    ['edit', '沟通参考', '请从知识库中查找可供参考的回复模板。'],
  ]
}

export function Welcome({employee, fill}: {employee: Employee; fill: (text: string) => void}) {
  const questions: Prompt[] = employee.starters?.length
    ? employee.starters.map(text => ['discuss', '', text])
    : prompts(employee.name)
  return <div className="welcome">
    <div className="emblem"><img src="/brand.svg" alt="" width={72} height={72}/></div>
    <h1>你好，我是<span className="employee-name">{employee.name}</span></h1>
    <p>{employee.welcome || '选择一个场景，或直接输入你的问题'}</p>
    <div className="prompts" data-count={questions.length}>
      {questions.map(([glyph, title, text]) =>
        <button key={text} className="prompt" aria-label={title || text} onClick={() => fill(text)}>
          <span className="topic"><Glyph name={glyph} size={20}/></span>
          <span className="prompt-body">{title && <strong>{title}</strong>}<span>{text}</span></span>
          <span className="hint"><Glyph name="enter" size={16}/></span>
        </button>)}
    </div>
  </div>
}

function download(text: string) {
  const url = URL.createObjectURL(new Blob([text], {type: 'text/plain;charset=utf-8'}))
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = 'SiSpace-回复草稿.txt'
  document.body.append(anchor)
  anchor.click()
  anchor.remove()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

type ReplyProps = {item: Message; verify: (item: Message, stop: AbortSignal) => Promise<boolean>}

function Actions({item, verify}: ReplyProps) {
  const live = useRef<HTMLDivElement>(null)
  const [result, setResult] = useState('')
  const [busy, setBusy] = useState(false)
  const checking = useRef<AbortController | null>(null)
  useLayoutEffect(() => {
    setBusy(false)
    setResult('')
    return () => checking.current?.abort()
  }, [item])

  async function run(copy: boolean) {
    if (busy || document.hidden) return
    setBusy(true)
    setResult('')
    const controller = new AbortController()
    checking.current = controller
    function interrupt(message: string) {
      controller.abort()
      setBusy(false)
      setResult(message)
    }
    function hide() {
      if (document.hidden) interrupt('核对已中断，请重试')
    }
    const timer = setTimeout(() => interrupt('回复核对超时，请重试'), 15_000)
    function cleanup() {
      clearTimeout(timer)
      document.removeEventListener('visibilitychange', hide)
      if (checking.current === controller) checking.current = null
    }
    controller.signal.addEventListener('abort', cleanup, {once:true})
    document.addEventListener('visibilitychange', hide)
    let verified = false
    try {
      verified = await verify(item, controller.signal)
    } catch {
      if (!controller.signal.aborted) setResult('未能核对回复，请重试')
    } finally {
      cleanup()
    }
    if (controller.signal.aborted || !live.current?.isConnected) return
    try {
      if (!verified || document.hidden) return
      if (copy) {
        await navigator.clipboard.writeText(item.text)
        setResult('已复制')
      } else download(item.text)
    } catch {
      setResult(copy ? '无法访问剪贴板，请手动复制或下载' : '未能下载，请重试')
    } finally {
      setBusy(false)
    }
  }
  return <div className="reply-actions" ref={live}>
    <button className="text-btn" aria-label="复制回复" disabled={busy} onClick={() => run(true)}><Glyph name="copy" size={15}/>复制</button>
    <button className="text-btn" disabled={busy} onClick={() => run(false)}><Glyph name="download" size={15}/>下载草稿</button>
    <span className="result" role="status">{result}</span>
  </div>
}

export function UserMessage({text, label = '我'}: {text: string; label?: string}) {
  return <article className="user prose" aria-label={label}>{text}</article>
}

export function Bubble({item, employee, verify, children}: ReplyProps & {employee: Employee; children?: ReactNode}) {
  if (item.role === 'user') return children ? <div className="draft-origin" id={'origin-'+item.id} tabIndex={-1}>
    <UserMessage text={item.text}/>{children}
  </div> : <UserMessage text={item.text}/>
  return <article className="reply">
    <Avatar/>
    <div className="reply-body">
      <strong>{employee.name}</strong>
      {item.redacted ? <p className="muted">此内容不再展示。可能是知识已撤回、依据已变更或权限已调整。</p> : <>
        <p className="prose">{item.text}</p>
        {item.sources.length > 0 && <div className="citations">
          <span className="caption">参考来源</span>
          {item.sources.map(source => <details key={source.id} className="citation">
            <summary><Glyph name="note" size={16}/><span>{source.title}</span><Glyph name="down" size={14}/></summary>
            <p className="prose">{source.content}</p>
          </details>)}
        </div>}
        {children}
        <Actions item={item} verify={verify}/>
      </>}
    </div>
  </article>
}
