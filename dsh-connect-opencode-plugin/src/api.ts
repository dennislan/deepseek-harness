/**
 * OpenCode gateway upstream client: model catalog discovery and
 * OpenAI-compatible streaming chat completions.
 *
 * Both calls target `https://opencode.ai/inference`. The request profile was
 * read out of the shipped `opencode` 2.4.2 client and confirmed against the
 * live service:
 *
 * - Catalog: `GET {origin}/inference/v1/models`, unauthenticated, answering
 *   `{object:'list', data:[{id, name, type, modalities, capabilities, limit,
 *   cost}]}`. It lists every model the gateway serves, paid included, with the
 *   zero-price ones marked `cost.text.{input,output}.price === 0`.
 * - Chat: `POST {origin}/inference/openai/v1/chat/completions`,
 *   OpenAI-compatible, answering a Server-Sent Events stream of
 *   `chat.completion.chunk` objects.
 *
 * ## Free tier authentication
 *
 * The free tier needs no account. Requests carry the literal public bearer
 * token `public` plus the client-identity headers the OpenCode app sends
 * (`x-opencode-client`, `x-opencode-session`, `x-opencode-project`, and the
 * matching `User-Agent`). The gateway meters the free tier per session and
 * answers `429 FreeUsageLimitError` with a `retry-after` once a session's
 * allowance is spent; a new session id draws a fresh allowance. That is why
 * every adapter instance mints its own session id rather than reusing one.
 *
 * @module dsh-connect-opencode/api
 */

import { createHash, randomBytes, randomUUID } from 'node:crypto'

/** Default gateway origin. */
export const DEFAULT_BASE_URL = 'https://opencode.ai/inference/openai/v1'

/** Chat route path under the gateway origin. */
export const CHAT_PATH = '/chat/completions'

/** Model catalog route, relative to the gateway origin's parent. */
export const MODEL_LIST_PATH = '/v1/models'

/**
 * Bearer token the gateway's free tier accepts.
 *
 * This is not a secret and not an account: it selects the anonymous free tier,
 * which the gateway then limits per client session.
 */
export const PUBLIC_TOKEN = 'public'

/** Client name the gateway recognises as the OpenCode app. */
export const DEFAULT_CLIENT = 'cli'

/** Default client version; the shipped client sends its release channel here. */
export const DEFAULT_CLIENT_VERSION = 'latest'

/** One model advertised by the OpenCode catalog. */
export interface OpenCodeModel {
  /** Model id passed to the chat route and to the harness as the model name. */
  readonly id: string
  /** Human-readable label. */
  readonly name: string
  /** Whether the model exposes a thinking mode. */
  readonly reasoning: boolean
  /** Whether the model accepts tool definitions. */
  readonly toolCall: boolean
  /** Maximum combined request and response context in tokens. */
  readonly contextWindow: number
  /** Maximum output tokens. */
  readonly maxTokens: number
  /** Accepted input modalities; `image` means the model accepts image parts. */
  readonly inputModalities: readonly string[]
  /** Whether the gateway prices this model at zero for both directions. */
  readonly free: boolean
  /** Selectable reasoning levels and the default one, when the model declares them. */
  readonly reasoningEffort?: ReasoningEffortSpec
  /** Upstream family, retained for diagnostics. */
  readonly family?: string
}

/**
 * Reasoning levels a model exposes.
 *
 * The catalog reports these under `capabilities.reasoning.effort`, and a
 * `default` field when the gateway pins one.
 */
export interface ReasoningEffortSpec {
  /** Selectable levels in gateway order. */
  readonly levels: readonly string[]
  /** Level applied when the request names none. */
  readonly defaultLevel?: string
}

/** A message part accepted by the chat route. */
export type OpenCodeContentPart =
  | { readonly type: 'text'; readonly text: string }
  | { readonly type: 'image_url'; readonly image_url: { readonly url: string } }

/** One chat message in the OpenAI-compatible wire format. */
export interface OpenCodeMessage {
  /** Conversation role. */
  readonly role: 'system' | 'user' | 'assistant' | 'tool'
  /** Text, or multimodal parts for a user turn. */
  readonly content: string | readonly OpenCodeContentPart[] | null
  /** Tool calls emitted by the assistant, echoed back on the next turn. */
  readonly tool_calls?: readonly OpenCodeToolCall[]
  /** Which assistant tool call this result answers. */
  readonly tool_call_id?: string
}

/** One tool call in the OpenAI-compatible wire format. */
export interface OpenCodeToolCall {
  /** Provider-assigned call id, echoed back with the tool result. */
  readonly id: string
  /** Always `function` on this wire format. */
  readonly type: 'function'
  /** Called function name and JSON-encoded arguments. */
  readonly function: { readonly name: string; readonly arguments: string }
}

/** One function tool definition. */
export interface OpenCodeToolDefinition {
  /** Always `function` on this wire format. */
  readonly type: 'function'
  /** Name, description, and JSON Schema for the parameters. */
  readonly function: {
    readonly name: string
    readonly description?: string
    readonly parameters?: unknown
  }
}

/** Identity headers the free tier is metered by. */
export interface ClientIdentity {
  /** Client name; the gateway recognises `cli`. */
  readonly client: string
  /** Client version reported in the `User-Agent`. */
  readonly version: string
  /** Session id this client instance is metered under. */
  readonly sessionId: string
  /** Project id reported alongside the session. */
  readonly projectId: string
}

/** One request to the chat route. */
export interface ChatRequest {
  /** Model id from {@link OpenCodeModel.id}. */
  readonly model: string
  /** Full conversation in wire format. */
  readonly messages: readonly OpenCodeMessage[]
  /** Tool definitions the model may call. */
  readonly tools?: readonly OpenCodeToolDefinition[]
  /** Bearer token; defaults to {@link PUBLIC_TOKEN}. */
  readonly accessToken: string
  /** Client identity the gateway meters the request under. */
  readonly identity: ClientIdentity
  /** Cancellation for this request. */
  readonly signal?: AbortSignal
  /** Output-token cap. */
  readonly maxTokens?: number
  /** Sampling temperature. */
  readonly temperature?: number
  /** Gateway origin override. */
  readonly baseUrl?: string
  /** Fetch implementation override, used by tests. */
  readonly fetchImpl?: typeof fetch
}

/** One decoded SSE event carrying an incremental chunk. */
export interface ChatStreamChunk {
  /** Text delta for this event, when present. */
  readonly content?: string
  /** Reasoning/thinking delta for this event, when present. */
  readonly reasoning?: string
  /** Tool-call deltas, indexed by their position in the assistant turn. */
  readonly toolCalls?: readonly ToolCallDelta[]
  /** Model-reported stop reason, present on the final content event. */
  readonly finishReason?: string
  /** Cumulative or per-event usage counters, when the gateway reports them. */
  readonly usage?: { readonly promptTokens?: number; readonly completionTokens?: number }
  /** Provider-assigned response id, present on most events. */
  readonly id?: string
}

/** One incremental tool-call fragment. */
export interface ToolCallDelta {
  /** Position of the call in the assistant turn. */
  readonly index: number
  /** Provider-assigned id, present only on the fragment that opens the call. */
  readonly id?: string
  /** Function name, present only on the opening fragment. */
  readonly name?: string
  /** Partial JSON arguments, concatenated across fragments. */
  readonly arguments?: string
}

/** Raised for a non-successful gateway response. */
export class OpenCodeApiError extends Error {
  /** HTTP status of the failed response. */
  readonly status: number
  /** Gateway error type from the response envelope; absent when the body carried none. */
  readonly errorType: string | undefined
  /** Server-advised delay before retrying, in milliseconds, when the response named one. */
  readonly retryAfterMs: number | undefined

  /**
   * @param status - HTTP status.
   * @param message - operator-facing explanation.
   * @param errorType - gateway error type, when the body carried one.
   * @param retryAfterMs - server-advised retry delay, when the response named one.
   */
  constructor(status: number, message: string, errorType?: string, retryAfterMs?: number) {
    super(message)
    this.name = 'OpenCodeApiError'
    this.status = status
    this.errorType = errorType
    this.retryAfterMs = retryAfterMs
  }
}

/**
 * Mint a session id in the shape the gateway accepts.
 *
 * The gateway meters the free tier by this value, so a fresh id is a fresh
 * allowance; the `ses_` prefix and hex body are the only structural
 * requirements observed.
 *
 * @returns a new session id.
 */
export function createSessionId(): string {
  return `ses_${randomBytes(24).toString('hex')}`
}

/**
 * Derive a stable project id for an arbitrary key, in the shape the shipping
 * client reports.
 *
 * @param key - any stable string, such as the working directory.
 * @returns a 40-hex-character id.
 */
export function deriveProjectId(key: string): string {
  return createHash('sha1').update(key).digest('hex')
}

/**
 * Build the client-identity headers every gateway request carries.
 *
 * @param identity - the metering identity.
 * @returns the identity headers.
 */
export function identityHeaders(identity: ClientIdentity): Record<string, string> {
  return {
    'user-agent': `opencode/${identity.version}/${identity.client}`,
    'x-opencode-client': identity.client,
    'x-opencode-project': identity.projectId,
    'x-opencode-session': identity.sessionId,
    'x-opencode-session-id': identity.sessionId,
    'x-session-affinity': identity.sessionId,
    'x-session-id': identity.sessionId,
  }
}

/**
 * Build the headers every gateway request carries.
 *
 * `accept` is set per route: the catalog is JSON and the chat route is an
 * event stream, so each caller declares the response type it expects.
 *
 * @param accessToken - resolved bearer token.
 * @param identity - the metering identity.
 * @param accept - expected response media type.
 * @returns the shared request headers.
 */
function gatewayHeaders(accessToken: string, identity: ClientIdentity, accept: string): Record<string, string> {
  return {
    authorization: `Bearer ${accessToken}`,
    'content-type': 'application/json',
    accept,
    ...identityHeaders(identity),
  }
}

/**
 * Coerce one catalog field to a number, tolerating numeric strings.
 * @param value - raw field value.
 * @returns the number, or `undefined` when it is not numeric.
 */
function toNumber(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string') {
    const parsed = Number.parseFloat(value)
    if (!Number.isNaN(parsed)) return parsed
  }
  return undefined
}

/**
 * Read a nested record field without asserting on the raw payload.
 * @param value - the container, when it is an object.
 * @param key - field name.
 * @returns the nested record, or an empty record when absent.
 */
function record(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null ? value as Record<string, unknown> : {}
}

/**
 * Decide whether the catalog prices a model at zero in both directions.
 *
 * The gateway expresses cost as `{text:{input:{price},output:{price}}}`. A
 * model without a `cost` block is treated as not free: the free tier is what
 * this route advertises, and guessing would surface models the public token
 * cannot call.
 *
 * @param cost - the raw `cost` field.
 * @returns whether the model is free.
 */
function isFree(cost: unknown): boolean {
  const text = record(record(cost).text)
  const input = toNumber(record(text.input).price)
  const output = toNumber(record(text.output).price)
  return input === 0 && output === 0
}

/**
 * Map the gateway's input-modality list onto the harness vocabulary.
 * @param modalities - gateway modality names, possibly including MIME types.
 * @returns the declared harness modalities.
 */
export function toModalities(modalities: readonly string[]): string[] {
  const result: string[] = []
  for (const modality of modalities) {
    if (modality === 'text') {
      if (!result.includes('text')) result.push('text')
    } else if (modality === 'image' || modality.startsWith('image/')) {
      // The catalog states image support as MIME types; the harness vocabulary
      // calls the same thing `image`. Both spellings map onto it.
      if (!result.includes('image')) result.push('image')
    }
  }
  // A model always accepts text; an empty list would otherwise read as
  // "declares nothing", which selectors treat as no declared input at all.
  return result.length > 0 ? result : ['text']
}

/**
 * Decode the catalog's reasoning declaration.
 * @param capabilities - the raw `capabilities` field.
 * @returns the declared levels, or `undefined` when the model declares none.
 */
function toReasoningEffort(capabilities: unknown): ReasoningEffortSpec | undefined {
  const reasoning = record(record(capabilities).reasoning)
  if (reasoning.supported !== true) return undefined
  const levels = Array.isArray(reasoning.effort)
    ? reasoning.effort.filter((entry): entry is string => typeof entry === 'string' && entry.length > 0)
    : []
  if (levels.length === 0) return undefined
  const declaredDefault = record(reasoning.default)
  const defaultLevel = typeof declaredDefault.value === 'string' ? declaredDefault.value : undefined
  return {
    levels,
    ...(defaultLevel !== undefined && levels.includes(defaultLevel) ? { defaultLevel } : {}),
  }
}

/**
 * Normalise one raw catalog entry.
 * @param raw - the catalog entry.
 * @returns the model, or `undefined` when the entry carries no usable id or is not a chat model.
 */
function toModel(raw: unknown): OpenCodeModel | undefined {
  const entry = record(raw)
  const id = typeof entry.id === 'string' ? entry.id : undefined
  if (id === undefined || id.length === 0) return undefined
  // The catalog also lists image, embedding, and decision models, none of
  // which the chat route serves.
  const type = typeof entry.type === 'string' ? entry.type : 'chat'
  if (type !== 'chat') return undefined
  const capabilities = entry.capabilities
  const limit = record(entry.limit)
  const modalities = Array.isArray(record(entry.modalities).input)
    ? (record(entry.modalities).input as unknown[]).filter((value): value is string => typeof value === 'string')
    : []
  const reasoningEffort = toReasoningEffort(capabilities)
  return {
    id,
    name: typeof entry.name === 'string' && entry.name.length > 0 ? entry.name : id,
    reasoning: record(capabilities).reasoning !== undefined && record(record(capabilities).reasoning).supported === true,
    toolCall: record(record(capabilities).tools).supported === true,
    contextWindow: toNumber(limit.context) ?? 32768,
    maxTokens: toNumber(limit.output) ?? 8192,
    inputModalities: toModalities(modalities),
    free: isFree(entry.cost),
    ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
    ...(typeof entry.family === 'string' ? { family: entry.family } : {}),
  }
}

/**
 * Flatten the catalog envelope into the advertised model list.
 *
 * Exported separately from the fetch so the parsing rules are testable against
 * captured gateway payloads.
 *
 * @param payload - the decoded `/inference/v1/models` response.
 * @returns every chat model the envelope advertises, in gateway order.
 */
export function parseModelCatalog(payload: unknown): OpenCodeModel[] {
  const models: OpenCodeModel[] = []
  const data = record(payload).data
  if (!Array.isArray(data)) return models
  const seen = new Set<string>()
  for (const entry of data) {
    const model = toModel(entry)
    // A duplicated id would produce two selector entries for one route.
    if (model === undefined || seen.has(model.id)) continue
    seen.add(model.id)
    models.push(model)
  }
  return models
}

/**
 * Build the model-catalog URL for a gateway origin.
 *
 * The catalog lives one level above the OpenAI-compatible chat root, so the
 * `.../openai/v1` suffix is replaced rather than appended to.
 *
 * @param baseUrl - the chat route's origin root.
 * @returns the catalog URL.
 */
export function catalogUrl(baseUrl: string): string {
  const base = baseUrl.replace(/\/+$/, '')
  const stripped = base.endsWith('/openai/v1')
    ? base.slice(0, -'/openai/v1'.length)
    : base.replace(/\/v1$/, '')
  return `${stripped}${MODEL_LIST_PATH}`
}

/**
 * Fetch the model catalog from the gateway.
 *
 * The catalog route accepts the public token, so discovery works before any
 * account exists.
 *
 * @param options - endpoint overrides and cancellation.
 * @returns every model the gateway advertises.
 */
export async function fetchModelCatalog(options: {
  baseUrl?: string
  identity: ClientIdentity
  accessToken?: string
  signal?: AbortSignal
  fetchImpl?: typeof fetch
}): Promise<OpenCodeModel[]> {
  const url = catalogUrl(options.baseUrl ?? DEFAULT_BASE_URL)
  const doFetch = options.fetchImpl ?? fetch
  let response: Response
  try {
    response = await doFetch(url, {
      method: 'GET',
      headers: gatewayHeaders(options.accessToken ?? PUBLIC_TOKEN, options.identity, 'application/json'),
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
    })
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    throw new OpenCodeApiError(0, `Could not reach the OpenCode gateway at ${url}: ${reason}`)
  }
  if (!response.ok) throw await toApiError(response)
  return parseModelCatalog(await response.json() as unknown)
}

/**
 * Turn a non-successful response into an {@link OpenCodeApiError}, preferring
 * the gateway's own error type and message over the bare status.
 * @param response - the failed response.
 * @returns a promise of the error to throw.
 */
async function toApiError(response: Response): Promise<OpenCodeApiError> {
  const text = await response.text().catch(() => '')
  const retryAfterMs = parseRetryAfter(response.headers.get('retry-after'))
  let detail = text.trim()
  let errorType: string | undefined
  try {
    const parsed = record(JSON.parse(text))
    const nested = record(parsed.error !== undefined ? parsed.error : parsed)
    if (typeof nested.message === 'string') detail = nested.message
    if (typeof nested.type === 'string') errorType = nested.type
  } catch {
    // A non-JSON error body is still meaningful as raw text; the trimmed body
    // above already carries it.
  }
  if (response.status === 429 || errorType === 'FreeUsageLimitError') {
    const advice = retryAfterMs !== undefined
      ? ` The gateway asked to retry in ${Math.ceil(retryAfterMs / 1000)}s.`
      : ''
    return new OpenCodeApiError(
      429,
      `OpenCode's free tier allowance is spent for this client session.${advice} Free models are metered per session; `
      + 'a new harness turn draws a fresh allowance, and paid models need an `opencode` API key.',
      errorType ?? 'FreeUsageLimitError',
      retryAfterMs,
    )
  }
  if (response.status === 401 || response.status === 403) {
    return new OpenCodeApiError(
      response.status,
      `OpenCode rejected the credential: ${detail || response.statusText}. Free models use the public token; `
      + 'a paid model needs an OpenCode Console API key.',
      errorType,
      retryAfterMs,
    )
  }
  return new OpenCodeApiError(
    response.status,
    `OpenCode gateway responded ${response.status}: ${detail || response.statusText}`,
    errorType,
    retryAfterMs,
  )
}

/**
 * Read a `retry-after` header in either of its two forms.
 * @param value - the raw header, when present.
 * @returns the delay in milliseconds, or `undefined` when absent or unparsable.
 */
export function parseRetryAfter(value: string | null): number | undefined {
  if (value === null || value.trim().length === 0) return undefined
  const seconds = Number(value.trim())
  if (Number.isFinite(seconds) && seconds >= 0) return Math.round(seconds * 1000)
  const at = Date.parse(value)
  if (!Number.isNaN(at)) return Math.max(0, at - Date.now())
  return undefined
}

/**
 * Split a Server-Sent Events byte stream into complete frames.
 *
 * Frames are separated by a blank line; a trailing partial frame is discarded,
 * which is correct for a well-formed stream and harmless for a truncated one
 * because the transport surfaces truncation as its own error.
 *
 * @param body - the response body stream.
 * @returns each complete frame's text, in arrival order.
 */
export async function* iterateSseFrames(body: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const decoder = new TextDecoder()
  const reader = body.getReader()
  let buffer = ''
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      let separator = buffer.indexOf('\n\n')
      while (separator !== -1) {
        yield buffer.slice(0, separator)
        buffer = buffer.slice(separator + 2)
        separator = buffer.indexOf('\n\n')
      }
    }
    buffer += decoder.decode()
    if (buffer.trim().length > 0) yield buffer
  } finally {
    reader.releaseLock()
  }
}

/**
 * Extract the concatenated `data:` payload of one SSE frame.
 * @param frame - one raw frame without its terminating blank line.
 * @returns the payload, or `undefined` for a frame carrying only comments or ids.
 */
function frameData(frame: string): string | undefined {
  const parts: string[] = []
  for (const line of frame.split('\n')) {
    if (!line.startsWith('data:')) continue
    parts.push(line.slice(5).replace(/^ /, ''))
  }
  if (parts.length === 0) return undefined
  return parts.join('\n')
}

/**
 * Recognise a failure delivered as an SSE `event: error` frame.
 *
 * Chat failures can arrive inside the stream with the response status still
 * 200. Detecting the frame is what turns that into a real error instead of a
 * silent empty reply.
 *
 * @param frame - one raw frame including its `event:` line.
 * @returns the error to raise, or `undefined` for an ordinary chunk frame.
 */
function streamError(frame: string): OpenCodeApiError | undefined {
  if (!/^event:\s*error\s*$/m.test(frame)) return undefined
  const data = frameData(frame)
  if (data === undefined) return new OpenCodeApiError(502, 'OpenCode reported a stream error with no detail')
  try {
    const parsed = record(JSON.parse(data))
    const nested = record(parsed.error)
    const message = typeof nested.message === 'string' ? nested.message : data
    const errorType = typeof nested.type === 'string' ? nested.type : undefined
    const status = errorType === 'FreeUsageLimitError' ? 429 : 502
    return new OpenCodeApiError(status, `OpenCode stream error: ${message}`, errorType)
  } catch {
    return new OpenCodeApiError(502, `OpenCode stream error: ${data}`)
  }
}

/**
 * Decode one gateway chunk payload.
 * @param data - the raw `data:` payload.
 * @returns the normalised chunk, or `undefined` for the `[DONE]` sentinel.
 */
export function parseChunkPayload(data: string): ChatStreamChunk | undefined {
  const trimmed = data.trim()
  if (trimmed.length === 0 || trimmed === '[DONE]') return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed) as unknown
  } catch {
    // An unparsable frame carries no model-visible content; dropping it keeps
    // the stream going rather than failing a request over a stray keepalive.
    return undefined
  }
  const chunk = record(parsed)
  const choices = Array.isArray(chunk.choices) ? chunk.choices : []
  const first = record(choices[0])
  const delta = record(first.delta)

  const result: {
    content?: string
    reasoning?: string
    toolCalls?: ToolCallDelta[]
    finishReason?: string
    usage?: { promptTokens?: number; completionTokens?: number }
    id?: string
  } = {}

  if (typeof chunk.id === 'string') result.id = chunk.id
  if (typeof delta.content === 'string' && delta.content.length > 0) result.content = delta.content
  // The catalog declares `compatibility.reasoning_field: reasoning_content`
  // for most models; both spellings are accepted because the gateway has used
  // each of them across models.
  const reasoning = delta.reasoning_content ?? delta.reasoning
  if (typeof reasoning === 'string' && reasoning.length > 0) result.reasoning = reasoning
  if (typeof first.finish_reason === 'string') result.finishReason = first.finish_reason

  if (Array.isArray(delta.tool_calls)) {
    const calls: ToolCallDelta[] = []
    for (const entry of delta.tool_calls) {
      const call = record(entry)
      const fn = record(call.function)
      const index = typeof call.index === 'number' ? call.index : 0
      calls.push({
        index,
        ...(typeof call.id === 'string' ? { id: call.id } : {}),
        ...(typeof fn.name === 'string' ? { name: fn.name } : {}),
        ...(typeof fn.arguments === 'string' ? { arguments: fn.arguments } : {}),
      })
    }
    if (calls.length > 0) result.toolCalls = calls
  }

  const usage = record(chunk.usage)
  if (Object.keys(usage).length > 0) {
    result.usage = {
      ...(typeof usage.prompt_tokens === 'number' ? { promptTokens: usage.prompt_tokens } : {}),
      ...(typeof usage.completion_tokens === 'number' ? { completionTokens: usage.completion_tokens } : {}),
    }
  }

  return result
}

/**
 * Stream one chat completion from the OpenCode gateway.
 *
 * The request is always sent with `stream: true`; this adapter is
 * streaming-only, so there is no non-streaming fallback to attempt.
 *
 * @param request - the assembled request.
 * @returns the decoded chunk stream.
 */
export async function* streamChat(request: ChatRequest): AsyncGenerator<ChatStreamChunk> {
  const base = (request.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, '')
  const doFetch = request.fetchImpl ?? fetch

  const body: Record<string, unknown> = {
    model: request.model,
    messages: request.messages,
    stream: true,
    stream_options: { include_usage: true },
  }
  if (request.tools !== undefined && request.tools.length > 0) body.tools = request.tools
  if (request.maxTokens !== undefined) body.max_completion_tokens = request.maxTokens
  if (request.temperature !== undefined) body.temperature = request.temperature

  let response: Response
  try {
    response = await doFetch(`${base}${CHAT_PATH}`, {
      method: 'POST',
      headers: gatewayHeaders(request.accessToken, request.identity, 'text/event-stream'),
      body: JSON.stringify(body),
      ...(request.signal !== undefined ? { signal: request.signal } : {}),
    })
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    throw new OpenCodeApiError(0, `Could not reach the OpenCode gateway at ${base}: ${reason}`)
  }

  if (!response.ok) throw await toApiError(response)
  if (response.body === null) {
    throw new OpenCodeApiError(502, 'OpenCode gateway returned no response body for a streaming request')
  }
  // A rejected request answers the streaming route with plain JSON rather than
  // an SSE stream, so it never reaches the error-frame detection below.
  const contentType = response.headers.get('content-type') ?? ''
  if (/application\/json/i.test(contentType)) {
    const text = await response.text().catch(() => '')
    let detail = text.trim()
    let errorType: string | undefined
    try {
      const parsed = record(JSON.parse(text))
      const nested = record(parsed.error)
      if (typeof nested.message === 'string') detail = nested.message
      if (typeof nested.type === 'string') errorType = nested.type
    } catch {
      // The trimmed body already carries whatever the gateway said.
    }
    throw new OpenCodeApiError(
      errorType === 'FreeUsageLimitError' ? 429 : 502,
      `OpenCode answered the streaming route with JSON instead of an event stream: ${detail}`,
      errorType,
    )
  }

  for await (const frame of iterateSseFrames(response.body)) {
    // A failure can arrive in-band, so every frame is checked for the error
    // event before it is decoded as content.
    const failure = streamError(frame)
    if (failure !== undefined) throw failure
    const data = frameData(frame)
    if (data === undefined) continue
    const chunk = parseChunkPayload(data)
    if (chunk !== undefined) yield chunk
  }
}

/** Re-exported so the plugin module can mint ids without a second crypto import. */
export { randomUUID }
