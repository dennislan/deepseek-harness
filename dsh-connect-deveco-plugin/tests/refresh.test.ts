/**
 * Behaviour tests for the gateway token refresh exchange and the automatic
 * token supply built on it.
 *
 * The fixtures simulate the endpoint exactly as the CLI binary issues it and
 * the live gateway answers it: `GET /authrouter/auth/api/jwToken/check` with
 * `refresh: true` / `jwtToken` request headers, answering
 * `{status, userInfo: {accessToken, refreshToken?}}`. Store fixtures build
 * real AES-256-GCM envelopes with the same layout the CLI writes.
 */

import { createCipheriv, randomBytes } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { DevecoApiError } from '../src/api.ts'
import { resolveJwtCredential } from '../src/credentials.ts'
import type { DevecoEnvironment, SealedEnvelope } from '../src/credentials.ts'
import { isTokenRejectedError, refreshAccessToken, DevecoRefreshError } from '../src/refresh.ts'
import { createTokenSource } from '../src/token-source.ts'

/** An in-memory environment backed by a path-to-bytes map. */
function environment(files: Record<string, Buffer | string>): DevecoEnvironment {
  return {
    homeDir: '/home/tester',
    platform: 'darwin',
    readTextFile: async (path: string) => {
      const value = files[path]
      if (value === undefined) return undefined
      return Buffer.isBuffer(value) ? value.toString('utf8') : value
    },
    readBinaryFile: async (path: string) => {
      const value = files[path]
      if (value === undefined) return undefined
      return Buffer.isBuffer(value) ? value : Buffer.from(value, 'utf8')
    },
  }
}

/** Capture the refresh exchange request and answer a canned body. */
function refreshFetch(response: unknown, capture: { headers?: Record<string, string>; url?: string } = {}): typeof fetch {
  return async (input, init) => {
    capture.url = String(input)
    capture.headers = Object.fromEntries(new Headers(init?.headers).entries())
    return new Response(JSON.stringify(response), { status: 200 })
  }
}

describe('refreshAccessToken', () => {
  it('sends the exchange the CLI issues: refresh:true and jwtToken headers', async () => {
    const capture: { headers?: Record<string, string>; url?: string } = {}
    await refreshAccessToken('jwt-a.b.c', {
      baseUrl: 'https://gw.example',
      fetchImpl: refreshFetch({ status: true, userInfo: { accessToken: 'fresh' } }, capture),
    })
    expect(capture.url).toBe('https://gw.example/authrouter/auth/api/jwToken/check')
    expect(capture.headers?.refresh).toBe('true')
    expect(capture.headers?.jwttoken).toBe('jwt-a.b.c')
  })

  it('returns the fresh opaque chat token and a rotated refresh token', async () => {
    const refreshed = await refreshAccessToken('jwt', {
      fetchImpl: refreshFetch({ status: true, userInfo: { accessToken: 'fresh-token', refreshToken: 'rotated' } }),
    })
    expect(refreshed.accessToken).toBe('fresh-token')
    expect(refreshed.refreshToken).toBe('rotated')
  })

  it('carries the account facts decoded from the exchanged JWT', async () => {
    const payload = Buffer.from(JSON.stringify({ userName: 'Tester', userId: '42', exp: 1_700_000_000 })).toString('base64url')
    const refreshed = await refreshAccessToken(`header.${payload}.signature`, {
      fetchImpl: refreshFetch({ status: true, userInfo: { accessToken: 'fresh' } }),
    })
    expect(refreshed.account).toEqual({ userName: 'Tester', userId: '42' })
  })

  it('raises REJECTED when the gateway answers status:false', async () => {
    await expect(refreshAccessToken('jwt', {
      fetchImpl: refreshFetch({ status: false, userInfo: {} }),
    })).rejects.toMatchObject({ name: 'DevecoRefreshError', code: 'REJECTED' })
  })

  it('raises MALFORMED when a status:true response carries no token', async () => {
    await expect(refreshAccessToken('jwt', {
      fetchImpl: refreshFetch({ status: true, userInfo: {} }),
    })).rejects.toMatchObject({ code: 'MALFORMED' })
  })

  it('raises TRANSPORT on a non-200 response', async () => {
    await expect(refreshAccessToken('jwt', {
      fetchImpl: async () => new Response('gateway down', { status: 503 }),
    })).rejects.toMatchObject({ code: 'TRANSPORT' })
  })
})

describe('isTokenRejectedError', () => {
  it('matches the gateway in-band authentication failures raised as status 401', () => {
    expect(isTokenRejectedError(new DevecoApiError(401, 'rejected', 4016))).toBe(true)
    expect(isTokenRejectedError(new DevecoApiError(401, 'unauthenticated', 5002))).toBe(true)
    expect(isTokenRejectedError(new DevecoApiError(502, 'quota exceeded', 7777))).toBe(false)
    expect(isTokenRejectedError(new Error('connect ECONNREFUSED'))).toBe(false)
  })
})

/**
 * Seal plaintext into the envelope layout the CLI writes.
 * @param plaintext - bytes to encrypt.
 * @param key - 32-byte key.
 * @returns the sealed layer.
 */
function seal(plaintext: Buffer, key: Buffer): { envelope: SealedEnvelope; plaintext: Buffer } {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()])
  return {
    plaintext,
    envelope: {
      version: 1,
      algorithm: 'aes-256-gcm',
      ciphertext: ciphertext.toString('base64'),
      iv: iv.toString('base64'),
      authTag: cipher.getAuthTag().toString('base64'),
      timeStamp: 1_700_000_000_000,
    },
  }
}

/**
 * Build a full installation: KEK, DEK, an auth.json chat token with an expiry,
 * and a session JWT in token.enc, exactly as the CLI lays the files out.
 * @param options - the chat token, its expiry, and the session JWT.
 * @returns the file map.
 */
function realInstallation(options: { chatToken: string; jwtToken: string; expiresAtMs: number }): Record<string, Buffer | string> {
  const kek = randomBytes(32)
  const dek = randomBytes(32)
  const dekLayer = seal(dek, kek)
  const authLayer = seal(Buffer.from(options.chatToken, 'utf8'), dek)
  const jwtLayer = seal(Buffer.from(options.jwtToken, 'utf8'), dek)
  return {
    '/home/tester/.config/deveco/keys/kek-v1.bin': kek,
    '/home/tester/.config/deveco/token.dek': JSON.stringify({
      version: 1,
      algorithm: 'aes-256-gcm',
      kekId: 'kek-v1',
      encryptedDek: dekLayer.envelope.ciphertext,
      iv: dekLayer.envelope.iv,
      authTag: dekLayer.envelope.authTag,
      timeStamp: 1_700_000_000_000,
    }),
    '/home/tester/.config/deveco/token.enc': JSON.stringify({ ...jwtLayer.envelope, timeStamp: 1_700_000_000_000 }),
    '/home/tester/.local/share/deveco/auth.json': JSON.stringify({
      deveco: {
        type: 'oauth',
        access: { ...authLayer.envelope, timeStamp: 1_800_000_000_000 },
        refresh: { version: 1, algorithm: 'aes-256-gcm', ciphertext: '', iv: authLayer.envelope.iv, authTag: authLayer.envelope.authTag },
        expires: options.expiresAtMs,
      },
    }),
  }
}

/** Swap global fetch for a canned response and restore it afterwards. */
async function withFetch(response: unknown, run: (exchanges: string[]) => Promise<void>): Promise<void> {
  const exchanges: string[] = []
  const previousFetch = globalThis.fetch
  globalThis.fetch = (async (input: unknown) => {
    exchanges.push(String(input))
    return new Response(JSON.stringify(response), { status: 200 })
  }) as typeof fetch
  try {
    await run(exchanges)
  } finally {
    globalThis.fetch = previousFetch
  }
}

describe('createTokenSource', () => {
  it('serves the stored token while it is fresh, without any exchange', async () => {
    const files = realInstallation({ chatToken: 'live', jwtToken: 'jwt', expiresAtMs: Date.now() + 3_600_000 })
    await withFetch({ status: true, userInfo: { accessToken: 'should-not-be-used' } }, async () => {
      const source = createTokenSource({ env: environment(files) })
      expect(await source.resolveToken()).toBe('live')
    })
  })

  it('exchanges the JWT when the stored token is expired, and memoizes the result', async () => {
    const files = realInstallation({ chatToken: 'expired', jwtToken: 'jwt-x.y.z', expiresAtMs: Date.now() - 1_000 })
    await withFetch({ status: true, userInfo: { accessToken: 'fresh-token' } }, async exchanges => {
      const source = createTokenSource({ env: environment(files) })
      const first = await source.resolveToken()
      const second = await source.resolveToken()
      expect(first).toBe('fresh-token')
      expect(second).toBe('fresh-token')
      expect(exchanges).toHaveLength(1)
    })
  })

  it('prefers the exchange when the stored token expires within the margin', async () => {
    const files = realInstallation({ chatToken: 'about-to-expire', jwtToken: 'jwt-x.y.z', expiresAtMs: Date.now() + 10_000 })
    await withFetch({ status: true, userInfo: { accessToken: 'fresh-token' } }, async () => {
      const source = createTokenSource({ env: environment(files) })
      expect(await source.resolveToken()).toBe('fresh-token')
    })
  })

  it('falls back to the expiring stored token when the exchange fails', async () => {
    const files = realInstallation({ chatToken: 'expiring-but-usable', jwtToken: 'jwt-x.y.z', expiresAtMs: Date.now() - 1_000 })
    const env = environment(files)
    const previousFetch = globalThis.fetch
    globalThis.fetch = (async () => new Response(JSON.stringify({ status: false }), { status: 200 })) as typeof fetch
    try {
      const warnings: string[] = []
      const source = createTokenSource({ env, onWarning: message => warnings.push(message) })
      expect(await source.resolveToken()).toBe('expiring-but-usable')
      expect(warnings).toHaveLength(1)
    } finally {
      globalThis.fetch = previousFetch
    }
  })

  it('reads the JWT from the store the same way the exchange will', async () => {
    const files = realInstallation({ chatToken: 'chat', jwtToken: 'the-session-jwt', expiresAtMs: Date.now() })
    const jwt = await resolveJwtCredential(environment(files))
    expect(jwt.jwtToken).toBe('the-session-jwt')
    expect(jwt.sourcePath).toBe('/home/tester/.config/deveco/token.enc')
  })
})
