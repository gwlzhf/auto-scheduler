#!/usr/bin/env node
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { z } from 'zod'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Shrink } from './shrink.js'
import { setTimeout as delay } from 'node:timers/promises'
import { Campaign } from './campaign.js'
import { offline } from './offline.js'
import { connectTester, drive } from './batch.js'
import { Run, plan, conditions } from './engine.js'

const modeArg = process.argv.find((a) => a.startsWith('--mode='))?.slice(7)
const mode = modeArg ?? process.env.TEST_SCHEDULER_MODE ?? 'all'
if (!['all', 'plan', 'campaign', 'batch'].includes(mode))
  throw Error('Invalid TEST_SCHEDULER_MODE: ' + mode)
const enabled = {
  all: null,
  plan: new Set(['test_plan', 'test_step', 'test_step_wait', 'test_report', 'test_close']),
  campaign: new Set(['test_campaign', 'test_step', 'test_step_wait', 'test_report', 'test_close', 'test_shrink', 'test_replay']),
  batch: new Set(['test_batch', 'test_report', 'test_close']),
}[mode]
const responseModeArg = process.argv.find((a) => a.startsWith('--response-mode='))?.slice(16)
const responseMode = responseModeArg ?? process.env.TEST_SCHEDULER_RESPONSE_MODE ?? 'both'
if (!['both', 'text'].includes(responseMode))
  throw Error('Invalid TEST_SCHEDULER_RESPONSE_MODE: ' + responseMode)

const server = new McpServer({ name: 'auto-scheduler', version: '1.4.2' })
const runs = new Map()
function register(name, description, inputSchema, fn) {
  if (enabled && !enabled.has(name)) return
  server.registerTool(name, { description, inputSchema }, async (args, extra) => {
    const result = JSON.parse(JSON.stringify(await fn(args, extra)))
    const content = [{ type: 'text', text: JSON.stringify(result) }]
    return responseMode === 'text' ? { content } : { structuredContent: result, content }
  })
}
const id = z.string().uuid()
function get(id) {
  const run = runs.get(id)
  if (!run) throw Error('Unknown run')
  return run
}
function saveEvidence(run) {
  const dir = process.env.TEST_SCHEDULER_EVIDENCE_DIR
  if (dir && run.status === 'failed') {
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 })
      const steps = run.trace.map(({ phase, state, elapsedMs, invariants, checks, selected }) => ({
        phase,
        state,
        elapsedMs,
        invariants,
        checks,
        action: selected && [
          run.spec.requirements.findIndex((r) => r.id === selected.id),
          selected.index,
          selected.variant,
        ],
      }))
      const { violation, index, invariant } = run.reason
      writeFileSync(
        join(dir, run.id + '.json'),
        JSON.stringify({ violation, index, invariant, steps }),
        { flag: 'wx', mode: 0o600 },
      )
      run.saved = true
    } catch {
      run.saved = false
    }
  }
}
let busy = false
register(
  'test_batch',
  'Execute a bounded plan via allowlisted dotnet-host MCP tester bindings (C# / JS).',
  { spec: plan, timeoutMs: z.number().int().min(100).max(300000).default(45000) },
  async ({ spec, timeoutMs }, extra) => {
    if (busy || runs.size >= 32) throw Error('Batch busy or run limit reached')
    if (!process.env.TEST_SCHEDULER_MCP_CONFIG) throw Error('Configure TEST_SCHEDULER_MCP_CONFIG')
    const run = new Run(spec)
    const signal = AbortSignal.any([extra.signal, AbortSignal.timeout(timeoutMs)])
    busy = true
    try {
      const execute = connectTester(process.env.TEST_SCHEDULER_MCP_CONFIG)
      await drive(run, execute, signal)
    } catch {
      run.finish(
        'error',
        signal.aborted ? 'batch interrupted' : 'MCP configuration or driver error',
      )
    } finally {
      runs.set(run.id, run)
      busy = false
      saveEvidence(run)
    }
    return run.report()
  },
)
register(
  'test_plan',
  'Start a bounded test. Execute next through the host MCP allowlist, then call test_step.',
  { spec: plan },
  ({ spec }) => {
    if (runs.size >= 32) throw Error('Close old runs first')
    const run = new Run(spec)
    runs.set(run.id, run)
    return run.report()
  },
)
register(
  'test_step',
  'Submit one MCP observation or action acknowledgement; never retry a write automatically.',
  { id, token: id, data: z.json(), error: z.string().min(1).max(500).optional() },
  (args) => {
    const run = get(args.id)
    run.submit(args)
    saveEvidence(run)
    return run.report()
  },
)
register(
  'test_shrink',
  'Start bounded delta debugging. Only in an isolated fixture. Execute next.reset tool and submit {reset:true} via test_step before every trial.',
  {
    id,
    reset: z.strictObject({
      tool: z.string().min(1).max(128),
      args: z.record(z.string(), z.unknown()),
    }),
    maxTrials: z.number().int().min(1).max(100).default(20),
  },
  ({ id, reset, maxTrials }) => {
    if (runs.size >= 32) throw Error('Close old runs first')
    const source = get(id)
    const job = new Shrink(source instanceof Campaign ? source.run : source, reset, maxTrials)
    runs.set(job.id, job)
    return job.report()
  },
)
register(
  'test_report',
  'Return requirement matrix, gaps, coverage and ordered state/action trace.',
  {
    id,
    includeMatrix: z.boolean().optional(),
    includeTrace: z.boolean().optional(),
    includeGraph: z.boolean().optional(),
    includeRounds: z.boolean().optional(),
    traceTail: z.number().int().min(1).max(500).optional(),
    onlyGaps: z.boolean().default(false),
  },
  ({ id, includeMatrix, includeTrace, includeGraph, includeRounds, traceTail, onlyGaps }) => {
    const run = get(id)
    const compact = Boolean(run.spec?.compact)
    const withMatrix = onlyGaps ? false : (includeMatrix ?? !compact)
    const withTrace = includeTrace ?? (traceTail !== undefined || !compact)
    const withGraph = includeGraph ?? !compact
    const withRounds = includeRounds ?? !compact
    const base = run.report(withMatrix)
    if (onlyGaps && base.matrix) delete base.matrix
    const trace = withTrace
      ? traceTail !== undefined
        ? run.trace.slice(-traceTail)
        : run.trace
      : undefined
    return {
      ...base,
      ...(trace !== undefined ? { trace } : {}),
      ...(withRounds && run.rounds !== undefined ? { rounds: run.rounds } : {}),
      ...(run.saved !== undefined ? { evidenceSaved: run.saved } : {}),
      ...(withGraph && run.nodes ? { graph: { nodes: [...run.nodes], edges: run.edges } } : {}),
    }
  },
)
register('test_close', 'Discard run and pending step.', { id }, ({ id }) => ({
  closed: runs.delete(id),
}))
register(
  'test_campaign',
  'Isolated multi-round exploration. Confirm a real fixture reset with {reset:true} before each round. All actions require replaySafe.',
  {
    spec: plan,
    reset: z.strictObject({ tool: z.string().min(1), args: z.record(z.string(), z.unknown()) }),
    maxRounds: z.number().int().min(1).max(50).default(8),
    coverageKey: z
      .string()
      .regex(/^[a-zA-Z0-9_-]{1,64}$/)
      .optional(),
  },
  (args) => {
    if (runs.size >= 32) throw Error('Close old runs first')
    const job = new Campaign(args)
    if (job.path && [...runs.values()].some((r) => r.path === job.path))
      throw Error('Coverage key already in use')
    runs.set(job.id, job)
    return job.report()
  },
)
register(
  'test_step_wait',
  'Wait before collecting the next observation. Does not execute, submit or repeat an action.',
  { id, token: id },
  async ({ id, token }, { signal }) => {
    const end = performance.now() + 25000
    while (true) {
      const result = get(id).report()
      if (result.next?.token !== token || result.next.phase !== 'observe')
        throw Error('Expected current observation token')
      if (!result.next.waitMs || performance.now() >= end) return result
      await delay(Math.min(result.next.waitMs, Math.max(1, end - performance.now())), undefined, {
        signal,
      })
    }
  },
)
register(
  'test_replay',
  'Offline only: recheck a completed record:true run or last campaign round. Optional shrink removes recorded action groups, not real-world effects.',
  {
    id,
    checks: z.record(z.string(), conditions).optional(),
    shrink: z.boolean().default(false),
    maxTrials: z.number().int().min(1).max(100).default(40),
  },
  (args) => {
    const run = get(args.id)
    return offline(run instanceof Campaign ? run.run : run, args)
  },
)
await server.connect(new StdioServerTransport())
