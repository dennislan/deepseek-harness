/**
 * Gateway token refresh for the DevEco Code route.
 *
 * The access token the chat and catalog routes accept is a short-lived opaque
 * value: `auth.json` records its expiry (`expires`, epoch milliseconds, about
 * 30 minutes) and carries a `refresh` envelope beside the `access` one. When
 * the token expires, the gateway stops accepting it with the in-band
 * `4016 invalid accessToken` failure while the transport still answers HTTP
 * 200, so a "no content" turn is what a stale credential looks like.
 *
 * The refresh exchange the CLI itself performs was recovered from the `deveco`
 * binary and verified against the live gateway: the JWT stored in
 * `<configDir>/token.enc` is presented to
 * `GET {base}/authrouter/auth/api/jwToken/check` with the request headers
 * `refresh: true` and `jwtToken: <jwt>`, and a healthy session answers
 * `{status: true, userInfo: {accessToken, refreshToken?}}` whose
 * `accessToken` is a fresh opaque chat token the gateway accepts immediately.
 * A rejected JWT answers `status: false`, which is unrecoverable without an
 * interactive `deveco providers login` (the login flow opens a browser and
 * waits for an OAuth callback, so it cannot be driven headlessly).
 *
 * This module is transport-only: it never writes a store, so the CLI's own
 * files stay authoritative and any parallel CLI session is unaffected.
 *
 * @module dsh-connect-deveco/refresh
 */

import { DevecoApiError } from './api.ts'
import { decodeAccount } from './credentials.ts'

/** Path of the token-check (and refresh) route under the gateway origin. */
export const JWT_TOKEN_CHECK_PATH = '/authrouter/auth/api/jwToken/check'

/** The refresh exchange returned a usable token. */
export interface RefreshedToken {
  /** Opaque chat token to send as `Authorization: Bearer <access>`. */
  readonly accessToken: string
  /** Refresh token the gateway rotated, when the response carried one. */
  readonly refreshToken?: string
  /** Account facts decoded from the JWT that was exchanged, when readable. */
  readonly account?: {
    readonly userName?: string
    readonly userId?: string
  }
}

/** Raised when the gateway refuses to refresh, distinguishing why. */
export class DevecoRefreshError extends Error {
  /** Stable reason: the session is gone and only an interactive login can recover it. */
  readonly code: 'REJECTED' | 'MALFORMED' | 'TRANSPORT'

  /**
   * @param code - stable failure reason.
   * @param message - operator-facing explanation.
   */
  constructor(code: 'REJECTED' | 'MALFORMED' | 'TRANSPORT', message: string) {
    super(message)
    this.name = 'DevecoRefreshError'
    this.code = code
  }
}

/**
 * Exchange the stored JWT for a fresh chat token.
 *
 * The gateway distinguishes the two request kinds by the `refresh` header on
 * the same route: `false` validates a token in place, `true` rotates it. Only
 * the rotating exchange is issued here; a validation probe belongs to the CLI.
 *
 * @param jwtToken - the JWT read from `<configDir>/token.enc`.
 * @param options - gateway origin, timeout, cancellation, and fetch override.
 * @returns the fresh chat token and any rotated refresh token.
 */
export async function refreshAccessToken(
  jwtToken: string,
  options: { baseUrl?: string; timeoutMs?: number; signal?: AbortSignal; fetchImpl?: typeof fetch } = {},
): Promise<RefreshedToken> {
  const base = (options.baseUrl ?? 'https://cn.devecostudio.huawei.com').replace(/\/+$/, '')
  const doFetch = options.fetchImpl ?? fetch
  const controller = new AbortController()
  const timer = options.timeoutMs !== undefined ? setTimeout(() => controller.abort(), options.timeoutMs) : undefined
  const onAbort = (): void => controller.abort()
  options.signal?.addEventListener('abort', onAbort, { once: true })
  let response: Response
  try {
    response = await doFetch(`${base}${JWT_TOKEN_CHECK_PATH}`, {
      method: 'GET',
      headers: { refresh: 'true', jwtToken },
      signal: controller.signal,
    })
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    throw new DevecoRefreshError('TRANSPORT', `Could not reach the DevEco Code token refresh endpoint at ${base}: ${reason}`)
  } finally {
    if (timer !== undefined) clearTimeout(timer)
    options.signal?.removeEventListener('abort', onAbort)
  }

  if (response.status !== 200) {
    throw new DevecoRefreshError('TRANSPORT', `DevEco Code token refresh endpoint responded HTTP ${response.status}`)
  }
  let payload: unknown
  try {
    payload = await response.json()
  } catch {
    throw new DevecoRefreshError('MALFORMED', 'DevEco Code token refresh response is not JSON')
  }
  if (typeof payload !== 'object' || payload === null) {
    throw new DevecoRefreshError('MALFORMED', 'DevEco Code token refresh response is not an object')
  }
  const body = payload as Record<string, unknown>
  if (body.status !== true) {
    throw new DevecoRefreshError(
      'REJECTED',
      'DevEco Code refused the token refresh (the stored login session is no longer valid). Sign in again with `deveco providers login`.',
    )
  }
  const userInfo = body.userInfo
  if (typeof userInfo !== 'object' || userInfo === null) {
    throw new DevecoRefreshError('MALFORMED', 'DevEco Code token refresh response carries no userInfo')
  }
  const info = userInfo as Record<string, unknown>
  const accessToken = info.accessToken
  if (typeof accessToken !== 'string' || accessToken.length === 0) {
    throw new DevecoRefreshError('MALFORMED', 'DevEco Code token refresh response carries no accessToken')
  }
  const refreshToken = info.refreshToken
  const account = decodeAccount(jwtToken)
  return {
    accessToken,
    ...(typeof refreshToken === 'string' && refreshToken.length > 0 ? { refreshToken } : {}),
    ...(account !== undefined
      ? {
        account: {
          ...(account.userName !== undefined ? { userName: account.userName } : {}),
          ...(account.userId !== undefined ? { userId: account.userId } : {}),
        },
      }
      : {}),
  }
}

/**
 * Recognise the gateway failures that a fresh token would repair.
 *
 * The gateway reports authentication failures inside an HTTP 200 body
 * (`errorCode 4016 "invalid accessToken"`, `errorCode 5002 "authorization is
 * null"`), and `toApiError`/`applicationError` raise both as
 * {@link DevecoApiError} with status 401 while the transport said success.
 * Only those are worth a refresh attempt; an expired-JWT refresh also fails,
 * so an unauthenticated-looking transport error is treated the same way.
 *
 * @param error - the failure a gateway call raised.
 * @returns true when retrying with a refreshed token could succeed.
 */
export function isTokenRejectedError(error: unknown): boolean {
  if (error instanceof DevecoApiError) {
    if (error.status === 401) return true
    return error.errorCode === 4016 || error.errorCode === 5002
  }
  return false
}
