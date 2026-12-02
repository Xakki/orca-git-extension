import { constants as fsFlags } from 'node:fs'
import { open, readlink, realpath, statfs } from 'node:fs/promises'
import path from 'node:path'
import { policyWorkspaceId } from './branch-status.mjs'
import { mountId } from './workspace-repositories.mjs'

const localFilesystems = new Set([0xef53, 0x58465342, 0x9123683e, 0x01021994]) // ext, XFS, Btrfs, tmpfs
const directoryFlags = fsFlags.O_RDONLY | fsFlags.O_DIRECTORY | fsFlags.O_NOFOLLOW
const linuxPathOnly = 0o10000000 // Linux O_PATH; inspect the inode before opening it for I/O.
const descriptor = (file) => `/proc/self/fd/${file.fd}`
const localPath = (value) => typeof value === 'string' && path.isAbsolute(value) && !value.startsWith('//')
const validPanel = (value) => typeof value === 'string' && value.length > 0 && value.length <= 128

async function closeBinding(binding) {
  await Promise.allSettled([binding.root?.close(), binding.admin?.close()])
}

// Only a directly admitted Linux Git directory is supported. Worktree gitfiles and symlinks are not resolved.
async function openBinding(id, repo, nativePath) {
  if (process.platform !== 'linux' || !localPath(repo) || !localPath(nativePath)) return null
  if (path.resolve(repo) !== path.resolve(nativePath)) return null
  const canonical = await realpath(nativePath)
  if (canonical !== path.resolve(nativePath)) return null
  const binding = { id, repo, canonical, users: 0, retired: false }
  try {
    binding.root = await open(canonical, directoryFlags)
    if (await readlink(descriptor(binding.root)) !== canonical) throw new Error('repository moved')
    const gitDir = `${descriptor(binding.root)}/.git`
    binding.admin = await open(gitDir, directoryFlags)
    if (!(await isDirectBinding(binding))) throw new Error('Git directory moved')
    for (const dir of [binding.root, binding.admin]) {
      if (!localFilesystems.has((await statfs(descriptor(dir))).type >>> 0)) throw new Error('filesystem not admitted')
    }
    return binding
  } catch (error) {
    await closeBinding(binding)
    throw error
  }
}

async function isDirectBinding(binding) {
  return await readlink(descriptor(binding.root)) === binding.canonical &&
    await readlink(descriptor(binding.admin)) === path.join(binding.canonical, '.git')
}

async function readHead(binding, guard) {
  if (!(await isDirectBinding(binding)) || (guard && !(await guard.allowed()))) return null
  const entry = await open(`${descriptor(binding.admin)}/HEAD`, linuxPathOnly | fsFlags.O_NOFOLLOW)
  try {
    const metadata = await entry.stat()
    if (!metadata.isFile() || metadata.dev !== (await binding.admin.stat()).dev || metadata.size > 512) return null
    if (guard && (metadata.nlink !== 1 || (await mountId(entry)) !== guard.mount ||
      await readlink(descriptor(entry)) !== path.join(binding.canonical, '.git', 'HEAD') || !(await guard.allowed()))) return null
    const handle = await open(descriptor(entry), fsFlags.O_RDONLY)
    const bytes = Buffer.alloc(513)
    let bytesRead
    try {
      if (guard && !(await guard.allowed())) return null
      bytesRead = (await handle.read(bytes, 0, bytes.length, 0)).bytesRead
    } finally { await handle.close() }
    if (bytesRead >= bytes.length || !(await isDirectBinding(binding))) return null
    const value = bytes.subarray(0, bytesRead).toString('utf8').trimEnd()
    const branch = /^ref: refs\/heads\/([^\s\x00-\x1f\x7f]+)$/.exec(value)?.[1]
    if (branch) return { branch }
    return /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value) ? { detached: value.slice(0, 12) } : null
  } finally {
    await entry.close()
  }
}

const operationMarkers = [
  ['MERGE_HEAD', false], ['CHERRY_PICK_HEAD', false], ['REVERT_HEAD', false], ['BISECT_LOG', false],
  ['rebase-merge', true], ['rebase-apply', true]
]
async function readMetadata(binding, allowed) {
  if (!(await allowed()) || !(await isDirectBinding(binding))) return null
  const mount = await mountId(binding.admin)
  if (!mount || await mountId(binding.root) !== mount) return null
  const head = await readHead(binding, { mount, allowed })
  if (!head) return null
  const markers = []
  for (const [name, directory] of operationMarkers) {
    if (!(await isDirectBinding(binding)) || !(await allowed())) return null
    let entry
    try { entry = await open(`${descriptor(binding.admin)}/${name}`, linuxPathOnly | fsFlags.O_NOFOLLOW) }
    catch (error) { if (error?.code === 'ENOENT') continue; throw error }
    try {
      const metadata = await entry.stat()
      if (!(directory ? metadata.isDirectory() : metadata.isFile() && metadata.nlink === 1) ||
          await mountId(entry) !== mount || await readlink(descriptor(entry)) !== path.join(binding.canonical, '.git', name)) return null
      markers.push(name)
    } finally { await entry.close() }
  }
  if (!(await isDirectBinding(binding)) || !(await allowed())) return null
  return { ...head, markers, checkedAt: Date.now() }
}

export function installPanelReturnRefresh(orca, handle, { mayAdmit, mayArmMetadata, revalidateSelection, preferences }) {
  const host = orca.host
  const context = async () => host.has('workspace.readContext') ? policyWorkspaceId(await host.call('workspace.readContext', {})) : null
  let binding = null
  let pending = null
  let generation = 0
  let observedId
  const settingBusy = preferences.busy
  const previousRead = new Map()
  const isCurrent = (selected) => binding === selected && (!selected.nested || selected.nested.proof.current())

  async function verifyBinding(selected) {
    if (!isCurrent(selected) || !(await isDirectBinding(selected))) return false
    if (selected.nested) {
      const next = await revalidateSelection(selected.nested.input)
      if (!next || next.selection.workspaceId !== selected.id || next.selection.repo !== selected.canonical || !(await next.matchesDirectory(selected.root))) return false
    }
    return isCurrent(selected)
  }

  function invalidate() {
    generation++
    pending = null
    if (!binding) return
    binding.retired = true
    if (!binding.users) void closeBinding(binding)
    binding = null
  }

  async function policy(id) {
    const effective = await preferences.read(id)
    return effective && { enabled: effective.enabled, delay: effective.timing.delayMs, spacing: effective.timing.spacingMs }
  }
  preferences.onWrite(() => {
    generation++
    pending = null
  })

  handle('panelReturn.admit', async ({ repo, panel, scope, metadata } = {}) => {
    if (settingBusy() || !validPanel(panel)) return false
    invalidate()
    const owner = generation
    let candidate = null
    try {
      const id = await context()
      if (!id || !localPath(repo) || process.platform !== 'linux') return false
      if ((!((await policy(id))?.enabled) && !(await mayAdmit(id))) || owner !== generation || (await context()) !== id) return false
      if (scope !== undefined) {
        const input = { ticket: scope?.ticket, relative: scope?.relative }
        const proof = await revalidateSelection(input)
        if (!proof || proof.selection.workspaceId !== id || proof.selection.repo !== repo || owner !== generation) return false
        candidate = await openBinding(id, repo, proof.selection.repo)
        if (!candidate || !(await proof.matchesDirectory(candidate.root))) return false
        candidate.nested = { input, proof }
      } else {
        // The catalog is only available to explicit direct-root admission.
        if (!host.has('workspace.list')) return false
        const { workspaces } = await host.call('workspace.list', {})
        const matches = Array.isArray(workspaces) ? workspaces.filter((workspace) => workspace?.id === id) : []
        if (matches.length !== 1 || matches[0].hostId !== 'local' || owner !== generation || (await context()) !== id) return false
        candidate = await openBinding(id, repo, matches[0].path)
      }
      if (!candidate || !(await readHead(candidate)) || (await context()) !== id || owner !== generation) return false
      if (candidate.nested && !candidate.nested.proof.current()) return false
      const offerMetadata = metadata === true && await mayArmMetadata(id)
      if (owner !== generation || (await context()) !== id || owner !== generation || (candidate.nested && !candidate.nested.proof.current())) return false
      candidate.panel = panel
      binding = candidate
      return offerMetadata ? { admitted: true, metadata: true } : true
    } catch {
      return false
    } finally {
      if (candidate && binding !== candidate) await closeBinding(candidate)
    }
  })

  handle('panelReturn.cancel', ({ panel } = {}) => {
    if (pending?.panel === panel) pending = null
    return null
  })

  handle('panelReturn.read', async ({ repo, panel } = {}) => {
    const admitted = binding
    const owner = generation
    if (!admitted || admitted.repo !== repo || admitted.panel !== panel || pending || admitted.users || settingBusy()) return null
    const ticket = { panel }
    const current = () => isCurrent(admitted) && generation === owner && pending === ticket
    pending = ticket
    try {
      const id = await context()
      if (id !== admitted.id || !current()) return null
      const start = await policy(id)
      if (!start?.enabled || !current() || performance.now() - (previousRead.get(id) ?? -Infinity) < start.spacing) return null
      await new Promise((resolve) => setTimeout(function panelReturnDelayElapsed() { resolve() }, start.delay))
      if (!current() || (await context()) !== id) return null
      const before = await policy(id)
      const focused = await context()
      if (!before?.enabled || before.delay !== start.delay || focused !== id || !current() || performance.now() - (previousRead.get(id) ?? -Infinity) < before.spacing) return null
      admitted.users++
      try {
        if (admitted.nested) {
          if (!(await verifyBinding(admitted))) return null
          const latest = await policy(id)
          if (!latest?.enabled || latest.delay !== before.delay || latest.spacing !== before.spacing) return null
        }
        if (!current()) return null
        previousRead.set(id, performance.now())
        const snapshot = await readHead(admitted)
        if (admitted.nested && !(await verifyBinding(admitted))) return null
        const after = await policy(id)
        const focusedAfter = await context()
        return after?.enabled && after.delay === before.delay && after.spacing === before.spacing && focusedAfter === id && current() ? snapshot : null
      } finally {
        admitted.users--
        if (admitted.retired && !admitted.users) await closeBinding(admitted)
      }
    } catch {
      return null
    } finally {
      if (pending === ticket) pending = null
    }
  })

  for (const [command, mode] of [['panelReturnWorkspaceOn', 'on'], ['panelReturnWorkspaceOff', 'off'], ['panelReturnWorkspaceInherit', 'inherit']]) {
    orca.commands.register(command, async () => await preferences.write(undefined, (previous) => ({ ...previous, mode }))
      ? 'Saved panel return policy for the focused workspace' : 'Panel return policy could not be verified')
  }
  return {
    workspaceChanged(payload) {
      const id = policyWorkspaceId(payload?.context)
      if ((observedId !== undefined && observedId !== id) || (binding && id !== binding.id)) invalidate()
      observedId = id
    },
    async attestMetadata(repo, panel) {
      const selected = binding
      const current = () => isCurrent(selected)
      if (!selected || selected.repo !== repo || selected.panel !== panel || (await context()) !== selected.id || !current()) return null
      return {
        id: selected.id, current, verify: current,
        async read(allowed) {
          if (!current() || selected.users || !(await allowed()) || !current() || selected.users) return null
          selected.users++
          try { return await readMetadata(selected, allowed) }
          finally {
            selected.users--
            if (selected.retired && !selected.users) await closeBinding(selected)
          }
        }
      }
    },
    async attest(repo, panel) {
      const selected = binding
      const current = () => isCurrent(selected)
      if (!selected || selected.repo !== repo || selected.panel !== panel || (await context()) !== selected.id || !(await verifyBinding(selected))) return null
      return { id: selected.id, current, verify: () => verifyBinding(selected) }
    }
  }
}
