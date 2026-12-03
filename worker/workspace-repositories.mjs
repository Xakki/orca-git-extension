import { randomUUID } from 'node:crypto'
import { constants as flags } from 'node:fs'
import { lstat, open, opendir, readFile, readlink, realpath, statfs } from 'node:fs/promises'
import path from 'node:path'
import { policyWorkspaceId } from './branch-status.mjs'

const limits = Object.freeze({ depth: 12, directories: 1024, entries: 12000, repositories: 128, ms: 2500 })
const localFilesystems = new Set([0xef53, 0x58465342, 0x9123683e, 0x01021994])
const linuxPathOnly = 0o10000000 // Linux O_PATH: inspect the mount before opening a directory for reading.
const directoryFlags = linuxPathOnly | flags.O_DIRECTORY | flags.O_NOFOLLOW
const descriptor = (directory) => `/proc/self/fd/${directory.fd}`
const sameInode = (a, b) => a.dev === b.dev && a.ino === b.ino
const stableOrder = (a, b) => a < b ? -1 : a > b ? 1 : 0
export const mountId = async (directory) => /^mnt_id:\s*(\d+)$/m.exec(await readFile(`/proc/self/fdinfo/${directory.fd}`, 'utf8'))?.[1]

async function openDirectory(address, canonical, mount) {
  const directory = await open(address, directoryFlags)
  try {
    if (await readlink(descriptor(directory)) !== canonical) throw new Error('Directory moved or redirected')
    const actualMount = await mountId(directory)
    if (!actualMount || (mount && mount !== actualMount)) throw new Error('Directory crosses a mount boundary')
    return { directory, mount: actualMount, inode: await directory.stat({ bigint: true }) }
  } catch (error) {
    await directory.close()
    throw error
  }
}

async function isRepository(directory, canonical, mount) {
  let git
  try {
    git = await openDirectory(`${descriptor(directory)}/.git`, path.join(canonical, '.git'), mount)
    return (await lstat(`${descriptor(git.directory)}/HEAD`)).isFile()
  } catch (error) {
    if (['ENOENT', 'ENOTDIR', 'ELOOP'].includes(error?.code)) return false
    throw error
  } finally {
    await git?.directory.close()
  }
}

export function installWorkspaceRepositories(orca, handle) {
  const host = orca.host
  const identity = async () => host.has('workspace.readContext') ? policyWorkspaceId(await host.call('workspace.readContext', {})) : null
  let session = null
  let scanning = false
  let generation = 0
  let observedId
  const fail = (error, reason) => ({ error, ...(reason ? { reason } : {}), repos: [], partial: false })

  handle('workspace.repos.scan', async () => {
    if (process.platform !== 'linux') return fail('Scoped folder scanning currently requires Linux', 'local-scan-unavailable')
    if (scanning) return fail('A scoped folder scan is already running')
    scanning = true
    const owner = ++generation
    session = null
    let root
    try {
      const id = await identity()
      if (!id || !host.has('workspace.list')) return fail('No focused Orca workspace with a stable identity', 'workspace-unidentified')
      // Orca may consult its catalog here, but this handler is reached only by the explicit scan button.
      const { workspaces, truncated } = await host.call('workspace.list', {})
      if (truncated !== false) return fail('Orca did not return a complete workspace catalog')
      const rows = Array.isArray(workspaces) ? workspaces.filter((row) => row?.id === id) : []
      const selected = rows[0]
      if (rows.length === 1 && typeof selected.hostId === 'string' && selected.hostId.startsWith('ssh:') && selected.hostId.length > 4) {
        return fail('Scoped discovery is local only', 'ssh-workspace')
      }
      if (rows.length !== 1 || selected.kind !== 'folder' || ![null, 'local'].includes(selected.hostId) || typeof selected.path !== 'string' || !path.isAbsolute(selected.path) || selected.path.startsWith('//')) return fail('Select one focused local Orca folder workspace')
      const canonical = path.resolve(selected.path)
      if (await realpath(canonical) !== canonical || (await identity()) !== id || owner !== generation) return fail('Workspace root is redirected or no longer focused')
      root = await openDirectory(canonical, canonical)
      if (!localFilesystems.has((await statfs(descriptor(root.directory))).type >>> 0)) return fail('Workspace root is not on a supported local filesystem')
      const cutoff = performance.now() + limits.ms
      const reasons = new Set()
      const found = new Map()
      let directories = 0, entries = 0
      function stopped() {
        if (owner !== generation) return true
        if (performance.now() >= cutoff) reasons.add('time')
        if (entries >= limits.entries) reasons.add('entries')
        if (found.size >= limits.repositories) reasons.add('repositories')
        return reasons.has('time') || reasons.has('entries') || reasons.has('repositories') || reasons.has('directories')
      }
      async function walk(current, relative, depth) {
        if (stopped()) return
        directories++
        const absolute = path.join(canonical, relative)
        try {
          if (await isRepository(current.directory, absolute, root.mount)) found.set(relative, current.inode)
        } catch { reasons.add('unreadable-or-mount') }
        if (stopped()) return
        const children = []
        let listing
        try {
          listing = await opendir(descriptor(current.directory), { bufferSize: 32 })
          for (let entry; !stopped() && (entry = await listing.read());) {
            entries++
            if (entry.isDirectory() && !entry.name.startsWith('.')) children.push(entry.name)
          }
        } catch { reasons.add('unreadable') }
        finally { await listing?.close() }
        if (!children.length) return
        if (depth >= limits.depth) { reasons.add('depth'); return }
        for (const name of children.sort(stableOrder)) {
          if (stopped()) return
          if (directories >= limits.directories) { reasons.add('directories'); return }
          let child
          try {
            child = await openDirectory(`${descriptor(current.directory)}/${name}`, path.join(absolute, name), root.mount)
            await walk(child, relative === '.' ? name : `${relative}/${name}`, depth + 1)
          } catch { reasons.add('unreadable-or-mount') }
          finally { await child?.directory.close() }
        }
      }
      await walk(root, '.', 0)
      if ((await identity()) !== id || owner !== generation || (await readlink(descriptor(root.directory))) !== canonical) return fail('Workspace changed during discovery; scan again')
      const ticket = randomUUID()
      session = { ticket, id, canonical, mount: root.mount, inode: root.inode, found }
      return { ticket, workspaceId: id, root: canonical, repos: [...found.keys()].sort(stableOrder), partial: reasons.size > 0, reasons: [...reasons].sort(stableOrder), directories, entries, limits }
    } catch {
      return fail('Could not read the focused local workspace folder')
    } finally {
      await root?.directory.close()
      scanning = false
    }
  })

  async function revalidateSelection(input) {
    const selected = session
    const relative = input?.relative
    if (!selected || input?.ticket !== selected.ticket || !selected.found.has(relative)) return null
    let current
    try {
      if ((await identity()) !== selected.id || session !== selected) return null
      const root = selected.canonical
      current = await openDirectory(root, root, selected.mount)
      if (!sameInode(current.inode, selected.inode)) return null
      let absolute = root
      for (const name of relative === '.' ? [] : relative.split('/')) {
        const nextPath = path.join(absolute, name)
        const parent = current
        current = await openDirectory(`${descriptor(parent.directory)}/${name}`, nextPath, selected.mount)
        await parent.directory.close()
        absolute = nextPath
      }
      if (!sameInode(current.inode, selected.found.get(relative)) || !(await isRepository(current.directory, absolute, selected.mount)) || (await identity()) !== selected.id || session !== selected) return null
      if ((await readlink(descriptor(current.directory))) !== absolute || session !== selected) return null
      const inode = current.inode
      return {
        selection: { repo: absolute, workspaceId: selected.id, root, ticket: selected.ticket, relative },
        current: () => session === selected,
        async matchesDirectory(directory) {
          return session === selected && await readlink(descriptor(directory)) === absolute &&
            sameInode(await directory.stat({ bigint: true }), inode) && await mountId(directory) === selected.mount && session === selected
        }
      }
    } catch { return null }
    finally { await current?.directory.close() }
  }

  handle('workspace.repos.select', async (input) => (await revalidateSelection(input))?.selection ?? null)

  return {
    revalidateSelection,
    workspaceChanged(payload) {
      const id = policyWorkspaceId(payload?.context)
      if ((observedId !== undefined && observedId !== id) || (session && session.id !== id)) {
        generation++
        session = null
      }
      observedId = id
    }
  }
}
