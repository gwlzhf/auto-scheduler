import { readFileSync } from 'node:fs'
import { z } from 'zod'

// The server operator owns all executable code. A plan can select aliases, not scripts.
const binding = z.strictObject({
  phase: z.enum(['observe', 'act']),
  testType: z.enum(['csharp', 'js']),
  code: z.string().min(1),
  offUi: z.boolean().optional(),
  arg: z.string().min(1).optional(),
})
const config = z.strictObject({
  url: z.string().url(),
  tools: z.record(z.string(), binding),
})

// McpHttpTransport in McpTestAgent accepts stateless POSTs with integer JSON-RPC ids.
export function connectTester(file) {
  const { url, tools } = config.parse(JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, '')))
  const endpoint = new URL(url)
  if (!['http:', 'https:'].includes(endpoint.protocol)) throw Error('Invalid MCP endpoint')
  let id = 0
  return testerDriver(tools, async (args, signal) => {
    const request = {
      jsonrpc: '2.0',
      id: ++id,
      method: 'tools/call',
      params: { name: 'tester', arguments: args },
    }
    const response = await fetch(endpoint, {
      method: 'POST',
      redirect: 'error',
      signal,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(request),
    })
    if (!response.ok) throw Error('MCP HTTP error')
    const rpc = await response.json()
    if (rpc.id !== request.id || rpc.error || !rpc.result) throw Error('MCP protocol error')
    return rpc.result
  })
}

class Violation extends Error {}
export function testerDriver(tools, callTester) {
  return async ({ tool, args, phase }, signal) => {
    if (!Object.hasOwn(tools, tool)) throw Error('Unapproved tool')
    const { phase: allowed, arg, testType, offUi, code } = binding.parse(tools[tool])
    if (phase !== allowed || Object.keys(args).length !== (arg ? 1 : 0))
      throw Error('Unexpected step')
    let script = code
    if (arg) {
      // Only substitute a quoted scalar literal, never source code or a tool name.
      const value = args[arg]
      if (
        !Object.hasOwn(args, arg) ||
        !code.includes('__ARG_JSON__') ||
        !['string', 'number', 'boolean'].includes(typeof value)
      )
        throw Error('Invalid argument')
      const literal = JSON.stringify(value).replace(
        /[\u007f-\uffff]/g,
        (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'),
      )
      script = code.replaceAll('__ARG_JSON__', () => literal)
    }
    const reply = await callTester(
      { testType, code: script, ...(offUi === undefined ? {} : { offUi }) },
      signal,
    )
    const raw =
      reply.structuredContent ?? JSON.parse(reply.content.find((c) => c.type === 'text').text)
    const passed = raw.passed ?? raw.Passed
    const assertions = raw.assertions ?? raw.Assertions ?? []
    if ((raw.compileErrors ?? raw.CompileErrors)?.length) throw new Violation('compile')
    if ((raw.runtimeErrors ?? raw.RuntimeErrors)?.length) throw new Violation('runtime')
    if (passed === false || assertions.some((a) => (a.passed ?? a.Passed) === false))
      throw new Violation('assertion')
    if (reply.isError || passed !== true) throw Error('Invalid tester response')
    if (phase === 'act') return null
    const states = assertions.map((a) => a.name ?? a.Name).filter((n) => n?.startsWith('state:'))
    if (states.length !== 1) throw Error('Missing or ambiguous state')
    return JSON.parse(states[0].slice(6))
  }
}

export async function drive(run, execute, signal) {
  const { setTimeout: delay } = await import('node:timers/promises')
  while (run.next) {
    const { token, waitMs, tool, args, phase } = run.report().next
    try {
      signal?.throwIfAborted()
      if (waitMs) {
        await delay(waitMs, undefined, { signal })
        continue
      }
      const data = await execute({ tool, args, phase }, signal)
      signal?.throwIfAborted()
      run.submit({ token, data })
    } catch (err) {
      run.submit({ token, error: 'driver error' })
      if (signal?.aborted) run.finish('error', 'batch interrupted')
      else if (err instanceof Violation)
        run.finish('failed', { violation: err.message, tool, phase })
    }
  }
  return run.report()
}
