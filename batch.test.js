import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { Run, diagnostics } from './engine.js'
import { drive, testerDriver } from './batch.js'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

function fixture(options) {
  return {
    ...options,
    explore: true,
    diagnostics: 'ui.errors',
    observe: [{ key: 'ui', tool: 'snapshot', args: {} }],
    requirements: [
      {
        id: 'ui',
        goal: 'exercise targets',
        actions: [
          {
            tool: 'interact',
            args: {},
            repeatable: true,
            discover: { path: 'ui.targets', arg: 'target' },
          },
        ],
        check: { path: 'ui.ready', op: 'eq', expected: true },
      },
    ],
  }
}

const snapshot = (targets) => ({
  targets,
  ready: true,
  errors: Object.fromEntries(diagnostics.map((k) => [k, 0])),
})

test('batch discovers changing controls, never trusts tool names, redacts references', async () => {
  for (const strategy of ['coverage', 'random', 'mixed', 'depth', 'novelty']) {
    const run = new Run(fixture({ strategy }))
    const seen = []
    const report = await drive(run, ({ tool, args }) => {
      if (tool === 'snapshot') return snapshot(seen.length ? ['secret2'] : ['secret1'])
      assert.equal(tool, 'interact')
      seen.push(args.target)
    })
    assert.equal(report.status, 'passed')
    assert.deepEqual(seen, ['secret1', 'secret2'])
    assert.ok(!JSON.stringify(run.trace).includes('secret'))
  }
  const run = new Run(fixture({}))
  await drive(run, () => snapshot([{ tool: 'other' }]))
  assert.equal(run.status, 'error')
  assert.equal(run.sequence.length, 0)
})

test('diagnostics fail on each counter and reject incomplete telemetry', async () => {
  for (const key of diagnostics) {
    const run = new Run(fixture({}))
    const data = snapshot([])
    data.errors[key]++
    await drive(run, () => data)
    assert.equal(run.status, 'failed')
    assert.equal(run.reason.property, key)
  }
  const run = new Run(fixture({}))
  await drive(run, () => ({ targets: [] }))
  assert.equal(run.status, 'error')
})

test('tester reports failures without disclosing script or diagnostics', async () => {
  for (const [field, expected] of [
    ['compileErrors', 'compile'],
    ['runtimeErrors', 'runtime'],
    ['failedAssertions', 'assertion'],
  ]) {
    const run = new Run(fixture({}))
    const execute = testerDriver(
      { snapshot: { phase: 'observe', testType: 'js', code: 'private' } },
      async () => ({ isError: true, structuredContent: { passed: false, [field]: ['private'] } }),
    )
    const result = await drive(run, execute)
    assert.equal(result.reason.violation, expected)
    assert.ok(!JSON.stringify(result).includes('private'))
  }
})

test('stdio test_batch routes JS discovery and C# actions through HTTP MCP tester', async (t) => {
  const calls = []
  const server = createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    const { id, method, params } = JSON.parse(body)
    calls.push([method, params.name, params.arguments.testType, params.arguments.code])
    const data = snapshot(calls.length === 1 ? ['first'] : ['next'])
    if (calls.length === 5) data.errors.exceptions++
    const text = JSON.stringify({
      passed: true,
      assertions: [{ name: 'state:' + JSON.stringify(data), passed: true }],
    })
    res.end(JSON.stringify({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text }] } }))
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  const dir = mkdtempSync(join(tmpdir(), 'batch-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'config.json')
  writeFileSync(
    file,
    JSON.stringify({
      url: 'http://127.0.0.1:' + server.address().port + '/mcp',
      tools: {
        snapshot: { phase: 'observe', testType: 'js', code: 'observe()' },
        interact: { phase: 'act', testType: 'csharp', arg: 'target', code: 'Act(__ARG_JSON__);' },
      },
    }),
  )
  const client = new Client({ name: 'test', version: '1' })
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: ['index.js'],
      env: { TEST_SCHEDULER_MCP_CONFIG: file },
    }),
  )
  t.after(() => client.close())
  const result = await client.callTool({
    name: 'test_batch',
    arguments: { spec: fixture({ strategy: 'mixed' }) },
  })
  assert.equal(result.structuredContent?.reason?.property, 'exceptions', JSON.stringify(result))
  assert.deepEqual(
    calls.map((c) => c.slice(2)),
    [
      ['js', 'observe()'],
      ['csharp', 'Act("first");'],
      ['js', 'observe()'],
      ['csharp', 'Act("next");'],
      ['js', 'observe()'],
    ],
  )
  assert.ok(calls.every(([method, name]) => method === 'tools/call' && name === 'tester'))
})
