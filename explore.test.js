import test from 'node:test'
import assert from 'node:assert/strict'
import { Run } from './engine.js'
import { Shrink } from './shrink.js'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const base = { observe: [{ key: 'ui', tool: 'read', args: {} }] }
const eq = (path, expected) => ({ path: 'ui.' + path, op: 'eq', expected })
const act = { tool: 'type', args: {} }
const req = { id: 'R', goal: 'reply', actions: [act], check: [eq('code', 200), eq('reply', 'OK')] }
const ok = { code: 200, reply: 'OK' }
const send = (run, data) => run.submit({ token: run.report().next.token, data })

test('graph and coverage: generate each distinct boundary once per projected state', () => {
  const action = {
    ...act,
    repeatable: true,
    boundary: { arg: 'size', kind: 'integer', min: 1, max: 8 },
  }
  const spec = {
    ...base,
    explore: true,
    statePaths: ['ui.view'],
    requirements: [{ ...req, actions: [action] }],
  }
  function exercise() {
    const run = new Run(spec),
      values = []
    while (run.next) {
      if (run.next.phase === 'act') values.push(run.next.args.size)
      send(run, { ...ok, view: 'same', timestamp: run.trace.length })
    }
    assert.equal(run.status, 'passed')
    assert.equal(run.edges.length, 6)
    assert.deepEqual(run.report().coverage, { states: 1, discovered: 6, attempted: 6 })
    assert.deepEqual(new Set(values), new Set([0, 1, 2, 7, 8, 9]))
    return values
  }
  assert.deepEqual(exercise(), exercise())
})
test('monotonic deadline, early sample rejection and hold reset', () => {
  let t = 0
  const run = new Run(
    { ...base, requirements: [{ ...req, withinMs: 100, holdMs: 20, pollMs: 10 }] },
    () => t,
  )
  send(run, {})
  send(run, null)
  send(run, ok)
  assert.throws(() => send(run, ok), /early/)
  t = 10
  send(run, { ...ok, code: 500 })
  t = 20
  send(run, ok)
  t = 30
  send(run, ok)
  assert.equal(run.report().next.waitMs, 10)
  t = 40
  send(run, ok)
  assert.equal(run.status, 'passed')
})
test('live choices intersect the host allowlist and keep stable replay indices', () => {
  const a = {
    ...act,
    repeatable: true,
    choices: { arg: 'target', path: 'ui.enabled', allow: ['first', 'second'] },
  }
  const run = new Run({ ...base, explore: true, requirements: [{ ...req, actions: [a] }] })
  send(run, { ...ok, enabled: ['untrusted', 'second'] })
  assert.equal(run.next.args.target, 'second')
  assert.equal(run.sequence[0].ref.variant, 1)
  send(run, true)
  send(run, { ...ok, enabled: ['first'] })
  assert.equal(run.next.args.target, 'first')
  send(run, true)
  send(run, { ...ok, enabled: [] })
  assert.equal(run.status, 'passed')
  assert.equal(run.edges.length, 2)
})

test('late success cannot satisfy a deadline', () => {
  let t = 0
  const run = new Run({ ...base, requirements: [{ ...req, withinMs: 100 }] }, () => t)
  send(run, {})
  send(run, null)
  t = 101
  send(run, ok)
  assert.equal(run.reason.violation, 'timeout')
})
test('shrink: reset each trial, guard invalid candidates, retain causal setup', () => {
  const spec = {
    ...base,
    requirements: ['noise', 'prepare', 'fail'].map((tool, i) => ({
      ...req,
      id: tool,
      actions: [{ tool, args: {}, replaySafe: true, when: i === 2 ? eq('ready', true) : undefined }],
    })),
  }
  // Seed 1 selects noise then prepare, enabling fail.
  let ready = false,
    failed = false,
    resets = 0
  function drive(job) {
    for (let i = 0; i < 200; i++) {
      const n = job.report().next
      if (!n) return
      if (n.phase === 'reset') {
        resets++
        ready = failed = false
        send(job, { reset: true })
      } else if (n.phase === 'observe') send(job, { ...ok, ready, code: failed ? 500 : 200 })
      else {
        if (n.tool === 'prepare') ready = true
        if (n.tool === 'fail') failed = true
        send(job, true)
      }
    }
    assert.fail('unbounded')
  }
  const run = new Run(spec)
  drive(run)
  assert.equal(run.sequence.length, 3)
  const shrink = new Shrink(run, act, 20)
  drive(shrink)
  assert.equal(shrink.status, 'done')
  assert.equal(resets, shrink.trace.length)
  assert.deepEqual(
    shrink.report().reduced.map((x) => x.id),
    ['prepare', 'fail'],
  )
  run.sequence[0].safe = false
  assert.throws(() => new Shrink(run, act, 10), /replaySafe/)
})
test('stdio: redacted failure file and MCP shrink reset gate', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'scheduler-'))
  const c = new Client({ name: 'test', version: '1' })
  t.after(async () => {
    await c.close()
    rmSync(dir, { recursive: true, force: true })
  })
  await c.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [fileURLToPath(new URL('./index.js', import.meta.url))],
      env: { TEST_SCHEDULER_EVIDENCE_DIR: dir },
    }),
  )
  async function call(name, args) {
    const r = await c.callTool({ name, arguments: args })
    assert.ok(!r.isError, JSON.stringify(r.content))
    return r.structuredContent
  }
  const spec = {
    ...base,
    requirements: [
      { ...req, actions: [{ ...act, replaySafe: true }], check: eq('reply', 'SECRET_EXPECTED') },
    ],
  }
  let r = await call('test_plan', { spec })
  while (r.next)
    r = await call('test_step', { id: r.id, token: r.next.token, data: { reply: 'SECRET_ACTUAL' } })
  assert.equal(r.status, 'failed')
  const file = readFileSync(join(dir, r.id + '.json'), 'utf8')
  assert.ok(!file.includes('SECRET'))
  assert.equal(JSON.parse(file).steps.at(-1).checks[0].pass, false)
  const job = await call('test_shrink', { id: r.id, reset: { tool: 'reset', args: {} } })
  assert.equal(job.next.phase, 'reset')
  const stopped = await call('test_step', { id: job.id, token: job.next.token, data: { reset: false } })
  assert.equal(stopped.status, 'error')
})
