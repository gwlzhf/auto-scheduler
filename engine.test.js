import test from 'node:test'
import assert from 'node:assert/strict'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { fileURLToPath } from 'node:url'
import { Run } from './engine.js'

const call = { tool: 'snapshot', args: {} }
const spec = {
  observe: [
    { ...call, key: 'ui' },
    { ...call, key: 'backend' },
  ],
  requirements: [
    {
      id: 'R1',
      goal: 'consistent totals',
      actions: [{ tool: 'submit', args: {} }],
      check: { path: 'ui.total', op: 'eq', otherPath: 'backend.total' },
      retries: 1,
    },
  ],
}
function step(run, data) {
  run.submit({ token: run.next.token, data })
}
test('stdio: cross-driver check, eventual retry without repeating action', async (t) => {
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
  const tools = await client.listTools()
  assert.ok(tools.tools.some((t) => t.name === 'test_shrink'))
  let r = await invoke('test_plan', { spec })
  for (const total of [0, 0, null, 10, 0, 10, 10]) {
    r = await invoke('test_step', { id: r.id, token: r.next.token, data: { total } })
  }
  assert.equal(r.status, 'passed')
  const report = await invoke('test_report', { id: r.id })
  assert.equal(report.trace.filter((e) => e.phase === 'act').length, 1)
  assert.ok((await invoke('test_close', { id: r.id })).closed)
})
test('stale result rejected; missing observations never equal', () => {
  const run = new Run(spec)
  const token = run.next.token
  step(run, {})
  assert.throws(() => run.submit({ token, data: {} }))
  while (run.next) step(run, {})
  assert.equal(run.status, 'failed')
})
test('budget, guard and invariant stop before dispatch', () => {
  for (const [patch, status] of [
    [{ budget: 1 }, 'incomplete'],
    [{ always: [{ path: 'ui.ok', op: 'eq', expected: true }] }, 'failed'],
    [
      {
        requirements: [
          {
            ...spec.requirements[0],
            actions: [{ ...call, when: { path: 'ui.ok', op: 'eq', expected: true } }],
          },
        ],
      },
      'incomplete',
    ],
  ]) {
    const run = new Run({ ...spec, ...patch })
    while (run.next) step(run, {})
    assert.equal(run.status, status)
    assert.ok(run.trace.every((e) => e.phase === 'observe'))
  }
})
