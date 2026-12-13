import { Run } from './engine.js'

// Re-evaluate recorded samples on a virtual clock. No driver or reset is ever dispatched.
export function offline(source, { checks = {}, shrink = false, maxTrials = 40 } = {}) {
  if (!(source instanceof Run) || !source.spec.record || !source.status || source.status === 'error')
    throw Error('Requires a completed record:true run')
  if (source.status === 'incomplete')
    return { offline: true, status: 'incomplete', reason: 'source incomplete' }
  const spec = structuredClone(source.spec)
  spec.record = false
  for (const [id, check] of Object.entries(checks)) {
    const req = spec.requirements.find((r) => r.id === id)
    if (!req) throw Error('Unknown requirement')
    req.check = check
  }
  const groups = [{ ms: 0, frames: [] }]
  for (const frame of source.frames) {
    if (frame.phase === 'act')
      groups.push({ ms: previousTime(), ref: source.sequence[frame.step - 1].ref, frames: [] })
    groups.at(-1).frames.push(frame)
  }
  function previousTime() {
    return groups.at(-1).frames.at(-1)?.ms ?? 0
  }
  function simulate(actions) {
    let t = 0
    const run = new Run(
      spec,
      () => t,
      actions.map((g) => g.ref),
    )
    run.secret = source.secret
    for (const group of [groups[0], ...actions]) {
      const origin = t
      for (const frame of group.frames) {
        if (!run.next) return run
        if (frame.phase !== run.next.phase || frame.key !== run.next.key) return null
        t = origin + (frame.ms - group.ms)
        if (t + 0.001 < run.notBefore) return null
        t = Math.max(t, run.notBefore)
        run.submit({ token: run.next.token, data: frame.data })
      }
    }
    return run
  }
  let best = groups.slice(1)
  const baseline = simulate(best)
  if (!baseline?.status)
    return { status: 'incomplete', reason: 'recorded samples insufficient', offline: true }
  const signature = (r) =>
    JSON.stringify([
      r?.status,
      r?.reason?.id,
      r?.reason?.violation,
      r?.reason?.index,
      r?.reason?.invariant,
      r?.sequence.at(-1)?.ref,
    ])
  let trials = 0,
    complete = false
  if (shrink && baseline.status === 'failed') {
    // Drop irrelevant action groups, retaining only executions with the same triggering action and violation.
    let index = 0
    while (index < best.length && trials < maxTrials) {
      const candidate = best.filter((_, i) => i !== index)
      trials++
      if (signature(simulate(candidate)) === signature(baseline)) {
        best = candidate
        index = 0
      } else index++
    }
    complete = index === best.length
  }
  return {
    offline: true,
    status: baseline.status,
    reason: baseline.reason,
    passed: [...baseline.passed],
    trace: baseline.trace,
    original: groups.length - 1,
    trials,
    complete,
    reduced: best.map((g) => g.ref),
  }
}
