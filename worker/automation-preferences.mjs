import { createHash } from 'node:crypto'

export function policyWorkspaceId(context) {
  const id = context?.workspaceId
  return typeof id === 'string' && /^(identity|folder):.+$/.test(id) ? id : null
}

const pollFields = (prefix) => ({
  intervalMs: [`${prefix}IntervalMs`, 180_000, 1000, 3_600_000, 'Interval'],
  startDelayMs: [`${prefix}StartDelayMs`, 15_000, 500, 60_000, 'Start delay']
})
const config = {
  branch: ['branch-status', 'statusBarAutomationDefault', 'Branch status bar', {
    intervalMs: ['statusBarIntervalMs', 15_000, 1000, 3_600_000, 'Interval'],
    startDelayMs: ['statusBarStartDelayMs', 15_000, 500, 3_600_000, 'Start delay']
  }],
  returnHead: ['panel-return', 'panelReturnRefreshDefault', 'HEAD on panel return', {
    delayMs: ['panelReturnDelayMs', 500, 100, 5000, 'Return delay'],
    spacingMs: ['panelReturnSpacingMs', 15_000, 1000, 3_600_000, 'Minimum spacing']
  }],
  panelStatus: ['panel-status', 'panelStatusAutomationDefault', 'Panel Git metadata', pollFields('panelStatusAutomation')],
  workspaceFollow: ['workspace-follow', 'workspaceFollowDefault', 'Follow Orca workspace', {
    delayMs: ['workspaceFollowDelayMs', 500, 100, 5000, 'Workspace event delay']
  }],
  reviews: ['projectReviewsAutomation', 'projectReviewsAutomationDefault', 'Project pull requests', pollFields('projectReviewsAutomation')],
  overviewPr: ['overviewPrAutomation', 'overviewPrAutomationDefault', 'Overview PR', pollFields('overviewPrAutomation')],
  overviewCi: ['overviewCiAutomation', 'overviewCiAutomationDefault', 'Overview CI', pollFields('overviewCiAutomation')],
  overviewStatus: ['overview-status', 'overviewStatusAutomationDefault', 'Overview Git metadata', pollFields('overviewStatusAutomation')],
  ciSummary: ['ciSummaryAutomation', 'ciSummaryAutomationDefault', 'CI summary', pollFields('ciSummaryAutomation')],
  pipelines: ['pipelinesAutomation', 'pipelinesAutomationDefault', 'CI Pipelines list', pollFields('pipelinesAutomation')],
  pipelineDetails: ['pipelineDetailsAutomation', 'pipelineDetailsAutomationDefault', 'CI pipeline run details', pollFields('pipelineDetailsAutomation')]
}
const modeValid = (mode) => ['on', 'off', 'inherit'].includes(mode)
const record = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const inRange = (v, min, max) => Number.isInteger(v) && v >= min && v <= max
const secondsKey = (key) => key.replace(/Ms$/, 'Seconds')
const displaySeconds = (ms) => Math.ceil(ms / 100) / 10

function secondsToMs(value, min, max, roundUp = false) {
  if (!Number.isFinite(value) || value < min / 1000 || value > max / 1000) return null
  const tenths = Math.round(value * 10)
  if (value === tenths / 10) return tenths * 100
  // Orca's native number control cannot enforce a decimal step. Never shorten a timer.
  return roundUp ? (tenths + (value > tenths / 10 ? 1 : 0)) * 100 : null
}

function readGlobalTiming(settings, fields) {
  if (!record(settings)) return null
  const timing = {}
  for (const [key, [legacySetting, fallback, min, max]] of Object.entries(fields)) {
    const setting = secondsKey(legacySetting)
    const value = Object.hasOwn(settings, setting) ? secondsToMs(settings[setting], min, max, true)
      : Object.hasOwn(settings, legacySetting) ? settings[legacySetting] : fallback
    if (!inRange(value, min, max)) return null
    timing[key] = value
  }
  return timing
}

const accountInboxFields = pollFields('accountInbox')
export const readAccountInboxTiming = (settings) => readGlobalTiming(settings, accountInboxFields)

function projectTiming(timing) {
  return timing && Object.fromEntries(Object.entries(timing).map(([key, ms]) => [secondsKey(key), displaySeconds(ms)]))
}

function projectSettings(values) {
  if (!values) return null
  const { global, workspace, enabled, timing } = values
  return { global: { ...global, timing: projectTiming(global.timing) }, workspace: { ...workspace, timing: projectTiming(workspace.timing) }, enabled, timing: projectTiming(timing) }
}

export function installAutomationPreferences(orca, handle) {
  const host = orca.host
  const context = () => host.has('workspace.readContext') ? host.call('workspace.readContext', {}) : Promise.resolve(null)
  const currentId = async () => policyWorkspaceId(await context())
  let observedId, generation = 0
  const scopes = new Map()

  for (const [process, [prefix, flag, title, fields]] of Object.entries(config)) {
    const storageKey = (id) => `${prefix}.v1.` + createHash('sha256').update(id).digest('hex')
    let busy = false
    let beforeWrite, afterWrite
    const parse = (value, legacy = false) => {
      if (legacy && value === null) return { mode: 'inherit', timing: null }
      if (legacy && process !== 'branch' && modeValid(value)) return { mode: value, timing: null }
      if (!record(value) || !modeValid(value.mode) || Object.keys(value).some((key) => key !== 'mode' && key !== 'timing')) return null
      if (value.timing === null) return { mode: value.mode, timing: null }
      if (!record(value.timing)) return null
      const timing = {}
      for (const [key, number] of Object.entries(value.timing)) {
        if (!Object.hasOwn(fields, key) || !inRange(number, fields[key][2], fields[key][3])) return null
        timing[key] = number
      }
      return { mode: value.mode, timing: Object.keys(timing).length ? timing : null }
    }
    const stored = async (id) => host.has('storage.get') ? parse((await host.call('storage.get', { key: storageKey(id) })).value, true) : null
    const defaults = async () => {
      if (!host.has('settings.get')) return null
      const { settings } = await host.call('settings.get', {})
      if (!record(settings)) return null
      const enabled = Object.hasOwn(settings, flag) ? settings[flag] : false
      if (typeof enabled !== 'boolean') return null
      const timing = readGlobalTiming(settings, fields)
      return timing && { enabled, timing }
    }
    async function read(id) {
      if (busy) return null
      const [global, workspace] = await Promise.all([defaults(), stored(id)])
      if (busy || !global || !workspace) return null
      return { global, workspace, enabled: workspace.mode === 'inherit' ? global.enabled : workspace.mode === 'on', timing: { ...global.timing, ...workspace.timing } }
    }
    const fieldInfo = Object.fromEntries(Object.entries(fields).map(([key, [, , min, max, label]]) => [secondsKey(key), { min: min / 1000, max: max / 1000, label }]))
    async function write(expectedId, edit) {
      if (busy || !host.has('storage.get') || !host.has('storage.set')) return false
      const owner = generation
      busy = true
      let verified = false
      try {
        const id = await currentId()
        if (!id || expectedId !== id) return false
        const previous = await stored(id)
        if (!previous) return false
        const next = parse(await edit(previous))
        if (!next || await currentId() !== id || generation !== owner) return false
        beforeWrite?.()
        const result = await host.call('storage.set', { key: storageKey(id), value: next })
        const saved = await stored(id)
        verified = result?.ok === true && saved?.mode === next.mode && Object.keys(fields).every((key) => saved.timing?.[key] === next.timing?.[key])
        return verified && await currentId() === id && generation === owner
      } catch { return false }
      finally {
        busy = false
        if (verified && owner === generation) {
          try { await afterWrite?.() } catch {}
        }
      }
    }
    function save(id, values) {
      return write(id, async (previous) => {
        if (!record(values)) return null
        if (process === 'branch' && values.pinGlobalTiming === true && Object.keys(values).length === 1) {
          const global = await defaults()
          return global && { ...previous, timing: global.timing }
        }
        if (Object.keys(values).some((key) => key !== 'mode' && key !== 'timing')) return null
        if (values.timing === null) return { mode: values.mode, timing: null }
        if (!record(values.timing)) return null
        const timing = {}
        for (const [key, seconds] of Object.entries(values.timing)) {
          if (!Object.hasOwn(fieldInfo, key)) return null
          const msKey = key.replace(/Seconds$/, 'Ms')
          const [, , min, max] = fields[msKey]
          const ms = secondsToMs(seconds, min, max)
          if (ms === null) return null
          const oldMs = previous.timing?.[msKey]
          // A mode-only edit must not rewrite a legacy override shown at lower precision.
          timing[msKey] = seconds === displaySeconds(oldMs) ? oldMs : ms
        }
        return { mode: values.mode, timing }
      })
    }
    scopes.set(process, { title, fieldInfo, read, save, busy: () => busy, onWrite(before, after) { beforeWrite = before; afterWrite = after } })
  }

  handle('automation.settings.read', async () => {
    const owner = generation
    const native = await context()
    const id = policyWorkspaceId(native)
    if (!id) return null
    const processes = await Promise.all([...scopes].map(async ([process, scope]) => ({
      process, title: scope.title, fields: scope.fieldInfo, values: projectSettings(await scope.read(id))
    })))
    if (await currentId() !== id || generation !== owner) return null
    return { id, label: typeof native.displayName === 'string' ? native.displayName : '', processes }
  })
  handle('automation.settings.save', ({ id, process, values } = {}) => {
    if (typeof id !== 'string' || typeof process !== 'string') return false
    return scopes.get(process)?.save(id, values) ?? false
  })
  return {
    scope: (name) => scopes.get(name),
    workspaceChanged(payload) {
      const id = policyWorkspaceId(payload?.context)
      if (observedId !== id) generation++
      observedId = id
    }
  }
}
