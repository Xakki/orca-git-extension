import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { runInNewContext } from 'node:vm'

const source = readFileSync(new URL('../panel/app.js', import.meta.url), 'utf8')
const names = ['request', 'refreshAll', 'viewReviews', 'openAccountInbox', 'reviewQueueRefreshButton', 'reviewScopeButtons', 'loadReviews', 'viewPipelinesTab', 'refreshPipes', 'stopScopedPipelines', 'refreshScopedPipelines', 'openScopedPipelineDetails', 'viewRepos', 'overviewReadRow', 'refreshOverviewRead', 'stopOverviewReads', 'scheduleScopedReads', 'openPipelines', 'loadCi', 'openAutomationSettings', 'mountPanel', 'installGraphPresence', 'loadServerRepos', 'repoMenu', 'installWorkspaceFollow', 'installPanelReturn', 'cancelPanelReturn', 'disarmPanelReturn', 'armPanelReturn', 'armPanelMetadata', 'stopPanelMetadata', 'moreMergedFooter', 'loadMerged', 'stopProjectReviewAutomation', 'projectReviewActive', 'armProjectReviewAutomation', 'chooseWorkspaceRepository']
const definitions = names.map((name) => {
  const code = source.match(new RegExp(`^(?:async )?function ${name}\\([^]*?^}`, 'm'))?.[0]
  assert.ok(code, `missing panel function ${name}`)
  return code
}).concat(source.match(/^function stopCiSummary\([^]*?^}/m)[0], source.match(/^function openServers\([^]*?^}/m)[0], source.match(/^async function openSshWorkspace\([^]*?^}/m)[0]).join('\n')

function fixture({ inTab = false, documentRepo = null } = {}) {
  const requests = [], timers = [], errors = []
  const state = { repo: '/offline/fixture', status: { oid: 'fixture-oid', branch: 'main' }, history: {}, sheets: [], tab: 'history', workspaces: [], servers: [], pinned: null }
  const listeners = new Map(), pluginEvents = new Map()
  const modal = { serverSheet: false, scanning: true, shown: true, focused: true, headers: 0 }
  const pipeline = { id: 17, name: 'fixture pipeline', branch: 'main', state: 'running' }
  const job = { id: 82, name: 'fixture job', stage: 'test', state: 'running' }
  const flat = (kids) => kids.flat(Infinity).filter(Boolean)
  const h = (tag, props, ...children) => ({
    tag, props: props || {}, children: flat(children), isConnected: true,
    get childNodes() { return this.children },
    classList: { add() {}, toggle() {} }, addEventListener() {}, dispatchEvent() {}, focus() {},
    querySelector() { return null }, querySelectorAll() { return [] },
    append(...children) { this.children.push(...flat(children)) }
  })
  const find = (node, predicate) => {
    if (!node || typeof node !== 'object') return null
    if (predicate(node)) return node
    for (const child of node.children || []) { const match = find(child, predicate); if (match) return match }
    return null
  }
  const click = async (node, predicate) => {
    const target = find(node, predicate)
    assert.ok(target, 'expected explicit panel control')
    assert.notEqual(target.props.disabled, true)
    await target.props.onClick({ currentTarget: target, stopPropagation() {} })
  }
  const labeled = (label) => (node) => node.tag === 'button' && node.children.includes(label)
  const hasClass = (name) => (node) => node.props?.class?.split(' ').includes(name)
  const rovState = { data: null, at: 0, loading: null, ciLoading: false, busy: new Map(), filter: '', text: '', sel: new Set(), errors: new Map() }
  const api = runInNewContext(`
    let refreshing = null, pendingRefresh = null, pendingFull = false, reviewsLoading = null, mergedLoading = null, pipesLoading = null, ciLoading = false;
    let docRepo = null, queuedUi = null, serverPoll = null;
    let panelReturnScope = null, panelReturnHead = null, panelReturnGeneration = 0, panelReturnArmedRepo = null;
    let panelMetadataSession = null, cancelPanelMetadataPoll = null, panelMetadataGeneration = 0, panelMetadataSnapshot = null;
    let projectReviewAutomation = null, projectReviewTimer = null, projectReviewGeneration = 0;
    const overviewReads = new Map();
    let ciSummarySession = null, ciSummaryTimer = null, ciSummaryGeneration = 0;
    let scopedPipesGeneration = 0, scopedPipesSession = null, scopedPipesTimer = null, scopedPipesSnapshot = null, scopedPipesBusy = false;
    const call = (op, args = {}) => request('git', {op, repo: state.repo, args});
    const pipesCache = new Map();
    ${definitions}
    repoMenu.draw = () => h('aside');
    ${source.match(/^  function refreshMrButton\([^]*?^  }/m)?.[0] || ''}
    ${source.match(/^async function resolveRepo\([^]*?^}/m)?.[0]?.replace('function resolveRepo(', 'function resolveScopedRepo(') || ''}
    ${source.match(/^const scopedRepoKey = .*$/m)?.[0] || ''};
    ({ refreshAll, viewReviews, openAccountInbox, viewPipelinesTab, openPipelines, openScopedPipelineDetails, viewRepos, loadCi, openAutomationSettings, mountPanel, installGraphPresence, loadServerRepos, repoMenu, installWorkspaceFollow, installPanelReturn, armPanelReturn, head: () => panelReturnHead, metadata: () => panelMetadataSnapshot, refreshMrButton, moreMergedFooter, chooseWorkspaceRepository, openSshWorkspace, resolveScopedRepo, scopedRepoKey })
  `, {
    state, IN_TAB: inTab, hasOrca: true, working: new Set(), NET_OPS: new Set(), rovState, h, Event, t: (str) => str, icon: () => h('svg'),
    setRepo: (repo, scope = null) => { state.repo = repo; state.workspaceRepoScope = scope }, TABS: [['reviews']], viewMem: { set() {} }, renderFolderBar() {}, renderManualStart() {}, renderServers() {}, addServer() {}, applyUi() {},
    openSheet: (title, body, actions) => state.sheets.push({ el: h('section'), title, body, actions }), closeSheet: () => { state.sheets.pop() }, placeSheet() {},
    renderTabs() {}, renderHeader() { modal.headers++ }, renderAll() {}, renderView() {}, resolveRepo() {}, isShown: () => modal.shown,
    clear: (node) => (node.children.length = 0, node), append: (node, kids) => node.append(kids),
    openLink() {}, confirmBox: async () => true, applyQueue() {}, ago: () => '',
    crypto: { randomUUID: () => 'fixture-panel-token' },
    document: { visibilityState: 'visible', hasFocus: () => modal.focused, querySelector: (selector) => selector === '.servers-sheet' && modal.serverSheet ? {} : null, addEventListener: (name, fn) => listeners.set(name, fn), createDocumentFragment: () => h('fragment'), body: { contains: () => true } },
    ResizeObserver: class { constructor(fn) { listeners.set('resize', fn) } observe() {} },
    store: { get: (_key, fallback) => fallback, set() {} }, snap: { save() {} },
    pipeBadge: () => h('span'), refChip: () => h('span'), initials: () => '', ciIcon: () => h('span'), dur: () => '', PIPE_LABEL: {}, PIPE_SRC: {}, LANG: 'en',
    toast: (message, kind) => { if (kind === 'error') errors.push(message) },
    setTimeout: (callback, delay) => (timers.push({ callback, delay }), timers.length), clearTimeout() {}, requestAnimationFrame() {},
    window: { innerWidth: 800, innerHeight: 600, addEventListener: (name, fn) => listeners.set(name, fn), orca: { document: { get: async () => ({ content: { text: JSON.stringify({ repo: documentRepo }) } }) }, plugin: { on: (name, listener) => pluginEvents.set(name, listener), request: async (name, input) => {
      requests.push([input.op || name, input.repo ?? null]);
      if (['ui.pending', 'graph.visible'].includes(name)) return null
      if (name === 'panelReturn.admit') { modal.admission = input; return modal.admit || false }
      if (name === 'panelStatus.arm') return modal.armMetadata(input)
      if (name === 'panelStatus.autoStop') return null
      if (name === 'panelStatus.autoRead') return modal.readMetadata(input)
      if (name === 'panelReturn.cancel') return null
      if (name === 'panelReturn.read') return modal.readHead()
      if (name === 'workspaceFollow.verify') return modal.verifyFollow(input)
      if (name === 'repo.resolve') return { workspaces: [{ path: '/offline/fixture' }] }
      if (name === 'workspace.repos.scan') return modal.workspaceListing
      if (name === 'workspace.repos.select') return modal.selectWorkspaceRepo(input)
      if (name.startsWith('sshWorkspace.')) return modal.sshWorkspace(name, input)
      if (name === 'servers.cached' || name === 'servers.repos') return { servers: [{ scanning: modal.scanning }], repos: [] }
      if (name === 'accountInbox.settings') return modal.accountSettings
      if (name === 'accountInbox.confirm') return modal.confirmAccount(input)
      if (name === 'accountInbox.notifications') return modal.accountNotifications(input)
      if (name === 'accountInbox.refresh') return modal.accountRefresh(input)
      if (name === 'accountInbox.autoStop') return null
      if (name === 'accountInbox.autoRead') return modal.accountAutoRead(input)
      if (name === 'reviews.autoStop') return null
      if (name === 'automation.settings.read') return modal.automationSettings
      if (name === 'automation.settings.save') return modal.saveAutomation(input)
      if (name === 'pipelineDetails.autoStop') return null
      if (name === 'pipelineDetails.refresh') return modal.detailsRefresh(input)
      if (name === 'pipelineDetails.autoRead') return modal.detailsAutoRead(input)
      if (name === 'pipelineList.autoStop') return null
      if (name === 'pipelineList.refresh') return { sha: input.oid, kind: 'github', host: 'github.com', items: [], checkedAt: 123, automation: modal.pipelineAutomation }
      if (name === 'pipelineList.autoRead') return modal.pipelineAutoRead(input)
      if (name === 'ciSummary.autoStop') return null
      if (name === 'ciSummary.refresh') return { sha: input.oid, state: 'running', checkedAt: 123, automation: modal.ciAutomation }
      if (name === 'ciSummary.autoRead') return modal.ciAutoRead(input)
      if (name === 'reviews.autoRead') return modal.autoRead(input)
      if (name === 'reviews.project' && input.automationPanel && modal.allowProjectAuto) return { items: [], errors: [], providers: [], repoPath: 'selected/exact', automation: { ticket: 'worker-ticket', delayMs: 500 } }
      if (['reviews.project', 'reviews.inbox', 'reviews.projectMoreMerged', 'reviews.moreMerged'].includes(name)) return { items: [], errors: [], providers: [], moreMerged: true }
      if (name === 'reviews.queueState') return { jobs: [] }
      if (name === 'repos.overview') return { repos: [] }
      if (name === 'overviewPr.refresh') return modal.overviewPrRefresh(input)
      if (name === 'overviewPr.autoRead') return modal.overviewPrAuto(input)
      if (name === 'overviewPr.autoStop' || name === 'overviewCi.autoStop' || name === 'overviewStatus.autoStop') return null
      if (name === 'overviewStatus.refresh') return modal.overviewStatusRefresh(input)
      if (name === 'overviewStatus.autoRead') return modal.overviewStatusAuto(input)
      if (name === 'overviewCi.refresh') return modal.overviewCiRefresh(input)
      if (name === 'overviewCi.autoRead') return modal.overviewCiAuto(input)
      switch (input.op) {
        case 'status': return state.status
        case 'refs': return {}
        case 'ciStatus': return { sha: state.status.oid, state: 'running' }
        case 'pipelines': return { kind: 'github', items: [pipeline] }
        case 'pipelineJobs': return [job]
        case 'jobLog': return { log: 'offline running log' }
        case 'pipelineAct': return {}
        default: throw new Error(`unexpected request: ${name}/${input.op}`)
      }
    } } } }
  })
  return { ...api, state, requests, timers, errors, rovState, click, labeled, hasClass, modal, listeners, find, pluginEvents }
}

test('Automation displays the native target and submits only the edited workspace timing field', async () => {
  const f = fixture()
  const fields = { intervalSeconds: { label: 'Interval', min: 1, max: 3600 }, startDelaySeconds: { label: 'Start delay', min: 0.5, max: 60 } }
  const timing = { intervalSeconds: 180, startDelaySeconds: 15 }
  const values = { global: { enabled: false, timing }, workspace: { mode: 'inherit', timing: null }, enabled: false, timing }
  f.modal.automationSettings = { id: 'folder:actual', label: 'Same name', processes: [{ process: 'reviews', title: 'Project pull requests', fields, values }] }
  await f.openAutomationSettings()
  assert.deepEqual(f.requests, [['automation.settings.read', null]])
  const body = f.state.sheets.at(-1).body
  assert.ok(f.find(body, (node) => node.children?.includes('folder:actual')))
  const interval = f.find(body, (node) => node.tag === 'input' && node.props.min === 1)
  const delay = f.find(body, (node) => node.tag === 'input' && node.props.min === 0.5)
  assert.equal(delay.value, '')
  assert.equal(interval.props.step, 0.1)
  assert.ok(f.find(body, (node) => node.children?.some((child) => typeof child === 'string' && child.includes('180.0 s'))))
  interval.value = '2.45'
  await f.click(body, f.labeled('Save'))
  assert.equal(f.requests.length, 1)
  interval.value = '0.9'
  await f.click(body, f.labeled('Save'))
  assert.equal(f.requests.length, 1)
  f.find(body, (node) => node.tag === 'select').value = 'on'
  interval.value = '2.4'
  f.modal.saveAutomation = (input) => {
    assert.deepEqual(JSON.parse(JSON.stringify(input)), { id: 'folder:actual', process: 'reviews', values: { mode: 'on', timing: { intervalSeconds: 2.4 } } })
    const row = f.modal.automationSettings.processes[0]
    row.values = { ...values, workspace: { mode: 'on', timing: { intervalSeconds: 2.4 } }, enabled: true, timing: { ...timing, intervalSeconds: 2.4 } }
    return true
  }
  await f.click(body, f.labeled('Save'))
  assert.deepEqual(f.requests.map(([name]) => name), ['automation.settings.read', 'automation.settings.save', 'automation.settings.read'])
  assert.ok(f.find(body, (node) => node.children?.includes('Saved and verified.')))
})

test('panel metadata requires explicit admission; blur stops it without turning the focus read into a periodic poll', async () => {
  const f = fixture()
  f.installPanelReturn()
  f.modal.admit = true
  await f.armPanelReturn(f.state.repo)
  assert.deepEqual(f.requests.map(([name]) => name), ['panelReturn.admit'])
  assert.equal(f.timers.length, 0)
  f.modal.admit = { admitted: true, metadata: true }
  f.modal.armMetadata = () => ({ ticket: 'metadata-only', delayMs: 500 })
  await f.armPanelReturn(f.state.repo)
  await setImmediate()
  const timer = f.timers.shift()
  assert.equal(timer.delay, 500)
  let release
  f.modal.readMetadata = () => new Promise((resolve) => { release = resolve })
  const pending = timer.callback()
  f.modal.focused = false
  f.listeners.get('blur')()
  release({ data: { branch: 'late', markers: ['MERGE_HEAD'], checkedAt: 123 }, delayMs: 1000 })
  await pending
  assert.equal(f.metadata(), null)
  assert.equal(f.timers.length, 0)
  assert.deepEqual(f.requests.map(([name]) => name), ['panelReturn.admit', 'panelReturn.cancel', 'panelReturn.admit', 'panelStatus.arm', 'panelStatus.autoRead', 'panelStatus.autoStop', 'panelReturn.cancel'])
})

test('workspace follow only detaches a matched sidebar selection; OFF and pinned graph do not read Git', async () => {
  const graph = fixture({ inTab: true, documentRepo: '/pinned/graph' })
  graph.installWorkspaceFollow()
  assert.equal(graph.pluginEvents.has('workspaceFollow.changed'), false)
  assert.deepEqual(graph.requests, [])
  const f = fixture()
  f.installWorkspaceFollow()
  const receive = f.pluginEvents.get('workspaceFollow.changed')
  const edge = { from: 'folder:old', to: 'folder:new', ticket: 'worker-ticket', delay: 750, enabled: false }
  receive({ ...edge, ticket: 'unmatched' })
  assert.equal(f.timers.length, 0)
  f.state.workspaceRepoScope = { workspaceId: edge.from }
  f.state.pinned = f.state.repo
  f.state.sheets.push({})
  receive({ ...edge, ticket: 'modal' })
  assert.equal(f.timers.length, 0)
  f.state.sheets.pop()
  f.state.busy = 1
  receive({ ...edge, ticket: 'busy' })
  assert.equal(f.timers.length, 0)
  f.state.busy = 0
  let release
  f.modal.verifyFollow = () => new Promise((resolve) => { release = resolve })
  receive(edge)
  receive(edge)
  assert.equal(f.timers.length, 1)
  const pending = f.timers.shift().callback()
  const next = { ...edge, ticket: 'stale-replacement', enabled: true }
  receive(next)
  release(edge)
  await pending
  assert.equal(f.state.repo, '/offline/fixture')
  const newest = { ...edge, ticket: 'latest' }
  receive(newest)
  f.modal.verifyFollow = () => newest
  for (const timer of f.timers.splice(0)) await timer.callback()
  assert.equal(f.state.repo, null)
  assert.equal(f.state.pinned, null)
  assert.equal(f.state.followedWorkspace.id, 'folder:new')
  assert.equal(f.state.followedWorkspace.enabled, false)
  await f.resolveScopedRepo()
  assert.deepEqual(f.requests.map(([name]) => name), ['workspaceFollow.verify', 'workspaceFollow.verify'])
})

test('Overview opens inert, exact selected-row refresh arms separately and blur discards late results', async () => {
  const f = fixture()
  f.state.tab = 'repos'
  f.installPanelReturn()
  f.modal.admit = true
  await f.armPanelReturn(f.state.repo)
  const overview = await f.viewRepos()
  assert.deepEqual(f.requests.map(([name]) => name), ['panelReturn.admit'])
  const data = { repoPath: 'selected/exact', checkedAt: 123, items: [{ state: 'open' }] }
  f.modal.overviewPrRefresh = (input) => {
    assert.equal(input.repo, f.state.repo)
    assert.equal(input.panel, 'fixture-panel-token')
    return { ...data, automation: { ticket: 'overview-only', delayMs: 500 } }
  }
  await f.click(overview, f.labeled('Refresh scoped Overview PR'))
  let release
  f.modal.overviewPrAuto = () => new Promise((resolve) => { release = resolve })
  const timer = f.timers.shift()
  assert.equal(timer.delay, 500)
  const pending = timer.callback()
  f.modal.focused = false
  f.listeners.get('blur')()
  release({ data: { ...data, checkedAt: 456 }, delayMs: 1000 })
  await pending
  assert.equal(f.timers.length, 0)
  assert.ok(f.find(await f.viewRepos(), (node) => node.props.title === new Date(123).toISOString()))
  assert.deepEqual(f.requests.map(([name]) => name), ['panelReturn.admit', 'overviewPr.refresh', 'overviewPr.autoRead', 'panelReturn.cancel', 'overviewPr.autoStop'])
})

test('Overview metadata opens inert, then refreshes only its row and drops a result after selection changes', async () => {
  const f = fixture()
  f.state.tab = 'repos'
  f.installPanelReturn()
  f.modal.admit = true
  await f.armPanelReturn(f.state.repo)
  const overview = await f.viewRepos()
  assert.deepEqual(f.requests.map(([name]) => name), ['panelReturn.admit'])
  const data = { branch: 'offline-overview', markers: ['REVERT_HEAD'], checkedAt: 123 }
  f.modal.overviewStatusRefresh = (input) => {
    assert.equal(input.repo, f.state.repo)
    assert.equal(input.panel, 'fixture-panel-token')
    return { ...data, automation: { ticket: 'overview-status-only', delayMs: 500 } }
  }
  await f.click(overview, f.labeled('Refresh scoped Overview Git metadata'))
  assert.ok(f.find(await f.viewRepos(), (node) => node.props.title === new Date(123).toISOString()))
  let release
  f.modal.overviewStatusAuto = () => new Promise((resolve) => { release = resolve })
  const timer = f.timers.shift()
  assert.equal(timer.delay, 500)
  const pending = timer.callback()
  f.state.repo = '/offline/other'
  release({ data: { ...data, checkedAt: 456 }, delayMs: 1000 })
  await pending
  assert.equal(f.timers.length, 0)
  assert.equal(f.find(await f.viewRepos(), (node) => node.props.title === new Date(456).toISOString()), null)
  assert.deepEqual(f.requests.map(([name]) => name), ['panelReturn.admit', 'overviewStatus.refresh', 'overviewStatus.autoRead', 'overviewStatus.autoStop'])
})

test('Overview CI opens inert and drops an in-flight result after the local SHA changes', async () => {
  const f = fixture()
  f.state.tab = 'repos'
  f.installPanelReturn()
  f.modal.admit = true
  await f.armPanelReturn(f.state.repo)
  const overview = await f.viewRepos()
  assert.deepEqual(f.requests.map(([name]) => name), ['panelReturn.admit'])
  const data = { sha: f.state.status.oid, url: 'https://github.com/fake/overview/commit/fixture/checks', checkedAt: 123, state: 'passed' }
  f.modal.overviewCiRefresh = (input) => {
    assert.equal(input.oid, data.sha)
    assert.equal(input.repo, f.state.repo)
    return { ...data, automation: { ticket: 'overview-ci-only', delayMs: 500 } }
  }
  await f.click(overview, f.labeled('Refresh scoped Overview CI'))
  assert.ok(f.find(await f.viewRepos(), (node) => node.props.title === new Date(123).toISOString()))
  let release
  f.modal.overviewCiAuto = () => new Promise((resolve) => { release = resolve })
  const timer = f.timers.shift()
  assert.equal(timer.delay, 500)
  const pending = timer.callback()
  f.state.status = { ...f.state.status, oid: 'now-different' }
  release({ data: { ...data, checkedAt: 456 }, delayMs: 1000 })
  await pending
  assert.equal(f.timers.length, 0)
  assert.equal(f.find(await f.viewRepos(), (node) => node.props.title === new Date(456).toISOString()), null)
  assert.deepEqual(f.requests.map(([name]) => name), ['panelReturn.admit', 'overviewCi.refresh', 'overviewCi.autoRead', 'overviewCi.autoStop'])
})

test('selected account inbox opens without network and drops a late account snapshot on blur', async () => {
  const f = fixture()
  f.installPanelReturn()
  await f.openAccountInbox()
  assert.deepEqual(f.requests.map(([name]) => name), ['accountInbox.settings'])
  const body = f.state.sheets.at(-1).body
  const origin = 'https://github.com', login = 'fixture-user'
  f.find(body, (node) => node.tag === 'select').value = origin
  f.find(body, (node) => node.tag === 'input').value = login
  f.modal.confirmAccount = (input) => {
    assert.deepEqual(JSON.parse(JSON.stringify(input)), { origin, login, enabled: true })
    return { origin, login, enabled: true, accountId: 7 }
  }
  await f.click(body, f.labeled('Confirm account and enable auto-refresh'))
  assert.equal(f.timers.length, 0)
  f.modal.accountNotifications = (input) => {
    assert.deepEqual(JSON.parse(JSON.stringify(input)), { origin, login, accountId: 7, notifications: true })
    return { ...input, enabled: true }
  }
  await f.click(body, (node) => node.tag === 'button' && node.textContent === 'Enable account notifications')
  assert.equal(f.timers.length, 0)
  assert.ok(f.find(body, (node) => node.textContent === 'Turn off account notifications'))
  const snapshot = { origin, login, items: [], checkedAt: 123 }
  f.modal.accountRefresh = () => ({ ...snapshot, automation: { ticket: 'account-only', delayMs: 500 } })
  await f.click(body, f.labeled('Refresh selected account inbox'))
  let release
  f.modal.accountAutoRead = () => new Promise((resolve) => { release = resolve })
  const timer = f.timers.shift()
  assert.equal(timer.delay, 500)
  const pending = timer.callback()
  f.modal.focused = false
  f.listeners.get('blur')()
  release({ data: { ...snapshot, checkedAt: 456 }, delayMs: 1000 })
  await pending
  assert.ok(f.find(body, (node) => node.props.title === new Date(123).toISOString()))
  assert.equal(f.timers.length, 0)
  assert.deepEqual(f.requests.map(([name]) => name), ['accountInbox.settings', 'accountInbox.confirm', 'accountInbox.notifications', 'accountInbox.refresh', 'accountInbox.autoRead', 'accountInbox.autoStop'])
})

test('scoped run sheet is idle on selection, arms only after explicit details refresh and drops late jobs on blur', async () => {
  const f = fixture()
  f.state.tab = 'pipelines'
  f.installPanelReturn()
  f.modal.admit = true
  await f.armPanelReturn(f.state.repo)
  const project = 'owner/project', sha = f.state.status.oid, runId = 7
  f.openScopedPipelineDetails({ id: runId, name: 'Fixture run', sha }, { project, sha })
  assert.deepEqual(f.requests.map(([name]) => name), ['panelReturn.admit'])
  const data = { project, sha, runId, checkedAt: 123, state: 'running', jobs: [] }
  f.modal.detailsRefresh = (input) => {
    assert.equal(input.runId, runId)
    assert.equal(input.expectedProject, project)
    assert.equal(input.oid, sha)
    return { ...data, automation: { ticket: 'details-only', delayMs: 500 } }
  }
  const body = f.state.sheets.at(-1).body
  await f.click(body, f.labeled('Refresh scoped run details'))
  let release
  f.modal.detailsAutoRead = () => new Promise((resolve) => { release = resolve })
  const timer = f.timers.shift()
  assert.equal(timer.delay, 500)
  const pending = timer.callback()
  f.modal.focused = false
  f.listeners.get('blur')()
  release({ data: { ...data, checkedAt: 456 }, delayMs: 1000 })
  await pending
  assert.equal(f.timers.length, 0)
  assert.ok(f.find(body, (node) => node.props.title === new Date(123).toISOString()))
  assert.deepEqual(f.requests.map(([name]) => name), ['panelReturn.admit', 'pipelineDetails.refresh', 'pipelineDetails.autoRead', 'panelReturn.cancel', 'pipelineDetails.autoStop'])
})

test('Pipelines view is idle until explicit scoped refresh and discards a late list on blur', async () => {
  const f = fixture()
  f.state.tab = 'pipelines'
  f.installPanelReturn()
  f.modal.admit = true
  await f.armPanelReturn(f.state.repo)
  const view = await f.viewPipelinesTab()
  assert.deepEqual(f.requests.map(([name]) => name), ['panelReturn.admit'])
  assert.equal(f.timers.length, 0)
  f.modal.pipelineAutomation = { ticket: 'pipeline-only', delayMs: 500 }
  await f.click(view, f.labeled('Refresh scoped Pipelines list'))
  const timer = f.timers.shift()
  assert.equal(timer.delay, 500)
  let release
  f.modal.pipelineAutoRead = () => new Promise((resolve) => { release = resolve })
  const pending = timer.callback()
  f.modal.focused = false
  f.listeners.get('blur')()
  release({ data: { sha: 'fixture-oid', kind: 'github', items: [], checkedAt: 456 }, delayMs: 1000 })
  await pending
  assert.equal(f.timers.length, 0)
  assert.deepEqual(f.requests.map(([name]) => name), ['panelReturn.admit', 'pipelineList.refresh', 'pipelineList.autoRead', 'panelReturn.cancel', 'pipelineList.autoStop'])
  assert.ok(f.find(await f.viewPipelinesTab(), (node) => node.props.title === new Date(123).toISOString()))
})

test('only explicit scoped CI refresh starts its independent timer; blur preserves only the previous snapshot', async () => {
  const f = fixture()
  f.installPanelReturn()
  f.modal.admit = true
  await f.armPanelReturn(f.state.repo)
  assert.equal(f.timers.length, 0)
  await f.loadCi('scoped')
  assert.equal(f.state.ciSummary.checkedAt, 123)
  assert.equal(f.timers.length, 0)
  f.modal.ciAutomation = { ticket: 'ci-only', delayMs: 500 }
  await f.loadCi('scoped')
  const timer = f.timers.shift()
  assert.equal(timer.delay, 500)
  let release
  f.modal.ciAutoRead = () => new Promise((resolve) => { release = resolve })
  const pending = timer.callback()
  f.modal.focused = false
  f.listeners.get('blur')()
  release({ data: { sha: 'fixture-oid', state: 'passed', checkedAt: 456 }, delayMs: 1000 })
  await pending
  assert.equal(f.state.ciSummary.checkedAt, 123)
  assert.equal(f.timers.length, 0)
  assert.deepEqual(f.requests.map(([name]) => name), ['panelReturn.admit', 'ciSummary.refresh', 'ciSummary.refresh', 'ciSummary.autoRead', 'panelReturn.cancel', 'ciSummary.autoStop'])
})

test('Git refresh and cold Reviews, Pipelines and Overview do not read PR/MR or CI', async () => {
  const f = fixture()
  await f.refreshAll(true)
  f.state.tab = 'reviews'
  await f.viewReviews()
  f.state.tab = 'pipelines'
  await f.viewPipelinesTab()
  f.state.tab = 'repos'
  const overview = await f.viewRepos()
  await f.rovState.loading
  assert.deepEqual(f.requests.map(([op]) => op), ['status', 'refs'])
  await f.click(overview, f.hasClass('rov-refresh'))
  assert.deepEqual(f.requests.map(([op]) => op), ['status', 'refs', 'repos.overview'])
  assert.deepEqual(f.timers, [])
  assert.deepEqual(f.errors, [])
})

test('mount and panel return never resolve, refresh, or guess a repo; graph keeps its document repo', async () => {
  const sidebar = fixture()
  sidebar.state.repo = null
  await sidebar.mountPanel()
  assert.equal(sidebar.state.repo, null)
  assert.deepEqual(sidebar.requests, [])
  const graph = fixture({ inTab: true, documentRepo: '/offline/pinned-graph' })
  await graph.mountPanel()
  graph.installGraphPresence()
  graph.listeners.get('pagehide')()
  graph.listeners.get('visibilitychange')()
  graph.listeners.get('resize')()
  assert.equal(graph.state.repo, '/offline/pinned-graph')
  assert.deepEqual(graph.requests.map(([op]) => op), ['ui.pending', 'graph.visible', 'graph.visible'])
  assert.equal(graph.listeners.has('focus'), false)
  assert.doesNotMatch(source, /(?:followFocus|setInterval\(pollStatus|visibilitychange[^\n]*pollStatus)/)
  assert.deepEqual(graph.timers, [])
})

test('panel return stays idle until admitted, dedupes focus and visibility, and discards a late result on blur', async () => {
  const f = fixture()
  f.installPanelReturn()
  await f.listeners.get('focus')()
  f.listeners.get('blur')()
  await f.listeners.get('focus')()
  assert.deepEqual(f.requests, [])
  await f.armPanelReturn(f.state.repo)
  f.listeners.get('blur')()
  await f.listeners.get('focus')()
  assert.deepEqual(f.requests.map(([op]) => op), ['panelReturn.admit'])
  f.modal.admit = true
  await f.armPanelReturn(f.state.repo)
  let release
  f.modal.readHead = () => new Promise((resolve) => { release = resolve })
  f.listeners.get('blur')()
  f.listeners.get('visibilitychange')()
  await f.listeners.get('focus')()
  assert.deepEqual(f.requests.filter(([op]) => op === 'panelReturn.read'), [['panelReturn.read', f.state.repo]])
  f.listeners.get('blur')()
  release({ branch: 'late' })
  await setImmediate()
  assert.equal(f.head(), null)
  assert.equal(f.modal.headers, 1)
  f.modal.readHead = async () => ({ branch: 'fresh' })
  await f.listeners.get('focus')()
  assert.equal(f.head().branch, 'fresh')
  assert.equal(f.modal.headers, 2)
  assert.ok(f.requests.every(([op]) => op.startsWith('panelReturn.')))
})

test('manual workspace chooser displays partial results and keeps the selected origin without reading Git', async () => {
  const f = fixture()
  await f.mountPanel()
  assert.deepEqual(f.requests, [])
  const root = '/offline/root'
  const relative = 'one/two/three/project'
  f.modal.workspaceListing = { workspaceId: 'folder:a', ticket: 'ticket-a', root, repos: [relative], partial: true, reasons: ['depth'] }
  f.modal.selectWorkspaceRepo = (input) => ({ ...input, workspaceId: 'folder:a', root, repo: `${root}/${relative}` })
  await f.chooseWorkspaceRepository()
  const body = f.state.sheets.at(-1).body
  assert.ok(body.children.some((node) => node.props?.class === 'banner' && node.children.some((text) => typeof text === 'string' && text.startsWith('Partial scan'))))
  await f.click(body, f.labeled(relative))
  assert.equal(f.state.workspaceRepoScope.workspaceId, 'folder:a')
  assert.deepEqual(f.requests.map(([op]) => op), ['workspace.repos.scan', 'workspace.repos.select'])
  await f.resolveScopedRepo()
  assert.equal(f.state.repo, `${root}/${relative}`)
  f.modal.admit = true
  f.installPanelReturn()
  await f.armPanelReturn(f.state.repo, f.state.workspaceRepoScope)
  assert.equal(f.modal.admission.repo, `${root}/${relative}`)
  assert.equal(f.modal.admission.panel, 'fixture-panel-token')
  assert.equal(JSON.stringify(f.modal.admission.scope), JSON.stringify({ ticket: 'ticket-a', relative }))
  const previousKey = f.scopedRepoKey(f.state.repo)
  f.state.workspaceRepoScope.workspaceId = 'folder:b'
  assert.notEqual(f.scopedRepoKey(f.state.repo), previousKey)
  f.modal.selectWorkspaceRepo = () => null
  await f.resolveScopedRepo()
  assert.equal(f.state.repo, null)
  assert.deepEqual(f.requests.map(([op]) => op), ['workspace.repos.scan', 'workspace.repos.select', 'workspace.repos.select', 'panelReturn.admit', 'workspace.repos.select'])
})

test('SSH workspace manual chooser links to cache-only Servers and leaves Rescan explicit', async () => {
  const f = fixture()
  await f.mountPanel()
  assert.deepEqual(f.requests, [])
  f.modal.workspaceListing = { error: 'Scoped discovery is local only', reason: 'ssh-workspace', repos: [], partial: false }
  await f.chooseWorkspaceRepository()
  const body = f.state.sheets.at(-1).body
  assert.ok(f.find(body, (node) => node.children?.some((text) => typeof text === 'string' && /SSH workspace/.test(text))))
  assert.deepEqual(f.requests, [['workspace.repos.scan', null]])
  await f.click(body, f.labeled('Open Servers'))
  assert.equal(f.state.sheets.at(-1).title, 'Servers')
  assert.deepEqual(f.requests, [['workspace.repos.scan', null], ['servers.cached', null]])
  assert.deepEqual(f.timers, [])
  assert.equal(f.state.repo, '/offline/fixture')
  const rescan = f.state.sheets.at(-1).actions.find((button) => button.props.title === 'Look for projects on every server again')
  await f.click(rescan, (node) => node === rescan)
  assert.deepEqual(f.requests, [['workspace.repos.scan', null], ['servers.cached', null], ['servers.repos', null]])

  const unidentified = fixture()
  unidentified.modal.workspaceListing = { error: 'No focused Orca workspace with a stable identity', reason: 'workspace-unidentified', repos: [], partial: false }
  await unidentified.chooseWorkspaceRepository()
  const unidentifiedBody = unidentified.state.sheets.at(-1).body
  assert.ok(unidentified.find(unidentifiedBody, (node) => node.children?.includes('No focused Orca workspace with a stable identity')))
  await unidentified.click(unidentifiedBody, unidentified.labeled('Open Servers'))
  assert.deepEqual(unidentified.requests.map(([op]) => op), ['workspace.repos.scan', 'servers.cached'])
})

test('SSH workspace opens and saves without discovery; scan, selection and read-only history are separate clicks', async () => {
  const f = fixture()
  let binding = null
  f.modal.sshWorkspace = (name, input) => {
    if (name === 'sshWorkspace.read') return { binding, focusedId: null }
    if (name === 'sshWorkspace.save') {
      assert.equal(input.revision, null)
      assert.equal(input.host, 'server.example.test')
      assert.equal(input.port, 2222)
      assert.equal(input.account, 'reader')
      assert.equal(input.root, '/srv/exact')
      assert.equal(input.nativeId, null)
      binding = { ...input, revision: 'saved-binding' }
      return { binding }
    }
    if (name === 'sshWorkspace.scan') {
      assert.equal(input.revision, binding.revision)
      assert.deepEqual(Object.keys(input), ['revision'])
      return { repos: ['nested'], partial: true, ticket: 'discovery-ticket' }
    }
    if (name === 'sshWorkspace.select') {
      assert.equal(input.ticket, 'discovery-ticket')
      assert.equal(input.relative, 'nested')
      return { path: '/srv/exact/nested', selectionTicket: 'selection-ticket' }
    }
    if (name === 'sshWorkspace.history') {
      assert.equal(input.revision, 'saved-binding')
      assert.equal(input.selectionTicket, 'selection-ticket')
      assert.deepEqual(Object.keys(input), ['revision', 'selectionTicket'])
      return { branch: 'main', head: 'a'.repeat(40), commits: [{ oid: 'a'.repeat(40), subject: 'offline first-parent commit' }], state: 'complete' }
    }
    assert.equal(name, 'sshWorkspace.revoke')
    binding = null
    return { binding }
  }
  await f.openSshWorkspace()
  const body = f.state.sheets.at(-1).body
  const search = f.labeled('Search only this SSH root')
  assert.equal(f.find(body, search).disabled, true)
  for (const [placeholder, value] of [['git.example.com', 'server.example.test'], ['git', 'reader'], ['22', '2222'], ['/srv/projects/example', '/srv/exact']]) {
    f.find(body, (node) => node.tag === 'input' && node.props.placeholder === placeholder).value = value
  }
  await f.click(body, f.labeled('Save SSH binding'))
  assert.deepEqual(f.requests.map(([op]) => op), ['sshWorkspace.read', 'sshWorkspace.save'])
  assert.equal(f.find(body, search).disabled, false)
  await f.click(body, search)
  await f.click(body, f.labeled('nested'))
  assert.equal(f.state.repo, '/offline/fixture')
  assert.ok(f.find(body, (node) => node.children?.includes('Selected path (read-only): /srv/exact/nested')))
  assert.equal(f.requests.at(-1)[0], 'sshWorkspace.select')
  await f.click(body, f.labeled('Read Git history'))
  assert.ok(f.find(body, (node) => node.children?.includes('main · aaaaaaaaaaaa')))
  assert.ok(f.find(body, (node) => node.children?.includes('offline first-parent commit')))
  assert.equal(f.state.repo, '/offline/fixture')
  await f.click(body, f.labeled('Revoke SSH binding'))
  assert.equal(f.find(body, search).disabled, true)
  assert.deepEqual(f.requests.map(([op]) => op), ['sshWorkspace.read', 'sshWorkspace.save', 'sshWorkspace.scan', 'sshWorkspace.select', 'sshWorkspace.history', 'sshWorkspace.revoke'])
  assert.deepEqual(f.timers, [])
})

test('picker and ordinary server reads use cache; only manual rescan can start discovery', async () => {
  const f = fixture()
  await f.repoMenu({})
  assert.deepEqual(f.requests.map(([op]) => op), ['repo.resolve', 'servers.cached'])
  await f.loadServerRepos()
  assert.deepEqual(f.timers, [])
  f.modal.serverSheet = true
  await f.loadServerRepos({ refresh: true })
  assert.deepEqual(f.timers.map(({ delay }) => delay), [3000])
  f.modal.scanning = false
  await f.timers[0].callback()
  assert.deepEqual(f.requests.map(([op]) => op), ['repo.resolve', 'servers.cached', 'servers.cached', 'servers.repos', 'servers.cached'])
  assert.equal(f.timers.length, 1)
})

test('explicit PR/MR, queue, pipeline-list and CI reads are separate', async () => {
  const f = fixture()
  f.state.tab = 'reviews'
  const reviews = await f.viewReviews()
  await f.click(reviews, f.labeled('Refresh project PR / MR'))
  assert.equal(f.state.reviews.scope, 'project')
  await f.click(reviews, f.labeled('Refresh broad provider inbox (manual)'))
  assert.equal(f.state.reviews.scope, 'inbox')
  assert.equal(f.state.projectReviews.scope, 'project')
  await f.click(reviews, f.labeled('Refresh merge queue'))
  f.state.tab = 'pipelines'
  await f.click(await f.viewPipelinesTab(), f.labeled('Refresh pipelines'))
  await f.viewPipelinesTab() // a cached running pipeline must not start a timer
  await f.loadCi()
  assert.deepEqual(f.requests, [['reviews.project', f.state.repo], ['reviews.inbox', f.state.repo], ['reviews.queueState', null], ['pipelines', f.state.repo], ['ciStatus', f.state.repo]])
  assert.deepEqual(f.timers, [])
  assert.deepEqual(f.errors, [])
})

test('active Reviews schedules the worker ticket and drops a later response on blur', async () => {
  const f = fixture()
  f.state.tab = 'reviews'
  f.modal.admit = true
  f.modal.allowProjectAuto = true
  f.installPanelReturn()
  await f.armPanelReturn(f.state.repo)
  await f.click(await f.viewReviews(), f.labeled('Refresh project PR / MR'))
  assert.deepEqual(f.timers.map(({ delay }) => delay), [500])
  assert.equal(f.state.reviews.automation, undefined)
  let release
  f.modal.autoRead = (input) => {
    assert.equal(input.ticket, 'worker-ticket')
    assert.equal(input.repo, f.state.repo)
    return new Promise((resolve) => { release = resolve })
  }
  const pending = f.timers[0].callback()
  f.listeners.get('blur')()
  release({ data: { repoPath: 'selected/exact', items: [{ number: 44 }] }, delayMs: 1000 })
  await pending
  assert.deepEqual(f.requests.map(([op]) => op), ['panelReturn.admit', 'reviews.project', 'reviews.autoRead', 'panelReturn.cancel', 'reviews.autoStop'])
  assert.deepEqual(f.state.reviews.items, [])
  assert.equal(f.timers.length, 1)
})

test('Overview project refresh and manual merged pagination never use the inbox route', async () => {
  const f = fixture()
  f.state.tab = 'repos'
  await f.click(f.refreshMrButton(), f.labeled('Refresh project PR / MR'))
  assert.equal(f.state.projectReviews.scope, 'project')
  f.state.tab = 'reviews'
  const footer = f.moreMergedFooter(f.state.reviews, null, false)
  await f.click(footer, f.labeled('Show more merged'))
  assert.deepEqual(f.requests, [['reviews.project', f.state.repo], ['reviews.projectMoreMerged', f.state.repo]])
  assert.deepEqual(f.errors, [])
})

test('pipeline details and a running job log read on demand; cancel keeps one verification', async () => {
  const f = fixture()
  await f.openPipelines()
  const body = f.state.sheets.at(-1).body
  await f.click(body, f.hasClass('pipe-row'))
  await f.click(body, f.hasClass('pipe-job'))
  await f.click(body, f.labeled('Refresh log'))
  assert.deepEqual(f.requests.map(([op]) => op), ['pipelines', 'pipelineJobs', 'jobLog', 'jobLog'])
  assert.deepEqual(f.timers, [])
  await f.click(body, f.labeled('fixture pipeline'))
  await f.click(body, f.labeled('Cancel'))
  assert.deepEqual(f.timers.map(({ delay }) => delay), [1200])
  await f.timers[0].callback()
  assert.deepEqual(f.requests.map(([op]) => op), ['pipelines', 'pipelineJobs', 'jobLog', 'jobLog', 'pipelineJobs', 'pipelineAct', 'pipelineJobs'])
  assert.equal(f.timers.length, 1)
  assert.ok(f.requests.every(([, repo]) => repo === f.state.repo))
  assert.deepEqual(f.errors, [])
})
