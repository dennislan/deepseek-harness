/**
 * `dsh-connect-opencode`: connects the free models served by the OpenCode
 * inference gateway to DeepSeek Harness.
 *
 * The plugin registers one configurable provider route on `ctx.llm` and serves
 * it with {@link OpenCodeAdapter}. The gateway's free tier needs no account:
 * requests carry the public bearer token plus the client identity the OpenCode
 * app sends, and the gateway meters that identity per session. A paid plan is
 * optional and only reaches the same route by supplying an API key.
 *
 * ```yaml
 * - id: dsh-connect-opencode
 *   name: 'dsh-connect-opencode'
 *   config:
 *     displayName: OpenCode Free
 *     baseUrl: https://opencode.ai/inference/openai/v1
 * ```
 *
 * @module dsh-connect-opencode
 */

import type { Context } from '@deepseek-ai/cordis'
import { LlmError } from '@deepseek-ai/dsh-llm'
import z from '@deepseek-ai/schemastery'
import { OpenCodeAdapter } from './adapter.ts'
import { DEFAULT_BASE_URL, DEFAULT_CLIENT, DEFAULT_CLIENT_VERSION, PUBLIC_TOKEN } from './api.ts'
import { discoverCatalog, invalidateCatalog } from './catalog.ts'

/** Provider route this plugin registers on `ctx.llm`. */
export const PROVIDER = 'opencode'

/** User-settings namespace holding this route's overrides. */
export const SETTINGS_NS = 'dsh-connect-opencode'

/** Plugin configuration schema, validated at load. */
export interface Config {
  /** Label shown by provider selectors. */
  displayName?: string
  /** Gateway origin; defaults to the OpenAI-compatible chat root the client uses. */
  baseUrl?: string
  /**
   * Bearer token.
   *
   * The default selects the gateway's free tier. Setting an OpenCode Console
   * API key keeps the same route and unlocks the paid models.
   */
  accessToken?: string
  /** Client name reported to the gateway; the free tier is metered under it. */
  client?: string
  /** Client version reported in the `User-Agent`. */
  clientVersion?: string
  /**
   * Stable key the gateway project id is derived from.
   *
   * Defaults to the process working directory, so one harness profile keeps
   * one project identity across restarts.
   */
  projectKey?: string
  /**
   * Advertise only zero-price models.
   *
   * The free tier is this route's purpose, so the default hides the paid
   * models the same catalog lists. Only meaningful together with an account.
   */
  freeOnly?: boolean
  /** Seconds a discovered catalog is reused before re-querying the gateway. */
  catalogTtlSeconds?: number
  /** Seconds to wait for gateway catalog and chat calls before aborting. */
  requestTimeoutSeconds?: number
  /** Model ids to advertise instead of discovering a catalog. */
  models?: string[]
}

/** Validated configuration with every default applied. */
export interface ResolvedConfig {
  /** Label shown by provider selectors. */
  readonly displayName: string
  /** Gateway origin. */
  readonly baseUrl: string
  /** Bearer token. */
  readonly accessToken: string
  /** Client name reported to the gateway. */
  readonly client: string
  /** Client version reported in the `User-Agent`. */
  readonly clientVersion: string
  /** Stable key the project id is derived from. */
  readonly projectKey: string
  /** Whether the advertised catalog is restricted to zero-price models. */
  readonly freeOnly: boolean
  /** Catalog cache lifetime in milliseconds. */
  readonly catalogTtlMs: number
  /** Per-request timeout in milliseconds. */
  readonly requestTimeoutMs: number
  /** Configured model ids, when discovery is bypassed. */
  readonly models?: readonly string[]
}

/** Default catalog cache lifetime: long enough to avoid a call per model step, short enough to notice a catalog change. */
export const DEFAULT_CATALOG_TTL_MS = 15 * 60 * 1000

/** Default per-request timeout. */
export const DEFAULT_REQUEST_TIMEOUT_MS = 300_000

/** Configuration validator applied by the loader. */
export const Config: z<Config> = z.object({
  displayName: z.string().default('OpenCode Free'),
  baseUrl: z.string().default(DEFAULT_BASE_URL),
  accessToken: z.string().default(PUBLIC_TOKEN),
  client: z.string().default(DEFAULT_CLIENT),
  clientVersion: z.string().default(DEFAULT_CLIENT_VERSION),
  projectKey: z.string(),
  freeOnly: z.boolean().default(true),
  catalogTtlSeconds: z.number().min(0).default(DEFAULT_CATALOG_TTL_MS / 1000),
  requestTimeoutSeconds: z.number().min(1).default(DEFAULT_REQUEST_TIMEOUT_MS / 1000),
  models: z.array(z.string()),
})

/**
 * Apply defaults and bounds to validated configuration.
 *
 * Ranges are clamped rather than rejected: a misconfigured cache lifetime is a
 * performance choice, not a reason to refuse to load, and the CLI reports the
 * effective value so the clamp is visible.
 *
 * @param config - validated user configuration.
 * @param cwd - directory the project identity falls back to.
 * @returns configuration with every default and bound applied.
 */
export function resolveConfig(config: Config, cwd: string = process.cwd()): ResolvedConfig {
  const ttlSeconds = Math.max(0, config.catalogTtlSeconds ?? DEFAULT_CATALOG_TTL_MS / 1000)
  const timeoutSeconds = Math.max(1, config.requestTimeoutSeconds ?? DEFAULT_REQUEST_TIMEOUT_MS / 1000)
  const projectKey = config.projectKey !== undefined && config.projectKey.length > 0 ? config.projectKey : cwd
  return {
    displayName: config.displayName ?? 'OpenCode Free',
    baseUrl: config.baseUrl ?? DEFAULT_BASE_URL,
    accessToken: config.accessToken ?? PUBLIC_TOKEN,
    client: config.client ?? DEFAULT_CLIENT,
    clientVersion: config.clientVersion ?? DEFAULT_CLIENT_VERSION,
    projectKey,
    freeOnly: config.freeOnly ?? true,
    catalogTtlMs: ttlSeconds * 1000,
    requestTimeoutMs: timeoutSeconds * 1000,
    ...(config.models !== undefined && config.models.length > 0 ? { models: config.models } : {}),
  }
}

/**
 * Plugin name used by the loader.
 *
 * @param ctx - the plugin context.
 * @param config - validated configuration.
 */
export function apply(ctx: Context, config: Config = {}): void {
  const resolved = resolveConfig(config)

  const catalog = discoverCatalog({
    baseUrl: resolved.baseUrl,
    identity: {
      client: resolved.client,
      version: resolved.clientVersion,
      // Discovery is not billed to a conversation, so the catalog request may
      // use its own identity without affecting any turn's allowance.
      sessionId: 'ses_catalog',
      projectId: resolved.projectKey,
    },
    ttlMs: resolved.catalogTtlMs,
    timeoutMs: resolved.requestTimeoutMs,
    freeOnly: resolved.freeOnly,
    ...(resolved.models !== undefined ? { declaredModels: resolved.models } : {}),
    onWarning: message => ctx.logger.warn(`dsh-connect-opencode: ${message}`),
  })

  const adapter = new OpenCodeAdapter({
    registryKey: PROVIDER,
    displayName: resolved.displayName,
    client: resolved.client,
    clientVersion: resolved.clientVersion,
    accessToken: resolved.accessToken,
    projectKey: resolved.projectKey,
    listCatalog: () => catalog.list(),
    baseUrl: resolved.baseUrl,
    onWarning: message => ctx.logger.warn(`dsh-connect-opencode: ${message}`),
  })

  ctx.llm.registerConfigurableProviders([
    { provider: PROVIDER, displayName: resolved.displayName, settingsNs: SETTINGS_NS, settingsPath: [] },
  ])
  const registration = ctx.llm.registerAdapter([PROVIDER], adapter)

  ctx.llm.registerModelDiscovery(SETTINGS_NS, async (_request, signal) => {
    const models = await catalog.refresh(signal)
    return models.map(model => ({
      id: model.id,
      name: model.name,
      ...(model.family !== undefined ? { description: `OpenCode · ${model.family}` } : {}),
    }))
  })

  // The catalog is a network resource, so the first call is made lazily: a
  // harness that never routes a request to this provider must not pay for a
  // gateway round trip at boot, and must still load when the gateway is down.
  ctx.logger.info(`dsh-connect-opencode: registered provider "${PROVIDER}" as "${resolved.displayName}"`)

  // Both registrations bind to this apply fiber through `ctx.llm`, and the
  // process-global catalog cache is the one thing that outlives them, so it is
  // released explicitly on dispose.
  ctx.effect(() => () => {
    invalidateCatalog()
    registration()
  })
}

export { OpenCodeAdapter, toLlmError } from './adapter.ts'
export type { OpenCodeAdapterOptions } from './adapter.ts'
export {
  fetchModelCatalog,
  parseModelCatalog,
  streamChat,
  parseChunkPayload,
  catalogUrl,
  identityHeaders,
  createSessionId,
  deriveProjectId,
  parseRetryAfter,
  toModalities,
  OpenCodeApiError,
  DEFAULT_BASE_URL,
  PUBLIC_TOKEN,
} from './api.ts'
export type {
  OpenCodeModel,
  ChatRequest,
  ChatStreamChunk,
  ClientIdentity,
  ReasoningEffortSpec,
} from './api.ts'
export { createReasoningSplitter } from './reasoning.ts'
export type { ReasoningSpan, ReasoningSplitter } from './reasoning.ts'
export { discoverCatalog, invalidateCatalog } from './catalog.ts'
export type { Catalog, CatalogOptions } from './catalog.ts'


/** Cordis plugin name; the loader keys the composition row by this. */
export const name = 'dsh-connect-opencode'

/** Hard dependency: this plugin contributes a provider route and nothing else. */
export const inject = ['llm']

/** Re-exported so a composition can assert the failure vocabulary it may see. */
export { LlmError }
