import test from 'node:test'
import assert from 'node:assert/strict'
import { Run } from './engine.js'
import { offline } from './offline.js'
import { Campaign } from './campaign.js'

const action = (tool) => ({ tool, args: {}, replaySafe: true })
const spec = {
  record: true,
  capture: { initialTitle: 'ui.title' },
  observe: [{ key: 'ui', tool: 'read', args: {} }],
  always: [{ path: 'ui.title', op: 'eq', snapshot: 'initialTitle' }],
  requirements: [
    {
      id: 'edit',
      goal: 'edit',
      capture: { original: 'ui.text' },
      actions: [action('edit')],
      check: { path: 'ui.dirty', op: 'eq', expected: true },
    },
    {
      id: 'cancel',
      goal: 'cancel',
      requires: ['edit'],
      actions: [action('cancel')],
      check: [
        { path: 'ui.text', op: 'eq', snapshot: 'original' },
        { path: 'ui.dirty', op: 'eq', expected: false },
      ],
    },
  ],
}
function step(run, text, dirty = false) {
  run.submit({
    token: run.next.token,
    data: text === undefined ? null : { text, dirty, title: 'title' },
  })
}
function exercise(run, last) {
  step(run, 'private')
  step(run)
  step(run, 'draft', true)
  step(run)
  step(run, last)
}
test('cancel compares original state, handles retries, offline replay and redaction', () => {
  const s = structuredClone(spec)
  s.requirements[1].retries = 1
  const run = new Run(s)
  exercise(run, 'draft')
  step(run, 'private')
  assert.equal(run.status, 'passed')
  assert.deepEqual(run.report().summary, { total: 2, passed: 2, failed: 0, unverified: 0 })
  assert.equal(offline(run, {}).status, 'passed')
  assert.equal(run.snapshots.size, 0)
  const bad = new Run(spec)
  exercise(bad, 'wrong')
  assert.equal(bad.status, 'failed')
  assert.equal(bad.report().gaps[0].id, 'cancel')
  assert.equal(bad.reason.snapshot, 'original')
  assert.equal(bad.report().summary.failed, 1)
  assert.ok(!JSON.stringify([bad.report(), bad.trace]).includes('private'))
  assert.equal(offline(bad, {}).status, 'failed')
})
test('missing capture prevents dispatch; invalid references rejected', () => {
  const run = new Run(spec)
  step(run, null)
  assert.equal(run.status, 'incomplete')
  assert.equal(run.sequence.length, 0)
  assert.equal(run.report().gaps[0].reason, 'missing capture')
  assert.equal(run.report().gaps[1].reason, 'dependency')
  assert.throws(() => new Run({ ...spec, capture: {} }), /unknown snapshot/)
  assert.throws(
    () => new Run({ ...spec, capture: { initialTitle: 'ui.title', original: 'ui.text' } }),
    /Duplicate/,
  )
})
test('snapshot guard blocks actions and identifies gaps', () => {
  const s = structuredClone(spec)
  s.requirements[0].actions[0].when = { path: 'ui.text', op: 'eq', snapshot: 'initialTitle' }
  const run = new Run(s)
  step(run, 'different')
  assert.deepEqual(
    run.report().gaps.map((g) => g.reason),
    ['guard', 'dependency'],
  )
  assert.deepEqual(run.report().matrix[0].untried, [0])
})
test('campaign captures fresh values per reset and aggregates branches', () => {
  const s = structuredClone(spec)
  s.statePaths = ['ui.title', 'ui.dirty']
  s.requirements[0].actions.push(action('alternate'))
  const job = new Campaign({ spec: s, reset: action('reset') })
  for (const original of ['one', 'two']) {
    job.submit({ token: job.next.token, data: { reset: true } })
    for (const [text, dirty] of [[original, false], [], ['draft', true], [], [original, false]])
      job.submit({
        token: job.report().next.token,
        data: text ? { title: 'title', text, dirty } : null,
      })
  }
  assert.equal(job.status, 'passed')
  assert.equal(job.report().matrix[0].verified, 2)
  assert.deepEqual(job.report().matrix[0].untried, [])
  assert.deepEqual(job.report().gaps, [])
})
