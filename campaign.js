import { randomUUID, randomBytes, createHash } from 'node:crypto'
import { mkdirSync, existsSync, readFileSync, writeFileSync, renameSync } from 'node:fs'
import { join } from 'node:path'
import { Run, plan, matrix } from './engine.js'

// Hosts supply a fixture reset, never a shell command. The frontier holds references only.
export class Campaign {
  constructor({ spec, reset, maxRounds = 8, coverageKey }) {
    this.spec = plan.parse(spec)
    if (this.spec.requirements.some((r) => r.actions.some((a) => !a.replaySafe)))
      throw Error('Campaign requires replaySafe on every action')
    this.id = randomUUID()
    this.reset = reset
    this.maxRounds = maxRounds
    this.rounds = []
    this.rows = this.spec.requirements.map((r) => ({
      id: r.id,
      status: 'unverified',
      attempts: 0,
      verified: 0,
      waiting: [],
      gap: 'not started',
      untried: r.actions.map((_, i) => i),
    }))
    this.frontier = new Map()
    this.attempted = new Set()
    this.nodes = new Set()
    this.secret = randomBytes(32)
    this.calls = 0
    if (coverageKey) {
      const dir = process.env.TEST_SCHEDULER_COVERAGE_DIR
      if (!dir || !/^[a-zA-Z0-9_-]{1,64}$/.test(coverageKey))
        throw Error('Configure TEST_SCHEDULER_COVERAGE_DIR and a valid key')
      mkdirSync(dir, { recursive: true, mode: 0o700 })
      const digest = createHash('sha256').update(JSON.stringify(this.spec)).digest('hex')
      this.path = join(dir, coverageKey + '-' + digest + '.json')
      if (existsSync(this.path)) {
        const c = JSON.parse(readFileSync(this.path, 'utf8'))
        this.secret = Buffer.from(c.salt, 'hex')
        this.nodes = new Set(c.nodes)
        this.attempted = new Set(c.attempted)
      }
    }
    this.schedule([])
  }
  checkpoint() {
    if (!this.path) return
    try {
      const temp = this.path + '.' + this.id + '.tmp'
      writeFileSync(
        temp,
        JSON.stringify({
          salt: this.secret.toString('hex'),
          nodes: [...this.nodes],
          attempted: [...this.attempted],
        }),
        { mode: 0o600 },
      )
      renameSync(temp, this.path)
      this.saved = true
    } catch {
      this.saved = false
    }
  }
  schedule(prefix) {
    this.prefix = prefix
    this.next = { ...this.reset, phase: 'reset', token: randomUUID() }
    this.run = null
  }
  finish(status, reason) {
    this.next = undefined
    this.status = status
    this.reason = reason
  }
  offer(sequence, hash, ref, edge) {
    if (this.attempted.has(edge) || this.frontier.has(edge)) return
    if (this.frontier.size >= 2048) {
      this.truncated = true
      return
    }
    this.frontier.set(edge, [...sequence.map(({ ref, hash }) => ({ ref, hash })), { hash, ref }])
  }
  // Keep only bounded counters and action indices, never snapshot values.
  mergeRows(run, rows = this.rows) {
    for (const [i, row] of run.coverageRows().entries()) {
      const total = rows[i]
      if (row.status !== 'unverified' || total.status === 'unverified') {
        total.status = row.status
        total.gap = row.gap
        total.waiting = row.waiting
      }
      total.attempts += row.attempts
      total.verified += row.verified
      total.untried = total.untried.filter((index) => row.untried.includes(index))
    }
  }
  report(withMatrix = false) {
    const rows = withMatrix && this.run && !this.run.status ? structuredClone(this.rows) : this.rows
    if (rows !== this.rows) this.mergeRows(this.run, rows)
    const next = this.run?.report().next ?? this.next
    if (this.spec.compact && !withMatrix) {
      if (!this.status) return { id: this.id, status: 'running', round: this.rounds.length + 1, next }
      const { summary, gaps } = matrix(rows)
      return {
        id: this.id,
        status: this.status,
        reason: this.reason,
        calls: this.calls,
        round: this.rounds.length,
        summary,
        gaps,
      }
    }
    return {
      id: this.id,
      status: this.status ?? 'running',
      reason: this.reason,
      calls: this.calls,
      ...(this.status || withMatrix ? matrix(rows) : {}),
      round: this.rounds.length + (this.status ? 0 : 1),
      coverage: {
        states: this.nodes.size,
        attempted: this.attempted.size,
        pending: this.frontier.size,
        saved: this.saved,
      },
      next,
    }
  }
  get trace() {
    return this.run?.trace ?? []
  }
  submit(args) {
    if (!this.run) {
      if (!this.next || this.next.token !== args.token) throw Error('Stale reset')
      this.calls++
      if (args.error || args.data?.reset !== true)
        return this.finish('error', 'reset not confirmed')
      this.next = undefined
      this.run = new Run(this.spec)
      this.run.secret = this.secret
      this.run.branch = { prefix: this.prefix, seen: this.attempted, offer: this.offer.bind(this) }
      return
    }
    const run = this.run
    const act = run.next?.phase === 'act'
    run.submit(args)
    this.calls++
    if (act && !args.error) {
      const { edge } = run.sequence.at(-1)
      this.attempted.add(edge)
      this.frontier.delete(edge)
    }
    if (run.previous) this.nodes.add(run.previous)
    if (!run.status) return
    this.mergeRows(run)
    this.rounds.push({
      status: run.status,
      reason: run.reason,
      actions: run.sequence.map((s) => s.ref),
      passed: [...run.passed],
    })
    this.checkpoint()
    if (run.status !== 'passed' && run.reason !== 'no enabled action')
      return this.finish(run.status, run.reason)
    if (run.sequence.length < this.prefix.length)
      return this.finish('incomplete', 'branch unavailable')
    if (!this.frontier.size) {
      if (this.truncated) return this.finish('incomplete', 'frontier limit')
      if (this.rounds.some((r) => r.status !== 'passed'))
        return this.finish('incomplete', 'blocked branch')
      return this.finish('passed')
    }
    if (this.rounds.length >= this.maxRounds) return this.finish('incomplete', 'round budget')
    this.schedule([...this.frontier.values()].at(-1))
  }
}
