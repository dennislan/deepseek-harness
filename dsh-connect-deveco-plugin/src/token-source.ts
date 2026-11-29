/**
 * Token supply for the DevEco Code route: store reads, expiry handling, and
 * one automatic refresh path.
 *
 * The credential story has three layers, and a caller should never have to
 * know about more than the first:
 *
 * 1. The opaque chat token in `auth.json`, accepted by the gateway until its
 *    `expires` moment (about 30 minutes past issue).
 * 2. The JWT in `token.enc`, a longer-lived session token the gateway's
 *    refresh route accepts and rotates into a fresh chat token.
 * 3. An interactive `deveco providers login`, which opens a browser and waits
 *    for an OAuth callback — the only recovery when the JWT itself is
 *    rejected.
 *
 * Supply prefers the freshest usable store value and exchanges the JWT when
 * the stored token is missing, expired, or about to expire. It never shells
 * out to the CLI: the browser flow cannot be driven headlessly, and spawning
 * the CLI per request is the design this plugin exists to avoid. A successful
 * exchange is memoized in memory only; the CLI's stores stay authoritative,
 * so a `deveco providers login` in a terminal takes effect the next time the
 * memoized token is expired or the gateway rejects it.
 *
 * @module dsh-connect-deveco/token-source
 */

import { resolveCredential, resolveJwtCredential } from './credentials.ts'
import type { DevecoEnvironment } from './credentials.ts'
import { refreshAccessToken } from './refresh.ts'
import { homedir } from 'node:os'
import { join } from 'node:path'

/** Inputs the supplier needs beyond the credential stores. */
export interface TokenSourceOptions {
  /** Filesystem and platform facts; defaults to the real process. */
  env?: DevecoEnvironment
  /** Gateway origin the refresh exchange is sent to. */
  baseUrl?: string
  /** Credential-file overrides passed through to both readers. */
  authFile?: string
  /** Directory holding `auth.json`, when overridden in configuration. */
  dataDir?: string
  /** Directory holding `token.enc` and `keys/`, when overridden in configuration. */
  configDir?: string
  /** Per-attempt timeout for the refresh exchange. */
  requestTimeoutMs?: number
  /** Reports a refresh failure the operator should see; the caller still receives the thrown error. */
  onWarning?: (message: string) => void
}

/** The token supply interface the adapter consumes. */
export interface TokenSource {
  /**
   * The current usable token, refreshing when the stored one is missing,
   * expired, or about to expire. Concurrent callers share one attempt.
   */
  resolveToken: () => Promise<string>
  /**
   * Exchange the JWT for a fresh token regardless of memoized state. Called
   * after the gateway rejects a supplied token; the next
   * {@link TokenSource.resolveToken} serves the result.
   */
  forceRefresh: () => Promise<string>
}

/** How long a token must still live before supply prefers a refresh. */
export const TOKEN_EXPIRY_MARGIN_MS = 30_000

/** Credentials-file overrides, narrowed to what the readers accept. */
interface StoreOverrides {
  authFile?: string
  paths?: { configDir: string; dataDir: string }
}

/**
 * Build the token supplier one adapter instance uses.
 * @param options - store, gateway, and timeout inputs.
 * @returns the supplier.
 */
export function createTokenSource(options: TokenSourceOptions = {}): TokenSource {
  const env = options.env
  const hasDirectoryOverride = options.dataDir !== undefined || options.configDir !== undefined
  // A partial override is completed from the platform defaults, matching how
  // the host resolves configured directories for a single store.
  const overrides: StoreOverrides = {
    ...(options.authFile !== undefined ? { authFile: options.authFile } : {}),
    ...(hasDirectoryOverride
      ? {
        paths: {
          configDir: options.configDir ?? join(env?.homeDir ?? homedir(), '.config', 'deveco'),
          dataDir: options.dataDir ?? join(env?.homeDir ?? homedir(), '.local', 'share', 'deveco'),
        },
      }
      : {}),
  }

  let memoized: string | undefined
  let memoExpiresAtMs: number | undefined
  let inflight: Promise<string> | undefined

  const stillFresh = (expiresAtMs: number | undefined): boolean =>
    expiresAtMs === undefined || expiresAtMs - TOKEN_EXPIRY_MARGIN_MS > Date.now()

  const exchange = async (): Promise<string> => {
    const jwt = await resolveJwtCredential(env, overrides)
    const refreshed = await refreshAccessToken(jwt.jwtToken, {
      ...(options.baseUrl !== undefined ? { baseUrl: options.baseUrl } : {}),
      ...(options.requestTimeoutMs !== undefined ? { timeoutMs: options.requestTimeoutMs } : {}),
    })
    memoized = refreshed.accessToken
    memoExpiresAtMs = jwt.expiresAtMs
    return refreshed.accessToken
  }

  const resolve = async (): Promise<string> => {
    if (memoized !== undefined && stillFresh(memoExpiresAtMs)) return memoized

    const stored = await resolveCredential(env, overrides).catch(() => undefined)
    if (stored !== undefined && stillFresh(stored.expiresAtMs)) {
      memoized = stored.accessToken
      memoExpiresAtMs = stored.expiresAtMs
      return stored.accessToken
    }

    // The stored token is absent, expired, or about to expire: refresh first,
    // and only fall back to the expiring stored token when the exchange fails.
    try {
      return await exchange()
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      options.onWarning?.(`token refresh failed: ${reason}`)
      if (stored !== undefined) {
        memoized = stored.accessToken
        memoExpiresAtMs = stored.expiresAtMs
        return stored.accessToken
      }
      throw error
    }
  }

  return {
    resolveToken: () => {
      inflight ??= resolve().finally(() => {
        inflight = undefined
      })
      return inflight
    },
    forceRefresh: exchange,
  }
}
