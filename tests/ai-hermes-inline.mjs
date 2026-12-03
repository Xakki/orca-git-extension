import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { runInNewContext } from 'node:vm'

const tmp = fileURLToPath(new URL('../tmp/', import.meta.url))
mkdirSync(tmp, { recursive: true })
const dir = mkdtempSync(path.join(tmp, 'hermes-inline-ui-'))
const repo = path.join(dir, 'workspace $(not-a-command)')
mkdirSync(repo)
const emptyIndex = path.join(dir, 'empty index')
mkdirSync(emptyIndex)
const receipt = path.join(dir, 'receipt')
writeFileSync(receipt, '')
const token = 'inline-fixture-not-a-credential'
const answer = 'Draft from Hermes: café\n\n- Preserve exact plain text.'
const python = path.join(dir, 'fake python')
const route = { baseUrl: 'https://inference.invalid/v1', model: 'offline-model' }
const source = path.join(dir, 'trusted source')
const envKey = 'ORCA_HERMES_INLINE_TOKEN'
const fake = `#!${process.execPath}
const fs = require('node:fs'), path = require('node:path')
const args = process.argv.slice(2), isBridge = args[0] === '-IB'
const record = (info) => fs.appendFileSync(${JSON.stringify(receipt)}, JSON.stringify(info) + '\\n')
if (!isBridge) {
  record({ args, tokenPresent: !!process.env.${envKey}, protocols: process.env.GIT_ALLOW_PROTOCOL, lazyFetch: process.env.GIT_NO_LAZY_FETCH })
  if (args.includes('check-ref-format')) process.exit(args.at(-1).includes('~') ? 1 : 0)
  if (args.includes('rev-parse')) {
    if (args.at(-1) === 'refs/heads/feature^{commit}') return console.log('f'.repeat(40))
    if (args.at(-1) === 'refs/heads/main^{commit}') return console.log('a'.repeat(40))
    process.exit(1)
  }
  if (args.includes('--no-ext-diff')) {
    if (args.includes('--cached') && process.cwd() === ${JSON.stringify(emptyIndex)}) process.exit(0)
    return console.log(args.includes('--cached') ? 'diff --git a/staged b/staged\\n+staged fixture' : 'diff --git a/branch b/branch\\n+branch fixture')
  }
  if (args.includes('diff')) return console.log('fixture diff: +new material')
  if (args.includes('show')) return console.log('fixture historical diff')
  if (args.includes('log')) return console.log('fixture prior subject')
  process.exit(41)
}
const { prompt } = JSON.parse(fs.readFileSync(0, 'utf8'))
record({ args, prompt, cwd: process.cwd(), mode: fs.statSync(process.cwd()).mode & 0o777,
  envKeys: Object.keys(process.env), tokenPresent: process.env.${envKey} === ${JSON.stringify(token)} })
if (prompt.includes('fixture-invalid')) return console.log('{"response":"left","response":"right"}')
if (prompt.includes('fixture-tool')) { console.log('{"error":"tool_call_refused"}'); process.exitCode = 1; return }
if (prompt.includes('fixture-large')) return process.stdout.write('X'.repeat(500000))
if (prompt.includes('fixture-mismatch')) { console.log('{"response":"not success"}'); process.exitCode = 1; return }
if (prompt.includes('careful senior engineer')) return console.log(JSON.stringify({ response: 'Verdict: FIX FIRST\\n\\n## Summary\\nReview fixture.' }))
if (prompt.includes('proposed pull or merge request')) return console.log(JSON.stringify({ response: 'Local draft title\\n\\n## Summary\\nDraft fixture.' }))
return console.log(JSON.stringify({ response: ${JSON.stringify(answer)} }))
`
for (const program of [python, path.join(dir, 'git')]) writeFileSync(program, fake, { mode: 0o700 })
Object.assign(process.env, { PATH: dir, TMPDIR: dir, [envKey]: token })
const { default: activate } = await import('../worker/main.mjs')
const { locator } = await import('../worker/hosts.mjs')
const receipts = () => readFileSync(receipt, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse)

function fixture(agent = 'claude') {
  const handlers = new Map()
  const settings = { aiAgent: agent, hermesInlinePython: python, hermesInlineSource: source, hermesInlineModel: route.model, hermesInlineBaseUrl: route.baseUrl }
  activate({
    panels: { handle: (name, fn) => handlers.set(name, fn), post() {} },
    commands: { register() {} }, events: { on() {} }, log() {},
    host: { has: () => false, async call(name, args) {
      if (name === 'settings.get') return { settings: { ...settings } }
      if (name === 'settings.set') { assert.equal(args.key, 'aiAgent'); settings.aiAgent = args.value; return {} }
      throw new Error('Unexpected host operation: ' + name)
    } }
  })
  return (name, args) => handlers.get(name)(args)
}

test('settings, stale consent, remote paths and disabled actions never spawn', async () => {
  const run = fixture()
  const before = receipts().length
  assert.equal((await run('ai.settings', { agent: 'hermes-inline' })).agent, 'hermes-inline')
  assert.deepEqual(await run('ai.inlineRoute', {}), { agent: 'hermes-inline', inlineRoute: route })
  await assert.rejects(run('ai.commitMessage', { repo }), /Confirm the configured/)
  await assert.rejects(run('ai.commitMessage', { repo, inlineConsent: { ...route, baseUrl: 'https://wrong.invalid' } }), /Confirm the configured/)
  await assert.rejects(run('ai.commitMessage', { repo: locator('target', repo), inlineConsent: route }), /local repository/)
  await assert.rejects(run('ai.explain', { item: {}, inlineConsent: route }), /local repository/)
  for (const name of ['resolveFile', 'resolve', 'review']) {
    await assert.rejects(run(`ai.${name}`, { repo, file: 'conflict.txt', inlineConsent: route }), /Hermes inline/)
  }
  for (const name of ['reviewLocal', 'mrDescription']) {
    await assert.rejects(run(`ai.${name}`, { repo, source: 'feature', target: 'main' }), /Confirm the configured/)
    await assert.rejects(run(`ai.${name}`, { repo: locator('target', repo), inlineConsent: route }), /local repository/)
  }
  assert.equal(receipts().length, before)
})

test('worker returns strict bridge text, limits child output, and only gives the bridge the token', async () => {
  const run = fixture('hermes-inline')
  const before = receipts().length
  assert.equal(await run('ai.commitMessage', { repo, inlineConsent: route }), answer)
  assert.deepEqual(await run('ai.explain', { repo, hash: 'fixture-hash', inlineConsent: route }), { text: answer, agent: 'Hermes Agent (inline)' })
  const actions = receipts().slice(before)
  const children = actions.filter((a) => a.cwd)
  assert.equal(children.length, 2)
  for (const child of children) {
    assert.equal(child.tokenPresent, true)
    assert.deepEqual(child.envKeys, [envKey])
    assert.equal(child.mode, 0o700)
    assert.equal(path.dirname(child.cwd), dir)
    assert.deepEqual(child.args, ['-IB', fileURLToPath(new URL('../worker/hermes-inline.py', import.meta.url)),
      '--source', source, '--scratch', child.cwd, '--model', route.model, '--provider', 'custom', '--base-url', route.baseUrl])
    assert(!child.prompt.includes(token))
  }
  assert(actions.filter((a) => !a.cwd).every((a) => !a.tokenPresent))
  assert.match(children[0].prompt, /new material/)
  assert.match(children[1].prompt, /historical diff/)
  for (const [instructions, expected] of [['fixture-invalid', /invalid response/], ['fixture-tool', /No tool was run/], ['fixture-large', /too much output/], ['fixture-mismatch', /failed without/], [token, /Nothing was sent/], ['ü'.repeat(66000), /too large/]]) {
    await assert.rejects(run('ai.commitMessage', { repo, instructions, inlineConsent: route }), expected)
  }
  assert.equal(receipts().slice(before).filter((a) => a.cwd).length, 6)
})

function panelFixture(run, name) {
  const app = readFileSync(new URL('../panel/app.js', import.meta.url), 'utf8')
  const definitions = ['hermesInlineNotice', 'aiAgentSelector', name].map((name) => app.match(new RegExp(`^(?:async )?function ${name}\\([^]*?^}`, 'm'))[0]).join('\n')
  const nodes = [], requests = []
  const h = (tag, props, ...children) => {
    const node = { tag, props, children: children.flat(Infinity), value: '', classList: { toggle() {}, add() {}, remove() {} }, addEventListener() {}, focus() {} }
    node.append = (...kids) => node.children.push(...kids)
    nodes.push(node)
    return node
  }
  const modal = runInNewContext(`${definitions}\n${name}`, {
    h, state: { repo }, t: (s, fields = {}) => s.replace(/\{(\w+)\}/g, (_, key) => fields[key]),
    aiWrap: (node) => node, aiTicker: () => () => {}, icon: () => null, closeOverlays() {}, mountOverlay() {},
    clear: (node) => (node.children.length = 0, node), append: (node, kids) => node.append(kids),
    store: { get: (_, fallback) => fallback, set() {} }, document: { addEventListener() {} },
    request: (name, input) => { requests.push([name, input]); return run(name, input) }
  })
  return { modal, nodes, requests }
}

test('panel commit modal discloses route, calls real worker only on Generate and fills an editable preview', async () => {
  const { modal, nodes, requests } = panelFixture(fixture('hermes-inline'), 'aiCommitModal')
  let writes = 0
  await modal({ staged: 1, total: 1, onUse: () => writes++, onCommit: () => writes++ })
  await setImmediate()
  assert.deepEqual(requests.map(([name]) => name), ['ai.settings'])
  assert(nodes.some((node) => node.textContent?.includes(route.baseUrl) && node.hidden === false))
  const generate = nodes.find((node) => node.props?.class?.includes('ai-gen'))
  await generate.props.onClick()
  const result = nodes.find((node) => node.props?.class === 'ai-result')
  assert.equal(result.value, answer)
  assert.deepEqual(requests[1][1].inlineConsent, route)
  assert.equal(result.readOnly, false)
  assert.equal(writes, 0)
})


test('Hermes staged review never falls back from an empty index to unstaged or untracked data', async () => {
  const run = fixture('hermes-inline')
  const before = receipts().length
  await assert.rejects(run('ai.reviewLocal', { repo: emptyIndex, staged: true, inlineConsent: route }), /Stage the changes/)
  assert.deepEqual(receipts().slice(before).map((a) => a.args[4]), ['--cached'])
  const r = await run('ai.reviewLocal', { repo, staged: true, inlineConsent: route })
  assert.equal(r.verdict, 'fix')
  assert.equal(r.review, '## Summary\nReview fixture.')
  const calls = receipts().slice(before)
  assert.equal(calls.length, 3)
  assert.match(calls[2].prompt, /staged fixture/)
  assert(calls.slice(0, 2).every((a) => a.protocols === '' && a.lazyFetch === '1' && !a.tokenPresent))
})

test('branch review and MR draft send only a diff pinned to two named local branches', async () => {
  const run = fixture('hermes-inline')
  const before = receipts().length
  const input = { repo, source: 'feature', target: 'main', inlineConsent: route }
  await assert.rejects(run('ai.reviewLocal', { ...input, source: 'feature~1' }), /valid local branch names/)
  await assert.rejects(run('ai.mrDescription', { ...input, target: 'origin/main' }), /exist locally/)
  assert(receipts().slice(before).every((a) => !a.cwd))
  const start = receipts().length
  assert.equal((await run('ai.reviewLocal', input)).review, '## Summary\nReview fixture.')
  assert.deepEqual(await run('ai.mrDescription', input), { title: 'Local draft title', body: '## Summary\nDraft fixture.' })
  const calls = receipts().slice(start)
  assert.equal(calls.length, 12)
  const gitCalls = calls.filter((a) => !a.cwd)
  assert(gitCalls.every((a) => a.protocols === '' && a.lazyFetch === '1' && !a.tokenPresent))
  const diffs = gitCalls.filter((a) => a.args.includes('diff'))
  assert.equal(diffs.length, 2)
  for (const call of diffs) assert.deepEqual(call.args.slice(-2), [`${'a'.repeat(40)}...${'f'.repeat(40)}`, '--'])
  for (const call of calls.filter((a) => a.cwd)) {
    assert.match(call.prompt, /branch fixture/)
    assert.doesNotMatch(call.prompt, /Commits:|fixture prior subject|unstaged fixture|untracked fixture/)
  }
})

test('panel staged review discloses endpoint, model and scope and waits for Start review', async () => {
  const { modal, nodes, requests } = panelFixture(fixture('hermes-inline'), 'localReviewModal')
  await modal({ staged: true })
  await setImmediate()
  assert.deepEqual(requests.map(([name]) => name), ['ai.settings'])
  assert(nodes.some((node) => !node.hidden && node.textContent?.includes(route.baseUrl) && node.textContent.includes(route.model) && node.textContent.includes('Only the staged diff')))
  await nodes.find((node) => node.props?.class?.includes('ai-gen')).props.onClick()
  assert.deepEqual(requests.map(([name]) => name), ['ai.settings', 'ai.reviewLocal'])
  assert.deepEqual(requests[1][1].inlineConsent, route)
  assert(nodes.some((node) => node.tag === 'pre' && node.children.includes('## Summary\nReview fixture.')))
})
