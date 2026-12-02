import { randomUUID } from 'node:crypto'
import { policyWorkspaceId } from './branch-status.mjs'

export function installProjectReviewAutomation(orca, handle, options) {
  return installScopedReadAutomation(orca, handle, {
    ...options, route: 'reviews', commandPrefix: 'projectReviews', label: 'project PR'
  })
}

export function installScopedReadAutomation(orca, handle, { attest, readProject, verifyTarget, route, commandPrefix, label, preferences, requireCredential = true, pinTiming = !!verifyTarget }) {
  let pin = null
  let observedId
  let observedBranch
  let generation = 0
  const invalidate = () => {
    generation++
    const old = pin
    pin = null
    old?.abort?.abort()
  }
  const nativeContext = async () => orca.host.has('workspace.readContext') ? orca.host.call('workspace.readContext', {}) : null
  async function policy(id) {
    const value = await preferences.read(id)
    return value && { enabled: value.enabled, interval: value.timing.intervalMs, delay: value.timing.startDelayMs }
  }
  preferences.onWrite(invalidate)
  for (const [suffix, mode] of [['On', 'on'], ['Off', 'off'], ['Inherit', 'inherit']]) {
    orca.commands.register(`${commandPrefix}Workspace${suffix}`, async () => await preferences.write(undefined, (previous) => ({ ...previous, mode }))
      ? `Saved ${label} automation policy for the focused workspace` : `${label} automation policy could not be verified`)
  }
  const matches = (current, input) => current && input?.panel === current.panel && input?.ticket === current.ticket && input?.repo === current.repo
  const eligible = async (current) => {
    if (pin !== current || !current.binding.current() || !(await current.binding.verify())) return null
    if (verifyTarget && (!(await verifyTarget(current.repo, current.project)) || !(await current.binding.verify()))) return null
    const native = await nativeContext()
    if (policyWorkspaceId(native) !== current.id || native?.branch !== current.branch) return null
    const effective = await policy(current.id)
    if (pin !== current || !current.binding.current() || !effective?.enabled) return null
    if (pinTiming && (effective.delay !== current.timing.delay || effective.interval !== current.timing.interval)) return null
    return effective
  }

  handle(`${route}.autoStop`, (input) => {
    if (matches(pin, input)) invalidate()
    return null
  })
  handle(`${route}.autoRead`, async (input) => {
    const current = pin
    if (!matches(current, input) || current.abort) return null
    const abort = current.abort = new AbortController()
    try {
      const before = await eligible(current)
      if (!before) { if (pin === current) invalidate(); return null }
      const remaining = Math.ceil(current.anchor + (current.started ? before.interval : before.delay) - performance.now())
      if (remaining > 0) return { delayMs: remaining }
      const data = await readProject(current.project, {
        signal: abort.signal,
        allowed: async () => {
          const effective = await eligible(current)
          return !!effective && !abort.signal.aborted && effective.interval === before.interval && effective.delay === before.delay
        },
        credentialFingerprint: current.credentialFingerprint
      })
      const after = await eligible(current)
      if (!after) { if (pin === current) invalidate(); return null }
      current.anchor = performance.now()
      current.started = true
      return { data, delayMs: after.interval }
    } catch {
      if (pin === current) invalidate()
      return null
    } finally {
      current.abort = null
    }
  })

  return {
    async mayAdmit(id) { return (await policy(id))?.enabled === true },
    async capture(repo, panel) {
      if (!panel) return null
      try {
        const owner = generation
        const binding = await attest(repo, panel)
        if (!binding) return null
        const native = await nativeContext()
        const id = policyWorkspaceId(native)
        const effective = await policy(binding.id)
        if (owner !== generation || !binding.current() || id !== binding.id || typeof native?.branch !== 'string' || !effective?.enabled) return null
        return { owner, binding, id, branch: native.branch, timing: effective }
      } catch { return null }
    },
    async arm({ repo, panel, project, credentialFingerprint, captured }) {
      if (!captured || (requireCredential && !credentialFingerprint) || captured.owner !== generation) return null
      try {
        const { owner, binding, id, branch } = captured
        const native = await nativeContext()
        const effective = await policy(id)
        if (owner !== generation || !binding.current() || policyWorkspaceId(native) !== id || native?.branch !== branch || !effective?.enabled) return null
        if (pinTiming && (effective.delay !== captured.timing.delay || effective.interval !== captured.timing.interval)) return null
        invalidate()
        const ticket = randomUUID()
        pin = { ticket, repo, panel, project, credentialFingerprint, binding, id, branch, timing: effective, anchor: performance.now(), started: false, abort: null }
        return { ticket, delayMs: effective.delay }
      } catch { return null }
    },
    workspaceChanged(payload) {
      const id = policyWorkspaceId(payload?.context)
      const branch = payload?.context?.branch
      if ((observedId !== undefined && (observedId !== id || observedBranch !== branch)) || (pin && (pin.id !== id || pin.branch !== branch))) {
        invalidate()
      }
      observedId = id
      observedBranch = branch
    }
  }
}
