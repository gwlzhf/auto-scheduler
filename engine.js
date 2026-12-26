import { z } from 'zod'
import { randomUUID, createHmac, randomBytes } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'

const name = z.string().min(1).max(128)
const value = z.union([z.string(), z.number(), z.boolean()])
const capture = z
  .record(name, name)
  .refine((v) => Object.keys(v).length <= 32, 'Too many snapshots')
const predicate = z
  .strictObject({
    path: name,
    label: name.optional(),
    severity: z.enum(['warning', 'error', 'critical']).default('error'),
    op: z.enum(['eq', 'contains', 'gte', 'lte']),
    expected: value.optional(),
    otherPath: name.optional(),
    snapshot: name.optional(),
  })
  .refine(
    (p) => [p.expected, p.otherPath, p.snapshot].filter((v) => v !== undefined).length === 1,
    'Supply exactly one of expected, otherPath or snapshot',
  )
export const conditions = z.union([predicate, z.array(predicate).min(1).max(32)])
const call = z.strictObject({ tool: name, args: z.record(z.string(), z.unknown()) })
const boundary = z
  .strictObject({
    arg: name,
    kind: z.enum(['text', 'integer']),
    min: z.number().int().min(-1000000).max(1000000),
    max: z.number().int().min(-1000000).max(1000000),
  })
  .refine(
    (b) => b.min <= b.max && (b.kind === 'integer' || (b.min >= 0 && b.max <= 4096)),
    'Invalid input range',
  )
const action = call.extend({
  when: conditions.optional(),
  after: name.optional(),
  repeatable: z.boolean().default(false),
  replaySafe: z.boolean().default(false),
  observeKeys: z.array(name).min(1).max(10).optional(),
  discover: z.strictObject({ path: name, arg: name }).optional(),
  boundary: boundary.optional(),
  choices: z
    .strictObject({ arg: name, path: name, allow: z.array(value).min(1).max(32) })
    .optional(),
})
const duration = z.number().int().min(1).max(300000)
export const plan = z
  .strictObject({
    seed: z.number().int().min(0).max(4294967295).default(1),
    budget: z.number().int().min(1).max(500).default(50),
    statePaths: z.array(name).min(1).max(64).optional(),
    explore: z.boolean().default(false),
    strategy: z.enum(['coverage', 'random', 'novelty', 'depth', 'mixed']).default('coverage'),
    diagnostics: name.optional(),
    capture: capture.optional(),
    record: z.boolean().default(false),
    compact: z.boolean().default(false),
    disclose: z.array(name).max(32).default([]),
    observe: z
      .array(call.extend({ key: name }))
      .min(1)
      .max(10),
    always: z.array(predicate).max(64).default([]),
    requirements: z
      .array(
        z.strictObject({
          id: name,
          goal: name,
          capture: capture.optional(),
          requires: z.array(name).max(50).default([]),
          actions: z.array(action).min(1).max(30),
          check: conditions,
          retries: z.number().int().min(0).max(10).default(0),
          withinMs: duration.optional(),
          holdMs: duration.optional(),
          pollMs: duration.default(200),
        }),
      )
      .min(1)
      .max(50),
  })
  .refine(
    (p) =>
      new Set(p.requirements.map((r) => r.id)).size === p.requirements.length &&
      new Set(p.observe.map((o) => o.key)).size === p.observe.length,
    'Duplicate id/key',
  )
  .refine((p) => {
    const keys = Object.keys(p.capture ?? {})
    const references = [...p.always]
    for (const r of p.requirements) {
      keys.push(...Object.keys(r.capture ?? {}))
      references.push(...list(r.check))
      for (const a of r.actions) if (a.when) references.push(...list(a.when))
    }
    const known = new Set(keys)
    return (
      known.size === keys.length && references.every((c) => !c.snapshot || known.has(c.snapshot))
    )
  }, 'Duplicate or unknown snapshot name')
  .refine((p) => {
    const done = new Set()
    for (const r of p.requirements)
      if (r.actions.some((a) => a.after && !p.requirements.some((x) => x.id === a.after)))
        return false
    for (let i = 0; i < p.requirements.length; i++)
      for (const r of p.requirements) if (r.requires.every((id) => done.has(id))) done.add(r.id)
    return done.size === p.requirements.length
  }, 'Unknown dependency or cyclic requires')
  .refine(
    (p) =>
      p.requirements.every(
        (r) =>
          (!r.holdMs || r.holdMs < r.withinMs) &&
          r.actions.every(
            (a) =>
              (!a.discover || (a.repeatable && !a.boundary && !a.choices)) &&
              (!a.boundary || (a.repeatable && !a.choices)),
          ),
      ),
    'holdMs requires a longer withinMs; boundary/discover require repeatable and exclude other generators',
  )
  .refine((p) => {
    const keys = new Set(p.observe.map((o) => o.key))
    return p.requirements.every((r) =>
      r.actions.every((a) => !a.observeKeys || a.observeKeys.every((k) => keys.has(k))),
    )
  }, 'Unknown observeKeys entry')

function read(state, path) {
  return path
    .split('.')
    .reduce((v, k) => (v != null && Object.hasOwn(v, k) ? v[k] : undefined), state)
}
const list = (p) => (Array.isArray(p) ? p : [p])
function reference(state, p, snapshots) {
  if (p.snapshot) return snapshots.get(p.snapshot)
  return p.otherPath ? read(state, p.otherPath) : p.expected
}
function check(state, p, snapshots) {
  const a = read(state, p.path),
    b = reference(state, p, snapshots)
  if (a == null || b == null) return false
  if (p.op === 'eq') return typeof a !== 'object' && a === b
  if (p.op === 'contains') return typeof a === 'string' && typeof b === 'string' && a.includes(b)
  return typeof a === 'number' && typeof b === 'number' && (p.op === 'gte' ? a >= b : a <= b)
}
// Keep only diagnostic types, never observed values, expected literals or driver errors.
function evidence(state, conditions, snapshots) {
  return list(conditions).map((p, index) => ({
    index,
    op: p.op,
    actualType: typeof read(state, p.path),
    referenceType: typeof reference(state, p, snapshots),
    ...(p.snapshot ? { snapshot: p.snapshot } : {}),
    pass: check(state, p, snapshots),
  }))
}
function variants(a) {
  if (a.choices) return a.choices.allow
  if (!a.boundary) return [undefined]
  const { min, max, kind } = a.boundary
  const points = [min - 1, min, min + 1, max - 1, max, max + 1]
  return [
    ...new Set(
      kind === 'integer'
        ? points
        : ['', ' ', '中文🙂', ...points.filter((n) => n >= 0).map((n) => 'x'.repeat(n))],
    ),
  ]
}
function canonical(_, v) {
  if (v && typeof v === 'object' && !Array.isArray(v))
    return Object.fromEntries(
      Object.keys(v)
        .sort()
        .map((k) => [k, v[k]]),
    )
  return v
}
export const diagnostics = [
  'consoleErrors',
  'exceptions',
  'unhandledRejections',
  'httpErrors',
  'crashes',
]
const targets = z.array(z.string().regex(/^[a-zA-Z0-9_:-]{1,128}$/)).max(128)

export function matrix(rows) {
  const gaps = rows
    .filter((r) => r.status !== 'passed')
    .map(({ id, gap, waiting }) => ({ id, reason: gap, waiting }))
  return {
    matrix: rows,
    gaps,
    summary: {
      total: rows.length,
      passed: rows.length - gaps.length,
      failed: rows.filter((r) => r.status === 'failed').length,
      unverified: rows.filter((r) => r.status === 'unverified').length,
    },
  }
}
export class Run {
  constructor(spec, clock = () => performance.now(), replay = null) {
    this.spec = plan.parse(spec)
    this.snapshots = new Map()
    this.blocked = new Map()
    this.clock = clock
    this.frames = []
    this.recordBytes = 0
    this.origin = clock()
    this.replay = replay
    this.id = randomUUID()
    this.seed = this.spec.seed
    this.secret = randomBytes(32)
    this.trace = []
    this.sequence = []
    this.nodes = new Set()
    this.edges = []
    this.destinations = new Map()
    this.frequency = new Map()
    this.depth = new Map()
    this.visits = new Map()
    this.discovered = new Set()
    this.used = new Set()
    this.passed = new Set()
    this.observe()
  }
  observe(wait = 0, keys = null) {
    if (keys && this.lastFullState) {
      this.state = { ...this.lastFullState }
      this.queue = this.spec.observe.filter((o) => keys.includes(o.key))
    } else {
      this.state = Object.create(null)
      this.queue = [...this.spec.observe]
    }
    this.issue(this.queue.shift(), 'observe')
    this.notBefore = this.clock() + wait
  }
  issue({ tool, args, key }, phase) {
    if (this.trace.length >= this.spec.budget) return this.finish('incomplete', 'budget')
    this.next = { token: randomUUID(), phase, tool, args, key, requirement: this.active?.id }
  }
  capture(fields, entry) {
    for (const [key, path] of Object.entries(fields ?? {})) {
      const v = read(this.state, path)
      if (!['string', 'number', 'boolean'].includes(typeof v)) {
        this.finish('incomplete', { violation: 'missing capture', snapshot: key })
        return false
      }
      this.snapshots.set(key, v)
      entry.captured ??= []
      entry.captured.push(key)
    }
    return true
  }
  detail(p) {
    if (!p) return {}
    const visible = (path) => this.spec.disclose.includes(path)
    const safe = (v) =>
      typeof v === 'string'
        ? v.slice(0, 128)
        : typeof v === 'number' || typeof v === 'boolean'
          ? v
          : '[missing or non-scalar]'
    return {
      property: p.label ?? p.path,
      ...(p.snapshot ? { snapshot: p.snapshot } : {}),
      path: p.path,
      op: p.op,
      severity: p.severity,
      actual: visible(p.path) ? safe(read(this.state, p.path)) : '[redacted]',
      expected:
        !p.snapshot && visible(p.path) && (!p.otherPath || visible(p.otherPath))
          ? safe(p.otherPath ? read(this.state, p.otherPath) : p.expected)
          : '[redacted]',
    }
  }
  finish(status, reason) {
    this.next = undefined
    this.status = status
    this.reason = reason
    this.state = null
    this.lastFullState = null
    this.activeObserveKeys = null
    this.snapshots.clear()
  }
  coverageRows() {
    return this.spec.requirements.map((r) => {
      const attempts = this.sequence.filter((s) => s.ref.id === r.id)
      const verified = this.trace.filter((t) => t.verified === r.id).length
      const failed = this.status === 'failed' && this.active?.id === r.id
      const waiting = r.requires.filter((id) => !this.passed.has(id))
      const status = failed ? 'failed' : verified ? 'passed' : 'unverified'
      let gap
      if (failed) gap = this.reason?.violation ?? 'failed'
      else if (!verified) {
        if (waiting.length) gap = 'dependency'
        else if (this.reason === 'no enabled action') gap = this.blocked.get(r.id) ?? this.reason
        else if (typeof this.reason === 'string') gap = this.reason
        else gap = this.reason?.violation ?? (this.status ? 'stopped' : 'pending')
      }
      return {
        id: r.id,
        status,
        attempts: attempts.length,
        verified,
        gap,
        waiting,
        untried: r.actions.map((_, i) => i).filter((i) => !attempts.some((s) => s.ref.index === i)),
      }
    })
  }
  report(withMatrix = false) {
    const waitMs = Math.max(0, Math.ceil(this.notBefore - this.clock()))
    const next = this.next && { ...this.next, ...(waitMs ? { waitMs } : {}) }
    if (this.spec.compact && !withMatrix) {
      if (!this.status) return { id: this.id, status: 'running', next }
      const { summary, gaps } = matrix(this.coverageRows())
      return { id: this.id, status: this.status, reason: this.reason, calls: this.trace.length, summary, gaps }
    }
    return {
      id: this.id,
      status: this.status ?? 'running',
      reason: this.reason,
      calls: this.trace.length,
      ...(this.status || withMatrix ? matrix(this.coverageRows()) : {}),
      passed: [...this.passed],
      pending: this.spec.requirements.filter((r) => !this.passed.has(r.id)).map((r) => r.id),
      coverage: {
        states: this.nodes.size,
        discovered: this.discovered.size,
        attempted: this.visits.size,
      },
      next,
    }
  }
  submit({ token, error, data }) {
    if (!this.next || this.next.token !== token) throw Error('Stale or invalid step')
    const now = this.clock()
    if (!error && now < this.notBefore) throw Error('Observation too early; honor next.waitMs')
    const { phase, key, tool, requirement } = this.next
    const entry = { phase, key, tool, requirement }
    this.trace.push(entry)
    if (this.spec.record) {
      const frame = {
        ms: now - this.origin,
        phase,
        key,
        step: this.sequence.length,
        data: phase === 'observe' ? data : null,
        error: !!error,
      }
      this.recordBytes += Buffer.byteLength(JSON.stringify(frame))
      if (this.recordBytes > 8 * 1024 * 1024)
        return this.finish('error', 'recording exceeded 8 MiB')
      this.frames.push(frame)
    }
    if (error) return this.finish('error', 'driver error')
    if (this.active?.withinMs && now - this.start > this.active.withinMs)
      return this.finish('failed', {
        id: this.active.id,
        violation: 'timeout',
        ...this.lastMismatch,
        elapsedMs: Math.round(now - this.start),
      })
    if (phase === 'act') return this.observe(0, this.activeObserveKeys)
    this.state[key] = data
    if (this.queue.length) return this.issue(this.queue.shift(), 'observe')
    this.lastFullState = { ...this.state }
    if (!this.sequence.length && !this.capture(this.spec.capture, entry)) return
    const projection = this.spec.statePaths?.map((p) => read(this.state, p)) ?? this.state
    const hash = createHmac('sha256', this.secret)
      .update(
        JSON.stringify(
          this.snapshots.size ? [projection, Object.fromEntries(this.snapshots)] : projection,
          canonical,
        ),
      )
      .digest('hex')
      .slice(0, 24)
    this.nodes.add(hash)
    if (!this.depth.has(hash)) this.depth.set(hash, this.sequence.length)
    this.frequency.set(hash, (this.frequency.get(hash) ?? 0) + 1)
    if (this.source) this.destinations.set(this.sequence.at(-1).edge, hash)
    entry.state = hash
    if (this.source || (this.previous && this.previous !== hash)) {
      this.edges.push({
        from: this.source ?? this.previous,
        to: hash,
        action: this.source ? this.sequence.at(-1).ref : null,
      })
      this.source = null
    }
    this.previous = hash
    if (this.spec.diagnostics) {
      const counters = read(this.state, this.spec.diagnostics)
      for (const [index, property] of diagnostics.entries()) {
        const count = counters?.[property]
        if (!Number.isSafeInteger(count) || count < 0)
          return this.finish('error', 'invalid diagnostics: ' + property)
        if (count) return this.finish('failed', { violation: 'diagnostic', property, index })
      }
    }
    entry.invariants = evidence(this.state, this.spec.always, this.snapshots)
    const invariant = entry.invariants.findIndex((x) => !x.pass)
    if (invariant >= 0)
      return this.finish('failed', {
        invariant,
        violation: 'invariant',
        ...this.detail(this.spec.always[invariant]),
      })
    if (this.active && !this.verify(entry, now)) return
    this.select(hash, entry)
  }
  verify(entry, now) {
    const r = this.active
    const elapsed = now - this.start
    entry.elapsedMs = Math.round(elapsed)
    entry.checks = evidence(this.state, r.check, this.snapshots)
    const bad = entry.checks.findIndex((x) => !x.pass)
    this.lastMismatch = this.detail(list(r.check)[bad])
    if (bad < 0) this.since ??= now
    else this.since = undefined
    if (bad >= 0 || now - this.since < (r.holdMs ?? 0)) {
      if (r.withinMs && elapsed < r.withinMs)
        this.observe(Math.min(r.pollMs, r.withinMs - elapsed), this.activeObserveKeys)
      else if (!r.withinMs && this.remaining-- > 0) this.observe(0, this.activeObserveKeys)
      else
        this.finish('failed', {
          id: r.id,
          violation: r.withinMs ? 'timeout' : 'check',
          index: bad,
          ...this.lastMismatch,
        })
      return false
    }
    this.lastVerified = r.id
    this.passed.add(r.id)
    entry.verified = r.id
    this.active = undefined
    this.activeObserveKeys = null
    return true
  }
  select(hash, entry) {
    const complete = this.passed.size === this.spec.requirements.length
    if (this.replay && this.sequence.length === this.replay.length)
      return complete ? this.finish('passed') : this.finish('incomplete', 'replay exhausted')
    const random = () => {
      this.seed = (Math.imul(this.seed, 1664525) + 1013904223) >>> 0
      return this.seed / 4294967296
    }
    const strategy =
      this.spec.strategy === 'mixed'
        ? ['coverage', 'coverage', 'random', 'novelty', 'depth'][Math.floor(random() * 5)]
        : this.spec.strategy
    entry.strategy = strategy
    let best
    this.blocked.clear()
    const forced = this.branch?.prefix[this.sequence.length]
    if (forced && forced.hash !== hash) return this.finish('incomplete', 'reset state diverged')
    for (const r of this.spec.requirements) {
      if (!r.requires.every((id) => this.passed.has(id))) continue
      r.actions.forEach((a, index) => {
        if (a.after && a.after !== this.lastVerified) {
          this.blocked.set(r.id, 'after')
          return
        }
        if (a.when && !list(a.when).every((p) => check(this.state, p, this.snapshots))) {
          this.blocked.set(r.id, 'guard')
          return
        }
        const available = a.choices && read(this.state, a.choices.path)
        let values = variants(a)
        if (a.discover) {
          const result = targets.safeParse(read(this.state, a.discover.path))
          if (!result.success) return this.finish('error', 'invalid discovered targets')
          values = [...new Set(result.data)].sort()
        }
        if (
          !values.length ||
          (a.choices && !values.some((v) => Array.isArray(available) && available.includes(v)))
        )
          this.blocked.set(r.id, 'no candidates')
        values.forEach((value, variant) => {
          if (a.discover)
            variant = createHmac('sha256', this.secret).update(value).digest('hex').slice(0, 24)
          if (a.choices && (!Array.isArray(available) || !available.includes(value))) return
          const ref = { id: r.id, index, variant }
          const key = JSON.stringify(ref),
            edge = hash + key
          if (!a.repeatable && this.used.has(JSON.stringify([r.id, index]))) return
          if (!this.replay && this.passed.has(r.id) && !a.repeatable) return
          this.discovered.add(edge)
          const visits = this.visits.get(edge) ?? 0
          if (this.replay) {
            if (!isDeepStrictEqual(ref, this.replay[this.sequence.length])) return
          } else {
            if (complete && (!this.spec.explore || visits)) return
          }
          if (this.branch) {
            if (forced && !isDeepStrictEqual(forced.ref, ref)) return
            if (!forced) this.branch.offer(this.sequence, hash, ref, edge)
          }
          const target = this.destinations.get(edge)
          let cost = visits
          if (strategy === 'novelty') cost = this.frequency.get(target) ?? 0
          if (strategy === 'depth') cost = target ? 501 - this.depth.get(target) : 0
          const score =
            random() +
            (strategy === 'random'
              ? 0
              : (this.passed.has(r.id) ? 1000 : 0) + cost + (this.branch?.seen.has(edge) ? 500 : 0))
          if (!best || score < best.score) best = { score, r, a, value, ref, edge, key, visits }
        })
      })
    }
    if (this.status) return
    if (!best)
      return complete && !this.replay
        ? this.finish('passed')
        : this.finish('incomplete', 'no enabled action')
    const { r, a, ref, value, edge, key, visits } = best
    if (!this.capture(r.capture, entry)) return
    this.lastMismatch = undefined
    this.visits.set(edge, visits + 1)
    this.used.add(JSON.stringify([r.id, ref.index]))
    this.source = hash
    this.active = r
    this.activeObserveKeys = a.observeKeys ?? null
    this.remaining = r.retries
    this.since = undefined
    this.start = this.clock()
    entry.selected = ref
    const generator = a.boundary ?? a.choices ?? a.discover
    this.issue(
      { tool: a.tool, args: generator ? { ...a.args, [generator.arg]: value } : a.args },
      'act',
    )
    if (this.next) this.sequence.push({ ref, safe: a.replaySafe, hash, edge })
  }
}
