import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { installSshWorkspace } from '../worker/ssh-workspace.mjs'
import { scanSshWorkspace } from '../worker/ssh-workspace-scan.mjs'

const scope = { nativeId: 'identity:remote-fixture', hostId: 'ssh:target-id', host: 'server.example.test', account: 'reader', port: 2222, root: '/srv/work space' }
function fixture(transport, history) {
  const handlers = new Map(), calls = [], attempts = []
  const store = { value: null, skipWrite: false, blockRead: null }
  const focus = installSshWorkspace({ host: { async call(method, params) {
    calls.push(method)
    switch (method) {
      case 'storage.get': if (store.blockRead) await store.blockRead; return { value: structuredClone(store.value) }
      case 'storage.set': if (!store.skipWrite) store.value = structuredClone(params.value); return { ok: true }
      case 'storage.delete': store.value = null; return { ok: true }
      default: assert.fail(`unexpected host call: ${method}`)
    }
  } } }, (name, fn) => handlers.set(name, fn), (binding, signal) => {
    attempts.push({ binding, signal })
    return transport ? transport(binding, signal) : { repos: ['.', 'nested'], partial: false }
  }, history)
  return { calls, attempts, store, focus: (workspaceId) => focus({ context: workspaceId ? { workspaceId, displayName: 'same-name' } : null }), request: (op, input) => handlers.get(`sshWorkspace.${op}`)(input) }
}

test('binding read, save, focus and revoke use storage only; one explicit scan uses the pinned tuple', async () => {
  const f = fixture()
  assert.deepEqual(f.calls, [])
  assert.equal((await f.request('read')).binding, null)
  assert.match((await f.request('scan', { revision: randomUUID() })).error, /No matching/)
  assert.match((await f.request('save', { ...scope, revision: null, host: 'ambientAlias' })).error, /exact SSH/)
  assert.match((await f.request('save', { ...scope, revision: null, root: '/srv/../etc' })).error, /exact SSH/)
  assert.match((await f.request('save', { ...scope, revision: null })).error, /does not match/)
  f.focus('identity:local-at-same-path')
  assert.match((await f.request('save', { ...scope, revision: null })).error, /does not match/)
  f.focus(scope.nativeId)
  const { binding } = await f.request('save', { ...scope, revision: null, password: 'must not be stored' })
  assert.deepEqual(f.store.value, { ...scope, revision: binding.revision })
  assert.deepEqual((await f.request('read')).binding, binding)
  f.focus('identity:local-at-same-path')
  assert.match((await f.request('scan', { revision: binding.revision })).error, /No matching/)
  assert.equal(f.attempts.length, 0)
  f.focus(scope.nativeId)
  const scan = await f.request('scan', { revision: binding.revision, host: 'wrong.example.test', root: '/outside' })
  assert.deepEqual(scan.repos, ['.', 'nested'])
  assert.equal(f.attempts.length, 1)
  assert.deepEqual(f.attempts[0].binding, binding)
  assert.equal(await f.request('select', { ticket: scan.ticket, relative: '../outside' }), null)
  const selected = await f.request('select', { ticket: scan.ticket, relative: 'nested' })
  assert.equal(selected.path, `${scope.root}/nested`)
  assert.ok(selected.selectionTicket)
  assert.deepEqual(await f.request('revoke', { revision: binding.revision }), { binding: null, focusedId: scope.nativeId, uncertain: false })
  assert.equal(await f.request('select', { ticket: scan.ticket, relative: 'nested' }), null)
  assert.match((await f.request('scan', { revision: binding.revision })).error, /No matching/)
  assert.equal(f.attempts.length, 1)
})

test('old Orca uses deliberate manual coordinates; failed readback blocks transport', async () => {
  const f = fixture()
  const input = { ...scope, nativeId: null, hostId: null, revision: null }
  f.store.skipWrite = true
  assert.match((await f.request('save', input)).error, /Could not verify/)
  assert.equal((await f.request('read')).uncertain, true)
  assert.match((await f.request('scan', { revision: randomUUID() })).error, /unavailable/)
  assert.equal(f.attempts.length, 0)
  f.store.skipWrite = false
  const { binding } = await f.request('save', input)
  assert.deepEqual((await f.request('scan', { revision: binding.revision })).repos, ['.', 'nested'])
  assert.equal(f.attempts.length, 1)
  assert.equal(f.attempts[0].binding.nativeId, null)
})

test('focus changes block dispatch across a storage await and cancel or discard a late result', async () => {
  let releaseTransport
  const f = fixture(() => new Promise((resolve) => { releaseTransport = resolve }))
  f.focus(scope.nativeId)
  const { binding: { revision } } = await f.request('save', { ...scope, revision: null })
  let releaseRead
  f.store.blockRead = new Promise((resolve) => { releaseRead = resolve })
  const pending = f.request('scan', { revision })
  f.focus('identity:other')
  f.focus(scope.nativeId)
  releaseRead()
  f.store.blockRead = null
  assert.match((await pending).error, /No matching/)
  assert.equal(f.attempts.length, 0)
  const dispatched = f.request('scan', { revision })
  await new Promise(setImmediate)
  assert.equal(f.attempts.length, 1)
  assert.match((await f.request('scan', { revision })).error, /already running/)
  f.focus('identity:other')
  assert.equal(f.attempts[0].signal.aborted, true)
  releaseTransport({ repos: ['.'], partial: false })
  assert.match((await dispatched).error, /changed during discovery/)
})

test('history checks the exact selection and revision, and revoke discards a pending read', async () => {
  let release
  const reads = []
  const f = fixture(undefined, (binding, relative, signal) => {
    reads.push({ binding, relative, signal })
    return new Promise((resolve) => { release = resolve })
  })
  const reply = { branch: 'main', head: 'a'.repeat(40), commits: [], state: 'objects-unavailable' }
  f.focus(scope.nativeId)
  const { binding } = await f.request('save', { ...scope, revision: null })
  const { ticket } = await f.request('scan', { revision: binding.revision })
  assert.match((await f.request('history', { revision: binding.revision, selectionTicket: ticket })).error, /Select a repository/)
  const first = await f.request('select', { ticket, relative: '.' })
  const chosen = await f.request('select', { ticket, relative: 'nested' })
  const input = { revision: binding.revision, selectionTicket: chosen.selectionTicket }
  assert.match((await f.request('history', { ...input, selectionTicket: first.selectionTicket })).error, /Select a repository/)
  assert.match((await f.request('history', { ...input, revision: randomUUID() })).error, /Select a repository/)
  assert.equal(reads.length, 0)
  const pending = f.request('history', { ...input, relative: '../outside', root: '/outside', host: 'wrong.example.test' })
  await new Promise(setImmediate)
  assert.deepEqual(reads[0].binding, binding)
  assert.equal(reads[0].relative, 'nested')
  release(reply)
  assert.deepEqual(await pending, reply)
  let releaseStorage
  f.store.blockRead = new Promise((resolve) => { releaseStorage = resolve })
  const beforeDispatch = f.request('history', input)
  f.focus('identity:other')
  f.focus(scope.nativeId)
  releaseStorage()
  f.store.blockRead = null
  assert.match((await beforeDispatch).error, /no longer current/)
  assert.equal(reads.length, 1)
  const fresh = await f.request('scan', { revision: binding.revision })
  const current = await f.request('select', { ticket: fresh.ticket, relative: 'nested' })
  const currentInput = { ...input, selectionTicket: current.selectionTicket }
  const inFlight = f.request('history', currentInput)
  await new Promise(setImmediate)
  assert.equal(reads.length, 2)
  await f.request('revoke', { revision: binding.revision })
  assert.equal(reads[1].signal.aborted, true)
  release(reply)
  assert.match((await inFlight).error, /changed while reading/)
  assert.match((await f.request('history', currentInput)).error, /Select a repository/)
  assert.equal(reads.length, 2)
})

test('SSH adapter pins the destination and trust options and rejects malformed or escaped outputs', async () => {
  const controller = new AbortController()
  const replies = []
  const send = async (bin, argv, options) => {
    replies.push(argv)
    assert.equal(bin, 'ssh')
    assert.deepEqual(argv.slice(-7, -1), ['-l', scope.account, '-p', String(scope.port), '--', scope.host])
    for (const setting of ['StrictHostKeyChecking=yes', 'UpdateHostKeys=no', 'ProxyCommand=none', 'ProxyJump=none', 'ControlPath=none', 'ConnectionAttempts=1']) assert.ok(argv.includes(setting), setting)
    assert.deepEqual(argv.slice(0, 3), ['-F', 'none', '-T'])
    assert.ok(!argv.at(-1).includes(scope.root))
    assert.equal(options.input, `${JSON.stringify(scope.root)}\n`)
    assert.equal(options.signal, controller.signal)
    assert.equal(options.timeout, 10000)
    assert.ok(options.maxBytes < 150000 && options.maxErrorBytes < 10000)
    return { code: 0, out: Buffer.from(JSON.stringify({ root: scope.root, repos: ['a/b'], partial: true })) }
  }
  assert.deepEqual(await scanSshWorkspace(scope, controller.signal, send), { repos: ['a/b'], partial: true })
  assert.equal(replies.length, 1)
  for (const repos of [['../escape'], ['/absolute'], ['a//b'], ['a', 'a'], ['a/./b'], ['a\\b'], ['a\nforged']]) {
    await assert.rejects(scanSshWorkspace(scope, controller.signal, async () => ({ code: 0, out: Buffer.from(JSON.stringify({ root: scope.root, repos, partial: false })) })), /Invalid scoped/)
  }
  await assert.rejects(scanSshWorkspace(scope, controller.signal, async () => ({ code: 0, killedFor: 'oversized' })), /did not complete/)
})

test('the exact remote command, run locally with fixture stdin, skips symlinks, Gitfiles and forged roots', { skip: process.platform !== 'linux' }, async () => {
  const tmp = fileURLToPath(new URL('../tmp/', import.meta.url))
  mkdirSync(tmp, { recursive: true })
  const base = mkdtempSync(path.join(tmp, 'ssh-scan-test-'))
  const root = path.join(base, "root's $(literal)")
  const outside = path.join(base, 'outside')
  for (const repo of ['.', 'nested repo', '.hidden', 'head-link']) mkdirSync(path.join(root, repo, '.git'), { recursive: true })
  mkdirSync(path.join(outside, '.git'), { recursive: true })
  for (const directory of [root, path.join(root, 'nested repo'), path.join(root, '.hidden'), outside]) writeFileSync(path.join(directory, '.git', 'HEAD'), 'not read')
  mkdirSync(path.join(root, 'gitfile'))
  writeFileSync(path.join(root, 'gitfile', '.git'), `gitdir: ${outside}/.git`)
  symlinkSync(path.join(outside, '.git', 'HEAD'), path.join(root, 'head-link', '.git', 'HEAD'))
  symlinkSync(outside, path.join(root, 'linked-outside'))
  symlinkSync(root, path.join(base, 'linked-root'))
  const run = async (_bin, argv, options) => {
    const result = spawnSync('/bin/sh', ['-c', argv.at(-1)], { input: options.input, timeout: options.timeout })
    return { code: result.status, out: result.stdout, err: result.stderr.toString() }
  }
  assert.deepEqual(await scanSshWorkspace({ ...scope, root }, undefined, run), { repos: ['.', 'nested repo'], partial: false })
  for (const invalid of [path.join(base, 'linked-root'), `${base}/linked-root/nested repo`, `${root}/../outside`]) {
    await assert.rejects(scanSshWorkspace({ ...scope, root: invalid }, undefined, run), /did not complete/)
  }
})
