import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { Campaign } from './campaign.js'
import { Run } from './engine.js'
import { offline } from './offline.js'

const reset = { tool: 'reset', args: {} }
const eq = (expected) => ({ path: 'ui.stage', op: 'eq', expected })
const task = (id, stage, requires = []) => ({
  id,
  goal: id,
  requires,
  actions: [{ tool: id, args: {}, replaySafe: true }],
  check: eq(stage),
})
const spec = {
  record: true,
  observe: [{ key: 'ui', tool: 'read', args: {} }],
  requirements: [task('open', 1), task('type', 2, ['open']), task('clear', 3, ['type'])],
}
spec.requirements[1].actions[0].choices = { arg: 'input', path: 'ui.allowed', allow: ['A', 'B'] }
spec.requirements[2].actions[0].after = 'type'
function drive(job, drift = false) {
  let stage = 0,
    resets = 0
  const actions = []
  for (let i = 0; i < 80; i++) {
    const n = job.report().next
    if (!n) return actions
    let data = true
    if (n.phase === 'reset') {
      stage = 0
      resets++
      data = { reset: true }
    }
    if (n.phase === 'observe') data = { stage, allowed: drift && resets > 1 ? [] : ['A', 'B'] }
    if (n.phase === 'act') {
      stage++
      actions.push(n.args.input ?? n.tool)
    }
    job.submit({ token: n.token, data })
  }
  assert.fail('unbounded')
}
test('campaign restores shared prefix and explores both branches', () => {
  const c = new Campaign({ spec, reset })
  const actions = drive(c)
  assert.equal(c.status, 'passed')
  assert.equal(c.rounds.length, 2)
  assert.equal(actions.length, 6)
  assert.deepEqual(new Set([actions[1], actions[4]]), new Set(['A', 'B']))
  assert.equal(c.report().coverage.pending, 0)
  assert.equal(c.attempted.size, 4)
})
test('reset drift, round limit and unsafe actions fail closed', () => {
  const c = new Campaign({ spec, reset })
  drive(c, true)
  assert.equal(c.reason, 'reset state diverged')
  const limited = new Campaign({ spec, reset, maxRounds: 1 })
  drive(limited)
  assert.equal(limited.reason, 'round budget')
  const unsafe = structuredClone(spec)
  delete unsafe.requirements[0].actions[0].replaySafe
  assert.throws(() => new Campaign({ spec: unsafe, reset }), /replaySafe/)
  unsafe.requirements[0].requires = ['clear']
  assert.throws(() => new Run(unsafe), /cyclic/)
})
test('coverage survives reopening and prioritizes unvisited variants', () => {
  const dir = mkdtempSync(join(tmpdir(), 'campaign-'))
  const old = process.env.TEST_SCHEDULER_COVERAGE_DIR
  try {
    process.env.TEST_SCHEDULER_COVERAGE_DIR = dir
    const args = { spec, reset, coverageKey: 'fixture', maxRounds: 1 }
    const a = new Campaign(args),
      first = drive(a)
    const b = new Campaign(args)
    assert.equal(b.attempted.size, 3)
    const second = drive(b)
    assert.notEqual(first[1], second[1])
    assert.equal(b.attempted.size, 4)
  } finally {
    if (old === undefined) delete process.env.TEST_SCHEDULER_COVERAGE_DIR
    else process.env.TEST_SCHEDULER_COVERAGE_DIR = old
    rmSync(dir, { recursive: true, force: true })
  }
})
test('offline failure minimization keeps dependencies and hides values', () => {
  const s = structuredClone(spec)
  s.requirements[1].requires = []
  s.requirements[1].actions[0].when = { path: 'ui.stage', op: 'gte', expected: 0 }
  const r = new Run(s)
  drive(r)
  assert.equal(r.status, 'passed')
  const bad = { ...eq(999), label: '清空状态', severity: 'critical' }
  const result = offline(r, { checks: { clear: bad }, shrink: true })
  assert.equal(result.status, 'failed')
  assert.equal(result.reason.property, '清空状态')
  assert.equal(result.reason.actual, '[redacted]')
  assert.deepEqual(
    result.reduced.map((x) => x.id),
    ['type', 'clear'],
  )
  assert.equal(offline(r).status, 'passed')
  const unrecorded = new Run({ ...spec, record: false })
  drive(unrecorded)
  assert.throws(() => offline(unrecorded), /record/)
})
test('MCP native wait, offline virtual timing and public diagnostics', async (t) => {
  const client = new Client({ name: 'fixture', version: '1' })
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [fileURLToPath(new URL('./index.js', import.meta.url))],
    }),
  )
  t.after(() => client.close())
  async function invoke(name, args) {
    const res = await client.callTool({ name, arguments: args })
    assert.ok(!res.isError, JSON.stringify(res.content))
    return res.structuredContent
  }
  const single = {
    ...spec,
    disclose: ['ui.stage'],
    requirements: [{ ...task('open', 1), withinMs: 2000, pollMs: 25, holdMs: 20 }],
  }
  const withHistory = {
    ...single,
    capture: { before: 'ui.stage' },
    requirements: [
      { ...single.requirements[0], check: { path: 'ui.stage', op: 'eq', snapshot: 'before' } },
    ],
  }
  let r = await invoke('test_campaign', { spec: withHistory, reset }),
    waits = 0
  while (r.next) {
    const { phase, token, waitMs } = r.next
    if (waitMs) {
      waits++
      r = await invoke('test_step_wait', { id: r.id, token })
      continue
    }
    r = await invoke('test_step', {
      id: r.id,
      token,
      data: phase === 'reset' ? { reset: true } : { stage: 1 },
    })
  }
  assert.equal(r.status, 'passed')
  assert.ok(waits >= 1)
  assert.equal(r.summary.passed, 1)
  const report = await invoke('test_report', { id: r.id })
  assert.equal(report.matrix[0].verified, 1)
  assert.deepEqual(report.gaps, [])
  assert.equal((await invoke('test_replay', { id: r.id })).status, 'passed')
  const neg = new Run({ ...single, requirements: [task('open', 5)] })
  drive(neg)
  assert.equal(neg.reason.actual, 1)
  assert.equal(neg.reason.expected, 5)
})
