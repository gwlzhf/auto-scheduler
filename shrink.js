import { randomUUID } from 'node:crypto'
import { Run } from './engine.js'

// Delta debugging over action references, not observations. Every trial starts from a host reset.
function signature(run) {
  const { id, invariant, index, violation } = run.reason ?? {}
  return JSON.stringify([id, invariant, violation, violation === 'timeout' ? null : index])
}
export class Shrink {
  constructor(source, reset, maxTrials) {
    if (
      !(source instanceof Run) ||
      source.status !== 'failed' ||
      !source.sequence.length ||
      source.sequence.some((s) => !s.safe)
    )
      throw Error('Requires failed run with only replaySafe actions')
    this.id = randomUUID()
    this.secret = source.secret
    this.spec = source.spec
    this.target = signature(source)
    this.best = source.sequence.map((s) => s.ref)
    this.reset = reset
    this.max = maxTrials
    this.trace = []
    this.baseline = true
    this.schedule(this.best)
  }
  schedule(candidate) {
    if (this.trace.length >= this.max) return this.finish('incomplete', 'trial budget')
    this.candidate = candidate
    this.trial = null
    this.next = { ...this.reset, phase: 'reset', token: randomUUID() }
  }
  finish(status, reason) {
    this.status = status
    this.reason = reason
    this.next = undefined
    this.trial = null
  }
  report() {
    return {
      id: this.id,
      status: this.status ?? 'running',
      reason: this.reason,
      trials: this.trace.length,
      reduced: this.baseline ? undefined : this.best,
      next: this.trial?.report().next ?? this.next,
    }
  }
  submit(args) {
    if (!this.trial) {
      if (!this.next || this.next.token !== args.token) throw Error('Stale reset')
      if (args.error || args.data?.reset !== true) return this.finish('error', 'reset not confirmed')
      this.next = undefined
      this.trial = new Run(this.spec, undefined, this.candidate)
      this.trial.secret = this.secret
      return
    }
    this.trial.submit(args)
    if (!this.trial.status) return
    const same = this.trial.status === 'failed' && signature(this.trial) === this.target
    this.trace.push({ length: this.candidate.length, status: this.trial.status, reproduced: same })
    if (this.trial.status === 'error' || this.trial.reason === 'budget')
      return this.finish('incomplete', 'trial aborted')
    if (this.baseline && !same) return this.finish('incomplete', 'not reproducible')
    if (same) {
      this.baseline = false
      this.best = this.candidate
      this.width = Math.max(1, Math.floor(this.best.length / 2))
      this.offset = 0
    } else this.offset += this.width
    if (this.best.length <= 1) return this.finish('done')
    if (this.offset >= this.best.length) {
      if (this.width === 1) return this.finish('done')
      this.width = Math.floor(this.width / 2)
      this.offset = 0
    }
    this.schedule(this.best.filter((_, i) => i < this.offset || i >= this.offset + this.width))
  }
}
