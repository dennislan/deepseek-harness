import { describe, expect, it } from 'vitest'
import {
  catalogUrl,
  createSessionId,
  deriveProjectId,
  identityHeaders,
  parseChunkPayload,
  parseModelCatalog,
  parseRetryAfter,
  toModalities,
} from '../src/api.ts'

/**
 * A trimmed copy of the live `/inference/v1/models` payload: one free chat
 * model, one paid chat model, one image model, and a model without a cost
 * block.
 */
const CATALOG = {
  object: 'list',
  data: [
    {
      id: 'deepseek-v4.1-flash-free',
      object: 'model',
      type: 'chat',
      name: 'DeepSeek V4.1 Flash Free',
      family: 'deepseek-flash-free',
      modalities: { input: ['text', 'image/jpeg', 'image/png'], output: ['text'] },
      capabilities: {
        tools: { supported: true },
        reasoning: { supported: true, toggle: true, effort: ['low', 'high', 'max'] },
      },
      limit: { context: 200000, output: 32000 },
      cost: { text: { input: { price: 0 }, output: { price: 0 } } },
    },
    {
      id: 'glm-5.3',
      object: 'model',
      type: 'chat',
      name: 'GLM 5.3',
      modalities: { input: ['text'], output: ['text'] },
      capabilities: { tools: { supported: true }, reasoning: { supported: false } },
      limit: { context: 1048576, output: 131072 },
      cost: { text: { input: { price: 0.56 }, output: { price: 1.76 } } },
    },
    {
      id: 'gpt-image-2.5-sunburst',
      object: 'model',
      type: 'image',
      name: 'GPT Image',
      cost: { text: { input: { price: 0 }, output: { price: 0 } } },
    },
    {
      id: 'no-cost-model',
      object: 'model',
      type: 'chat',
      name: 'No Cost Data',
      limit: { context: 8192, output: 1024 },
    },
  ],
}

describe('parseModelCatalog', () => {
  it('flattens chat models and drops non-chat types', () => {
    const models = parseModelCatalog(CATALOG)
    expect(models.map(model => model.id)).toEqual(['deepseek-v4.1-flash-free', 'glm-5.3', 'no-cost-model'])
  })

  it('marks a model free only when both directions cost zero', () => {
    const models = parseModelCatalog(CATALOG)
    expect(models.find(model => model.id === 'deepseek-v4.1-flash-free')?.free).toBe(true)
    expect(models.find(model => model.id === 'glm-5.3')?.free).toBe(false)
    // A model with no cost block is not advertised as free: guessing would
    // surface a model the public token cannot call.
    expect(models.find(model => model.id === 'no-cost-model')?.free).toBe(false)
  })

  it('reads capabilities, limits, and modalities', () => {
    const models = parseModelCatalog(CATALOG)
    const free = models[0]!
    expect(free.toolCall).toBe(true)
    expect(free.reasoning).toBe(true)
    expect(free.contextWindow).toBe(200000)
    expect(free.maxTokens).toBe(32000)
    expect(free.inputModalities).toEqual(['text', 'image'])
    expect(free.reasoningEffort?.levels).toEqual(['low', 'high', 'max'])
    expect(free.reasoningEffort?.defaultLevel).toBeUndefined()
  })

  it('falls back to conservative limits for an entry without them', () => {
    const bare = parseModelCatalog({ data: [{ id: 'x', type: 'chat' }] })
    expect(bare[0]?.contextWindow).toBe(32768)
    expect(bare[0]?.maxTokens).toBe(8192)
    expect(bare[0]?.inputModalities).toEqual(['text'])
    expect(bare[0]?.name).toBe('x')
  })

  it('drops duplicate ids and entries without a usable id', () => {
    const models = parseModelCatalog({
      data: [
        { id: 'a', type: 'chat' },
        { id: 'a', type: 'chat' },
        { type: 'chat' },
        { id: '', type: 'chat' },
      ],
    })
    expect(models.map(model => model.id)).toEqual(['a'])
  })

  it('keeps a declared default effort only when it is selectable', () => {
    const withDefault = parseModelCatalog({
      data: [{
        id: 'a',
        type: 'chat',
        capabilities: { reasoning: { supported: true, effort: ['low', 'high'], default: { type: 'effort', value: 'high' } } },
      }],
    })
    expect(withDefault[0]?.reasoningEffort?.defaultLevel).toBe('high')

    const badDefault = parseModelCatalog({
      data: [{
        id: 'a',
        type: 'chat',
        capabilities: { reasoning: { supported: true, effort: ['low'], default: { type: 'effort', value: 'max' } } },
      }],
    })
    expect(badDefault[0]?.reasoningEffort?.defaultLevel).toBeUndefined()
  })

  it('treats a non-list payload as an empty catalog', () => {
    expect(parseModelCatalog(null)).toEqual([])
    expect(parseModelCatalog({ data: 'nope' })).toEqual([])
  })
})

describe('toModalities', () => {
  it('collapses MIME types onto the image modality', () => {
    expect(toModalities(['text', 'image/jpeg', 'image/png', 'audio/mpeg'])).toEqual(['text', 'image'])
  })

  it('declares text when the source declares nothing', () => {
    expect(toModalities([])).toEqual(['text'])
    expect(toModalities(['audio/mpeg'])).toEqual(['text'])
  })
})

describe('catalogUrl', () => {
  it('moves from the chat root up to the catalog route', () => {
    expect(catalogUrl('https://opencode.ai/inference/openai/v1'))
      .toBe('https://opencode.ai/inference/v1/models')
  })

  it('tolerates a trailing slash and a bare origin', () => {
    expect(catalogUrl('https://opencode.ai/inference/openai/v1/'))
      .toBe('https://opencode.ai/inference/v1/models')
    expect(catalogUrl('https://opencode.ai/inference')).toBe('https://opencode.ai/inference/v1/models')
  })
})

describe('identity', () => {
  it('mints a session id in the shape the gateway meters', () => {
    const id = createSessionId()
    expect(id).toMatch(/^ses_[0-9a-f]{48}$/)
    expect(createSessionId()).not.toBe(id)
  })

  it('derives a stable 40-hex project id', () => {
    const id = deriveProjectId('/Users/me/project')
    expect(id).toMatch(/^[0-9a-f]{40}$/)
    expect(deriveProjectId('/Users/me/project')).toBe(id)
    expect(deriveProjectId('/other')).not.toBe(id)
  })

  it('sends the identity under every header the client uses', () => {
    const headers = identityHeaders({
      client: 'cli',
      version: 'latest',
      sessionId: 'ses_abc',
      projectId: 'p40',
    })
    expect(headers['x-opencode-client']).toBe('cli')
    expect(headers['user-agent']).toBe('opencode/latest/cli')
    expect(headers['x-opencode-session']).toBe('ses_abc')
    expect(headers['x-opencode-session-id']).toBe('ses_abc')
    expect(headers['x-session-affinity']).toBe('ses_abc')
    expect(headers['x-session-id']).toBe('ses_abc')
    expect(headers['x-opencode-project']).toBe('p40')
  })
})

describe('parseRetryAfter', () => {
  it('reads the seconds form the gateway sends', () => {
    expect(parseRetryAfter('72388')).toBe(72_388_000)
    expect(parseRetryAfter('0')).toBe(0)
  })

  it('reads an HTTP date', () => {
    const at = new Date(Date.now() + 5000).toUTCString()
    const parsed = parseRetryAfter(at)
    expect(parsed).toBeGreaterThan(1000)
    expect(parsed).toBeLessThanOrEqual(6000)
  })

  it('reports nothing for an absent or unparsable value', () => {
    expect(parseRetryAfter(null)).toBeUndefined()
    expect(parseRetryAfter('')).toBeUndefined()
    expect(parseRetryAfter('later')).toBeUndefined()
  })
})

describe('parseChunkPayload', () => {
  it('reads a text delta and the finish reason', () => {
    expect(parseChunkPayload(JSON.stringify({
      id: 'chatcmpl-1',
      choices: [{ index: 0, delta: { content: 'hi' }, finish_reason: null }],
    }))).toEqual({ id: 'chatcmpl-1', content: 'hi' })
  })

  it('reads reasoning under either field name', () => {
    expect(parseChunkPayload(JSON.stringify({ choices: [{ delta: { reasoning_content: 'think' } }] }))
      ?.reasoning).toBe('think')
    expect(parseChunkPayload(JSON.stringify({ choices: [{ delta: { reasoning: 'think' } }] }))
      ?.reasoning).toBe('think')
  })

  it('reads tool-call fragments', () => {
    const chunk = parseChunkPayload(JSON.stringify({
      choices: [{
        delta: {
          tool_calls: [{ index: 0, id: 'call_1', function: { name: 'read', arguments: '{"pa' } }],
        },
      }],
    }))
    expect(chunk?.toolCalls).toEqual([{ index: 0, id: 'call_1', name: 'read', arguments: '{"pa' }])
  })

  it('reads usage counters', () => {
    const chunk = parseChunkPayload(JSON.stringify({
      choices: [{ delta: {} }],
      usage: { prompt_tokens: 12, completion_tokens: 3 },
    }))
    expect(chunk?.usage).toEqual({ promptTokens: 12, completionTokens: 3 })
  })

  it('ignores the sentinel and unparsable frames', () => {
    expect(parseChunkPayload('[DONE]')).toBeUndefined()
    expect(parseChunkPayload('not json')).toBeUndefined()
    expect(parseChunkPayload('   ')).toBeUndefined()
  })
})
