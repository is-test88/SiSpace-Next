import { randomUUID } from 'node:crypto'
import type { Tokens } from './ledger.ts'
import { dataEvents } from './sse.ts'

// The caller chooses a token limit parameter for the approved API. Never retry
// a request with different parameters after a provider error.
export function chatBody(model: string, system: string, prompt: string,
  limitField: 'max_tokens' | 'max_completion_tokens' = 'max_tokens', includeUsage = false): string {
  if (limitField !== 'max_tokens' && limitField !== 'max_completion_tokens') throw Error('Invalid token limit field')
  return JSON.stringify({
    model, stream: true, [limitField]: 2048, ...(includeUsage && { stream_options: { include_usage: true } }),
    messages: [{ role: 'system', content: system }, { role: 'user', content: prompt }],
  })
}

function check(ok: unknown): asserts ok {
  if (!ok) throw new Error('Invalid model event')
}

type Fields = Record<string, unknown>

function object(raw: unknown): Fields {
  check(raw && typeof raw === 'object' && !Array.isArray(raw))
  const item = raw as Fields
  check(item.error == null && item.tool_calls == null && item.function_call == null &&
    item.refusal == null && item.audio == null)
  return item
}

function reported(n: unknown) {
  return typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 && n <= 1_000_000_000 ? n : undefined
}

function count(raw: unknown) {
  check(typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 0)
  return raw
}

const encoder = new TextEncoder()
function event(type: string, body: Fields = {}) {
  return encoder.encode('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...body }) + '\n\n')
}

function checkText(text: unknown, length: number): asserts text is string {
  check(typeof text === 'string' && text.isWellFormed() && !text.includes('\0') && length + text.length <= 12000)
}

// Make the lifetime of the upstream HTTP response match the single DSH turn.
// Forward complete events, never a substring match on text that happens to
// mention message_stop. The SDK still validates and assembles the same blocks.
export async function* messagesEvents(stream: ReadableStream<Uint8Array>, meter?: (usage: Tokens) => void): AsyncGenerator<Uint8Array> {
  let input: number | undefined
  let previousOutput = 0
  let finalOutput: number | undefined
  let consistent = true
  let cached = false
  let phase: 'start' | 'blocks' | 'summary' = 'start'
  let block: 'thinking' | 'text' | undefined
  let index = 0
  let stopped = false
  let length = 0
  let visible = false
  function append(text: unknown) {
    checkText(text, length)
    length += text.length
    if (text.trim()) visible = true
  }
  for await (const { name, data } of dataEvents(stream)) {
    const raw = object(JSON.parse(data))
    const type = raw.type
    check(typeof type === 'string' && (!name || name === type))
    if (type === 'message_stop') {
      check(stopped && raw.stop_reason == null && raw.delta == null)
      break
    }
    if (type === 'message_start') {
      check(phase === 'start')
      const message = object(raw.message)
      check((message.role === undefined || message.role === 'assistant') && message.stop_reason == null)
      check(message.content === undefined || (Array.isArray(message.content) && !message.content.length))
      if (message.usage != null) {
        const raw = object(message.usage)
        const base = reported(raw.input_tokens)
        previousOutput = reported(raw.output_tokens) ?? 0
        const created = reported(raw.cache_creation_input_tokens ?? 0)
        const read = reported(raw.cache_read_input_tokens ?? 0)
        if (base !== undefined && created !== undefined && read !== undefined) {
          input = base + created + read
          cached = !!(created || read)
        }
      }
      phase = 'blocks'
    } else if (type === 'content_block_start') {
      check(phase === 'blocks' && !block && raw.index === index)
      const content = object(raw.content_block)
      check(content.type === 'thinking' || content.type === 'text')
      block = content.type
      if (block === 'text') append(content.text)
      else check(typeof content.thinking === 'string')
    } else if (type === 'content_block_delta') {
      check(block && raw.index === index)
      const delta = object(raw.delta)
      if (block === 'text') {
        check(delta.type === 'text_delta')
        append(delta.text)
      } else {
        check((delta.type === 'thinking_delta' && typeof delta.thinking === 'string') ||
          (delta.type === 'signature_delta' && typeof delta.signature === 'string'))
      }
    } else if (type === 'content_block_stop') {
      check(block && raw.index === index)
      block = undefined
      index++
    } else if (type === 'message_delta') {
      check(visible && !block)
      // Intermediate counts can disprove a summary but cannot replace it.
      const output = raw.usage == null ? undefined : reported(object(raw.usage).output_tokens)
      if (output !== undefined) {
        if (output < previousOutput || (stopped && output !== finalOutput)) consistent = false
        previousOutput = output
      }
      phase = 'summary'
      const reason = object(raw.delta).stop_reason
      if (reason != null) {
        check(!stopped && (reason === 'end_turn' || reason === 'stop_sequence'))
        finalOutput = output
        stopped = true
      }
    } else check(type === 'ping')
    yield event(type, raw)
  }
  // Breaking the loop cancels the fetch reader before DSH closes its pipe.
  // A premature HTTP EOF fails inside dataEvents, so it cannot synthesize a stop.
  if (input !== undefined && finalOutput !== undefined && consistent) {
    meter?.({ input, output: finalOutput, ...(cached && { cached }) })
  }
  yield event('message_stop')
}

function chatUsage(raw: Fields, input: number, output: number): Tokens | undefined {
  if (reported(input) === undefined || reported(output) === undefined) return
  if (raw.total_tokens !== undefined && raw.total_tokens !== input + output) return
  const details = raw.prompt_tokens_details
  const cached = details && typeof details === 'object' && 'cached_tokens' in details
    ? details.cached_tokens : undefined
  // Provider counters may overlap. Validate each against the prompt independently.
  let hasCache = false
  for (const value of [raw.prompt_cache_hit_tokens, cached]) {
    if (value === undefined) continue
    const tokens = reported(value)
    if (tokens === undefined || tokens > input) return
    if (tokens > 0) hasCache = true
  }
  return { input, output, ...(hasCache && { cached: true }) }
}

// Translate only a single text completion. Reasoning, server identifiers,
// provider diagnostics and other optional fields never enter the Messages pipe.
export async function* chatEvents(stream: ReadableStream<Uint8Array>, model: string, meter?: (usage: Tokens) => void): AsyncGenerator<Uint8Array> {
  let stopped = false
  let length = 0
  let visible = false
  let sourceId: string | undefined
  let verified: Tokens | undefined
  let usage: { input_tokens: number; output_tokens: number } | undefined
  try {
    for await (const { name, data } of dataEvents(stream)) {
      check(!name || name === 'message')
      if (data.trim() === '[DONE]') {
        check(stopped && visible)
        break // Release the upstream reader before publishing the final events.
      }
      const chunk = object(JSON.parse(data))
      check(chunk.object === undefined || chunk.object === 'chat.completion.chunk')
      if (chunk.id !== undefined) {
        check(typeof chunk.id === 'string' && !!chunk.id && (!sourceId || sourceId === chunk.id))
        sourceId = chunk.id
      }
      const choices = chunk.choices
      check(Array.isArray(choices))
      // Some APIs report usage on the stop chunk. Others append one usage-only chunk.
      if (chunk.usage != null) {
        const raw = object(chunk.usage)
        check(!usage)
        usage = { input_tokens: count(raw.prompt_tokens), output_tokens: count(raw.completion_tokens) }
        verified = chatUsage(raw, usage.input_tokens, usage.output_tokens)
      }
      if (!choices.length) {
        check(stopped && chunk.usage != null)
        continue
      }
      check(!stopped && choices.length === 1)
      const choice = object(choices[0])
      check(choice.index === 0 && (choice.finish_reason == null || choice.finish_reason === 'stop'))
      stopped = choice.finish_reason === 'stop'
      check(stopped || !usage)
      const delta = object(choice.delta)
      check(delta.role === undefined || delta.role === 'assistant')
      for (const [key, value] of Object.entries(delta)) {
        if (value != null) check(['role', 'content', 'reasoning_content', 'reasoning'].includes(key) &&
          typeof value === 'string')
      }
      const text = delta.content
      if (text == null || text === '') continue
      checkText(text, length)
      if (length === 0) {
        yield event('message_start', { message: {
          id: randomUUID(), model, usage: { input_tokens: 0, output_tokens: 0 },
        } })
        yield event('content_block_start', { index: 0, content_block: { type: 'text', text: '' } })
      }
      length += text.length
      if (text.trim()) visible = true
      yield event('content_block_delta', { index: 0, delta: { type: 'text_delta', text } })
    }
    // dataEvents throws on every EOF. Only a framed [DONE] can reach this point.
    if (verified) meter?.(verified)
    yield event('content_block_stop', { index: 0 })
    yield event('message_delta', { delta: { stop_reason: 'end_turn' }, usage })
    yield event('message_stop')
  } catch {
    // JSON and transport errors can quote arbitrary parts of the private response.
    throw new Error('Invalid Chat Completions stream')
  }
}
