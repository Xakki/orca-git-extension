import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, readFileSync, renameSync, symlinkSync, writeFileSync } from 'node:fs'
import fsPromises from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import path from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const tmp = new URL('../tmp/orca-git-automation/', import.meta.url)
mkdirSync(tmp, { recursive: true })
const repo = mkdtempSync(fileURLToPath(new URL('branch-bar-', tmp)))
process.env.GIT_CONFIG_GLOBAL = path.join(repo, 'empty-global-config')
process.env.GIT_CONFIG_NOSYSTEM = '1'
process.env.GIT_CONTROL_ORCA_BIN = 'orca-offline-fixture'
childProcess.execFileSync('git', ['init', '-q', '--initial-branch=automation-fixture'], { cwd: repo })
const { default: activate } = await import('../worker/main.mjs')
const enabled = { statusBarAutomationDefault: true }
const local = { id: 'identity:synthetic-local', path: repo, hostId: 'local', kind: 'worktree', name: 'same-name', branch: 'orca-metadata' }
const other = { ...local, id: 'identity:synthetic-remote', path: path.join(repo, 'not-selected'), hostId: 'ssh:metadata-only' }
const contextFor = ({ id, branch, name }) => ({ workspaceId: id, branch, displayName: name, terminals: [] })
const keyFor = (id) => 'branch-status.v1.' + createHash('sha256').update(id).digest('hex')

async function start(t, { settings = {}, context = contextFor(local), storage = new Map(), fakeProcess, fakeFetch } = {}) {
  const state = { settings: { ...settings }, context, storage, workspaces: [other, local], calls: [], shown: [], launches: [], timers: new Set(), writes: [], legacyTimers: [], statusIds: [], posts: [], fetches: [], returnTimers: [] }
  const schedule = globalThis.setTimeout
  const cancel = globalThis.clearTimeout
  const repeat = globalThis.setInterval
  const spawn = childProcess.spawn
  t.mock.method(globalThis, 'setTimeout', (callback, delay, ...args) => {
    if (callback.name === 'panelReturnDelayElapsed') return state.returnTimers.push({ callback, delay })
    if (callback.name === 'pollBranchBar') {
      const timer = { callback, delay }
      state.timers.add(timer)
      return timer
    }
    if (['pollReviews', 'pollRepos'].includes(callback.name)) {
      state.legacyTimers.push({ kind: 'timeout', name: callback.name, delay })
      return null
    }
    return schedule(callback, delay, ...args)
  })
  t.mock.method(globalThis, 'clearTimeout', (timer) => {
    if (!state.timers.delete(timer)) cancel(timer)
  })
  t.mock.method(globalThis, 'setInterval', (callback, ...args) => {
    if (['pollReviews', 'pollRepos'].includes(callback.name)) {
      state.legacyTimers.push({ kind: 'interval', name: callback.name, delay: args[0] })
      return null
    }
    return repeat(callback, ...args)
  })
  t.mock.method(childProcess, 'spawn', (bin, argv, options) => {
    state.launches.push({ bin, argv, cwd: options.cwd })
    if (fakeProcess) return fakeProcess(bin, argv, options, spawn)
    assert.equal(bin, 'git', 'no other subprocess is allowed')
    assert.deepEqual(argv, ['symbolic-ref', '--quiet', '--short', 'HEAD'])
    assert.equal(options.cwd, repo)
    assert.equal(options.env.GIT_DIR, path.join(repo, '.git'))
    return spawn(bin, argv, options)
  })
  t.mock.method(globalThis, 'fetch', (...args) => {
    state.fetches.push(args[0])
    if (fakeFetch) return fakeFetch(...args)
    throw new Error('HTTP transport is disabled in this offline test')
  })
  syncBuiltinESMExports()
  t.after(() => {
    t.mock.restoreAll()
    syncBuiltinESMExports()
  })
  const register = () => {
    const commands = new Map()
    const events = new Map()
    const panels = new Map()
    activate({
      panels: { handle: (name, fn) => panels.set(name, fn), post: (name, value) => state.posts.push({ name, value }) },
      commands: { register: (name, fn) => commands.set(name, fn) },
      events: { on: (name, fn) => events.set(name, fn) },
      log() {},
      host: {
        has: (method) => ['statusBar.update', 'settings.get', 'workspace.readContext', 'workspace.list', 'storage.get', 'storage.set', 'notifications.show', 'editor.open'].includes(method),
        async call(method, args) {
          state.calls.push(method)
          if (method === 'settings.get') return { settings: state.settings }
          if (method === 'workspace.readContext') return state.contextRead ? state.contextRead() : state.context
          if (method === 'workspace.list') return { workspaces: state.workspaces, truncated: !!state.catalogTruncated }
          if (method === 'statusBar.update') {
            state.statusIds.push(args.id)
            if (args.id === 'reviews' && state.rejectReviewStatus) throw new Error('plugin not enabled: consent pending')
            return state.shown.push(args.text)
          }
          if (method === 'notifications.show') { (state.notifications ??= []).push(args); return { ok: true } }
          if (method === 'storage.get') return { value: storage.get(args.key) ?? null }
          if (method === 'storage.set') {
            state.writes.push(args)
            if (!state.dropStorageWrite) storage.set(args.key, structuredClone(args.value))
            return { ok: true }
          }
          assert.fail(`unexpected host call: ${method}`)
        }
      }
    })
    state.commandIds = [...commands.keys()].sort()
    state.command = (name, args) => commands.get(name)(args)
    state.panel = (name, args) => panels.get(name)(args)
    state.focusChanged = async (next = state.context) => {
      state.context = next
      await events.get('workspace.changed')({ context: next })
      await setImmediate()
    }
  }
  state.restart = async () => {
    state.timers.clear()
    register()
    await setImmediate()
  }
  state.delays = () => Array.from(state.timers, ({ delay }) => delay)
  state.tick = () => {
    const timer = state.timers.values().next().value
    assert.ok(timer, 'expected a scheduled branch poll')
    state.timers.delete(timer)
    return timer.callback()
  }
  await state.restart()
  return state
}

const savePolicy = (state, process, mode, timing = null, id = state.context?.workspaceId) =>
  state.panel('automation.settings.save', { id, process, values: { mode, timing } })
const setPolicy = async (state, process, mode, id) => assert.equal(await savePolicy(state, process, mode, null, id), true)
const assertNoDiscovery = (state) => {
  assert.ok(!state.calls.includes('workspace.list'))
  assert.deepEqual(state.launches, [])
}

const returnInput = { repo, panel: 'offline-panel' }
const linuxOnly = { skip: process.platform !== 'linux' ? 'descriptor-anchored HEAD snapshots require Linux' : false }

test('explicit workspace discovery crosses outer repositories but not hidden paths, symlinks or the depth bound', linuxOnly, async (t) => {
  const root = mkdtempSync(fileURLToPath(new URL('native-folder-', tmp)))
  const outside = mkdtempSync(fileURLToPath(new URL('native-outside-', tmp)))
  const markRepository = (directory) => {
    mkdirSync(path.join(directory, '.git'), { recursive: true })
    writeFileSync(path.join(directory, '.git', 'HEAD'), 'ref: refs/heads/fixture\n')
  }
  const nested = 'one/two/three/project'
  markRepository(root)
  markRepository(path.join(root, nested))
  markRepository(path.join(root, '.hidden', 'repo'))
  markRepository(outside)
  markRepository(path.join(root, ...Array.from({ length: 13 }, (_, index) => `d${index}`)))
  symlinkSync(outside, path.join(root, 'outside-link'), 'dir')
  mkdirSync(path.join(root, 'gitfile'))
  writeFileSync(path.join(root, 'gitfile', '.git'), `gitdir: ${path.join(outside, '.git')}\n`)

  const a = { id: 'folder:fixture-a', kind: 'folder', path: root, hostId: null, name: 'same-name', branch: '' }
  const b = { ...a, id: 'folder:fixture-b', hostId: 'local' }
  const state = await start(t, { context: contextFor(a) })
  state.workspaces = [a, b, other]
  await state.focusChanged(contextFor(a))
  assertNoDiscovery(state)
  const first = await state.panel('workspace.repos.scan', { workspaceId: b.id, path: outside })
  assert.equal(first.workspaceId, a.id)
  assert.equal(first.root, root)
  assert.deepEqual(first.repos, ['.', nested])
  assert.equal(first.partial, true)
  assert.deepEqual(first.reasons, ['depth'])
  const scoped = await state.panel('workspace.repos.select', { ticket: first.ticket, relative: nested })
  assert.deepEqual(scoped, { ticket: first.ticket, repo: path.join(root, nested), root, relative: nested, workspaceId: a.id })
  assert.equal(await state.panel('workspace.repos.select', { ticket: first.ticket, relative: 'outside-link' }), null)
  assert.equal(state.calls.filter((call) => call === 'workspace.list').length, 1)

  await state.focusChanged(contextFor(b))
  assert.equal(await state.panel('workspace.repos.select', { ticket: first.ticket, relative: nested }), null)
  const second = await state.panel('workspace.repos.scan', {})
  assert.equal(second.workspaceId, b.id)
  assert.notEqual(first.ticket, second.ticket)
  assert.equal((await state.panel('workspace.repos.select', { ticket: second.ticket, relative: nested })).repo, scoped.repo)
  renameSync(path.join(root, nested), path.join(root, 'retained-original'))
  markRepository(path.join(root, nested))
  assert.equal(await state.panel('workspace.repos.select', { ticket: second.ticket, relative: nested }), null)
  assert.equal(state.calls.filter((call) => call === 'workspace.list').length, 2)
  assert.deepEqual(state.launches, [])
  assert.deepEqual(state.fetches, [])
})

test('scoped workspace discovery refuses unresolved, ambiguous and truncated catalog scopes', linuxOnly, async (t) => {
  const state = await start(t, { context: { displayName: 'not an ID', branch: '', terminals: [] } })
  const unidentified = await state.panel('workspace.repos.scan', {})
  assert.match(unidentified.error, /stable identity/)
  assert.equal(unidentified.reason, 'workspace-unidentified')
  assertNoDiscovery(state)
  const folder = { ...local, id: 'folder:fixture-rejected', kind: 'folder' }
  await state.focusChanged(contextFor(folder))
  state.workspaces = [folder, folder]
  const ambiguous = await state.panel('workspace.repos.scan', {})
  assert.match(ambiguous.error, /one focused local/)
  assert.equal(ambiguous.reason, undefined)
  state.workspaces = [folder]
  state.catalogTruncated = true
  assert.match((await state.panel('workspace.repos.scan', {})).error, /complete workspace catalog/)
  assert.deepEqual(state.launches, [])
  assert.deepEqual(state.fetches, [])
})

test('SSH workspace manual chooser diagnoses SSH without scanning its twin local path or using transport', linuxOnly, async (t) => {
  const folder = { ...local, id: 'folder:fixture-local', kind: 'folder', branch: null }
  const sshFolder = { ...folder, id: 'folder:fixture-ssh', hostId: 'ssh:metadata-only' }
  const state = await start(t, { context: { ...contextFor(folder), branch: '' } })
  state.workspaces = [folder, sshFolder]
  assertNoDiscovery(state)
  const localResponse = await state.panel('workspace.repos.scan', {})
  assert.deepEqual(localResponse.repos, ['.'])
  assert.equal((await state.panel('workspace.repos.select', { ticket: localResponse.ticket, relative: '.' })).repo, repo)

  const from = state.calls.length
  await state.focusChanged({ ...contextFor(sshFolder), branch: '' })
  assert.ok(!state.calls.slice(from).includes('workspace.list'))
  const response = await state.panel('workspace.repos.scan', { workspaceId: folder.id })
  assert.deepEqual(state.calls.slice(from).filter((name) => name === 'workspace.list'), ['workspace.list'])
  assert.equal(response.ticket, undefined)
  assert.deepEqual(response.repos, [])
  assert.deepEqual(state.launches, [])
  assert.deepEqual(state.fetches, [])
  assert.equal(response.reason, 'ssh-workspace')
})

test('panel return denies default OFF, unknown context, mismatched paths, ambiguous IDs and remote records', linuxOnly, async (t) => {
  const state = await start(t)
  assert.equal(await state.panel('panelReturn.admit', returnInput), false)
  assert.equal(await state.panel('panelReturn.read', returnInput), null)
  assertNoDiscovery(state)
  state.settings.panelReturnRefreshDefault = true
  state.context = { branch: 'main', displayName: 'same-name', terminals: [] }
  assert.equal(await state.panel('panelReturn.admit', returnInput), false)
  assertNoDiscovery(state)
  state.context = contextFor(local)
  assert.equal(await state.panel('panelReturn.admit', { ...returnInput, repo: other.path }), false)
  state.workspaces.push(local)
  assert.equal(await state.panel('panelReturn.admit', returnInput), false)
  state.context = contextFor(other)
  assert.equal(await state.panel('panelReturn.admit', { ...returnInput, repo: other.path }), false)
  assert.deepEqual(state.returnTimers, [])
  assert.deepEqual(state.launches, [])
  assert.deepEqual(state.fetches, [])
})

test('workspace On overrides OFF for a real local HEAD read; delay, dedupe, spacing and workspace Off hold', linuxOnly, async (t) => {
  const state = await start(t)
  let now = 1000
  t.mock.method(performance, 'now', () => now)
  await setPolicy(state, 'returnHead', 'on')
  assert.equal(await state.panel('panelReturn.admit', returnInput), true)
  const from = state.calls.length
  assert.equal(await state.panel('panelReturn.read', { ...returnInput, panel: 'other-panel' }), null)
  const read = state.panel('panelReturn.read', returnInput)
  await setImmediate()
  assert.deepEqual(state.returnTimers.map(({ delay }) => delay), [500])
  assert.equal(await state.panel('panelReturn.read', returnInput), null)
  state.returnTimers.shift().callback()
  assert.deepEqual(await read, { branch: 'automation-fixture' })
  now += 14999
  assert.equal(await state.panel('panelReturn.read', returnInput), null)
  assert.deepEqual(state.returnTimers, [])
  now++
  state.settings.panelReturnDelayMs = 700
  const second = state.panel('panelReturn.read', returnInput)
  await setImmediate()
  assert.deepEqual(state.returnTimers.map(({ delay }) => delay), [700])
  await state.panel('panelReturn.cancel', { panel: 'offline-panel' })
  state.returnTimers.shift().callback()
  assert.equal(await second, null)
  state.settings.panelReturnRefreshDefault = true
  await setPolicy(state, 'returnHead', 'off')
  assert.equal(await state.panel('panelReturn.read', returnInput), null)
  assert.deepEqual(state.returnTimers, [])
  assert.equal(state.calls.slice(from).filter((call) => call === 'workspace.list').length, 0)
  assert.deepEqual(state.launches, [])
  assert.deepEqual(state.fetches, [])
  await state.focusChanged(null)
})

test('a late local HEAD result is discarded after ownership changes', { ...linuxOnly, timeout: 5000 }, async (t) => {
  const state = await start(t, { settings: { panelReturnRefreshDefault: true } })
  assert.equal(await state.panel('panelReturn.admit', returnInput), true)
  let reads = 0, reached, release
  const atFinalContext = new Promise((resolve) => { reached = resolve })
  const hold = new Promise((resolve) => { release = resolve })
  state.contextRead = async () => {
    if (++reads === 4) { reached(); await hold }
    return contextFor(local)
  }
  const read = state.panel('panelReturn.read', returnInput)
  await setImmediate()
  state.returnTimers.shift().callback()
  await atFinalContext
  await state.focusChanged(contextFor(other))
  release()
  assert.equal(await read, null)
  assert.equal(await state.panel('panelReturn.read', returnInput), null)
  assert.equal(state.calls.filter((call) => call === 'workspace.list').length, 1)
  assert.deepEqual(state.launches, [])
  assert.deepEqual(state.fetches, [])
})

test('periodic panel metadata uses only admitted Git entries, independently of return HEAD, and stops reading on revocation', { ...linuxOnly, timeout: 5000 }, async (t) => {
  const root = mkdtempSync(fileURLToPath(new URL('panel-metadata-', tmp)))
  const relative = 'one/two/three/project', nested = path.join(root, relative), admin = path.join(nested, '.git')
  mkdirSync(path.join(admin, 'rebase-apply'), { recursive: true })
  writeFileSync(path.join(admin, 'HEAD'), 'ref: refs/heads/offline-metadata\n')
  writeFileSync(path.join(admin, 'MERGE_HEAD'), 'contents are not read\n')
  const workspace = { id: 'folder:panel-metadata', kind: 'folder', hostId: 'local', path: root, name: 'Selected', branch: 'main' }
  const state = await start(t, { context: contextFor(workspace), settings: { panelReturnRefreshDefault: true, panelStatusAutomationStartDelayMs: 500, panelStatusAutomationIntervalMs: 1000 } })
  state.workspaces = [workspace]
  let now = 1000
  t.mock.method(performance, 'now', () => now)
  const target = { repo: nested, panel: 'metadata-panel' }
  const listing = await state.panel('workspace.repos.scan', {})
  const admit = () => state.panel('panelReturn.admit', { ...target, scope: { ticket: listing.ticket, relative }, metadata: true })
  const arm = () => state.panel('panelStatus.arm', target)
  const tick = (ticket) => state.panel('panelStatus.autoRead', { ...target, ticket })
  assert.equal(await admit(), true)
  const opens = [], open = fsPromises.open
  t.mock.method(fsPromises, 'open', (pathname, ...args) => { opens.push(String(pathname)); return open(pathname, ...args) })
  syncBuiltinESMExports()
  assert.equal(await arm(), null)
  assert.equal(await tick('bare-ticket'), null)
  assert.deepEqual(opens, [])
  await setPolicy(state, 'returnHead', 'off')
  await setPolicy(state, 'panelStatus', 'on')
  assert.deepEqual(await admit(), { admitted: true, metadata: true })
  const armed = await arm()
  opens.length = 0
  assert.deepEqual(await tick(armed.ticket), { delayMs: 500 })
  assert.deepEqual(opens, [])
  assert.equal(await state.panel('panelReturn.read', target), null)
  now += 500
  const first = await tick(armed.ticket)
  assert.equal(first.data.branch, 'offline-metadata')
  assert.deepEqual(first.data.markers, ['MERGE_HEAD', 'rebase-apply'])
  assert.equal(first.delayMs, 1000)
  assert.ok(opens.some((name) => name.endsWith('/HEAD')))
  assert.ok(opens.some((name) => name.endsWith('/MERGE_HEAD')))
  assert.ok(opens.every((name) => /^\/proc\/self\/fd\/\d+(?:\/(?:HEAD|MERGE_HEAD|CHERRY_PICK_HEAD|REVERT_HEAD|BISECT_LOG|rebase-merge|rebase-apply))?$/.test(name)))
  opens.length = 0
  await setPolicy(state, 'panelStatus', 'off')
  now += 1000
  assert.equal(await tick(armed.ticket), null)
  assert.deepEqual(opens, [])
  await setPolicy(state, 'panelStatus', 'on')
  const newTicket = (await arm()).ticket
  const outsideMarker = path.join(root, 'outside-marker')
  writeFileSync(outsideMarker, 'out of scope\n')
  symlinkSync(outsideMarker, path.join(admin, 'CHERRY_PICK_HEAD'))
  now += 500
  assert.equal(await tick(newTicket), null)
  assert.ok(opens.every((name) => name.startsWith('/proc/self/fd/')))
  assert.ok(!opens.includes(outsideMarker))
  assert.deepEqual(state.launches, [])
  assert.deepEqual(state.fetches, [])
  assert.equal(state.calls.filter((name) => name === 'workspace.list').length, 1)
})

test('Overview metadata only reads the admitted repository, with independent OFF and no reads on revoked tickets', { ...linuxOnly, timeout: 5000 }, async (t) => {
  const root = mkdtempSync(fileURLToPath(new URL('overview-metadata-', tmp)))
  mkdirSync(path.join(root, '.git'))
  writeFileSync(path.join(root, '.git', 'HEAD'), 'ref: refs/heads/offline-overview\n')
  writeFileSync(path.join(root, '.git', 'REVERT_HEAD'), 'never read marker contents\n')
  const workspace = { id: 'folder:overview-metadata', kind: 'folder', hostId: 'local', path: root, name: 'Selected', branch: 'main' }
  const state = await start(t, { context: contextFor(workspace), settings: { panelStatusAutomationDefault: true, overviewStatusAutomationStartDelayMs: 500, overviewStatusAutomationIntervalMs: 1000 } })
  state.workspaces = [workspace]
  let now = 1000
  t.mock.method(performance, 'now', () => now)
  const opens = [], open = fsPromises.open
  t.mock.method(fsPromises, 'open', (pathname, ...args) => { opens.push(String(pathname)); return open(pathname, ...args) })
  syncBuiltinESMExports()
  const target = { repo: root, panel: 'overview-status-panel' }
  const refresh = (input = target) => state.panel('overviewStatus.refresh', input)
  const tick = (ticket) => state.panel('overviewStatus.autoRead', { ...target, ticket })
  await assert.rejects(() => refresh(), /Refresh Git/)
  assert.equal(await tick('bare-ticket'), null)
  assert.deepEqual(opens, [])
  assert.equal(await state.panel('panelReturn.admit', target), true)
  opens.length = 0
  await assert.rejects(() => refresh({ ...target, panel: 'other-panel' }), /Refresh Git/)
  assert.deepEqual(opens, [])
  const manual = await refresh()
  assert.equal(manual.automation, undefined)
  assert.equal(manual.branch, 'offline-overview')
  await setPolicy(state, 'panelStatus', 'off')
  await setPolicy(state, 'overviewStatus', 'on')
  assert.equal(await state.panel('panelStatus.arm', target), null)
  const armed = (await refresh()).automation
  assert.equal(armed.delayMs, 500)
  opens.length = 0
  assert.deepEqual(await tick(armed.ticket), { delayMs: 500 })
  assert.deepEqual(opens, [])
  now += 500
  const periodic = await tick(armed.ticket)
  assert.equal(periodic.delayMs, 1000)
  assert.deepEqual(periodic.data.markers, ['REVERT_HEAD'])
  assert.ok(opens.some((name) => name.endsWith('/HEAD')))
  assert.ok(opens.every((name) => name.startsWith('/proc/self/fd/')))
  await setPolicy(state, 'overviewStatus', 'off')
  now += 1000
  opens.length = 0
  assert.equal(await tick(armed.ticket), null)
  assert.deepEqual(opens, [])
  assert.equal(state.writes.length, 3) // Only explicitly requested settings writes.
  assert.deepEqual(state.launches, [])
  assert.deepEqual(state.fetches, [])
  assert.equal(state.calls.filter((name) => name === 'workspace.list').length, 1)
})

test('worker activation and graph-visible workspace switches keep all three legacy automatic entrypoints idle', async (t) => {
  const state = await start(t, { settings: { keepGraphOpen: true } })
  assert.deepEqual(await state.panel('graph.visible', { visible: true }), { ok: true })
  await state.focusChanged(contextFor(other))
  await state.focusChanged(contextFor(local))
  assert.deepEqual({
    scheduled: state.legacyTimers.length,
    discovered: state.calls.filter((name) => name === 'workspace.list').length,
    otherStatusUpdates: state.statusIds.filter((id) => id !== 'branch').length,
    subprocesses: state.launches.length,
    http: state.fetches.length,
    panelPosts: state.posts.length,
    nativeEditorOpens: state.calls.filter((name) => name === 'editor.open').length
  }, { scheduled: 0, discovered: 0, otherStatusUpdates: 0, subprocesses: 0, http: 0, panelPosts: 0, nativeEditorOpens: 0 })
  assert.deepEqual(state.statusIds, ['branch'])
})

test('explicit graph Open still writes and opens only the offline fixture marker', async (t) => {
  const root = mkdtempSync(fileURLToPath(new URL('explicit-graph-', tmp)))
  childProcess.execFileSync('git', ['init', '-q'], { cwd: root })
  const file = path.join(root, 'Git.control')
  const expected = ['file', 'open', file, '--worktree', `path:${root}`, '--focus', '--json']
  const state = await start(t, {
    settings: { keepGraphOpen: true },
    fakeProcess(bin, args, options, spawn) {
      if (bin === 'git') { assert.equal(options.cwd, root); return spawn(bin, args, options) }
      assert.equal(bin, 'orca-offline-fixture')
      assert.deepEqual(args, expected)
      return reviewFixtureProcess('gh', args, '{"ok":true}')
    }
  })
  assert.deepEqual(await state.panel('tab.open', { repo: root }), { opened: true })
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { repo: root })
  assert.deepEqual(state.launches.filter(({ bin }) => bin === 'orca-offline-fixture').map(({ argv }) => argv), [expected])
  assert.ok(!state.calls.includes('editor.open'))
  assert.deepEqual(state.fetches, [])
})

test('workspace follow uses a current native edge, independent policy and no repository reads', async (t) => {
  const state = await start(t)
  const c = { ...local, id: 'folder:third-workspace' }
  const followPosts = () => state.posts.filter((post) => post.name === 'workspaceFollow.changed').map((post) => post.value)
  const policy = (id, mode, delaySeconds) => savePolicy(state, 'workspaceFollow', mode, { delaySeconds }, id)
  const verify = (payload) => state.panel('workspaceFollow.verify', payload)
  await state.focusChanged(contextFor(local)) // Native subscription replay is not a switch.
  await state.focusChanged(contextFor(other))
  assert.deepEqual(followPosts(), [])
  assert.equal(await policy(other.id, 'on', 0.8), true)
  await state.focusChanged(contextFor(local))
  const [leaving] = followPosts()
  assert.deepEqual(await verify(leaving), { from: other.id, to: local.id, ticket: leaving.ticket, enabled: false, delay: 800 })
  assert.equal(await verify({ ...leaving, from: c.id }), null)
  await state.focusChanged({ ...contextFor(local), terminals: [{ id: 'unrelated' }] })
  assert.equal(followPosts().length, 1)
  await state.focusChanged(contextFor(other))
  const [, entering] = followPosts()
  assert.equal(await verify(leaving), null)
  assert.deepEqual(await verify(entering), { from: local.id, to: other.id, ticket: entering.ticket, enabled: true, delay: 800 })
  assert.equal(await policy(other.id, 'off', 0.8), true)
  assert.equal(await verify(entering), null)
  await state.focusChanged(null)
  await state.focusChanged(contextFor(c))
  assert.equal(followPosts().length, 2)
  assertNoDiscovery(state)
  assert.deepEqual(state.fetches, [])
})

function reviewFixtureProcess(bin, args, outputOverride, wait) {
  const child = new EventEmitter()
  child.stdout = new EventEmitter()
  child.stderr = new EventEmitter()
  child.stdin = new EventEmitter()
  child.stdin.end = () => {}
  child.kill = () => {}
  const finish = () => {
    const output = typeof outputOverride === 'string' ? outputOverride : args[0] === 'api' ? 'fixture-user' : '[]'
    child.stdout.emit('data', Buffer.from(output))
    child.emit('close', bin === 'gh' ? 0 : 1)
  }
  if (wait) void wait.then(finish)
  else queueMicrotask(finish)
  return child
}

test('selected GitHub.com inbox binds explicit login and account independently of workspace and notifications', async (t) => {
  const origin = 'https://github.com', login = 'fixture-user', api = 'https://api.github.com'
  const account = `${api}/user`, qualifiers = ['review-requested', 'assignee', 'author']
  const search = qualifiers.map((role) => `${api}/search/issues?per_page=30&sort=updated&order=desc&q=${encodeURIComponent(`is:pr is:open ${role}:${login}`)}`)
  const pr = { html_url: `${origin}/outside/orca/pull/42`, title: 'Outside Orca', state: 'open', pull_request: {}, updated_at: '2020-01-01' }
  let token = 'synthetic-selected-token', user = { login, id: 8 }, now = 1000
  const state = await start(t, {
    context: null, settings: { accountInboxStartDelaySeconds: 0.51, accountInboxStartDelayMs: 500, accountInboxIntervalMs: 1000, projectReviewsAutomationDefault: false },
    fakeProcess(bin, args) {
      assert.equal(bin, 'gh')
      assert.deepEqual(args, ['auth', 'token', '--hostname', 'github.com'])
      return reviewFixtureProcess(bin, args, token)
    },
    fakeFetch(url, options) {
      assert.equal(options.method, 'GET')
      assert.equal(options.redirect, 'error')
      assert.ok(url === account || search.includes(url), url)
      return new Response(JSON.stringify(url === account ? user : { incomplete_results: false, items: [pr] }))
    }
  })
  t.mock.method(performance, 'now', () => now)
  const initialCalls = state.calls.length
  const panel = 'account-panel'
  const confirm = (enabled, chosen = login, host = origin) => state.panel('accountInbox.confirm', { origin: host, login: chosen, enabled })
  const refresh = () => state.panel('accountInbox.refresh', { panel })
  const auto = (ticket) => state.panel('accountInbox.autoRead', { panel, ticket })
  assert.equal(await state.panel('accountInbox.settings', {}), null)
  assert.equal(await auto('bare-ticket'), null)
  await assert.rejects(() => confirm(true, login, 'https://alternate.invalid'), /Select GitHub/)
  await assert.rejects(() => refresh(), /Confirm the selected/)
  assert.deepEqual(state.fetches, [])
  await assert.rejects(() => confirm(true, 'wrong-login'), /does not match/)
  assert.deepEqual(state.fetches, [account])
  assert.deepEqual(state.writes, [])
  assert.deepEqual(await confirm(false), { origin, login, accountId: 8, enabled: false, notifications: false })
  const off = await refresh()
  assert.equal(off.automation, undefined)
  assert.equal(off.items.length, 1)
  assert.equal(off.items[0].repo, 'outside/orca')
  assert.deepEqual(off.items[0].roles, ['Review requested', 'Assigned', 'Authored'])
  assert.deepEqual(state.fetches.slice(1), [account, account, ...search])
  await confirm(true)
  assert.equal(state.fetches.length, 7)
  const armed = (await refresh()).automation
  assert.equal(armed.delayMs, 600)
  assert.deepEqual(await auto(armed.ticket), { delayMs: 600 })
  now += 600
  const polled = await auto(armed.ticket)
  assert.equal(polled.data.items.length, 1)
  assert.equal(polled.delayMs, 1000)
  assert.deepEqual(state.fetches.slice(7), [account, ...search, ...search])
  const last = state.fetches.length
  token = 'synthetic-different-token'
  now += 1000
  assert.equal(await auto(armed.ticket), null)
  assert.equal(state.fetches.length, last)
  await state.panel('accountInbox.disable', {})
  assert.equal(state.fetches.length, last)
  assert.equal((await state.panel('accountInbox.settings', {})).enabled, false)
  user = { ...user, id: 9 }
  await assert.rejects(() => refresh(), /does not match/)
  assert.equal(state.fetches.length, last + 1)
  assert.ok(state.writes.every(({ key, value }) => key === 'account-inbox.github.v1' && JSON.stringify(Object.keys(value).sort()) === JSON.stringify(['accountId', 'enabled', 'login', 'notifications', 'origin'])))
  assert.ok(state.calls.slice(initialCalls).every((name) => ['storage.get', 'storage.set', 'settings.get'].includes(name)))
})

test('selected inbox notifications use separate local consent and only fresh automatic review or assignment changes', async (t) => {
  const origin = 'https://github.com', login = 'fixture-user', accountId = 8
  const scope = { origin, login, accountId }
  const storage = new Map([['account-inbox.github.v1', { ...scope, enabled: true }]])
  let now = 100_000, rows = { review: [], assignee: [], author: [] }, truncated = false, token = 'synthetic-only', atLastPage, holdLastPage
  const pr = (id, updatedAt) => ({ html_url: `${origin}/secret-owner/secret-repo/pull/${id}`, title: 'Private title', state: 'open', pull_request: {}, updated_at: new Date(updatedAt).toISOString() })
  const state = await start(t, {
    context: null, storage, settings: { accountInboxStartDelayMs: 500, accountInboxIntervalMs: 1000 },
    fakeProcess(bin, args) {
      assert.equal(bin, 'gh')
      assert.deepEqual(args, ['auth', 'token', '--hostname', 'github.com'])
      return reviewFixtureProcess(bin, args, token)
    },
    async fakeFetch(url) {
      if (url === 'https://api.github.com/user') return new Response(JSON.stringify({ login, id: accountId }))
      const query = new URL(url).searchParams.get('q')
      const role = ['review-requested', 'assignee', 'author'].find((name) => query === `is:pr is:open ${name}:${login}`)
      assert.ok(role, url)
      if (role === 'author' && holdLastPage) { atLastPage(); await holdLastPage }
      const items = rows[role === 'review-requested' ? 'review' : role]
      return new Response(JSON.stringify({ incomplete_results: false, total_count: items.length + (truncated ? 1 : 0), items }))
    }
  })
  t.mock.method(performance, 'now', () => now)
  t.mock.method(Date, 'now', () => now)
  const panel = 'account-notifications'
  const settings = () => state.panel('accountInbox.settings', {})
  const consent = (notifications, input = scope) => state.panel('accountInbox.notifications', { ...input, notifications })
  const refresh = () => state.panel('accountInbox.refresh', { panel })
  const tick = (ticket, ms = 1000) => { now += ms; return state.panel('accountInbox.autoRead', { panel, ticket }) }
  const noticeCount = () => state.notifications?.length ?? 0
  assert.equal((await settings()).notifications, false)
  await assert.rejects(() => consent(true, { ...scope, accountId: 9 }), /account changed/)
  assert.equal((await consent(true)).notifications, true)
  assert.equal(state.fetches.length, 0)
  assert.equal(state.launches.length, 0)
  rows.review = [pr(1, now - 1000)]
  const first = (await refresh()).automation.ticket
  assert.equal(noticeCount(), 0)
  await tick(first, 500)
  assert.equal(noticeCount(), 0)
  rows.assignee = rows.review = [pr(2, now + 250)]
  rows.author = [pr(3, now + 250)]
  const before = state.fetches.length
  await tick(first)
  assert.equal(state.fetches.length - before, 3)
  assert.deepEqual(state.notifications, [{ title: 'GitHub.com account inbox', body: '1 pull request newly requests your review or is assigned to you.' }])
  await tick(first)
  rows.review = [pr(4, now + 250)]
  truncated = true
  await tick(first)
  truncated = false
  assert.equal(noticeCount(), 1)
  await tick(first) // Restore complete pages before exercising an in-flight revocation.
  rows.review = [pr(5, now + 250)]
  let releaseLastPage
  const reached = new Promise((resolve) => { atLastPage = resolve })
  holdLastPage = new Promise((resolve) => { releaseLastPage = resolve })
  const pending = tick(first)
  await reached
  const beforeConsent = state.fetches.length
  await consent(false)
  await consent(true)
  assert.equal(state.fetches.length, beforeConsent)
  releaseLastPage()
  assert.ok((await pending).data)
  holdLastPage = null
  assert.equal(noticeCount(), 1)
  rows.review = [pr(7, now + 250)]
  assert.ok((await tick(first)).data)
  assert.equal(noticeCount(), 1)
  rows.review = [pr(6, now + 250)]
  const rearmed = (await refresh()).automation.ticket
  await tick(rearmed, 500)
  assert.equal(noticeCount(), 1)
  token = 'synthetic-different'
  const beforeCredential = state.fetches.length
  assert.equal(await tick(rearmed), null)
  assert.equal(state.fetches.length, beforeCredential)
  assert.equal(noticeCount(), 1)
})

test('one explicit MR/PR check reaches the fake provider, with no consent retry or forced panel fetch', async (t) => {
  const state = await start(t, { context: null, fakeProcess: (bin, args) => reviewFixtureProcess(bin, args) })
  state.workspaces = []
  state.rejectReviewStatus = true
  assert.equal(await state.command('checkReviews'), 'Checked merge and pull requests')
  const requests = state.launches.filter(({ bin, argv }) => bin === 'gh' && ['api', 'search'].includes(argv[0]))
  assert.equal(requests.filter(({ argv }) => argv[0] === 'api' && argv[1] === 'user').length, 1)
  assert.equal(requests.filter(({ argv }) => argv[0] === 'search').length, 3)
  assert.equal(state.statusIds.filter((id) => id === 'reviews').length, 1)
  assert.deepEqual(state.legacyTimers, [])
  assert.deepEqual(state.posts, [])
  assert.deepEqual(state.fetches, [])
})

test('project PR reads use only the selected GitHub upstream/origin and never ask for account or CI data', async (t) => {
  const projectRepo = mkdtempSync(fileURLToPath(new URL('project-pr-', tmp)))
  const git = (...args) => childProcess.execFileSync('git', args, { cwd: projectRepo })
  git('init', '-q', '--initial-branch=main')
  git('config', 'remote.origin.url', 'https://github.com/Fallback/Origin.git')
  git('config', 'remote.upstream.url', 'git@github.com:Selected/Exact.git')
  git('config', 'branch.main.remote', 'upstream')
  const calls = []
  const rows = [
    { number: 17, title: 'Selected PR', state: 'open', base: { repo: { full_name: 'Selected/Exact' }, ref: 'main' }, head: { ref: 'topic' }, user: { login: 'synthetic-user' }, labels: [{ name: 'fixture' }] },
    { number: 18, title: 'Other project', base: { repo: { full_name: 'Fallback/Origin' } } }
  ]
  const state = await start(t, {
    fakeProcess(bin, args, options, spawn) {
      if (bin === 'git') { assert.equal(options.cwd, projectRepo); return spawn(bin, args, options) }
      assert.equal(bin, 'gh')
      assert.deepEqual(args, ['auth', 'token', '--hostname', 'github.com'])
      return reviewFixtureProcess(bin, args, 'synthetic-offline-token')
    },
    async fakeFetch(url, options) {
      assert.equal(options.method, 'GET')
      assert.equal(options.redirect, 'error')
      calls.push(url)
      return new Response(JSON.stringify(rows), { status: 200 })
    }
  })
  const found = await state.panel('reviews.project', { repo: projectRepo, remote: 'origin', host: 'ignored.example' })
  assert.deepEqual(calls, ['https://api.github.com/repos/selected/exact/pulls?state=all&sort=updated&direction=desc&per_page=50&page=1'])
  assert.deepEqual(found.items, [{ provider: 'github', host: 'github.com', protocol: 'https', via: 'cli', repo: 'selected/exact', roles: ['repo'], number: 17, url: 'https://github.com/selected/exact/pull/17', title: 'Selected PR', state: 'open', author: 'synthetic-user', updated: 0, mergedAt: null, draft: false, labels: ['fixture'], source: 'topic', target: 'main' }])
  assert.equal(state.launches.filter(({ bin }) => bin === 'gh').length, 1)
  assert.ok(!state.calls.includes('workspace.list'))
  rows[0].merged_at = '2026-01-01T00:00:00Z'
  rows[0].state = 'closed'
  const merged = await state.panel('reviews.projectMoreMerged', { repo: projectRepo, page: 2 })
  assert.equal(merged.items[0].state, 'merged')
  assert.equal(calls[1], 'https://api.github.com/repos/selected/exact/pulls?state=closed&sort=updated&direction=desc&per_page=50&page=2')
  git('config', 'remote.upstream.url', 'https://gitlab.example/Selected/Exact.git')
  await assert.rejects(() => state.panel('reviews.project', { repo: projectRepo }), /Account inbox explicitly/)
  git('config', 'branch.main.remote', '')
  await assert.rejects(() => state.panel('reviews.project', { repo: projectRepo }), /no unambiguous upstream remote/)
  assert.equal(calls.length, 2)
  assert.equal(state.launches.filter(({ bin }) => bin === 'gh').length, 2)
  git('config', '--unset', 'branch.main.remote')
  const origin = await state.panel('reviews.project', { repo: projectRepo })
  assert.equal(origin.repoPath, 'fallback/origin')
  assert.equal(calls[2], 'https://api.github.com/repos/fallback/origin/pulls?state=all&sort=updated&direction=desc&per_page=50&page=1')
  assert.equal(state.fetches.length, 3)
})

test('scoped project Reviews automation arms only ON and stops before HTTP on revocation or credential change', { ...linuxOnly, timeout: 5000 }, async (t) => {
  childProcess.execFileSync('git', ['config', 'remote.origin.url', 'https://github.com/Selected/Exact.git'], { cwd: repo })
  let token = 'offline-token-one'
  let authWait = null, authReached
  let httpWait = null, httpReached, httpSignal
  const state = await start(t, {
    settings: { panelReturnRefreshDefault: true, projectReviewsAutomationStartDelayMs: 500, projectReviewsAutomationIntervalMs: 1000 },
    fakeProcess(bin, args, options, spawn) {
      if (bin === 'git') { assert.equal(options.cwd, repo); return spawn(bin, args, options) }
      assert.equal(bin, 'gh')
      assert.deepEqual(args, ['auth', 'token', '--hostname', 'github.com'])
      if (authWait) authReached()
      return reviewFixtureProcess(bin, args, token, authWait)
    },
    async fakeFetch(url, options) {
      assert.equal(url, 'https://api.github.com/repos/selected/exact/pulls?state=all&sort=updated&direction=desc&per_page=50&page=1')
      assert.equal(options.redirect, 'error')
      if (httpWait) {
        httpSignal = options.signal
        httpReached()
        await httpWait
      }
      return new Response(JSON.stringify([{ number: 23, title: 'Pinned result', state: 'open', base: { repo: { full_name: 'Selected/Exact' } } }]))
    }
  })
  let now = 1000
  t.mock.method(performance, 'now', () => now)
  const manual = () => state.panel('reviews.project', { repo, automationPanel: returnInput.panel })
  const auto = (ticket) => state.panel('reviews.autoRead', { ...returnInput, ticket })
  const countAuth = () => state.launches.filter(({ bin }) => bin === 'gh').length
  assert.deepEqual(state.fetches, [])
  assert.equal(await auto('bare-panel-request'), null)
  assert.equal(await state.panel('panelReturn.admit', returnInput), true)
  await setPolicy(state, 'reviews', 'inherit')
  assert.equal((await manual()).automation, undefined)

  state.settings.panelReturnRefreshDefault = false
  await setPolicy(state, 'reviews', 'on')
  assert.equal(await state.panel('panelReturn.admit', returnInput), true)
  const first = (await manual()).automation
  assert.equal(first.delayMs, 500)
  const from = state.calls.length
  const processes = state.launches.length
  assert.deepEqual(await auto(first.ticket), { delayMs: 500 })
  assert.equal(state.launches.length, processes)
  now += 500
  const listed = await auto(first.ticket)
  assert.equal(listed.data.items[0].number, 23)
  assert.equal('ci' in listed.data.items[0], false)
  assert.equal(listed.delayMs, 1000)
  assert.equal(state.fetches.length, 3)
  assert.deepEqual(state.launches.slice(processes).map(({ bin }) => bin), ['gh'])
  assert.ok(!state.calls.slice(from).includes('workspace.list'))

  now += 1000
  let release
  const atAuth = new Promise((resolve) => { authReached = resolve })
  authWait = new Promise((resolve) => { release = resolve })
  const pending = auto(first.ticket)
  await atAuth
  const beforeStop = countAuth()
  state.settings.projectReviewsAutomationDefault = true
  assert.equal(await state.panel('automation.settings.save', { id: local.id, process: 'reviews', values: { mode: 'off', timing: null } }), true)
  release()
  authWait = null
  assert.equal(await pending, null)
  assert.equal(await auto(first.ticket), null)
  assert.equal(countAuth(), beforeStop)
  assert.equal(state.fetches.length, 3)
  assert.equal((await manual()).automation, undefined)

  await setPolicy(state, 'reviews', 'on')
  const repinned = (await manual()).automation
  token = 'offline-token-two'
  now += 500
  assert.equal(await auto(repinned.ticket), null)
  assert.equal(state.fetches.length, 5)

  token = 'offline-token-one'
  const last = (await manual()).automation
  now += 500
  let releaseHttp
  const atHttp = new Promise((resolve) => { httpReached = resolve })
  httpWait = new Promise((resolve) => { releaseHttp = resolve })
  const late = auto(last.ticket)
  await atHttp
  await state.focusChanged({ ...contextFor(local), branch: 'another-branch' })
  assert.equal(httpSignal.aborted, true)
  releaseHttp()
  assert.equal(await late, null)
  assert.equal(await auto(last.ticket), null)
  assert.equal(state.fetches.length, 7)
  assert.deepEqual(state.legacyTimers, [])
  await state.focusChanged(null)
})

test('nested HEAD and project Reviews inherit only the selecting native workspace and recheck containment before HTTP', { ...linuxOnly, timeout: 5000 }, async (t) => {
  const root = mkdtempSync(fileURLToPath(new URL('nested-automation-', tmp)))
  const relative = 'one/two/three/project'
  const nested = path.join(root, relative)
  mkdirSync(nested, { recursive: true })
  const git = (...args) => childProcess.execFileSync('git', args, { cwd: nested })
  git('init', '-q', '--initial-branch=nested-fixture')
  git('config', 'remote.origin.url', 'https://github.com/Nested/Selected.git')
  const a = { id: 'folder:nested-scope-a', kind: 'folder', hostId: 'local', path: root, name: 'same-folder', branch: '' }
  const b = { ...a, id: 'folder:nested-scope-b' }
  let authWait = null, authReached
  const state = await start(t, {
    context: contextFor(a), settings: { projectReviewsAutomationStartDelayMs: 500, projectReviewsAutomationIntervalMs: 1000 },
    fakeProcess(bin, args, options, spawn) {
      if (bin === 'git') { assert.equal(options.cwd, nested); return spawn(bin, args, options) }
      assert.equal(bin, 'gh')
      assert.deepEqual(args, ['auth', 'token', '--hostname', 'github.com'])
      if (authWait) authReached()
      return reviewFixtureProcess(bin, args, 'synthetic-nested-token', authWait)
    },
    async fakeFetch(url, options) {
      assert.equal(url, 'https://api.github.com/repos/nested/selected/pulls?state=all&sort=updated&direction=desc&per_page=50&page=1')
      assert.equal(options.redirect, 'error')
      return new Response(JSON.stringify([{ number: 42, state: 'open', base: { repo: { full_name: 'Nested/Selected' } } }]))
    }
  })
  let now = 1000
  t.mock.method(performance, 'now', () => now)
  state.workspaces = [a, b]
  const selected = { repo: nested, panel: 'nested-panel' }
  const catalogCalls = () => state.calls.filter((name) => name === 'workspace.list').length
  const scan = async () => {
    const listing = await state.panel('workspace.repos.scan', {})
    assert.deepEqual(listing.repos, [relative])
    return { ticket: listing.ticket, relative }
  }
  const readHead = async () => {
    const read = state.panel('panelReturn.read', selected)
    await setImmediate()
    const timer = state.returnTimers.shift()
    assert.equal(timer?.delay, 500)
    timer.callback()
    return read
  }
  const manual = () => state.panel('reviews.project', { repo: nested, automationPanel: selected.panel })
  const auto = (ticket) => state.panel('reviews.autoRead', { ...selected, ticket })
  const scopeA = await scan()
  assert.equal(await state.panel('panelReturn.admit', { ...selected, scope: scopeA }), false)
  await setPolicy(state, 'returnHead', 'on')
  await setPolicy(state, 'reviews', 'on')
  assert.equal(await state.panel('panelReturn.admit', { ...selected, repo: root, scope: scopeA }), false)
  assert.equal(await state.panel('panelReturn.admit', { ...selected, scope: scopeA }), true)
  assert.deepEqual(await readHead(), { branch: 'nested-fixture' })
  const first = (await manual()).automation
  assert.equal(first.delayMs, 500)
  now += 500
  const listed = await auto(first.ticket)
  assert.equal(listed.data.items[0].number, 42)
  assert.equal(listed.data.items[0].ci, undefined)
  assert.equal(state.fetches.length, 2)
  assert.equal(catalogCalls(), 1)

  const beforeSwitch = state.launches.length
  now += 1000
  await state.focusChanged(contextFor(b))
  assert.equal(await auto(first.ticket), null)
  assert.equal(await state.panel('panelReturn.read', selected), null)
  assert.equal(state.launches.length, beforeSwitch)
  const scopeB = await scan()
  assert.notEqual(scopeB.ticket, scopeA.ticket)
  assert.equal(await state.panel('panelReturn.admit', { ...selected, scope: scopeB }), false)
  assert.equal(state.fetches.length, 2)

  await state.focusChanged(contextFor(a))
  assert.equal(await state.panel('panelReturn.admit', { ...selected, scope: scopeA }), false)
  const newScope = await scan()
  assert.equal(await state.panel('panelReturn.admit', { ...selected, scope: newScope }), true)
  const last = (await manual()).automation
  now += 15000
  let releaseAuth
  const atAuth = new Promise((resolve) => { authReached = resolve })
  authWait = new Promise((resolve) => { releaseAuth = resolve })
  const pending = auto(last.ticket)
  await atAuth
  renameSync(nested, path.join(root, 'retained-original'))
  mkdirSync(path.join(nested, '.git'), { recursive: true })
  writeFileSync(path.join(nested, '.git', 'HEAD'), 'ref: refs/heads/replacement\n')
  releaseAuth()
  assert.equal(await pending, null)
  assert.equal(await readHead(), null)
  assert.equal(await auto(last.ticket), null)
  assert.equal(state.fetches.length, 3)
  assert.equal(catalogCalls(), 3)
  await state.focusChanged(null)
})

test('scoped CI summary uses only confirmed account and exact commit; credential and HEAD changes deny HTTP', { ...linuxOnly, timeout: 5000 }, async (t) => {
  const workspaceRoot = mkdtempSync(fileURLToPath(new URL('ci-summary-', tmp)))
  const relative = 'one/two/three/project'
  const root = path.join(workspaceRoot, relative)
  mkdirSync(root, { recursive: true })
  const git = (...args) => childProcess.execFileSync('git', args, { cwd: root }).toString().trim()
  git('init', '-q', '--initial-branch=main')
  const commit = () => git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-q', '--allow-empty', '-m', 'Fixture')
  commit()
  git('config', 'remote.origin.url', 'https://github.com/Fake/CI.git')
  const sha = git('rev-parse', 'HEAD')
  const workspace = { id: 'folder:ci-summary', kind: 'folder', hostId: 'local', path: workspaceRoot, name: 'CI', branch: 'main' }
  const authRoute = 'https://api.github.com/user'
  const statusRoute = `https://api.github.com/repos/fake/ci/commits/${sha}/status?per_page=1`
  const checksRoute = `https://api.github.com/repos/fake/ci/commits/${sha}/check-runs?filter=latest&per_page=100`
  let auth = 'synthetic-ci-account', now = 1000
  const seen = []
  const state = await start(t, {
    context: contextFor(workspace), settings: { ciSummaryAutomationStartDelayMs: 500, ciSummaryAutomationIntervalMs: 1000 },
    fakeProcess(bin, args, options, spawn) {
      if (bin === 'git') { assert.equal(options.cwd, root); assert.notEqual(args[0], 'fetch'); return spawn(bin, args, options) }
      assert.equal(bin, 'gh')
      assert.deepEqual(args, ['auth', 'token', '--hostname', 'github.com'])
      return reviewFixtureProcess(bin, args, auth)
    },
    fakeFetch(url, options) {
      seen.push(url)
      assert.equal(options.redirect, 'error')
      assert.equal(options.method, 'GET')
      const payload = url === authRoute ? { id: 1 } : url === statusRoute ? { sha, state: 'success', total_count: 1 }
        : url === checksRoute ? { total_count: 1, check_runs: [{ head_sha: sha, conclusion: 'failure' }] } : null
      assert.ok(payload, `unexpected CI fetch: ${url}`)
      return new Response(JSON.stringify(payload))
    }
  })
  t.mock.method(performance, 'now', () => now)
  state.workspaces = [workspace]
  const target = { repo: root, panel: 'ci-fixture' }
  const listing = await state.panel('workspace.repos.scan', {})
  assert.deepEqual(listing.repos, [relative])
  const admit = () => state.panel('panelReturn.admit', { ...target, scope: { ticket: listing.ticket, relative } })
  const refresh = () => state.panel('ciSummary.refresh', { ...target, oid: sha })
  const auto = (ticket) => state.panel('ciSummary.autoRead', { ...target, ticket })
  assert.equal(await admit(), false)
  assert.equal(await auto('unknown-ticket'), null)
  assert.equal(seen.length, 0)
  await setPolicy(state, 'reviews', 'on')
  assert.equal(await admit(), true)
  const manual = await refresh()
  assert.equal(manual.automation, undefined)
  assert.equal(manual.state, 'failed')
  assert.deepEqual(seen, [authRoute, statusRoute, checksRoute])
  await setPolicy(state, 'reviews', 'off')
  await setPolicy(state, 'ciSummary', 'on')
  const armed = (await refresh()).automation
  assert.equal(armed.delayMs, 500)
  assert.deepEqual(await auto(armed.ticket), { delayMs: 500 })
  now += 500
  assert.equal((await auto(armed.ticket)).data.sha, sha)
  assert.deepEqual(seen, [authRoute, statusRoute, checksRoute, authRoute, statusRoute, checksRoute, statusRoute, checksRoute])
  auth = 'synthetic-other-account'
  now += 1000
  assert.equal(await auto(armed.ticket), null)
  assert.equal(seen.length, 8)
  auth = 'synthetic-ci-account'
  const timing = (await refresh()).automation
  state.settings.ciSummaryAutomationIntervalMs = 2000
  now += 500
  assert.equal(await auto(timing.ticket), null)
  assert.equal(seen.length, 11)
  const next = (await refresh()).automation
  now += 500
  commit()
  assert.equal(await auto(next.ticket), null)
  assert.equal(seen.length, 14)
  await state.focusChanged(null)
  assert.equal(await auto(next.ticket), null)
  assert.equal(seen.length, 14)
  assert.equal(state.calls.filter((name) => name === 'workspace.list').length, 1)
})

test('scoped workflow-run list is independent and revokes before HTTP on credential or local ref change', { ...linuxOnly, timeout: 5000 }, async (t) => {
  const root = mkdtempSync(fileURLToPath(new URL('pipeline-list-', tmp)))
  const git = (...args) => childProcess.execFileSync('git', args, { cwd: root })
  git('init', '-q', '--initial-branch=main')
  git('config', 'remote.origin.url', 'https://github.com/Fake/Pipelines.git')
  const sha = 'a'.repeat(40)
  writeFileSync(path.join(root, '.git/refs/heads/main'), `${sha}\n`)
  writeFileSync(path.join(root, '.git/refs/heads/other'), `${sha}\n`)
  const workspace = { id: 'folder:pipeline-list', kind: 'folder', hostId: 'local', path: root, name: 'CI', branch: 'main' }
  const urls = ['/user', `/repos/fake/pipelines/actions/runs?head_sha=${sha}&per_page=50`].map((suffix) => 'https://api.github.com' + suffix)
  let token = 'synthetic-selected-token', now = 1000, authWait, authReached
  const state = await start(t, {
    context: contextFor(workspace), settings: { ciSummaryAutomationDefault: true, projectReviewsAutomationDefault: true, pipelinesAutomationStartDelayMs: 500, pipelinesAutomationIntervalMs: 1000 },
    fakeProcess(bin, args, options, spawn) {
      if (bin === 'git') { assert.equal(options.cwd, root); assert.notEqual(args[0], 'fetch'); return spawn(bin, args, options) }
      assert.equal(bin, 'gh')
      assert.deepEqual(args, ['auth', 'token', '--hostname', 'github.com'])
      if (authWait) authReached()
      return reviewFixtureProcess(bin, args, token, authWait)
    },
    fakeFetch(url, options) {
      assert.ok(urls.includes(url), url)
      assert.equal(options.method, 'GET')
      assert.equal(options.redirect, 'error')
      return new Response(JSON.stringify(url === urls[0] ? { id: 1 } : { workflow_runs: [{ id: 7, head_sha: sha, repository: { full_name: 'Fake/Pipelines' }, status: 'in_progress' }] }))
    }
  })
  t.mock.method(performance, 'now', () => now)
  state.workspaces = [workspace]
  const target = { repo: root, panel: 'pipeline-fixture' }
  const refresh = () => state.panel('pipelineList.refresh', { ...target, oid: sha })
  const auto = (ticket) => state.panel('pipelineList.autoRead', { ...target, ticket })
  assert.equal(await auto('bare-ticket'), null)
  assert.deepEqual(state.fetches, [])
  assert.equal(await state.panel('panelReturn.admit', target), true)
  assert.equal((await refresh()).automation, undefined)
  assert.deepEqual(state.fetches, urls)
  await setPolicy(state, 'ciSummary', 'off')
  await setPolicy(state, 'reviews', 'off')
  await setPolicy(state, 'pipelines', 'on')
  const armed = (await refresh()).automation
  assert.deepEqual(await auto(armed.ticket), { delayMs: 500 })
  now += 500
  const automatic = await auto(armed.ticket)
  assert.equal(automatic.delayMs, 1000)
  assert.equal(automatic.data.items[0].id, 7)
  assert.equal(automatic.data.items[0].jobs, undefined)
  assert.deepEqual(state.fetches, [...urls, ...urls, urls[1]])
  token = 'synthetic-different-token'
  now += 1000
  assert.equal(await auto(armed.ticket), null)
  assert.equal(state.fetches.length, 5)
  token = 'synthetic-selected-token'
  const next = (await refresh()).automation
  now += 500
  let releaseAuth
  const atAuth = new Promise((resolve) => { authReached = resolve })
  authWait = new Promise((resolve) => { releaseAuth = resolve })
  const pending = auto(next.ticket)
  await atAuth
  writeFileSync(path.join(root, '.git/HEAD'), 'ref: refs/heads/other\n')
  releaseAuth()
  assert.equal(await pending, null)
  assert.equal(state.fetches.length, 7)
  authWait = null
  const latest = (await refresh()).automation
  assert.equal(await state.panel('automation.settings.save', { id: workspace.id, process: 'pipelines', values: { mode: 'off', timing: null } }), true)
  now += 500
  assert.equal(await auto(latest.ticket), null)
  assert.equal(state.fetches.length, 9)
  assert.equal(state.calls.filter((name) => name === 'workspace.list').length, 1)
})

test('scoped run details verifies project, SHA and run before jobs; polls independently and fences credential change', { ...linuxOnly, timeout: 5000 }, async (t) => {
  const root = mkdtempSync(fileURLToPath(new URL('pipeline-details-', tmp)))
  const git = (...args) => childProcess.execFileSync('git', args, { cwd: root })
  git('init', '-q', '--initial-branch=main')
  git('config', 'remote.origin.url', 'https://github.com/Fake/Details.git')
  const sha = 'a'.repeat(40)
  writeFileSync(path.join(root, '.git/refs/heads/main'), `${sha}\n`)
  const workspace = { id: 'folder:pipeline-details', kind: 'folder', hostId: 'local', path: root, name: 'CI', branch: 'main' }
  const project = 'fake/details', runId = 7
  const base = `https://api.github.com/repos/${project}/actions/runs/${runId}`
  const account = 'https://api.github.com/user', jobs = `${base}/jobs?per_page=100`
  let token = 'synthetic-selected-token', now = 1000, wrong = true
  const state = await start(t, {
    context: contextFor(workspace), settings: { pipelinesAutomationDefault: true, pipelineDetailsAutomationStartDelayMs: 500, pipelineDetailsAutomationIntervalMs: 1000 },
    fakeProcess(bin, args, options, spawn) {
      if (bin === 'git') { assert.equal(options.cwd, root); assert.notEqual(args[0], 'fetch'); return spawn(bin, args, options) }
      assert.equal(bin, 'gh')
      assert.deepEqual(args, ['auth', 'token', '--hostname', 'github.com'])
      return reviewFixtureProcess(bin, args, token)
    },
    fakeFetch(url, options) {
      assert.equal(options.method, 'GET')
      assert.equal(options.redirect, 'error')
      const payload = url === account ? { id: 1 } : url === base ? { id: runId, head_sha: sha, repository: { full_name: wrong ? 'Wrong/Project' : project }, status: 'in_progress' }
        : url === jobs ? { total_count: 1, jobs: [{ id: 17, run_id: runId, head_sha: sha, name: 'Tests', status: 'in_progress' }] } : null
      assert.ok(payload, `unexpected endpoint: ${url}`)
      return new Response(JSON.stringify(payload))
    }
  })
  t.mock.method(performance, 'now', () => now)
  state.workspaces = [workspace]
  const target = { repo: root, panel: 'pipeline-fixture' }
  const refresh = (expectedProject = project) => state.panel('pipelineDetails.refresh', { ...target, oid: sha, runId, expectedProject })
  const auto = (ticket) => state.panel('pipelineDetails.autoRead', { ...target, ticket })
  assert.equal(await auto('bare-ticket'), null)
  assert.equal(await state.panel('panelReturn.admit', target), true)
  await assert.rejects(() => refresh('different/project'), /project changed/)
  assert.deepEqual(state.fetches, [])
  await assert.rejects(() => refresh(), /did not confirm/)
  assert.deepEqual(state.fetches, [account, base])
  wrong = false
  assert.equal((await refresh()).automation, undefined)
  assert.deepEqual(state.fetches, [account, base, account, base, jobs])
  await setPolicy(state, 'pipelines', 'off')
  await setPolicy(state, 'pipelineDetails', 'on')
  const armed = (await refresh()).automation
  assert.equal(armed.delayMs, 500)
  now += 500
  const snapshot = await auto(armed.ticket)
  assert.equal(snapshot.data.jobs[0].name, 'Tests')
  assert.equal(snapshot.data.runId, runId)
  assert.deepEqual(state.fetches.slice(5), [account, base, jobs, base, jobs])
  token = 'synthetic-changed-token'
  now += 1000
  assert.equal(await auto(armed.ticket), null)
  assert.equal(state.fetches.length, 10)
  assert.equal(state.calls.filter((name) => name === 'workspace.list').length, 1)
})

test('Overview PR only polls the admitted selected project with independent ON; scope and credential changes deny HTTP', { ...linuxOnly, timeout: 5000 }, async (t) => {
  const root = mkdtempSync(fileURLToPath(new URL('overview-pr-', tmp)))
  const relative = 'one/two/three/project'
  const nested = path.join(root, relative)
  mkdirSync(nested, { recursive: true })
  const git = (...args) => childProcess.execFileSync('git', args, { cwd: nested })
  git('init', '-q', '--initial-branch=main')
  git('config', 'remote.origin.url', 'https://github.com/Fake/Overview.git')
  const workspace = { id: 'folder:overview-pr', kind: 'folder', hostId: 'local', path: root, name: 'Selected', branch: 'main' }
  const exact = 'https://api.github.com/repos/fake/overview/pulls?state=all&sort=updated&direction=desc&per_page=50&page=1'
  let token = 'synthetic-overview-token', now = 1000
  const state = await start(t, {
    context: contextFor(workspace), settings: { projectReviewsAutomationDefault: true, overviewPrAutomationStartDelayMs: 500, overviewPrAutomationIntervalMs: 1000 },
    fakeProcess(bin, args, options, spawn) {
      if (bin === 'git') { assert.equal(options.cwd, nested); return spawn(bin, args, options) }
      assert.equal(bin, 'gh')
      assert.deepEqual(args, ['auth', 'token', '--hostname', 'github.com'])
      return reviewFixtureProcess(bin, args, token)
    },
    fakeFetch(url, options) {
      assert.equal(url, exact)
      assert.equal(options.method, 'GET')
      assert.equal(options.redirect, 'error')
      return new Response(JSON.stringify([{ number: 7, state: 'open', base: { repo: { full_name: 'Fake/Overview' } } }]))
    }
  })
  t.mock.method(performance, 'now', () => now)
  state.workspaces = [workspace, { ...workspace, id: 'folder:other-overview' }]
  const target = { repo: nested, panel: 'overview-panel' }
  const refresh = (input = target) => state.panel('overviewPr.refresh', input)
  const auto = (ticket) => state.panel('overviewPr.autoRead', { ...target, ticket })
  await assert.rejects(() => refresh(), /Refresh Git/)
  assert.equal(await auto('bare-ticket'), null)
  assert.deepEqual(state.fetches, [])
  const listing = await state.panel('workspace.repos.scan', {})
  assert.equal(await state.panel('panelReturn.admit', { ...target, scope: { ticket: listing.ticket, relative } }), true)
  await assert.rejects(() => refresh({ ...target, repo: root }), /Refresh Git/)
  assert.deepEqual(state.fetches, [])
  assert.equal((await refresh()).automation, undefined)
  assert.deepEqual(state.fetches, [exact])
  await setPolicy(state, 'reviews', 'off')
  await setPolicy(state, 'overviewPr', 'on')
  const armed = (await refresh()).automation
  assert.deepEqual(await auto(armed.ticket), { delayMs: 500 })
  now += 500
  const snapshot = await auto(armed.ticket)
  assert.equal(snapshot.data.items[0].number, 7)
  assert.equal(snapshot.data.items[0].ci, undefined)
  assert.ok(snapshot.data.checkedAt > 0)
  assert.deepEqual(state.fetches, [exact, exact, exact])
  token = 'synthetic-other-token'
  now += 1000
  assert.equal(await auto(armed.ticket), null)
  assert.equal(state.fetches.length, 3)
  const second = (await refresh()).automation
  now += 500
  await state.focusChanged(contextFor(state.workspaces[1]))
  assert.equal(await auto(second.ticket), null)
  assert.equal(state.fetches.length, 4)
  assert.equal(state.calls.filter((name) => name === 'workspace.list').length, 1)
})

test('Overview CI independently gates exact-SHA summary and rechecks policy before the second GET', { ...linuxOnly, timeout: 5000 }, async (t) => {
  const root = mkdtempSync(fileURLToPath(new URL('overview-ci-', tmp)))
  const git = (...args) => childProcess.execFileSync('git', args, { cwd: root })
  git('init', '-q', '--initial-branch=main')
  git('config', 'remote.origin.url', 'https://github.com/Fake/Overview.git')
  const sha = 'a'.repeat(40)
  writeFileSync(path.join(root, '.git/refs/heads/main'), `${sha}\n`)
  const workspace = { id: 'folder:overview-ci', kind: 'folder', hostId: 'local', path: root, name: 'Selected', branch: 'main' }
  const base = `https://api.github.com/repos/fake/overview/commits/${sha}`
  const account = 'https://api.github.com/user', status = `${base}/status?per_page=1`, checks = `${base}/check-runs?filter=latest&per_page=100`
  let now = 1000, revoke = false
  const state = await start(t, {
    context: contextFor(workspace), settings: { ciSummaryAutomationDefault: true, overviewCiAutomationStartDelayMs: 500, overviewCiAutomationIntervalMs: 1000 },
    fakeProcess(bin, args, options, spawn) {
      if (bin === 'git') { assert.equal(options.cwd, root); assert.notEqual(args[0], 'fetch'); return spawn(bin, args, options) }
      assert.equal(bin, 'gh')
      assert.deepEqual(args, ['auth', 'token', '--hostname', 'github.com'])
      return reviewFixtureProcess(bin, args, 'synthetic-overview-token')
    },
    async fakeFetch(url, options) {
      assert.equal(options.method, 'GET')
      assert.equal(options.redirect, 'error')
      if (url === status && revoke) await setPolicy(state, 'overviewCi', 'off')
      const payload = url === account ? { id: 8 } : url === status ? { sha, state: 'success', total_count: 1 }
        : url === checks ? { total_count: 0, check_runs: [] } : null
      assert.ok(payload, url)
      return new Response(JSON.stringify(payload))
    }
  })
  t.mock.method(performance, 'now', () => now)
  state.workspaces = [workspace]
  const target = { repo: root, panel: 'overview-ci-panel' }
  const refresh = (oid = sha) => state.panel('overviewCi.refresh', { ...target, oid })
  const auto = (ticket) => state.panel('overviewCi.autoRead', { ...target, ticket })
  await assert.rejects(() => refresh(), /Refresh Git/)
  assert.equal(await auto('bare-ticket'), null)
  assert.deepEqual(state.fetches, [])
  assert.equal(await state.panel('panelReturn.admit', target), true)
  await assert.rejects(() => refresh('b'.repeat(40)), /local HEAD changed/)
  assert.deepEqual(state.fetches, [])
  assert.equal((await refresh()).automation, undefined)
  assert.deepEqual(state.fetches, [account, status, checks])
  await setPolicy(state, 'ciSummary', 'off')
  await setPolicy(state, 'overviewCi', 'on')
  const armed = (await refresh()).automation
  assert.deepEqual(await auto(armed.ticket), { delayMs: 500 })
  now += 500
  const snapshot = await auto(armed.ticket)
  assert.equal(snapshot.data.sha, sha)
  assert.equal(snapshot.data.state, 'passed')
  assert.ok(snapshot.data.checkedAt > 0)
  assert.deepEqual(state.fetches.slice(3), [account, status, checks, status, checks])
  now += 1000
  revoke = true
  assert.equal(await auto(armed.ticket), null)
  assert.deepEqual(state.fetches.slice(8), [status])
  assert.equal(await auto(armed.ticket), null)
  assert.equal(state.fetches.length, 9)
  assert.equal(state.calls.filter((name) => name === 'workspace.list').length, 1)
})

test('remote workspace activation and enabled local/details policies do not start SSH or job logs', async (t) => {
  const storage = new Map([
    ['servers.v1', { manual: ['metadata-only'], prefs: {} }],
    ['serverScans.v1', { 'metadata-only': { at: 1, dirs: ['/offline/cached'], label: 'Offline SSH fixture' } }]
  ])
  const state = await start(t, {
    context: contextFor(other), storage,
    settings: { panelStatusAutomationDefault: true, overviewStatusAutomationDefault: true, pipelineDetailsAutomationDefault: true }
  })
  await state.focusChanged(contextFor(other))
  await state.focusChanged(contextFor(local))
  await state.focusChanged(contextFor(other))
  const remote = { repo: 'ssh://metadata-only/offline/cached', panel: 'remote-fixture' }
  assert.equal(await state.panel('panelReturn.admit', remote), false)
  assert.equal(await state.panel('panelStatus.arm', remote), null)
  assert.equal(await state.panel('pipelineDetails.autoRead', { ...remote, ticket: 'not-admitted' }), null)
  assertNoDiscovery(state)
  assert.deepEqual(state.legacyTimers, [])
  assert.deepEqual(state.fetches, [])
  assert.deepEqual(state.writes, [])
})

test('explicit GitHub job log still dispatches one legacy CLI request with synthetic output', async (t) => {
  const root = mkdtempSync(fileURLToPath(new URL('manual-job-log-', tmp)))
  childProcess.execFileSync('git', ['init', '-q'], { cwd: root })
  childProcess.execFileSync('git', ['config', 'remote.origin.url', 'https://github.com/Fake/Logs.git'], { cwd: root })
  const expected = ['api', '--hostname', 'github.com', 'repos/Fake/Logs/actions/jobs/82/logs', '--allow-escape-sequences']
  const state = await start(t, {
    settings: { pipelineDetailsAutomationDefault: true },
    fakeProcess(bin, args, options, spawn) {
      if (bin === 'git') { assert.equal(options.cwd, root); return spawn(bin, args, options) }
      assert.equal(bin, 'gh')
      if (args[0] === '--version' || args[0] === 'auth') return reviewFixtureProcess(bin, args, 'synthetic')
      assert.deepEqual(args, expected)
      return reviewFixtureProcess(bin, args, '\u001b[31moffline log\u001b[0m')
    }
  })
  await state.focusChanged(contextFor(local))
  await state.focusChanged(contextFor(other))
  assertNoDiscovery(state)
  const result = await state.panel('git', { op: 'jobLog', repo: root, args: { id: 82 } })
  assert.deepEqual(result, { log: 'offline log', truncated: false })
  assert.deepEqual(state.launches.filter(({ argv }) => argv[0] === 'api').map(({ argv }) => argv), [expected])
  assert.deepEqual(state.fetches, [])
})

test('server cache handler reads stored projects, filters hidden projects, and never starts discovery', async (t) => {
  const storage = new Map([
    ['servers.v1', { manual: ['known', 'hidden'], prefs: { hidden: { hidden: true } } }],
    ['serverScans.v1', { known: { at: 1, dirs: ['/offline/cached-repo'], label: 'Cached host' }, hidden: { at: 1, dirs: ['/offline/hidden-repo'] } }]
  ])
  const state = await start(t, { context: null, storage })
  const from = state.calls.length
  const result = await state.panel('servers.cached', {})
  assert.deepEqual(result.repos.map(({ name, hostLabel }) => [name, hostLabel]), [['cached-repo', 'Cached host']])
  assert.deepEqual(state.calls.slice(from), ['storage.get', 'storage.get'])
  assert.deepEqual(await state.panel('servers.repos', { refresh: 'true' }), result)
  assert.deepEqual(state.launches, [])
  assert.deepEqual(state.fetches, [])
  assert.deepEqual(state.writes, [])
})

test('explicit Overview still posts the panel intent and resolves workspace context', async (t) => {
  const state = await start(t, { context: null })
  state.workspaces = []
  assert.deepEqual(state.commandIds, ['checkReviews', 'openGraph', 'openRepos', 'openReviews', 'refreshBranchStatus'])
  assert.equal(await state.command('openRepos'), 'Opened Repos overview')
  assert.deepEqual(state.posts, [{ name: 'ui.show', value: { overview: true } }])
  assert.equal(state.calls.filter((name) => name === 'workspace.list').length, 1)
  assert.deepEqual(state.legacyTimers, [])
  assert.deepEqual(state.launches, [])
})

test('manifest declares OFF defaults, bounded timings in seconds, and only manual commands', () => {
  const { contributes, capabilities } = JSON.parse(readFileSync(new URL('../orca-plugin.json', import.meta.url), 'utf8'))
  const settings = new Map(contributes.settings.map((setting) => [setting.key, setting]))
  assert.equal(settings.get('statusBarAutomationDefault')?.default, false)
  assert.equal(settings.has('automationEnabled'), false)
  const timers = [...settings.values()].filter((entry) => entry.type === 'number' || entry.type === 'integer')
  assert.equal(timers.length, 23)
  for (const timer of timers) {
    assert.equal(timer.type, 'number')
    assert.match(timer.key, /Seconds$/)
    assert.match(timer.title, /\(s\)$/)
    assert.equal(Object.hasOwn(timer, 'default'), false) // An absent new key allows the legacy value to win.
    assert.equal(Object.hasOwn(timer, 'step'), false)
    assert.ok(timer.minimum <= Number(timer.placeholder) && Number(timer.placeholder) <= timer.maximum)
  }
  assert.deepEqual(timers.filter(({ key }) => key.startsWith('statusBar')).map(({ minimum, maximum, placeholder }) => [minimum, maximum, placeholder]), [[1, 3600, '15.0'], [0.5, 3600, '15.0']])
  assert.deepEqual(contributes.commands.map(({ id }) => id).sort(), ['checkReviews', 'openGraph', 'openRepos', 'openReviews', 'refreshBranchStatus'])
  assert.ok(capabilities.some((capability) => capability.kind === 'storage:own'))
})

for (const [label, settings] of [
  ['legacy preview', { automationEnabled: true, statusBarAutomation: true }],
  ['malformed boolean', { statusBarAutomationDefault: 'true' }],
  ['out-of-bounds seconds take precedence over a valid legacy delay', { ...enabled, statusBarStartDelaySeconds: 0.49, statusBarStartDelayMs: 750 }]
]) {
  test(`${label} does not schedule automation or discover repositories`, async (t) => {
    const state = await start(t, { settings })
    await state.focusChanged()
    assert.deepEqual(state.delays(), [])
    assert.deepEqual(state.shown, ['Git'])
    assertNoDiscovery(state)
  })
}

test('malformed stored policy fails closed even when the global default is ON', async (t) => {
  const storage = new Map([[keyFor(local.id), { mode: 'on', timing: { intervalMs: -1, startDelayMs: 700 } }]])
  const state = await start(t, { settings: enabled, storage })
  assert.deepEqual(state.delays(), [])
  assert.deepEqual(state.shown, ['Git'])
  assertNoDiscovery(state)
})

test('workspace On overrides global OFF, survives restart, and rejects a mismatched native scope', async (t) => {
  const state = await start(t)
  assert.deepEqual(state.delays(), [])
  assert.equal(await savePolicy(state, 'branch', 'on', null, other.id), false)
  await setPolicy(state, 'branch', 'on')
  assert.deepEqual(state.writes, [{ key: keyFor(local.id), value: { mode: 'on', timing: null } }])
  assert.deepEqual(state.delays(), [15_000])
  await state.restart()
  assert.deepEqual(state.delays(), [15_000])
  await state.tick()
  assert.equal(state.shown.at(-1), local.branch)
  await state.focusChanged(contextFor(other))
  assert.deepEqual(state.delays(), [])
  assert.equal(state.shown.at(-1), 'Git')
  assertNoDiscovery(state)
})

test('workspace Off overrides global ON after restart; Inherit restores the global default', async (t) => {
  const state = await start(t, { settings: enabled })
  assert.deepEqual(state.delays(), [15_000])
  await setPolicy(state, 'branch', 'off')
  assert.deepEqual(state.delays(), [])
  await state.restart()
  assert.deepEqual(state.delays(), [])
  await setPolicy(state, 'branch', 'inherit')
  await state.tick()
  assert.equal(state.shown.at(-1), local.branch)
  assertNoDiscovery(state)
})

test('Automation preferences use one storage path with partial timing, legacy OFF and exact native focus', async (t) => {
  const reviewKey = 'projectReviewsAutomation.v1.' + createHash('sha256').update(local.id).digest('hex')
  const state = await start(t, { storage: new Map([[reviewKey, 'off']]), settings: { projectReviewsAutomationDefault: true } })
  const read = () => state.panel('automation.settings.read', {})
  const save = (process, mode, timing, id = local.id) => state.panel('automation.settings.save', { id, process, values: { mode, timing } })
  const row = (snapshot, process) => snapshot.processes.find((entry) => entry.process === process).values
  const first = await read()
  assert.equal(first.id, local.id)
  assert.deepEqual(first.processes.map((entry) => entry.process), ['branch', 'returnHead', 'panelStatus', 'workspaceFollow', 'reviews', 'overviewPr', 'overviewCi', 'overviewStatus', 'ciSummary', 'pipelines', 'pipelineDetails'])
  assert.equal(row(first, 'reviews').enabled, false)
  assert.equal(state.writes.length, 0)
  assert.equal(await save('reviews', 'on', { intervalSeconds: '1.2' }), false)
  assert.equal(await save('returnHead', 'on', { delaySeconds: 0.099 }), false)
  assert.equal(await save('branch', 'on', { startDelaySeconds: 0.75 }), false)
  assert.equal(await save('branch', 'on', { startDelayMs: 750 }), false)
  assert.equal(await save('liveLogs', 'on', {}), false)
  assert.equal(state.writes.length, 0)
  assert.equal(await save('branch', 'on', { startDelaySeconds: 0.7 }), true)
  assert.deepEqual(state.delays(), [700])
  assert.equal(await save('returnHead', 'on', { spacingSeconds: 5 }), true)
  assert.equal(await save('ciSummary', 'off', { intervalSeconds: 2.3 }), true)
  assert.equal(await save('reviews', 'off', { intervalSeconds: 2.4 }), true)
  assert.deepEqual(state.storage.get(reviewKey), { mode: 'off', timing: { intervalMs: 2400 } })
  assert.equal(await save('reviews', 'inherit', { intervalSeconds: 2.4 }), true)
  assert.deepEqual(state.storage.get(reviewKey), { mode: 'inherit', timing: { intervalMs: 2400 } })
  await state.restart()
  const reopened = await read()
  assert.deepEqual(row(reopened, 'branch').timing, { intervalSeconds: 15, startDelaySeconds: 0.7 })
  assert.deepEqual(row(reopened, 'returnHead').timing, { delaySeconds: 0.5, spacingSeconds: 5 })
  assert.deepEqual(row(reopened, 'reviews').timing, { startDelaySeconds: 15, intervalSeconds: 2.4 })
  assert.equal(row(reopened, 'reviews').enabled, true)
  assert.equal(row(reopened, 'ciSummary').enabled, false)
  const writes = state.writes.length
  await state.focusChanged(contextFor({ ...other, name: local.name }))
  assert.equal(await save('branch', 'off', {}), false)
  assert.equal(state.writes.length, writes)
  assert.equal((await read()).id, other.id)
  state.dropStorageWrite = true
  assert.equal(await save('branch', 'off', {}, other.id), false)
  assert.equal(row(await read(), 'branch').workspace.mode, 'inherit')
  assertNoDiscovery(state)
  assert.equal(state.fetches.length, 0)
})

test('workspace timing pins bounded global values and can return to inheritance', async (t) => {
  const state = await start(t, { settings: { ...enabled, statusBarIntervalMs: 2001, statusBarStartDelayMs: 701 } })
  assert.deepEqual(state.delays(), [701])
  assert.equal(await state.panel('automation.settings.save', { id: local.id, process: 'branch', values: { pinGlobalTiming: true } }), true)
  state.settings.statusBarIntervalSeconds = 3.2
  state.settings.statusBarStartDelaySeconds = 0.81
  await state.restart()
  assert.deepEqual(state.delays(), [701])
  await state.tick()
  assert.deepEqual(state.delays(), [2001])
  const { values } = (await state.panel('automation.settings.read', {})).processes[0]
  assert.deepEqual(values.workspace.timing, { intervalSeconds: 2.1, startDelaySeconds: 0.8 })
  assert.deepEqual(values.global.timing, { intervalSeconds: 3.2, startDelaySeconds: 0.9 })
  assert.equal(await savePolicy(state, 'branch', 'on', values.workspace.timing), true)
  assert.deepEqual(state.storage.get(keyFor(local.id)), { mode: 'on', timing: { intervalMs: 2001, startDelayMs: 701 } })
  await setPolicy(state, 'branch', 'inherit')
  assert.deepEqual(state.delays(), [900])
  await state.tick()
  assert.deepEqual(state.delays(), [3200])
  assertNoDiscovery(state)
})

test('missing or path-bearing native identity cannot schedule or persist an override', async (t) => {
  const state = await start(t, { settings: enabled, context: null })
  for (const context of [null, { branch: 'main', displayName: 'same-name', terminals: [] }, contextFor({ ...local, id: `repo::${repo}` })]) {
    await state.focusChanged(context)
    assert.equal(await savePolicy(state, 'branch', 'on', null, local.id), false)
    assert.deepEqual(state.delays(), [])
  }
  assert.deepEqual(state.writes, [])
  assertNoDiscovery(state)
})

test('manual refresh while OFF reads only HEAD of the exact native local workspace', async (t) => {
  const state = await start(t)
  assert.equal(await state.command('refreshBranchStatus', { workspaceId: other.id, path: other.path }), 'Refreshed Git branch status')
  assert.deepEqual(state.shown, ['Git', 'automation-fixture'])
  assert.equal(state.launches.length, 1)
  assert.deepEqual(state.delays(), [])
  state.workspaces.push(local)
  assert.match(await state.command('refreshBranchStatus'), /unavailable/)
  await state.focusChanged(contextFor(other))
  assert.match(await state.command('refreshBranchStatus'), /unavailable/)
  assert.equal(state.launches.length, 1)
})

test('focus changes fence a late automatic result', { timeout: 5000 }, async (t) => {
  const state = await start(t, { settings: enabled })
  let entered, release
  const atRead = new Promise((resolve) => { entered = resolve })
  const held = new Promise((resolve) => { release = resolve })
  state.contextRead = async () => {
    entered()
    await held
    return contextFor(local)
  }
  const poll = state.tick()
  await atRead
  await state.focusChanged(null)
  release()
  await poll
  assert.deepEqual(state.delays(), [])
  assert.deepEqual(state.shown, ['Git'])
  assertNoDiscovery(state)
})
