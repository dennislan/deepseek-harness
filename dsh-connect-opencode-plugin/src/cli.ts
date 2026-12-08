#!/usr/bin/env node
/**
 * `dsh-connect-opencode` diagnostics entry point.
 *
 * Reports the effective gateway configuration, whether the catalog is
 * reachable, and which models the route will advertise — including which of
 * them the free tier can actually call.
 *
 * @module dsh-connect-opencode/cli
 */

import { DEFAULT_BASE_URL, PUBLIC_TOKEN, createSessionId, deriveProjectId, fetchModelCatalog } from './api.ts'
import type { OpenCodeModel } from './api.ts'

/** Parsed invocation. */
interface Invocation {
  /** Subcommand; defaults to `status`. */
  command: string
  /** Emit machine-readable JSON instead of text. */
  json: boolean
  /** Advertise every model instead of only the free ones. */
  all: boolean
}

/**
 * Parse argv.
 * @param argv - process arguments after the script name.
 * @returns the invocation.
 */
function parseArgs(argv: readonly string[]): Invocation {
  const positional = argv.filter(argument => !argument.startsWith('-'))
  return {
    command: positional[0] ?? 'status',
    json: argv.includes('--json'),
    all: argv.includes('--all'),
  }
}

/**
 * Report configuration and, when reachable, the advertised model catalog.
 * @param json - whether to emit JSON.
 * @param all - whether to list paid models too.
 * @returns the process exit code.
 */
async function status(json: boolean, all: boolean): Promise<number> {
  const identity = {
    client: 'cli',
    version: 'latest',
    sessionId: createSessionId(),
    projectId: deriveProjectId(process.cwd()),
  }
  let models: readonly OpenCodeModel[] = []
  let catalogError: string | undefined
  try {
    models = await fetchModelCatalog({ baseUrl: DEFAULT_BASE_URL, identity })
  } catch (error) {
    catalogError = error instanceof Error ? error.message : String(error)
  }

  const advertised = all ? models : models.filter(model => model.free)
  report(json, {
    ok: catalogError === undefined,
    command: 'status',
    gateway: DEFAULT_BASE_URL,
    credential: PUBLIC_TOKEN === 'public' ? 'public (free tier)' : 'custom',
    ...(catalogError !== undefined
      ? { catalogError }
      : {
        catalog: { total: models.length, free: models.filter(model => model.free).length },
        models: advertised.map(model => ({
          id: model.id,
          name: model.name,
          free: model.free,
          contextWindow: model.contextWindow,
          maxTokens: model.maxTokens,
          tools: model.toolCall,
          input: model.inputModalities.join('+'),
        })),
      }),
  })
  return catalogError === undefined ? 0 : 1
}

/**
 * Probe one model with a minimal streaming request.
 * @param model - the model id to probe.
 * @param json - whether to emit JSON.
 * @returns the process exit code.
 */
async function probe(model: string, json: boolean): Promise<number> {
  const { streamChat } = await import('./api.ts')
  const identity = {
    client: 'cli',
    version: 'latest',
    sessionId: createSessionId(),
    projectId: deriveProjectId(process.cwd()),
  }
  const started = Date.now()
  let text = ''
  try {
    for await (const chunk of streamChat({
      model,
      accessToken: PUBLIC_TOKEN,
      identity,
      messages: [{ role: 'user', content: 'Reply with exactly: OK' }],
      maxTokens: 32,
      baseUrl: DEFAULT_BASE_URL,
    })) {
      text += chunk.content ?? ''
    }
    report(json, { ok: true, command: 'probe', model, reply: text.trim(), elapsedMs: Date.now() - started })
    return 0
  } catch (error) {
    report(json, {
      ok: false,
      command: 'probe',
      model,
      code: typeof (error as { status?: unknown }).status === 'number' ? String((error as { status: number }).status) : 'UNKNOWN',
      message: error instanceof Error ? error.message : String(error),
      elapsedMs: Date.now() - started,
    })
    return 1
  }
}

/**
 * Print a result in the requested format.
 * @param json - whether to emit JSON.
 * @param payload - the result to print.
 */
function report(json: boolean, payload: Record<string, unknown>): void {
  if (json) {
    process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`)
    return
  }
  process.stdout.write(`${render(payload)}\n`)
}

/**
 * Render a result as human-readable text.
 * @param payload - the result to print.
 * @returns the text block.
 */
function render(payload: Record<string, unknown>): string {
  const lines: string[] = []
  if (payload.command === 'probe') {
    if (payload.ok === true) {
      lines.push(`OpenCode probe: OK (${String(payload.model)}, ${String(payload.elapsedMs)}ms)`)
      lines.push(`  reply: ${String(payload.reply)}`)
    } else {
      lines.push(`OpenCode probe: FAILED (${String(payload.model)}, ${String(payload.code)})`)
      lines.push(`  ${String(payload.message)}`)
    }
    return lines.join('\n')
  }

  lines.push(`OpenCode gateway: ${String(payload.gateway)}`)
  lines.push(`  credential: ${String(payload.credential)}`)
  if (typeof payload.catalogError === 'string') {
    lines.push(`  catalog:    UNAVAILABLE — ${payload.catalogError}`)
    return lines.join('\n')
  }
  const catalog = payload.catalog as Record<string, unknown>
  lines.push(`  catalog:    ${String(catalog.total)} models (${String(catalog.free)} free)`)
  const models = payload.models
  if (Array.isArray(models)) {
    for (const model of models as Record<string, unknown>[]) {
      const tool = model.tools === true ? 'tools' : 'no-tools'
      const free = model.free === true ? 'free' : 'paid'
      lines.push(
        `    - ${String(model.id)}  [${free}, ${tool}, ${String(model.input)}, `
        + `ctx ${String(model.contextWindow)}, out ${String(model.maxTokens)}]`,
      )
    }
  }
  return lines.join('\n')
}

const invocation = parseArgs(process.argv.slice(2))

switch (invocation.command) {
  case 'status':
    process.exitCode = await status(invocation.json, invocation.all)
    break
  case 'probe':
    process.exitCode = await probe(
      process.argv.slice(3).find(argument => !argument.startsWith('-')) ?? 'deepseek-v4.1-flash-free',
      invocation.json,
    )
    break
  case 'help':
  case '--help': {
    process.stdout.write(
      'dsh-connect-opencode — OpenCode gateway connectivity diagnostics\n\n'
      + 'Usage: dsh-connect-opencode <command> [--json] [--all]\n\n'
      + 'Commands:\n'
      + '  status        report the gateway catalog and the free models (default)\n'
      + '  probe <model> send one minimal streaming request to a model\n'
      + '  help          show this message\n',
    )
    break
  }
  default:
    process.stderr.write(`Unknown command: ${invocation.command}\nRun \`dsh-connect-opencode help\` for usage.\n`)
    process.exitCode = 2
}
