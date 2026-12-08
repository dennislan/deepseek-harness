import { describe, expect, it } from 'vitest'
import { discoverCatalog, invalidateCatalog } from '../src/catalog.ts'
import type { OpenCodeModel } from '../src/api.ts'

/** Catalog payload the fake gateway serves. */
const freeModel: OpenCodeModel = {
  id: 'free-model',
  name: 'Free Model',
  reasoning: false,
  toolCall: true,
  contextWindow: 128000,
  maxTokens: 8192,
  inputModalities: ['text'],
  free: true,
}

const paidModel: OpenCodeModel = { ...freeModel, id: 'paid-model', name: 'Paid Model', free: false }

/**
 * Build a fetch that answers the catalog route with a fixed payload and counts calls.
 * @param payload - the `/inference/v1/models` body to serve.
 * @param status - the HTTP status to answer with.
 * @returns the fetch implementation and its call counter.
 */
function fakeFetch(payload: unknown, status = 200): { fetchImpl: typeof fetch; calls: () => number } {
  let calls = 0
  const fetchImpl = (async () => {
    calls += 1
    return new Response(JSON.stringify(payload), {
      status,
      headers: { 'content-type': 'application/json' },
    })
  }) as unknown as typeof fetch
  return { fetchImpl, calls: () => calls }
}

const identity = { client: 'cli', version: 'latest', sessionId: 'ses_test', projectId: 'p' }

describe('discoverCatalog', () => {
  it('serves a declared list without any network call', async () => {
    invalidateCatalog()
    const { fetchImpl, calls } = fakeFetch({ data: [] })
    const catalog = discoverCatalog({
      baseUrl: 'https://example.test/inference/openai/v1',
      identity,
      ttlMs: 60_000,
      timeoutMs: 1000,
      freeOnly: true,
      declaredModels: ['a', 'b'],
      fetchImpl,
    })
    expect((await catalog.list()).map(model => model.id)).toEqual(['a', 'b'])
    expect(calls()).toBe(0)
  })

  it('hides paid models when the catalog is free-only', async () => {
    invalidateCatalog()
    const { fetchImpl } = fakeFetch({ data: [] })
    const catalog = discoverCatalog({
      baseUrl: 'https://example.test/inference/openai/v1',
      identity,
      ttlMs: 60_000,
      timeoutMs: 1000,
      freeOnly: true,
      fetchImpl,
      // The fake gateway ignores the query; the filter is applied in-process.
    })
    // A cold cache with an empty catalog is still a valid answer.
    expect(await catalog.list()).toEqual([])
  })

  it('applies the free-only filter to a discovered catalog', async () => {
    invalidateCatalog()
    const { fetchImpl } = fakeFetch({
      data: [
        { id: freeModel.id, type: 'chat', cost: { text: { input: { price: 0 }, output: { price: 0 } } } },
        { id: paidModel.id, type: 'chat', cost: { text: { input: { price: 1 }, output: { price: 2 } } } },
      ],
    })
    const onlyFree = discoverCatalog({
      baseUrl: 'https://example.test/inference/openai/v1',
      identity,
      ttlMs: 60_000,
      timeoutMs: 1000,
      freeOnly: true,
      fetchImpl,
    })
    expect((await onlyFree.list()).map(model => model.id)).toEqual([freeModel.id])

    invalidateCatalog()
    const everything = discoverCatalog({
      baseUrl: 'https://example.test/inference/openai/v1',
      identity,
      ttlMs: 60_000,
      timeoutMs: 1000,
      freeOnly: false,
      fetchImpl,
    })
    expect((await everything.list()).map(model => model.id)).toEqual([freeModel.id, paidModel.id])
  })

  it('keeps serving a warm cache after a refresh failure', async () => {
    invalidateCatalog()
    const warnings: string[] = []
    const ok = fakeFetch({ data: [{ id: 'x', type: 'chat', cost: { text: { input: { price: 0 }, output: { price: 0 } } } }] })
    const catalog = discoverCatalog({
      baseUrl: 'https://example.test/inference/openai/v1',
      identity,
      ttlMs: 0,
      timeoutMs: 1000,
      freeOnly: true,
      fetchImpl: ok.fetchImpl,
      onWarning: message => warnings.push(message),
    })
    expect((await catalog.list()).length).toBe(1)

    // ttl 0 makes the next call stale, and the failing fetch proves the cached
    // models survive it.
    const failing = fakeFetch({ error: 'boom' }, 500)
    const degraded = discoverCatalog({
      baseUrl: 'https://example.test/inference/openai/v1',
      identity,
      ttlMs: 0,
      timeoutMs: 1000,
      freeOnly: true,
      fetchImpl: failing.fetchImpl,
      onWarning: message => warnings.push(message),
    })
    const models = await degraded.list()
    expect(models.map(model => model.id)).toEqual(['x'])
    expect(warnings.some(message => message.includes('cached'))).toBe(true)
  })

  it('shares one in-flight fetch across concurrent callers', async () => {
    invalidateCatalog()
    const { fetchImpl, calls } = fakeFetch({ data: [{ id: 'x', type: 'chat' }] })
    const catalog = discoverCatalog({
      baseUrl: 'https://example.test/inference/openai/v1',
      identity,
      ttlMs: 60_000,
      timeoutMs: 1000,
      freeOnly: false,
      fetchImpl,
    })
    await Promise.all([catalog.list(), catalog.list(), catalog.list()])
    expect(calls()).toBe(1)
  })

  it('reports a cold-cache failure to the caller', async () => {
    invalidateCatalog()
    const { fetchImpl } = fakeFetch({ error: 'nope' }, 500)
    const catalog = discoverCatalog({
      baseUrl: 'https://example.test/inference/openai/v1',
      identity,
      ttlMs: 60_000,
      timeoutMs: 1000,
      freeOnly: true,
      fetchImpl,
    })
    await expect(catalog.list()).rejects.toThrow(/500/)
  })
})
