import type { Graph } from './knowledge/ontology.ts'
// 业务层、运行适配器和 Web 端唯一共享的类型。授权主体由服务端注入。
export type ModelChoice = { id: string; name: string }
export type ManagedModel = ModelChoice & {
  protocol: 'messages' | 'chat-completions'
  enabled: boolean
  calls: number
  failures: number
  probes: number
  inputTokens: number
  outputTokens: number
  metered: number
  priced: number
  estimatedCny: number
}
export type ModelPanel = { version: string; defaultModelId?: string; models: ManagedModel[] }
export type Employee = { id: string; name: string; instructions: string; access?: 'member'; profileVersion?: string; accessVersion?: string; modelId?: string; welcome?: string; starters?: string[] }
export type Source = { id: string; title: string; content: string; documentId?: string; graph?: Graph; previousGraph?: Graph; edition?: number; revisedAt?: string }
export type Conversation = {
  id: string
  employeeId: string
  title: string
  updatedAt: string // ISO 8601 UTC
}
export type DraftSource = { turn: string; revision: string }
export type DraftVersion = { draft: string; revision: string; sources: DraftSource[] }
export type DraftIntent = {v: 1} & (
  | {action: 'create'; sources: DraftSource[]}
  | {action: 'revise'; draft: string; revision: string}
  | ({action: 'replace'} & DraftVersion)
)
export type Message = {
  id: string
  role: 'user' | 'assistant'
  text: string
  createdAt: string // ISO 8601 UTC
  sources: Source[]
  redacted?: boolean
  selectable?: DraftSource
  /** 仅供拟稿核对。按当前会话完整问答对从 1 起计，含稿件。 */
  correction?: {replaces: number} | {manual: true}
  draft?: DraftVersion
}
export type Thread = Conversation & { messages: Message[] }
export type Question = {
  employeeId: string
  conversationId?: string
  requestId: string
  text: string
  expectedAccessVersion?: string
  draft?: DraftIntent
}
export type DateChange = {original: string; current: string}
export type TurnReceipt = {state: 'missing' | 'running' | 'failed'} | {state: 'completed'; thread: Thread}
export type AnswerInput = {
  employee: Employee
  history: Pick<Message, 'role' | 'text'>[]
  text: string
  sources: Source[]
}
// Only displayable answer text may cross this boundary. The persisted thread
// remains authoritative even if a client has received some live text.
export type AnswerControl = {
  signal: AbortSignal
  tenantId?: string
  beforeSend?: () => Promise<void>
  onText?: (delta: string) => Promise<void>
}
export type Answer = ((input: AnswerInput, control?: AnswerControl) => Promise<{ text: string }>) & {
  // Include the resolved alias, protocol, endpoint, model and credential slot, even for an implicit default.
  binding?: (tenantId: string, modelId?: string) => string
  // An in-flight authorization may expire even when the same endpoint is enabled again.
  lease?: (tenantId: string, modelId?: string) => () => void
}

// 仅供知识维护入口。正式答复始终只带 Source 的 id/title/content。
export type Classification = 'ordinary' | 'restricted'
export type MaterialDraft = {
  parts: Source[]
  classification?: Classification
  inherited: boolean
  hash: string | null
  annotation: boolean
}
export type Material = {
  id: string
  generation: number
  active: number | null
  restricted: boolean
  revision: number
  draft: MaterialDraft | null
  current: Source[]
  versions: {generation:number; pending:boolean; title:string}[]
}
export type Library = {materials: Material[]; audience: string[]}
export type TrialSide = {sources:Source[]; reason?:string; scopes?:string[]; choice?:{field:string;values:string[]}}
export type Trial = {
  token:string; date:string; revision:number; classification:Classification; current:TrialSide; proposed:TrialSide; expanded:number[]
  audience:string[]; user:string
}
export type PublicationResult = {committed:number|null; current:number|null; generation:number}
export type MaterialVersion = {id:string;generation:number;revision:number}
export type DraftChange =
  | {kind:'manual';title:string;content:string}
  | {kind:'file';title:string;sections:string[]}
  | {kind:'annotation';graph:unknown}
  | {kind:'restore';version:number}
  | {kind:'classification'}
export type SaveDraft = DraftChange & {base?:MaterialVersion;classification?:Classification}
export type PublicationIntent = MaterialVersion & {
  action:'publish'|'withdraw'; key:string; token?:string; confirmed:boolean; expanded?:boolean
}
