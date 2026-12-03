import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { deflateSync } from 'node:zlib'
import { readSshWorkspaceHistory } from '../worker/ssh-workspace-scan.mjs'

const scope = { host: 'server.example.test', account: 'reader', port: 2222 }
const oid = (character) => character.repeat(40)

test('fixed SSH history command reads real commit objects and refuses redirected paths', { skip: process.platform !== 'linux' }, async () => {
  const tmp = fileURLToPath(new URL('../tmp/', import.meta.url))
  mkdirSync(tmp, { recursive: true })
  const base = mkdtempSync(path.join(tmp, 'ssh-history-test-'))
  const root = path.join(base, "root's $(literal)")
  const relative = 'nested repo'
  const git = path.join(root, relative, '.git')
  const refs = path.join(git, 'refs', 'heads')
  mkdirSync(refs, { recursive: true })
  const identity = 'Fixture <fixture@example.test> 1700000000 +0000'
  const commit = (subject, parent) => {
    const body = `tree ${oid('f')}\n${parent ? `parent ${parent}\n` : ''}author ${identity}\ncommitter ${identity}\n\n${subject}\n`
    const raw = Buffer.from(`commit ${Buffer.byteLength(body)}\0${body}`)
    const hash = createHash('sha1').update(raw).digest('hex')
    const dir = path.join(git, 'objects', hash.slice(0, 2))
    mkdirSync(dir, { recursive: true })
    writeFileSync(path.join(dir, hash.slice(2)), deflateSync(raw))
    return hash
  }
  const older = commit('first commit')
  const newer = commit('new\u202e subject', older)
  writeFileSync(path.join(git, 'HEAD'), 'ref: refs/heads/main\n')
  writeFileSync(path.join(git, 'packed-refs'), `${newer} refs/heads/main\n`)
  symlinkSync(path.join(base, 'no-config'), path.join(git, 'config'))
  const attempts = []
  const run = async (bin, argv, options) => {
    assert.equal(bin, 'ssh')
    assert.deepEqual(argv.slice(0, 3), ['-F', 'none', '-T'])
    assert.deepEqual(argv.slice(-7, -1), ['-l', scope.account, '-p', String(scope.port), '--', scope.host])
    assert.ok(argv.includes('StrictHostKeyChecking=yes') && argv.includes('ControlPath=none'))
    assert.ok(!argv.at(-1).includes(root))
    assert.equal(options.timeout, 10000)
    assert.ok(options.maxBytes < 150000 && options.maxErrorBytes < 10000)
    attempts.push(JSON.parse(options.input))
    const result = spawnSync('/bin/sh', ['-c', argv.at(-1)], { input: options.input, timeout: options.timeout })
    return { code: result.status, out: result.stdout }
  }
  const read = (scanRoot = root, repo = relative) => readSshWorkspaceHistory({ ...scope, root: scanRoot }, repo, undefined, run)
  assert.deepEqual(await read(), {
    branch: 'main', head: newer, state: 'complete', commits: [{ oid: newer, subject: 'new  subject' }, { oid: older, subject: 'first commit' }]
  })
  assert.deepEqual(attempts, [{ root, relative }])
  writeFileSync(path.join(refs, 'main'), `${oid('a')}\n`)
  assert.deepEqual(await read(), { branch: 'main', head: oid('a'), state: 'objects-unavailable', commits: [] })
  writeFileSync(path.join(git, 'HEAD'), `${older}\n`)
  assert.equal((await read()).branch, null)
  symlinkSync(root, path.join(base, 'root-link'))
  symlinkSync(path.join(root, relative), path.join(root, 'repo-link'))
  const redirected = path.join(root, 'git-link')
  mkdirSync(redirected)
  symlinkSync(git, path.join(redirected, '.git'))
  symlinkSync(path.join(refs, 'main'), path.join(refs, 'redirect'))
  writeFileSync(path.join(git, 'HEAD'), 'ref: refs/heads/redirect\n')
  for (const [scanRoot, repo] of [[path.join(base, 'root-link'), relative], [root, 'repo-link'], [root, 'git-link'], [root, relative]]) {
    await assert.rejects(read(scanRoot, repo), /did not complete/)
  }
  const count = attempts.length
  await assert.rejects(read(root, '../outside'), /Invalid scoped repository path/)
  assert.equal(attempts.length, count)
})

test('history receiver refuses a forged scope, unsafe subjects and killed reads', async () => {
  const root = '/srv/target', relative = 'repo'
  const history = { root, relative, branch: 'main', head: oid('a'), state: 'complete', commits: [{ oid: oid('a'), subject: 'test' }] }
  const read = (value) => readSshWorkspaceHistory({ ...scope, root }, relative, undefined, async () => ({ code: 0, out: Buffer.from(JSON.stringify(value)) }))
  assert.equal((await read(history)).head, oid('a'))
  for (const bad of [{ ...history, root: '/elsewhere' }, { ...history, relative: 'other' }, { ...history, commits: [{ oid: oid('a'), subject: 'a\nforged row' }] }]) {
    await assert.rejects(read(bad), /Invalid scoped SSH history result/)
  }
  await assert.rejects(readSshWorkspaceHistory({ ...scope, root }, relative, undefined, async () => ({ code: 0, killedFor: 'oversized' })), /did not complete/)
})
