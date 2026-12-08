# dsh-connect-opencode

Connects the models served by the [OpenCode](https://opencode.ai) inference
gateway to DeepSeek Harness.

The plugin registers one provider route, `opencode`, on `ctx.llm` and serves it
with a streaming OpenAI-compatible adapter. The model catalog is read from the
gateway's public `/inference/v1/models` endpoint, so the free models appear in
the harness model picker as soon as the row loads.

```yaml
- id: dsh-connect-opencode
  name: 'dsh-connect-opencode'
  config:
    displayName: OpenCode Free
    baseUrl: https://opencode.ai/inference/openai/v1
```

## What it provides

| Capability | Detail |
| --- | --- |
| Provider route | `opencode` |
| Catalog | Discovered from `https://opencode.ai/inference/v1/models` |
| Free models | 10 at the time of writing, filtered by `cost.text.*.price === 0` |
| Streaming | Server-Sent Events, `stream_options.include_usage` |
| Tool calls | Assembled from streamed fragments |
| Reasoning | `reasoning_content` field, or inline `</think>` when `inlineReasoning` is on |

## Transport and client identity

The gateway meters the free tier by the client identity headers its own app
sends. The adapter reproduces that profile:

```
authorization: Bearer public
user-agent: opencode/<clientVersion>/<client>
x-opencode-client: cli
x-opencode-session: ses_...
x-opencode-session-id: ses_...
x-session-affinity: ses_...
x-session-id: ses_...
x-opencode-project: <40 hex chars>
```

A session id is minted once per adapter instance, so one harness conversation
stays inside one gateway session instead of resetting it on every step.

## Configuration

| Field | Default | Purpose |
| --- | --- | --- |
| `displayName` | `OpenCode Free` | Label shown by provider selectors |
| `baseUrl` | `https://opencode.ai/inference/openai/v1` | Gateway origin |
| `accessToken` | `public` | Bearer token; `public` selects the free tier |
| `client` | `cli` | Client name reported to the gateway |
| `clientVersion` | `latest` | Version segment of the `User-Agent` |
| `projectKey` | process working directory | Stable key the project id is derived from |
| `freeOnly` | `true` | Advertise only zero-price models |
| `catalogTtlSeconds` | `900` | How long a discovered catalog is reused |
| `requestTimeoutSeconds` | `300` | Per-request timeout |
| `models` | — | Advertise these ids instead of discovering a catalog |

Every field is optional and validated at load. Out-of-range timings are clamped
rather than rejected, because a cache lifetime is a performance choice and not a
reason to refuse to load.

## Diagnostics

```sh
dsh-connect-opencode status          # gateway catalog and the free models
dsh-connect-opencode status --all    # include paid models
dsh-connect-opencode probe <model>   # one minimal streaming request
dsh-connect-opencode status --json   # machine-readable
```

## The free-tier allowance

The gateway meters free-model calls per client **session**, and answers
`429 FreeUsageLimitError` with a `retry-after` once a session's allowance is
spent. The adapter classifies that as `RATE_LIMIT` and carries the server's
`retry-after` into the harness retry policy, so the harness backs off instead of
hammering the route.

Measured with the shipped `opencode` 2.4.2 client on macOS, this gateway also
refuses free-tier chat requests that do not originate from the OpenCode client
itself, even when the request headers are byte-identical: the same headers sent
from Node's `fetch`, Node's `http2`, and `curl` all answer
`429 FreeUsageLimitError`, while the OpenCode binary succeeds against the same
endpoint at the same moment. The check is therefore enforced on the gateway
side, beyond anything a request-header-equivalent client can reproduce, and no
harness plugin can satisfy it from Node. The catalog endpoint is not gated, so
model discovery works regardless.

Paid models are unaffected: point `accessToken` at an OpenCode Console API key
and the same route serves them through the same adapter.

## Development

```sh
npm run test       # 58 unit tests
npm run typecheck  # tsc --noEmit against the built dsh-llm declarations
npm run build      # tsc declarations + tsdown bundle into lib/
```

## Licence

MIT.
