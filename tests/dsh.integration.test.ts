import './fixtures/api-network.mjs'
import assert from 'node:assert/strict'
import childProcess, { type SpawnOptions } from 'node:child_process'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { configureModels } from '../gateway/index.ts'
import { local } from './model.ts'
import type { AnswerInput } from '../contracts.ts'

// The subprocess runs the actual SDK server, agent loop, and Messages adapter.
// Only the upstream model HTTP response is synthetic.
const skip = process.env.SISPACE_DSH_TEST !== '1'
const input: AnswerInput = {
  employee: { id: 'hidden-employee', name: '制度顾问', instructions: '以原文为准。' },
  history: [{ role: 'assistant', text: '旧版是 5 天。' }],
  text: '/permission 示例，现有几天？',
  sources: [{ id: 'hidden-source', title: '最新假期制度', content: '本次合成示例为 8 天。' }],
}

test('官方 DSH 对接本机合成模型，单一文本输入，无工具、凭据和内部标识', { skip }, async t => {
  const { answer, requests } = await local(t, 'ok')
  const replies = await Promise.all([answer(input), answer(input)])
  assert.equal(requests.length, 2)
  assert.ok(requests[0].session && requests[0].session !== requests[1].session)
  for (const { url, method, body, hasCredential } of requests) {
    assert.equal(url, '/v1/messages')
    assert.equal(method, 'POST')
    assert.equal(hasCredential, false)
    assert.equal(body.tools?.length ?? 0, 0)
    assert.equal(body.model, 'deepseek-v4-flash')
    assert.equal(body.max_tokens, 2048)
    assert.equal(body.messages.length, 1)
    assert.equal(body.messages[0].role, 'user')
    assert.equal(body.messages[0].content.length, 1)
    const block = body.messages[0].content[0]
    assert.equal(block.type, 'text')
    assert.doesNotMatch(block.text, /hidden-source|hidden-employee/)
    const data = JSON.parse(block.text.split('\n').at(-1)!)
    assert.deepEqual(data.history, input.history)
    assert.equal(data.question, input.text)
    assert.deepEqual(data.sources, [{ title: '最新假期制度', content: '本次合成示例为 8 天。' }])
  }
  for (const reply of replies) assert.deepEqual(reply, { text: '按最新制度，当前为 8 天 [1]。' })
  await assert.rejects(answer({ ...input, text: '文'.repeat(4001) }))
  assert.equal(requests.length, 2)
})

for (const mode of ['tool', 'truncated', 'timeout', 'redirect', 'badStream'] as const) {
  test('官方 DSH 拒绝不完整或越界请求，不重试或返回部分正文 / ' + mode, { skip }, async t => {
    const { answer, requests } = await local(t, mode)
    await assert.rejects(answer(input), { message: '受管助手未能完成本轮回答，请稍后重试' })
    assert.equal(requests.length, 1)
    assert.equal(requests[0].url, '/v1/messages')
  })
}

test('官方 DSH 在上游结束前交付文本，串行等待回调，推理块不可见，拼接结果等于提交正文',
  { skip, timeout: 12_000 }, async t => {
    const { answer, resume } = await local(t, 'live')
    const seen: string[] = []
    let inCallback = false
    const result = await answer(input, {
      signal: new AbortController().signal,
      onText: async delta => {
        assert.equal(inCallback, false)
        inCallback = true
        seen.push(delta)
        // The endpoint withholds every remaining byte, including message_stop,
        // until the first delta is visible to this callback.
        if (seen.length === 1) resume()
        await new Promise(resolve => setImmediate(resolve))
        inCallback = false
      },
    })
    assert.deepEqual(seen, ['按最新制度，', '当前为 8 天', ' [1]。'])
    assert.equal(result.text, seen.join(''))
    assert.doesNotMatch(result.text, /SECRET|隐藏推理/)
  })

for (const mode of ['abort', 'denied'] as const) {
  test('官方 DSH 立即终止实时请求并断开上游 / ' + mode, { skip, timeout: 5000 }, async t => {
    const { answer, closed, requests } = await local(t, 'live')
    const controller = new AbortController()
    const seen: string[] = []
    await assert.rejects(answer(input, {
      signal: controller.signal,
      onText: async delta => {
        seen.push(delta)
        if (mode === 'denied') throw new Error('permission revoked')
        controller.abort()
        await new Promise<never>(() => {})
      },
    }), mode === 'abort' ? { name: 'AbortError' } : { message: '受管助手未能完成本轮回答，请稍后重试' })
    await closed
    assert.deepEqual(seen, ['按最新制度，'])
    assert.equal(requests.length, 1)
  })
}

test('官方 SDK 取消后清理本轮目录，下一轮只向回环端点发送自己的资料',
  { skip, timeout: 12_000 }, async t => {
    const { answer, closed, requests } = await local(t, 'live')
    const root = await mkdtemp(join(tmpdir(), 'r1-dsh-'))
    const previous = process.env.TMPDIR
    process.env.TMPDIR = root
    const controller = new AbortController()
    try {
      await assert.rejects(answer({ ...input, text: 'R1_FIRST', history: [], sources: [] }, {
        signal: controller.signal, onText: async () => controller.abort(),
      }), { name: 'AbortError', message: '已取消回答' })
      await closed
      assert.deepEqual(await readdir(root), [])
      const result = await answer({ ...input, text: 'R1_SECOND', history: [], sources: [] })
      assert.deepEqual(result, { text: '按最新制度，当前为 8 天 [1]。' })
      assert.deepEqual(await readdir(root), [])
      assert.equal(requests.length, 2)
      assert.ok(requests[0].session && requests[1].session && requests[0].session !== requests[1].session)
      for (const [index, question] of ['R1_FIRST', 'R1_SECOND'].entries()) {
        const request = requests[index]
        assert.equal(request.url, '/v1/messages')
        assert.equal(request.hasCredential, false)
        const text = request.body.messages[0].content[0].text
        assert.doesNotMatch(text, new RegExp(index ? 'R1_FIRST' : 'R1_SECOND'))
        assert.equal(JSON.parse(text.split('\n').at(-1)!).question, question)
      }
    } finally {
      if (previous === undefined) delete process.env.TMPDIR
      else process.env.TMPDIR = previous
      await rm(root, { recursive: true, force: true })
    }
  })

test('共用官方 SDK 执行单元的网关路由在硬清理失败后零启动、零出站',
  { skip, timeout: 12_000 }, async t => {
    const endpoint = await local(t, 'ok')
    const root = await mkdtemp(join(tmpdir(), 'r1-gateway-held-'))
    const previous = process.env.TMPDIR
    process.env.TMPDIR = root
    const originalSpawn = childProcess.spawn
    const originalKill = process.kill
    const children: number[] = []
    const spawn = t.mock.method(childProcess, 'spawn', (command: string, args: string[], options: SpawnOptions) => {
      const child = originalSpawn(command, args, options)
      if (options.detached && args[0]?.endsWith('/gateway/child.mjs')) children.push(child.pid!)
      return child
    })
    syncBuiltinESMExports()
    const kill = t.mock.method(process, 'kill', (pid: number, signal: NodeJS.Signals | number) => {
      if (signal === 'SIGKILL' && pid === -children[0]) {
        throw Object.assign(new Error('SISPACE_R1_SYNTHETIC_SECRET'), { code: 'EPERM' })
      }
      return originalKill(pid, signal)
    })
    const makeAnswer = (model: string) => configureModels({
      SISPACE_MODEL: model, SISPACE_MESSAGES_URL: endpoint.apiEndpoint, SISPACE_MODEL_KEY_FILE: endpoint.keyFile,
    })!.answer
    const control = { signal: new AbortController().signal, tenantId: 'north' }
    try {
      const answer = makeAnswer('deepseek-v4-flash')
      const paused = { message: '受管助手已暂停，请联系管理员核对并恢复' }
      await assert.rejects(answer(input, control), paused)
      assert.equal(endpoint.requests.length, 1)
      assert.equal(children.length, 1)
      assert.equal((await readdir(root)).length, 1)
      await assert.rejects(answer(input, control), paused)
      await assert.rejects(makeAnswer('different-model')(input, control), paused)
      assert.equal(endpoint.requests.length, 1)
      assert.equal(children.length, 1)
      assert.equal(kill.mock.callCount(), 1)
      assert.match((await endpoint.answer(input)).text, /8 天/)
      assert.equal(endpoint.requests.length, 2)
      assert.equal((await readdir(root)).length, 1)
    } finally {
      kill.mock.restore()
      spawn.mock.restore()
      syncBuiltinESMExports()
      if (previous === undefined) delete process.env.TMPDIR
      else process.env.TMPDIR = previous
      await rm(root, { recursive: true, force: true })
    }
  })
