import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'

const tmp = fileURLToPath(new URL('../tmp/', import.meta.url))
mkdirSync(tmp, { recursive: true })
const dir = mkdtempSync(path.join(tmp, 'hermes-test-'))
const repo = path.join(dir, 'workspace $(not-a-command)')
mkdirSync(repo)
const receipt = path.join(dir, 'calls.jsonl')
writeFileSync(receipt, '')
const fake = `#!${process.execPath}
const fs = require('node:fs')
const path = require('node:path')
const bin = path.basename(process.argv[1])
const args = process.argv.slice(2)
fs.appendFileSync(${JSON.stringify(receipt)}, JSON.stringify({ bin, args, cwd: process.cwd(), tty: !!process.stdin.isTTY }) + '\\n')
if (bin === 'hermes' && JSON.stringify(args) === '["chat"]') process.exit(0)
if ((bin === 'claude' || bin === 'codex') && JSON.stringify(args) === '["--version"]') process.exit(0)
process.exit(41)
`
for (const bin of ['hermes', 'claude', 'codex', 'git', 'ssh']) writeFileSync(path.join(dir, bin), fake, { mode: 0o700 })
process.env.PATH = dir
const { default: activate } = await import('../worker/main.mjs')
const { locator } = await import('../worker/hosts.mjs')
const cliCalls = () => readFileSync(receipt, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse)

function fixture({ setting = 'claude', workspaces = [{ id: 'local-match', hostId: 'local', path: repo }], settingsError = false } = {}) {
  const handlers = new Map()
  const calls = []
  activate({
    panels: { handle: (name, fn) => handlers.set(name, fn), post() {} },
    commands: { register() {} }, events: { on() {} }, log() {},
    host: {
      has: (name) => name === 'workspace.list',
      async call(name, args) {
        calls.push({ name, args })
        if (name === 'settings.set') {
          assert.equal(args.key, 'aiAgent')
          setting = args.value
          return {}
        }
        if (name === 'settings.get') {
          if (settingsError) throw new Error('settings unavailable')
          return { settings: { aiAgent: setting } }
        }
        if (name === 'workspace.list') return { workspaces }
        if (name === 'terminal.create') {
          const { id, path: cwd } = workspaces.find((w) => w.id === args.workspaceId)
          assert.equal(id, 'local-match')
          assert.equal(args.command, 'hermes chat')
          const [bin, ...argv] = args.command.split(' ')
          assert.equal(spawnSync(bin, argv, { cwd, timeout: 5000 }).status, 0)
          return { terminalId: 'fake-terminal' }
        }
        throw new Error(`Unexpected host operation: ${name}`)
      }
    }
  })
  return { calls, run: (name, args) => handlers.get(`ai.${name}`)(args) }
}

test('Hermes is selectable, but selecting it does not spawn it', async () => {
  const { calls, run } = fixture()
  const before = cliCalls().length
  const result = await run('settings', { agent: 'hermes' })
  assert.equal(result.agent, 'hermes')
  assert.deepEqual(result.agents, [
    { id: 'claude', name: 'Claude Code', available: true },
    { id: 'codex', name: 'Codex', available: true },
    { id: 'hermes', name: 'Hermes Agent', terminalOnly: true },
    { id: 'hermes-inline', name: 'Hermes Agent (inline)', hermesInline: true }
  ])
  assert.deepEqual(cliCalls().slice(before).map((call) => call.bin).sort(), ['claude', 'codex'])
  assert.deepEqual(calls.map((call) => call.name), ['settings.set', 'settings.get'])
  const manifest = JSON.parse(readFileSync(new URL('../orca-plugin.json', import.meta.url), 'utf8'))
  const groups = manifest.contributes.settings
  const agent = groups.flatMap((group) => group.settings ?? group).find((item) => item.key === 'aiAgent')
  assert.equal(agent.default, 'claude')
  assert.equal(agent.enumLabels[agent.enum.indexOf('hermes')], 'Hermes Agent (terminal only)')
})

test('explicit and saved Hermes refuse every inline request before reading data or spawning any CLI', async () => {
  const { calls, run } = fixture({ setting: 'hermes' })
  const before = cliCalls().length
  for (const handler of ['commitMessage', 'explain', 'review', 'reviewLocal', 'resolveFile', 'mrDescription']) {
    const args = { repo, file: 'conflict.txt', instructions: 'synthetic $(never-run)' }
    await assert.rejects(run(handler, { ...args, agent: 'hermes' }), /Hermes Agent is terminal-only/)
    await assert.rejects(run(handler, args), /Hermes Agent is terminal-only/)
  }
  await assert.rejects(run('commitMessage', { repo, agent: 'constructor' }), /Unknown AI agent/)
  await assert.rejects(run('settings', { agent: 'constructor' }), /Unknown AI agent/)
  await assert.rejects(fixture({ settingsError: true }).run('commitMessage', { repo }), /settings unavailable/)
  assert(calls.every((call) => call.name === 'settings.get'))
  assert.equal(cliCalls().length, before)
})

test('only the explicit workspace action launches hermes chat, with no prompt, local only', async () => {
  const workspaces = [{ id: 'remote-match', hostId: 'ssh:target', path: repo }, { id: 'local-match', hostId: 'local', path: repo }]
  const { calls, run } = fixture({ setting: 'hermes', workspaces })
  const before = cliCalls().length
  await assert.rejects(run('resolve', { repo: locator('target', repo) }), /requires a local Orca workspace/)
  await assert.rejects(run('resolve', { repo: 'relative/path' }), /requires a local Orca workspace/)
  await assert.rejects(run('resolve', { repo: path.join(repo, 'elsewhere') }), /unique local Orca workspace/)
  await assert.rejects(fixture({ setting: 'hermes', workspaces: [...workspaces, { ...workspaces[1], id: 'duplicate' }] }).run('resolve', { repo }), /unique local Orca workspace/)
  assert.equal(cliCalls().length, before)
  assert(calls.every((call) => call.name !== 'terminal.create'))
  assert.deepEqual(await run('resolve', { repo, prompt: 'must not be forwarded' }), { terminalId: 'fake-terminal', agent: 'Hermes Agent', needsPrompt: true })
  assert.deepEqual(cliCalls().slice(before), [{ bin: 'hermes', args: ['chat'], cwd: repo, tty: false }])
})
