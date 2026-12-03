import { spawn } from 'node:child_process'
import { mkdtemp, realpath } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const bridge = fileURLToPath(new URL('./hermes-inline.py', import.meta.url))
const tokenKey = 'ORCA_HERMES_INLINE_TOKEN'
const token = process.env[tokenKey]
// Other commands inherit the worker environment; only the inline child gets this variable.
delete process.env[tokenKey]
const maxInput = 128 * 1024
const maxResponse = 64 * 1024
const maxOutput = 400 * 1024 // ASCII JSON can escape a byte of text into six bytes.
const timeout = 35_000
const errors = {
  unsupported_hermes_revision: 'The configured Hermes checkout is not the supported revision.',
  unsafe_worker: 'The configured Hermes runtime did not pass isolation checks.',
  tool_call_refused: 'Hermes returned a tool call. No tool was run.',
  timeout: 'Hermes inline timed out.',
  inference_failed: 'Hermes inline could not obtain a text response from the configured provider.'
}

export function hermesInlineConfig(settings = {}) {
  const { hermesInlinePython: python, hermesInlineSource: source, hermesInlineModel: model, hermesInlineBaseUrl: baseUrl } = settings
  if (![python, source].every((v) => typeof v === 'string' && v.length <= 4096 && path.isAbsolute(v) && !/[\x00-\x1f\x7f]/.test(v))) return null
  if (typeof model !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.\/:\-]{0,159}$/.test(model)) return null
  if (typeof baseUrl !== 'string' || baseUrl.length > 2048 || !/^https:\/\/[A-Za-z0-9.-]+(?::[0-9]{1,5})?(?:\/[A-Za-z0-9_-]+)*\/?$/.test(baseUrl)) return null
  try {
    const parsed = new URL(baseUrl)
    if (!parsed.hostname || parsed.port === '0') return null
  } catch { return null }
  if (token && [python, source, model, baseUrl].some((value) => value.includes(token))) return null
  return { python, source, model, baseUrl }
}

export function hermesInlineDisclosure(config) {
  return config && { model: config.model, baseUrl: config.baseUrl }
}

export function admitHermesInline(config, consent) {
  if (process.platform !== 'linux') throw new Error('Hermes inline is supported only on Linux.')
  if (!config) throw new Error('Configure Hermes inline in Orca Settings → Plugins → Git Control.')
  if (consent?.model !== config.model || consent?.baseUrl !== config.baseUrl) throw new Error('Confirm the configured Hermes inline destination before sending changes.')
  if (!token || !/^[!-~]{1,4096}$/.test(token)) throw new Error('Set ORCA_HERMES_INLINE_TOKEN in the Orca worker environment before using Hermes inline.')
  return config
}

function runBridge(config, scratch, input) {
  return new Promise((resolve, reject) => {
    let child
    try {
      child = spawn(config.python, ['-IB', bridge, '--source', config.source, '--scratch', scratch,
        '--model', config.model, '--provider', 'custom', '--base-url', config.baseUrl], {
        cwd: scratch, shell: false, detached: true, stdio: ['pipe', 'pipe', 'ignore'],
        env: { [tokenKey]: token }
      })
    } catch { return reject(new Error('Could not start the configured Hermes Python.')) }
    let size = 0
    const chunks = []
    const stop = (message) => {
      clearTimeout(timer)
      try { process.kill(-child.pid, 'SIGKILL') } catch { child.kill('SIGKILL') }
      child.stdin.destroy()
      child.stdout.destroy()
      reject(new Error(message))
    }
    const timer = setTimeout(() => stop('Hermes inline timed out.'), timeout)
    child.on('error', () => stop('Could not start the configured Hermes Python.'))
    child.stdout.on('data', (chunk) => {
      size += chunk.length
      if (size > maxOutput) stop('Hermes inline returned too much output.')
      else chunks.push(chunk)
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      resolve({ code, output: Buffer.concat(chunks) })
    })
    child.stdin.on('error', () => {})
    child.stdin.end(input)
  })
}

export async function runHermesInline(config, prompt) {
  if (prompt.includes(token)) throw new Error('The selected material contains the Hermes inline token. Nothing was sent.')
  const input = Buffer.from(JSON.stringify({ prompt }))
  if (input.length > maxInput) throw new Error('This change is too large for Hermes inline. Select a smaller diff.')
  let scratch
  try {
    scratch = await mkdtemp(path.join(await realpath(os.tmpdir()), 'orca-git-control-hermes-'))
  } catch { throw new Error('Could not create private scratch space for Hermes inline.') }
  const { code, output } = await runBridge(config, scratch, input)
  let frame
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(output)
    // The bridge emits one ASCII JSON line with one field. Reject duplicate keys and mixed records.
    if (!/^\{"(?:response|error)":"(?:[^"\\\x00-\x1f]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*"\}\n$/.test(text)) throw new Error()
    frame = JSON.parse(text)
  } catch { throw new Error('Hermes inline returned an invalid response.') }
  if (code === 0 && typeof frame.response === 'string' && frame.response.trim() && Buffer.byteLength(frame.response) <= maxResponse && !frame.response.includes(token)) return frame.response
  if (code === 1 && Object.hasOwn(errors, frame.error)) throw new Error(errors[frame.error])
  throw new Error('Hermes inline failed without a usable response.')
}
