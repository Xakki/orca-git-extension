import { randomUUID } from 'node:crypto'
import { policyWorkspaceId } from './automation-preferences.mjs'

export function installWorkspaceFollow(orca, handle, preferences) {
  const host = orca.host
  let previous, edge
  const focus = async () => host.has('workspace.readContext') ? policyWorkspaceId(await host.call('workspace.readContext', {})) : null

  async function plan(transition) {
    if (!transition || edge !== transition || await focus() !== transition.to || edge !== transition) return null
    const [source, destination] = await Promise.all([preferences.read(transition.from), preferences.read(transition.to)])
    if (await focus() !== transition.to || edge !== transition || !source || !destination) return null
    if (!destination.enabled && !source.enabled) return null
    return {
      from: transition.from, to: transition.to, ticket: transition.ticket, enabled: destination.enabled,
      delay: (destination.enabled ? destination : source).timing.delayMs
    }
  }
  preferences.onWrite(() => { edge = null })
  handle('workspaceFollow.verify', async ({ from, to, ticket } = {}) => {
    const transition = edge
    if (!transition || transition.from !== from || transition.to !== to || transition.ticket !== ticket) return null
    try { return await plan(transition) } catch { return null }
  })
  return async (payload) => {
    const to = policyWorkspaceId(payload?.context)
    if (to === previous) return
    const from = previous
    previous = to
    edge = from && to ? { from, to, ticket: randomUUID() } : null
    try {
      const notification = await plan(edge)
      if (notification && edge?.ticket === notification.ticket) orca.panels.post?.('workspaceFollow.changed', notification)
    } catch {}
  }
}
