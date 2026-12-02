import { policyWorkspaceId } from './automation-preferences.mjs'
export { policyWorkspaceId } from './automation-preferences.mjs'
const plainItem = { id: 'branch', text: 'Git', tone: 'neutral', tooltip: 'Open Git Control', visible: true }

export function installBranchStatus(orca, readLocalBranch, preferences) {
  const host = orca.host
  const hasStatusBar = host.has('statusBar.update')
  let workspaceId
  let generation = 0
  let timer
  let publishing = Promise.resolve()
  let showingBranch = false
  let manualBusy = false

  const context = () => host.has('workspace.readContext') ? host.call('workspace.readContext', {}) : Promise.resolve(null)

  function publish(item) {
    publishing = publishing.then(() => host.call('statusBar.update', item)).then(() => true, () => false)
    return publishing
  }
  function clearItem() {
    if (!showingBranch) return
    showingBranch = false
    return publish(plainItem)
  }
  async function publishBranch(branch, owner, tooltip) {
    await publishing
    if (owner !== generation || typeof branch !== 'string' || !branch) return false
    showingBranch = true
    const sent = await publish({ ...plainItem, text: branch.slice(0, 128), tooltip })
    return sent && owner === generation
  }

  const effective = preferences.read

  function schedule(id, owner, delay) {
    if (owner !== generation) return
    timer = setTimeout(async function pollBranchBar() {
      timer = undefined
      try {
        const current = await context()
        const policy = policyWorkspaceId(current) === id ? await effective(id) : null
        if (owner !== generation) return
        if (!policy?.enabled) {
          await clearItem()
          return
        }
        // workspace.list fans out to Orca's managed-worktree catalog. The automatic path only
        // uses the renderer's current branch metadata, never repository discovery or a Git process.
        if (!(await publishBranch(current.branch, owner, 'Branch reported by Orca · Open Git Control')) && owner === generation) await clearItem()
        schedule(id, owner, policy.timing.intervalMs)
      } catch {
        if (owner === generation) await clearItem()
      }
    }, delay)
  }

  async function applyContext(current, force = false) {
    const id = policyWorkspaceId(current)
    if (!hasStatusBar || (!force && workspaceId === id)) return
    workspaceId = id
    const owner = ++generation
    clearTimeout(timer)
    timer = undefined
    void clearItem()
    if (!id) return
    try {
      const policy = await effective(id)
      if (policy?.enabled) schedule(id, owner, policy.timing.startDelayMs)
    } catch {}
  }

  preferences.onWrite(() => {
    generation++
    clearTimeout(timer)
    timer = undefined
    void clearItem()
  }, async () => { await applyContext(await context(), true) })

  function registerOverride(command, edit) {
    orca.commands.register(command, async () => {
      try {
        const id = policyWorkspaceId(await context())
        if (!id) return 'No focused Orca workspace with a stable identity'
        if (await preferences.write(id, edit)) return 'Saved branch status settings for the focused workspace'
      } catch {}
      return 'Workspace branch status settings could not be verified'
    })
  }

  registerOverride('branchStatusWorkspaceOn', (previous) => ({ ...previous, mode: 'on' }))
  registerOverride('branchStatusWorkspaceOff', (previous) => ({ ...previous, mode: 'off' }))
  registerOverride('branchStatusWorkspaceInherit', (previous) => ({ ...previous, mode: 'inherit' }))
  registerOverride('branchStatusWorkspacePinTiming', async (previous) => {
    const global = await preferences.defaults()
    return global ? { ...previous, timing: global.timing } : null
  })
  registerOverride('branchStatusWorkspaceInheritTiming', (previous) => ({ ...previous, timing: null }))

  orca.commands.register('refreshBranchStatus', async () => {
    if (manualBusy) return 'Git branch status refresh already in progress'
    manualBusy = true
    const owner = generation
    try {
      const current = await context()
      const id = current?.workspaceId
      if (hasStatusBar && typeof id === 'string' && id && owner === generation) {
        const branch = await readLocalBranch(id, async () => (await context())?.workspaceId === id && owner === generation)
        if (branch && (await context())?.workspaceId === id && await publishBranch(branch, owner, 'Local Git branch · Open Git Control')) return 'Refreshed Git branch status'
      }
    } catch {
      // Manual refresh reports an unavailable branch rather than leaving a pending command.
    } finally {
      manualBusy = false
    }
    return 'Git branch status unavailable for the focused local workspace'
  })

  if (hasStatusBar) {
    void publish(plainItem)
    const owner = generation
    void context().then((current) => owner === generation && applyContext(current)).catch(() => {})
  }
  return (payload) => applyContext(payload?.context ?? null)
}
