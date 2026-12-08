import { describe, expect, it } from 'vitest'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import { OpenCodeAdapter, toLlmError } from '../src/adapter.ts'
import { OpenCodeApiError } from '../src/api.ts'
import type { ClientIdentity, OpenCodeModel } from '../src/api.ts'

/** One advertised model the tests resolve. */
const MODEL: OpenCodeModel = {
  id: 'free-model',
  name: 'Free Model',
  reasoning: true,
  toolCall: true,
  contextWindow: 200000,
  maxTokens: 32000,
  inputModalities: ['text', 'image'],
  free: true,
  reasoningEffort: { levels: ['low', 'high'], defaultLevel: 'high' },
}

/**
 * Build a Server-Sent Events body from chunk objects.
 * @param chunks - the payloads to encode.
 * @param terminator - whether to append the `[DONE]` sentinel.
 * @returns the encoded body.
 */
function sse(chunks: readonly unknown[], terminator = true): string {
  const frames = chunks.map(chunk => `data: ${JSON.stringify(chunk)}\n\n`)
  if (terminator) frames.push('data: [DONE]\n\n')
  return frames.join('')
}

/**
 * Build an adapter whose gateway answers with a fixed SSE body.
 * @param body - the response body.
 * @param status - the HTTP status to answer with.
 * @param contentType - the response content type.
 * @returns the adapter and a record of the captured request.
 */
function adapterWith(
  body: string,
  status = 200,
  contentType = 'text/event-stream',
  inlineReasoning = false,
): { adapter: OpenCodeAdapter; request: () => { body: Record<string, unknown>; headers: Record<string, string> } } {
  let captured: { body: Record<string, unknown>; headers: Record<string, string> } = { body: {}, headers: {} }
  const fetchImpl = (async (_url: string, init?: RequestInit) => {
    const headers: Record<string, string> = {}
    new Headers(init?.headers).forEach((value, key) => {
      headers[key] = value
    })
    captured = { body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>, headers }
    return new Response(new TextEncoder().encode(body), { status, headers: { 'content-type': contentType } })
  }) as unknown as typeof fetch
  const adapter = new OpenCodeAdapter({
    registryKey: 'opencode',
    displayName: 'OpenCode Free',
    client: 'cli',
    clientVersion: 'latest',
    accessToken: 'public',
    projectKey: '/work',
    listCatalog: async () => [MODEL],
    baseUrl: 'https://example.test/inference/openai/v1',
    fetchImpl,
    inlineReasoning,
  })
  return { adapter, request: () => captured }
}

/**
 * Build an adapter that splits inline `</think>` reasoning out of `content`.
 * @returns the adapter and a record of the captured request.
 */
function inlineAdapter(): ReturnType<typeof adapterWith> {
  return adapterWith(
    sse([{ choices: [{ delta: { content: 'figuring</think>the answer' }, finish_reason: 'stop' }] }]),
    200,
    'text/event-stream',
    true,
  )
}

/**
 * Collect every chunk a stream yields.
 * @param adapter - the adapter under test.
 * @param options - the request to stream.
 * @returns the chunks, in order.
 */
async function collect(adapter: OpenCodeAdapter, options: GenerateOptions): Promise<StreamChunk[]> {
  const chunks: StreamChunk[] = []
  for await (const chunk of adapter.stream(options)) chunks.push(chunk)
  return chunks
}

/** A minimal request against the test model. */
const BASE: GenerateOptions = {
  provider: 'opencode',
  model: 'free-model',
  messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
}

describe('OpenCodeAdapter metadata', () => {
  it('describes its route', () => {
    const { adapter } = adapterWith('')
    expect(adapter.providerInfo('opencode')).toEqual({ id: 'opencode', name: 'OpenCode Free' })
  })

  it('advertises catalog models', async () => {
    const { adapter } = adapterWith('')
    const models = await adapter.listModels('opencode')
    expect(models).toEqual([{
      provider: 'opencode',
      id: 'free-model',
      name: 'Free Model',
      inputModalities: ['text', 'image'],
    }])
  })

  it('resolves capacity and reasoning metadata', async () => {
    const { adapter } = adapterWith('')
    const resolved = await adapter.resolveModel('opencode', 'free-model')
    expect(resolved.context).toEqual({ contextWindow: 200000 })
    expect(resolved.defaultMaxTokens).toBe(32000)
    expect(resolved.reasoning?.efforts.map(effort => effort.id)).toEqual(['low', 'high'])
    expect(resolved.reasoning?.defaultEffort).toBe('high')
  })

  it('resolves an unknown model to a conservative floor', async () => {
    const { adapter } = adapterWith('')
    const resolved = await adapter.resolveModel('opencode', 'mystery')
    expect(resolved.context).toEqual({ contextWindow: 32768 })
    expect(resolved.defaultMaxTokens).toBe(8192)
  })
})

describe('OpenCodeAdapter request assembly', () => {
  it('sends the public token and the client identity headers', async () => {
    const { adapter, request } = adapterWith(sse([{ choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }] }]))
    await collect(adapter, BASE)
    const headers = request().headers
    expect(headers['authorization']).toBe('Bearer public')
    expect(headers['x-opencode-client']).toBe('cli')
    expect(headers['user-agent']).toBe('opencode/latest/cli')
    expect(headers['x-opencode-session']).toMatch(/^ses_/)
    expect(headers['x-opencode-project']).toMatch(/^[0-9a-f]{40}$/)
  })

  it('sends a streaming OpenAI-compatible body', async () => {
    const { adapter, request } = adapterWith(sse([{ choices: [{ delta: { content: 'ok' } }] }]))
    await collect(adapter, {
      ...BASE,
      system: 'be terse',
      maxTokens: 100,
      temperature: 0.2,
      tools: [{ name: 'read', description: 'read a file', parameters: { type: 'object' } }],
    })
    const body = request().body
    expect(body.model).toBe('free-model')
    expect(body.stream).toBe(true)
    expect(body.stream_options).toEqual({ include_usage: true })
    expect(body.max_completion_tokens).toBe(100)
    expect(body.temperature).toBe(0.2)
    expect((body.messages as { role: string }[])[0]).toEqual({ role: 'system', content: 'be terse' })
    expect((body.tools as unknown[]).length).toBe(1)
  })

  it('projects a tool result back onto the wire format', async () => {
    const { adapter, request } = adapterWith(sse([{ choices: [{ delta: { content: 'ok' } }] }]))
    await collect(adapter, {
      ...BASE,
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'read it' }] },
        {
          role: 'assistant',
          content: [{
            type: 'tool-call',
            id: 'call_1' as never,
            name: 'read',
            arguments: '{"path":"a"}',
          }],
        },
        { role: 'tool', toolCallId: 'call_1' as never, content: [{ type: 'text', text: 'body' }] },
      ],
    })
    const messages = request().body.messages as Record<string, unknown>[]
    expect(messages[1]).toEqual({
      role: 'assistant',
      content: null,
      tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'read', arguments: '{"path":"a"}' } }],
    })
    expect(messages[2]).toEqual({ role: 'tool', tool_call_id: 'call_1', content: 'body' })
  })
})

describe('OpenCodeAdapter streaming', () => {
  it('streams text as one closed block', async () => {
    const { adapter } = adapterWith(sse([
      { id: 'resp-1', choices: [{ delta: { content: 'he' } }] },
      { choices: [{ delta: { content: 'llo' }, finish_reason: 'stop' }] },
    ]))
    const chunks = await collect(adapter, BASE)
    expect(chunks).toEqual([
      { type: 'block-start', index: 0, blockType: 'text' },
      { type: 'text-delta', index: 0, text: 'he' },
      { type: 'text-delta', index: 0, text: 'llo' },
      { type: 'block-end', index: 0, block: { type: 'text', text: 'hello' } },
      { type: 'finish', reason: { kind: 'stop' }, replayState: { response: { id: 'resp-1' }, blocks: [] } },
    ])
  })

  it('separates a reasoning field into its own block before text', async () => {
    const { adapter } = adapterWith(sse([
      { choices: [{ delta: { reasoning_content: 'thinking' } }] },
      { choices: [{ delta: { content: 'answer' }, finish_reason: 'stop' }] },
    ]))
    const chunks = await collect(adapter, BASE)
    expect(chunks).toEqual([
      { type: 'block-start', index: 0, blockType: 'reasoning' },
      { type: 'reasoning-delta', index: 0, text: 'thinking' },
      { type: 'block-end', index: 0, block: { type: 'reasoning', text: 'thinking' } },
      { type: 'block-start', index: 1, blockType: 'text' },
      { type: 'text-delta', index: 1, text: 'answer' },
      { type: 'block-end', index: 1, block: { type: 'text', text: 'answer' } },
      { type: 'finish', reason: { kind: 'stop' }, replayState: { response: { id: null }, blocks: [] } },
    ])
  })

  it('leaves inline terminator text alone by default', async () => {
    const { adapter } = adapterWith(sse([
      { choices: [{ delta: { content: 'figuring</think>the answer' }, finish_reason: 'stop' }] },
    ]))
    const chunks = await collect(adapter, BASE)
    const kinds = chunks.filter(chunk => chunk.type === 'block-start').map(chunk => chunk.blockType)
    expect(kinds).toEqual(['text'])
    expect(chunks.find(chunk => chunk.type === 'block-end'))
      .toEqual({ type: 'block-end', index: 0, block: { type: 'text', text: 'figuring</think>the answer' } })
  })

  it('splits inline terminator reasoning when the option is on', async () => {
    const { adapter } = inlineAdapter()
    const chunks = await collect(adapter, BASE)
    expect(chunks.filter(chunk => chunk.type === 'block-start').map(chunk => chunk.blockType))
      .toEqual(['reasoning', 'text'])
  })

  it('assembles tool-call fragments into one complete block', async () => {
    const { adapter } = adapterWith(sse([
      { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_1', function: { name: 'read', arguments: '{"pa' } }] } }] },
      { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: 'th":"a"}' } }] }, finish_reason: 'tool_calls' }] },
    ]))
    const chunks = await collect(adapter, BASE)
    const end = chunks.find(chunk => chunk.type === 'block-end')
    expect(end).toEqual({
      type: 'block-end',
      index: 0,
      block: { type: 'tool-call', id: 'call_1', name: 'read', arguments: '{"path":"a"}' },
    })
    const finish = chunks.at(-1)
    expect(finish).toEqual({
      type: 'finish',
      reason: { kind: 'tool-calls' },
      replayState: { response: { id: null }, blocks: [] },
    })
  })

  it('gives a call with no arguments an empty argument object', async () => {
    const { adapter } = adapterWith(sse([
      { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_1', function: { name: 'ping' } }] } }] },
    ]))
    const chunks = await collect(adapter, BASE)
    const end = chunks.find(chunk => chunk.type === 'block-end')
    expect(end).toMatchObject({ block: { arguments: '{}' } })
  })

  it('reports usage before finishing', async () => {
    const { adapter } = adapterWith(sse([
      { choices: [{ delta: { content: 'x' }, finish_reason: 'stop' }] },
      { choices: [], usage: { prompt_tokens: 10, completion_tokens: 2 } },
    ]))
    const chunks = await collect(adapter, BASE)
    expect(chunks.at(-2)).toEqual({
      type: 'usage',
      usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12 },
    })
    expect(chunks.at(-1)?.type).toBe('finish')
  })

  it('maps a length stop reason to max-tokens', async () => {
    const { adapter } = adapterWith(sse([{ choices: [{ delta: { content: 'x' }, finish_reason: 'length' }] }]))
    const chunks = await collect(adapter, BASE)
    expect(chunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'max-tokens' } })
  })

  it('fails loudly when the gateway sends no content', async () => {
    const { adapter } = adapterWith(sse([]))
    await expect(collect(adapter, BASE)).rejects.toMatchObject({ code: 'EMPTY_RESPONSE' })
  })

  it('turns a metered allowance into a retryable rate-limit error', async () => {
    const { adapter } = adapterWith(
      JSON.stringify({ type: 'error', error: { type: 'FreeUsageLimitError', message: 'Free usage limit reached.' } }),
      429,
      'application/json',
    )
    await expect(collect(adapter, BASE)).rejects.toMatchObject({
      code: 'RATE_LIMIT',
      failure: { status: 429 },
    })
  })
})

describe('toLlmError', () => {
  it('classifies a metered allowance as a rate limit', () => {
    expect(toLlmError(new OpenCodeApiError(429, 'metered', 'FreeUsageLimitError', 5000))).toMatchObject({
      code: 'RATE_LIMIT',
      failure: { status: 429, providerRetryAfterMs: 5000 },
    })
  })

  it('classifies a rejected credential as an auth failure', () => {
    expect(toLlmError(new OpenCodeApiError(401, 'nope'))).toMatchObject({ code: 'AUTH' })
    expect(toLlmError(new OpenCodeApiError(403, 'nope'))).toMatchObject({ code: 'AUTH' })
  })

  it('classifies a transport failure and an upstream fault', () => {
    expect(toLlmError(new OpenCodeApiError(0, 'offline'))).toMatchObject({ code: 'TRANSPORT' })
    expect(toLlmError(new OpenCodeApiError(500, 'boom'))).toMatchObject({ code: 'SERVER' })
    expect(toLlmError(new OpenCodeApiError(400, 'bad'))).toMatchObject({ code: 'INVALID_REQUEST' })
  })

  it('passes an existing harness error through unchanged', () => {
    const error = toLlmError(new OpenCodeApiError(500, 'boom'))
    expect(toLlmError(error)).toBe(error)
  })

  it('omits a status the harness would reject', () => {
    const error = toLlmError(Object.assign(new Error('weird'), { status: 99 }))
    expect(error.failure.status).toBeUndefined()
  })
})
