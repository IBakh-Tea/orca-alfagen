// Started only in a fresh Orca terminal. The shell sees the helper and a one-use
// ticket path, never a project path, a model-generated string or the AlfaGen key.
import { readFileSync, unlinkSync, statSync, existsSync } from 'node:fs'
import { join, isAbsolute, delimiter } from 'node:path'
import { spawn } from 'node:child_process'
import { homedir } from 'node:os'
import { stripVTControlCharacters } from 'node:util'
import { redact } from './redact.mjs'

const dir = process.argv[2]
const ticket = join(dir, 'request.json')
const job = JSON.parse(readFileSync(ticket, 'utf8'))
unlinkSync(ticket)
const { marker, argv, path, identity, deadline, limit } = job
const start = Date.now()
const active = () => existsSync(dir)
const maxBuffer = 128 * 1024
let log = ''
let truncated = false
let timedOut = false
let hiddenKey = false

function collect(chunk) {
  log += chunk
  if (/-----\s*(?:BEGIN|END) [^-\n]{0,40}PRIVATE KEY/i.test(log)) hiddenKey = true
  if (log.length > maxBuffer) {
    truncated = true
    log = log.slice(-maxBuffer).replace(/^[^\n]*\n?/, '')
  }
}

function finish(code) {
  const clean = hiddenKey ? '[Вывод скрыт. Обнаружен закрытый ключ.]' : redact(log, path, homedir())
  let lines = clean.trimEnd().split('\n')
  if (lines.length > 200) {
    lines = lines.slice(-200)
    truncated = true
  }
  let text = lines.join('\n')
  if (Buffer.byteLength(text) > 10240) {
    text = Buffer.from(text).subarray(-10240).toString('utf8')
    truncated = true
  }
  // Frame only our own result. Shell prompts, user input, and startup output are excluded.
  const exit = timedOut || code === null ? '-' : String(code)
  const flags = Number(timedOut) + 2 * Number(truncated)
  process.stdout.write(
    '\n' +
      marker +
      ':out\n' +
      text +
      '\n' +
      marker +
      ':end:' +
      exit +
      ':' +
      flags +
      ':' +
      (Date.now() - start) +
      '\n'
  )
}

function run() {
  if (start > deadline || !active()) throw new Error()
  process.chdir(path)
  const st = statSync('.', { bigint: true })
  if (String(st.dev) + '-' + String(st.ino) !== identity || process.cwd() !== path || !active())
    throw new Error()
  const env = {
    PATH: (process.env.PATH || '')
      .split(delimiter)
      .filter((p) => isAbsolute(p) && p !== path && !p.startsWith(path + '/'))
      .join(delimiter),
    HOME: homedir(),
    LANG: 'en_US.UTF-8',
    TERM: 'dumb',
    CI: 'true',
    BROWSER: 'none',
    NO_COLOR: '1',
    GIT_TERMINAL_PROMPT: '0',
    GIT_PAGER: 'cat',
    npm_config_yes: 'false',
    COREPACK_ENABLE_DOWNLOAD_PROMPT: '0'
  }
  for (const name of [
    'USER',
    'LOGNAME',
    'TMPDIR',
    'JAVA_HOME',
    'ANDROID_HOME',
    'GOPATH',
    'RUSTUP_HOME',
    'CARGO_HOME'
  ])
    if (process.env[name]) env[name] = process.env[name]
  process.stdout.write('\nAlfaGen  $ ' + argv.join(' ') + '\n' + marker + ':run\n')
  const child = spawn(argv[0], argv.slice(1), {
    shell: false,
    env,
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe']
  })
  if (job.discoverPort && child.pid) {
    // The worker verifies LISTEN sockets in this newly created process group.
    // A printed URL is only a hint when the group owns several ports.
    const announce = (port) =>
      process.stdout.write('\n' + marker + ':server:' + child.pid + ':' + port + '\n')
    announce(0)
    let tail = ''
    const sent = new Set()
    const hint = (chunk) => {
      tail = stripVTControlCharacters((tail + chunk).slice(-4096))
      for (const m of tail.matchAll(
        /http:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1?\]):([1-9]\d{3,4})(?=[/\s]|$)/gi
      )) {
        const n = Number(m[1])
        if (n < 1024 || n > 65535 || sent.has(n) || sent.size >= 10) continue
        sent.add(n)
        announce(n)
      }
    }
    child.stdout.on('data', hint)
    child.stderr.on('data', hint)
  }
  let stopped = false
  let finished = false
  let escalation
  function kill(signal) {
    if (!child.pid) return
    try {
      process.kill(-child.pid, signal)
    } catch {}
  }
  function stop() {
    if (stopped || finished) return
    stopped = true
    kill('SIGTERM')
    escalation = setTimeout(() => {
      kill('SIGKILL')
      child.stdout.destroy()
      child.stderr.destroy()
    }, 350)
  }
  for (const signal of ['SIGHUP', 'SIGTERM', 'SIGINT']) process.on(signal, stop)
  const timer = setInterval(() => {
    if (!active()) return stop()
    if (Date.now() - start >= limit) {
      timedOut = true
      stop()
    }
  }, 150)
  for (const stream of [child.stdout, child.stderr]) {
    stream.setEncoding('utf8')
    stream.on('data', collect)
  }
  child.on('error', (err) => {
    collect(
      err.code === 'ENOENT'
        ? 'Программа не найдена в PATH терминала.'
        : 'Не удалось запустить программу.'
    )
  })
  child.once('close', (code) => {
    clearInterval(timer)
    clearTimeout(escalation)
    finished = true
    if (stopped) kill('SIGKILL')
    if (active()) finish(stopped || code === null || code < 0 ? null : code)
  })
}

try {
  run()
} catch {
  log = 'Папка проекта изменилась или истекло время запуска.'
  finish(null)
}
