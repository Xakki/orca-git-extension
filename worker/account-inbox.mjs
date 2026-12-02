import { randomUUID } from 'node:crypto'

const origin = 'https://github.com'
const key = 'account-inbox.github.v1'
const loginPattern = /^[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?$/i
const validLogin = (login) => typeof login === 'string' && loginPattern.test(login)
const validPanel = (panel) => typeof panel === 'string' && panel.length > 0 && panel.length <= 128
const bounded = (n, min, max) => Number.isInteger(n) && n >= min && n <= max
const sameAccount = (a, b) => !!a && !!b && a.origin === b.origin && a.login === b.login && a.accountId === b.accountId
const sameScope = (a, b) => sameAccount(a, b) && a.enabled === b.enabled
const notificationRoles = new Set(['Review requested', 'Assigned'])
const notificationHistoryLimit = 2048
const runRoles = [['review-requested', 'Review requested'], ['assignee', 'Assigned'], ['author', 'Authored']]

export function installAccountInbox(orca, handle, get) {
  const host = orca.host
  let session, generation = 0, writing = false, refreshing = false, writingNotifications = false, notificationGeneration = 0
  const invalidate = () => {
    generation++
    const previous = session
    session = null
    previous?.abort?.abort()
  }
  async function scope() {
    if (!host.has('storage.get')) return null
    const { value } = await host.call('storage.get', { key })
    if (value?.origin !== origin || !validLogin(value.login) || !Number.isSafeInteger(value.accountId) || value.accountId <= 0 || typeof value.enabled !== 'boolean') return null
    return { origin, login: value.login, accountId: value.accountId, enabled: value.enabled, notifications: value.notifications === true }
  }
  async function timing() {
    if (!host.has('settings.get')) return null
    const { settings } = await host.call('settings.get', {})
    if (!settings || typeof settings !== 'object' || Array.isArray(settings)) return null
    const { accountInboxIntervalMs: interval = 180000, accountInboxStartDelayMs: delay = 15000 } = settings
    return bounded(interval, 1000, 3600000) && bounded(delay, 500, 60000) ? { interval, delay } : null
  }
  async function confirmed(login, allowed, accountId) {
    let fingerprint
    const user = await get('/user', { allowed, captureCredential: (value) => { fingerprint = value } })
    if (!validLogin(user?.login) || user.login.toLowerCase() !== login.toLowerCase() || !Number.isSafeInteger(user.id) || user.id <= 0 ||
      (accountId !== undefined && user.id !== accountId) || !fingerprint) throw new Error('The active GitHub.com account does not match the selected login')
    return { accountId: user.id, login: user.login, fingerprint }
  }
  async function save(next) {
    const result = await host.call('storage.set', { key, value: next })
    const saved = await scope()
    if (result?.ok !== true || !sameScope(saved, next) || saved.notifications !== next.notifications) throw new Error('Selected account settings could not be verified')
    return next
  }
  async function search(selected, gate) {
    const found = new Map(), completeRoles = []
    for (const [qualifier, role] of runRoles) {
      const q = encodeURIComponent(`is:pr is:open ${qualifier}:${selected.login}`)
      const page = await get(`/search/issues?per_page=30&sort=updated&order=desc&q=${q}`, gate)
      if (!Array.isArray(page?.items) || page.items.length > 30 || page.incomplete_results !== false) throw new Error('GitHub.com did not return a complete inbox page')
      let complete = page.total_count === page.items.length && notificationRoles.has(role)
      for (const item of page.items) {
        const match = /^https:\/\/github\.com\/([a-z0-9][a-z0-9-]{0,38}\/[-a-z0-9_.]{1,100})\/pull\/([1-9][0-9]*)$/i.exec(item?.html_url || '')
        if (!match || !item.pull_request || item.state !== 'open' || ['.', '..'].includes(match[1].split('/')[1])) {
          complete = false
          continue
        }
        const url = `${origin}/${match[1].toLowerCase()}/pull/${match[2]}`
        if (!found.has(url)) found.set(url, { url, repo: match[1], number: match[2], title: typeof item.title === 'string' ? item.title.slice(0, 300) : '', roles: [], updated: Date.parse(item.updated_at) || 0 })
        found.get(url).roles.push(role)
      }
      if (complete) completeRoles.push(role)
    }
    return { login: selected.login, origin, checkedAt: Date.now(), completeRoles, items: [...found.values()].sort((a, b) => b.updated - a.updated) }
  }
  function matches(input) {
    return session && input?.panel === session.panel && input?.ticket === session.ticket ? session : null
  }
  async function notify(current, data, epoch, allowed) {
    const stillCurrent = () => epoch === notificationGeneration && !writingNotifications && !writing && session === current && !current.abort.signal.aborted
    const permitted = async () => {
      if (!stillCurrent() || !(await allowed())) return false
      const selected = await scope()
      return sameScope(selected, current.selected) && selected.notifications && stillCurrent()
    }
    if (!host.has('notifications.show') || !(await permitted()) || !stillCurrent()) {
      current.notificationBaseline = null
      return
    }
    const before = current.notificationBaseline?.epoch === epoch ? current.notificationBaseline : null
    if (before?.saturated) return
    const seen = before?.seen ?? new Set()
    const changes = new Set()
    for (const item of data.items) {
      for (const role of item.roles) {
        if (!notificationRoles.has(role)) continue
        const event = `${item.url}|${role}`
        if (seen.has(event)) continue
        if (before?.completeRoles.includes(role) && data.completeRoles.includes(role) && item.updated > before.checkedAt && item.updated <= data.checkedAt) changes.add(item.url)
        seen.add(event)
        if (seen.size >= notificationHistoryLimit) {
          current.notificationBaseline = { epoch, saturated: true }
          return
        }
      }
    }
    current.notificationBaseline = { epoch, seen, checkedAt: data.checkedAt, completeRoles: data.completeRoles }
    if (changes.size && await permitted() && stillCurrent()) {
      await host.call('notifications.show', {
        title: 'GitHub.com account inbox',
        body: changes.size === 1 ? '1 pull request newly requests your review or is assigned to you.' : `${changes.size} pull requests newly request your review or are assigned to you.`
      }).catch(() => {})
    }
  }
  handle('accountInbox.settings', () => scope())
  handle('accountInbox.confirm', async (input = {}) => {
    if (input.origin !== origin || !validLogin(input.login) || typeof input.enabled !== 'boolean') throw new Error('Select GitHub.com and enter an exact GitHub login')
    if (writing || writingNotifications || !host.has('storage.get') || !host.has('storage.set')) throw new Error('Selected account settings unavailable')
    invalidate()
    const owner = generation
    writing = true
    try {
      const user = await confirmed(input.login, async () => owner === generation && writing)
      const next = { origin, login: user.login, accountId: user.accountId, enabled: input.enabled, notifications: false }
      const previous = await scope()
      if (sameAccount(previous, next)) next.notifications = previous.notifications
      return await save(next)
    } finally { writing = false }
  })
  handle('accountInbox.disable', async () => {
    if (writing || writingNotifications || !host.has('storage.get') || !host.has('storage.set')) throw new Error('Selected account settings unavailable')
    invalidate()
    writing = true
    try {
      const selected = await scope()
      return selected ? await save({ ...selected, enabled: false }) : null
    } finally { writing = false }
  })
  handle('accountInbox.notifications', async (input = {}) => {
    if (typeof input.notifications !== 'boolean' || writing || writingNotifications || !host.has('storage.get') || !host.has('storage.set')) {
      throw new Error('Selected account notification settings unavailable')
    }
    writingNotifications = true
    notificationGeneration++
    try {
      const selected = await scope()
      if (!sameAccount(input, selected)) throw new Error('Selected account changed; reopen the account inbox')
      if (selected.notifications === input.notifications) return selected
      const current = await scope()
      if (!sameScope(selected, current) || selected.notifications !== current.notifications) throw new Error('Selected account settings changed; reopen the account inbox')
      return await save({ ...selected, notifications: input.notifications })
    } finally { writingNotifications = false }
  })
  handle('accountInbox.refresh', async ({ panel } = {}) => {
    if (!validPanel(panel) || writing || refreshing) throw new Error('Selected account inbox is unavailable or busy')
    invalidate()
    const owner = generation
    refreshing = true
    try {
      const selected = await scope()
      if (!selected) throw new Error('Confirm the selected GitHub.com account first')
      const allowed = async () => !writing && owner === generation && sameScope(await scope(), selected) && owner === generation
      const user = await confirmed(selected.login, allowed, selected.accountId)
      const data = await search(selected, { allowed, credentialFingerprint: user.fingerprint })
      const cadence = selected.enabled ? await timing() : null
      if (!await allowed()) throw new Error('Selected inbox settings changed; refresh again')
      if (!cadence) return data
      const ticket = randomUUID()
      session = { ticket, panel, selected, cadence, fingerprint: user.fingerprint, next: performance.now() + cadence.delay }
      return { ...data, automation: { ticket, delayMs: cadence.delay } }
    } finally { refreshing = false }
  })
  handle('accountInbox.autoStop', (input) => { if (matches(input)) invalidate(); return null })
  handle('accountInbox.autoRead', async (input) => {
    const current = matches(input)
    if (!current || current.abort) return null
    const abort = current.abort = new AbortController()
    const allowed = async () => {
      if (session !== current || writing || abort.signal.aborted || !sameScope(await scope(), current.selected)) return false
      const cadence = await timing()
      return session === current && !writing && !abort.signal.aborted && cadence?.interval === current.cadence.interval && cadence.delay === current.cadence.delay
    }
    try {
      if (!await allowed()) { if (session === current) invalidate(); return null }
      const remaining = Math.ceil(current.next - performance.now())
      if (remaining > 0) return { delayMs: remaining }
      const epoch = notificationGeneration
      const data = await search(current.selected, { allowed, credentialFingerprint: current.fingerprint, signal: abort.signal })
      if (!await allowed()) { if (session === current) invalidate(); return null }
      try { await notify(current, data, epoch, allowed) } catch { current.notificationBaseline = null }
      if (!await allowed()) { if (session === current) invalidate(); return null }
      current.next = performance.now() + current.cadence.interval
      return { data, delayMs: current.cadence.interval }
    } catch { if (session === current) invalidate(); return null }
    finally { current.abort = null }
  })
}
