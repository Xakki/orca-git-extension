import { randomUUID } from 'node:crypto'
import { isIP } from 'node:net'
import { policyWorkspaceId } from './automation-preferences.mjs'

const key = 'ssh-workspace.binding.v1'
const workspaceId = (id) => typeof id === 'string' && id.length <= 2048 && !/[\x00-\x1f\x7f]/.test(id) ? policyWorkspaceId({ workspaceId: id }) : null
const hostIdPattern = /^ssh:[^\s\x00-\x1f\x7f]{1,256}$/
const hostPattern = /^(?=.{1,253}$)(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?\.)+[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?\.?$/
const safeComponent = (name) => name && name !== '.' && name !== '..' && !/[\\\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069\p{Surrogate}]/u.test(name)

function bindingFields(input) {
  const { nativeId, hostId, host, account, port, root } = input ?? {}
  if ((nativeId !== null && !workspaceId(nativeId)) || (hostId !== null && (typeof hostId !== 'string' || !hostIdPattern.test(hostId))) || (nativeId && !hostId)) return null
  if (typeof host !== 'string' || (!isIP(host) && !hostPattern.test(host))) return null
  if (typeof account !== 'string' || !/^[a-zA-Z_][a-zA-Z0-9_.-]{0,63}$/.test(account)) return null
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null
  if (typeof root !== 'string' || Buffer.byteLength(root) > 1024 || !root.startsWith('/') || !root.slice(1).split('/').every(safeComponent)) return null
  return { nativeId, hostId, host, account, port, root }
}

const validRevision = (id) => typeof id === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id)
const keys = ['nativeId', 'hostId', 'host', 'account', 'port', 'root', 'revision']
const sameBinding = (a, b) => !!a && !!b && keys.every((field) => a[field] === b[field])
const fail = (error) => ({ error })

export function installSshWorkspace(orca, handle, scanTransport, historyTransport) {
  const { host } = orca
  let focusedId = null
  let generation = 0
  let updating = false
  let uncertain = false
  let scanning = null
  let reading = null
  let session = null

  const get = async () => {
    const { value } = await host.call('storage.get', { key })
    if (value === null) return null
    const fields = bindingFields(value)
    if (!fields || !validRevision(value.revision) || Object.keys(value).length !== keys.length) throw new Error('Invalid saved SSH binding')
    return { ...fields, revision: value.revision }
  }
  const matchesFocus = (binding) => !binding.nativeId || binding.nativeId === focusedId
  function invalidate() {
    generation++
    session = null
    scanning?.abort()
    reading?.abort()
  }

  handle('sshWorkspace.read', async () => {
    try { return { binding: await get(), focusedId, uncertain } }
    catch { return fail('Could not read the saved SSH workspace binding') }
  })

  async function change(input, revoke = false) {
    const fields = revoke ? null : bindingFields(input)
    if (!revoke && !fields) return fail('Enter an exact SSH host, account, port and absolute workspace root without aliases or path redirects')
    if (updating) return fail('The SSH workspace binding is already being updated')
    updating = true
    invalidate()
    const owner = generation
    try {
      const previous = await get().catch((error) => { if (!revoke) throw error; return null })
      if ((previous?.revision ?? null) !== input?.revision) return fail('The saved SSH workspace binding changed; reopen the sheet')
      if (!revoke && (!matchesFocus(fields) || owner !== generation)) return fail('The Orca workspace does not match the entered native workspace ID')
      const binding = revoke ? null : { ...fields, revision: randomUUID() }
      uncertain = true
      const result = await (revoke ? host.call('storage.delete', { key }) : host.call('storage.set', { key, value: binding }))
      const saved = await get()
      if (result?.ok !== true || (revoke ? saved !== null : !sameBinding(saved, binding))) return fail('Could not verify the SSH workspace binding update')
      uncertain = false
      return { binding: saved, focusedId, uncertain }
    } catch { return fail('Could not update the saved SSH workspace binding') }
    finally { updating = false }
  }

  handle('sshWorkspace.save', (input) => change(input))
  handle('sshWorkspace.revoke', (input) => change(input, true))
  handle('sshWorkspace.scan', async ({ revision } = {}) => {
    if (!scanTransport || scanning || reading || updating || uncertain || !validRevision(revision)) return fail('Scoped SSH discovery is unavailable or already running')
    const owner = ++generation
    session = null
    const controller = new AbortController()
    scanning = controller
    try {
      const binding = await get()
      const current = () => owner === generation && !updating && !uncertain && binding?.revision === revision && matchesFocus(binding)
      if (!current()) return fail('No matching saved SSH workspace binding; reopen the sheet')
      const result = await scanTransport(binding, controller.signal)
      if (!sameBinding(binding, await get()) || !current()) return fail('SSH workspace binding changed during discovery; scan again')
      const ticket = randomUUID()
      session = { ticket, binding, repos: new Set(result.repos), selection: null }
      return { ...result, ticket }
    } catch { return fail('Scoped SSH discovery failed: check the exact host, trusted host key, login, and supported workspace root') }
    finally { scanning = null }
  })
  handle('sshWorkspace.select', async ({ ticket, relative } = {}) => {
    const selected = session
    if (!selected || selected.ticket !== ticket || !selected.repos.has(relative)) return null
    try {
      if (!sameBinding(selected.binding, await get()) || session !== selected || !matchesFocus(selected.binding)) return null
      const root = selected.binding.root
      const path = relative === '.' ? root : `${root}/${relative}`
      reading?.abort()
      return (selected.selection = { path, selectionTicket: randomUUID(), relative })
    } catch { return null }
  })

  handle('sshWorkspace.history', async ({ selectionTicket, revision } = {}) => {
    const owner = session
    const selection = owner?.selection
    if (!historyTransport || reading || scanning || updating || uncertain || !selection ||
        selection.selectionTicket !== selectionTicket || owner.binding.revision !== revision) return fail('Select a repository from a current scoped SSH scan first')
    const controller = new AbortController()
    reading = controller
    const current = () => !controller.signal.aborted && session === owner && owner.selection === selection &&
      !updating && !uncertain && matchesFocus(owner.binding)
    try {
      if (!sameBinding(owner.binding, await get()) || !current()) return fail('The saved SSH selection is no longer current')
      const result = await historyTransport(owner.binding, selection.relative, controller.signal)
      if (!sameBinding(owner.binding, await get()) || !current()) return fail('The saved SSH selection changed while reading')
      return result
    } catch { return fail('Scoped Git history could not be read; check SSH trust and the supported repository layout') }
    finally { reading = null }
  })

  return ({ context } = {}) => {
    const id = workspaceId(context?.workspaceId)
    if (focusedId !== id) invalidate()
    focusedId = id
  }
}
