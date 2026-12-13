import {useId, useLayoutEffect, useRef, type ReactNode} from 'react'

const paths = {
  team: 'M4 16a5 5 0 0 1 10 0v4H4ZM12 7a3 3 0 1 1-6 0 3 3 0 0 1 6 0Zm4-3a3 3 0 1 1 0 6m1 2a5 5 0 0 1 4 5v3h-4',
  flow: 'M4 3h6v6H4ZM14 15h6v6h-6ZM7 9v7a2 2 0 0 0 2 2h5M14 7h6m-3-3v6',
  clock: 'M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0ZM12 7v5l3 2',
  add: 'M12 4v16M4 12h16',
  close: 'M6 6l12 12M18 6 6 18',
  check: 'm4 12 5 5L20 6',
  search: 'M17.5 10.5a7 7 0 1 0-14 0 7 7 0 1 0 14 0ZM16 16l5 5',
  chat: 'M3 7a3.5 3.5 0 0 1 3.5-3.5h11A3.5 3.5 0 0 1 21 7v8a3.5 3.5 0 0 1-3.5 3.5H10L5 22v-4a3.5 3.5 0 0 1-2-3Z',
  console: 'M4 3h5q1 0 1 1v5q0 1-1 1H4q-1 0-1-1V4q0-1 1-1Zm11 0h5q1 0 1 1v5q0 1-1 1h-5q-1 0-1-1V4q0-1 1-1ZM4 14h5q1 0 1 1v5q0 1-1 1H4q-1 0-1-1v-5q0-1 1-1Zm11 0h5q1 0 1 1v5q0 1-1 1h-5q-1 0-1-1v-5q0-1 1-1Z',
  robot: 'M6 6.5h12q3 0 3 3v8q0 3-3 3H6q-3 0-3-3v-8q0-3 3-3ZM12 6V2.5H9.5M9 12v2.5m6-2.5v2.5M1 12v3m22-3v3',
  down: 'm6 9 6 6 6-6',
  right: 'm9 6 6 6-6 6',
  back: 'M20 12H4m7-7-7 7 7 7',
  send: 'M12 20V4m-7 7 7-7 7 7',
  enter: 'M20 5v8q0 2-2 2H4m5-5-5 5 5 5',
  note: 'M5 2.5h10l5 5v13q0 1-1 1H5q-1 0-1-1v-17q0-1 1-1Zm9.5 0v5.3H20M8 12h8M8 16h6',
  book: 'M12 6c-3-2-6-2-10-2v15c4 0 7 0 10 2 3-2 6-2 10-2V4c-4 0-7 0-10 2Zm0 0v15',
  discuss: 'M3 7q0-4 4-4h7q4 0 4 4v4q0 4-4 4H9l-5 3v-4q-1-1-1-3ZM9 8.8h.1M13 8.8h.1M21.5 10v5q0 3-2 3v3l-5-3H11',
  edit: 'm14 6 4 4M5 15 16 4q2-2 4 0t0 4L9 19l-5 1Zm8 5h8',
  copy: 'M6.5 15H5q-2 0-2-2V5q0-2 2-2h8q2 0 2 2v1.5M11 9h8q2 0 2 2v8q0 2-2 2h-8q-2 0-2-2v-8q0-2 2-2Z',
  download: 'M12 3v12m-5-5 5 5 5-5M4 16v3q0 2 2 2h12q2 0 2-2v-3',
  remove: 'M3 6h18m-12 0V3h6v3M5 6l1 13q0 2 2 2h8q2 0 2-2l1-13M10 10v7m4-7v7',
  refresh: 'M3 9a9 9 0 1 1 .5 7M3 4v5h5',
  offline: 'M3 6q0-2 2-2h14q2 0 2 2v10H3Zm-1 13h20M9 10l2 2 4-4',
  link: 'M9 8V6.5a3 3 0 0 1 6 0V8m-9 5H4m16 0h-2M9 18v3m6-3v3M6 9h12v6q0 3-3 3H9q-3 0-3-3Z',
}
export type Icon = keyof typeof paths

export function Glyph({name, size = 18}: {name: Icon; size?: number}) {
  return <svg aria-hidden="true" viewBox="0 0 24 24" width={size} height={size}><path d={paths[name]}/></svg>
}

export function Avatar() {
  return <span className="avatar"><Glyph name="robot" size={19}/></span>
}

export function Brand() {
  return <div className="brand">
    <img src="/brand.svg" width={34} height={34} alt=""/>
    <strong>SiSpace</strong><span>硅基空间</span>
  </div>
}

export function IconButton({label, icon, onClick}: {label: string; icon: Icon; onClick: () => void}) {
  return <button type="button" className="icon-btn" title={label} aria-label={label} onClick={onClick}>
    <Glyph name={icon} size={19}/>
  </button>
}

export function Status({children}: {children: ReactNode}) {
  return <div role="status" className="status"><span className="spinner"/>{children}</div>
}

export function reason(error: unknown) {
  return error instanceof Error ? error.message : '操作失败，请稍后重试'
}

export function Problem({error, retry, children}: {error: unknown; retry?: () => void; children?: ReactNode}) {
  return <div className="problem" role="alert">
    <span>{reason(error)}</span>
    {retry && <button type="button" className="text-btn" onClick={retry}><Glyph name="refresh" size={15}/>重试</button>}
    {children}
  </div>
}

type ModalProps = {title: string; busy: boolean; close: () => void; children: ReactNode}

export function Modal({title, busy, close, children}: ModalProps) {
  const ref = useRef<HTMLDialogElement>(null)
  const titleId = useId()
  useLayoutEffect(() => {
    const node = ref.current!
    const prior = document.activeElement
    node.showModal()
    node.querySelector<HTMLInputElement>('input, select')?.focus()
    return () => {
      node.close()
      if (prior instanceof HTMLElement && prior.isConnected) prior.focus()
    }
  }, [])
  return <dialog ref={ref} aria-labelledby={titleId} onCancel={event => {
    event.preventDefault()
    if (!busy) close()
  }}>
    <fieldset disabled={busy}>
      <div className="modal-head">
        <h2 id={titleId}>{title}</h2>
        <IconButton label="关闭" icon="close" onClick={close}/>
      </div>
      {children}
    </fieldset>
  </dialog>
}
