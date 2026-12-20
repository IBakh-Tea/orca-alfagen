import { test, assert } from 'orca/testing'
import { createServer } from 'node:http'
import {
  realpathSync,
  writeFileSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  linkSync,
  mkdirSync
} from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import type {
  WebConfig,
  WebReport,
  AgentStart,
  AgentNext,
  CommandResult,
  Project
} from '../src/protocol.ts'
import { identity, verifyRoot } from '../src/projects.ts'
import { Files } from '../src/files.ts'
import { webConfig, localTarget, webOptions } from '../src/web-config.ts'
import { makePreview, allowedResource } from '../src/web-preview.ts'
import { OrcaPage } from '../src/web-orca.ts'
import type { BrowserCommand, PageState } from '../src/web-orca.ts'
import { validatePlan, performStep, webSummary, planScenario } from '../src/web-scenario.ts'
import { browserRunner, webData } from '../src/browser.ts'
import { Agents } from '../src/agent.ts'
import type { ModelAnswer } from '../src/api.ts'

const key = 'temporary-fixture'
const signal = new AbortController().signal
const config: WebConfig = {
  target: 'index.html',
  scenario: 'Нажми «Показать»',
  interactive: true,
  expected: 'Готово',
  viewport: 'both'
}
const testBody = '<button>Показать</button>'
const controls = [
  {
    kind: 'button',
    name: 'Показать',
    hint: '',
    disabled: false,
    checked: false,
    path: 'body>:nth-child(1)',
    input: false,
    unsafe: false
  }
]
const state: PageState = {
  text: 'Пример',
  title: 'Пример',
  width: 1280,
  height: 800,
  overflow: 0,
  controls,
  ready: true,
  private: false,
  visual: false
}
const check = async (p: Project) => {
  verifyRoot(p)
  return p
}
const report = (status: WebReport['status'], target = 'index.html'): WebReport => ({
  target,
  status,
  durationMs: 3,
  summary: status === 'passed' ? 'Проверка пройдена.' : 'Не найден текст.',
  views: [
    {
      device: 'desktop',
      width: 1280,
      height: 800,
      title: 'Демо',
      issues: status === 'passed' ? [] : ['Кнопка не работает'],
      steps: ['Начало'],
      screenshot: 'data:image/jpeg;base64,private'
    }
  ]
})
async function fixture(fn: (p: Project) => unknown) {
  const path = mkdtempSync(join(realpathSync(tmpdir()), 'alfagen-ui-run-'))
  writeFileSync(join(path, 'index.html'), testBody)
  const p = { path, identity: identity(path), workspace: 'local-fixture' }
  try {
    await fn(p)
  } finally {
    rmSync(path, { recursive: true, force: true })
  }
}
const init = (project: Project): AgentStart => ({
  model: 'demo',
  id: 'ui',
  project,
  browser: config,
  checkBrowser: true,
  messages: [{ role: 'user', content: 'Проверь интерфейс' }]
})
const call = (name: string, args: object): ModelAnswer => ({
  text: '',
  calls: [{ type: 'function', id: 'test-' + name, function: { name, arguments: JSON.stringify(args) } }]
})
const expected = [
  { action: 'click', target: 'Показать' },
  { action: 'text', target: 'Готово' }
]
const input = (project: Project) => ({
  project,
  key,
  model: 'fixture',
  signal,
  config,
  intent: '',
  memory: {},
  serverApproved: false
})

test('local browser only accepts a named HTML file or an exact loopback origin with a port', () => {
  for (const bad of [
    'https://localhost:3000',
    'file:///index.html',
    'javascript:alert(1)',
    'http://localhost:80/',
    'http://localhost:3000@example.org/',
    'http://127.1:8080',
    'http://127.0.0.2:5173',
    'http://localhost.:5173/',
    'http://localhost:99999/',
    'http://localhost:3300/../private',
    'http://127.0.0.1:3100/%2e%2e/secrets',
    'http://localhost:3000/?token=value',
    'http://localhost:5173/@fs/tmp',
    'http://localhost:5173/.env',
    '//tmp/index.html',
    '../ui.html',
    'index.js',
    'hidden/.page.html',
    key + '.html'
  ]) {
    assert.throws(() => localTarget(bad, key))
  }
  for (const target of [
    'pages/index.html',
    'http://localhost:3000/',
    'http://127.0.0.1:4173/app#/cart',
    'http://[::1]:8080/профиль'
  ]) {
    assert.equal(localTarget(localTarget(target, key), key), localTarget(target, key))
  }
})
test('browser suggestions only offer declared development scripts and never pre-approve them', () =>
  fixture((p) => {
    const file = join(p.path, 'package.json')
    writeFileSync(
      file,
      JSON.stringify({
        scripts: { dev: 'vite --port 4210', start: 'react-scripts start', deploy: 'other' }
      })
    )
    const options = webOptions(p, key)
    assert.equal(options.config.target, 'http://localhost:4210/')
    assert.deepEqual(options.servers, ['npm run dev', 'npm run start'])
    assert(!options.config.server)
    assert.equal(webConfig(p, key, { ...options.config, server: 'npm run dev' }).server, 'npm run dev')
    for (const server of [
      'node script.js',
      'npm run deploy',
      'npm run dev -- --host',
      'npm run dev; exit 0',
      'pnpm run dev'
    ]) {
      assert.throws(() => webConfig(p, key, { ...options.config, server }))
    }
    assert.throws(() => webConfig(p, key, { ...config, server: 'npm run dev' }))
    assert.throws(() => webConfig(p, key, { ...config, scenario: key }))
    assert.throws(() => webConfig(p, key, { ...config, interactive: false }))
    assert.throws(() => webConfig(p, key, { ...config, expected: 'a'.repeat(161) }))
  }))
test('static preview is private, serves only bounded visible assets and closes on abort', () =>
  fixture(async (p) => {
    writeFileSync(join(p.path, 'image.png'), Buffer.from([1, 2, 3]))
    writeFileSync(join(p.path, 'sensitive.js'), key)
    writeFileSync(join(p.path, 'skip.js'), 'private')
    writeFileSync(join(p.path, '.alfagenignore'), 'skip.js')
    writeFileSync(join(p.path, 'base.css'), 'a {}')
    symlinkSync(join(p.path, 'base.css'), join(p.path, 'linked.css'))
    linkSync(join(p.path, 'image.png'), join(p.path, 'other.png'))
    writeFileSync(join(p.path, 'safe.png'), Buffer.from([2, 4, 8]))
    writeFileSync(join(p.path, 'token.jpg'), key)
    assert.throws(() => new Files(p).previewAsset('base.css', key))
    assert.throws(() => new Files(p).previewAsset('token.jpg', key))
    assert.throws(() => new Files(p).read('safe.png', key))
    const controller = new AbortController()
    const site = await makePreview(p, config, key, undefined, controller.signal)
    try {
      assert.equal((await fetch(site.url)).status, 403)
      const seed = await fetch(site.start)
      assert.equal(seed.status, 200)
      const cookie = seed.headers.get('set-cookie')!.split(';')[0]
      const open = (path: string) => fetch(site.origin + path, { headers: { cookie } })
      assert.equal((await fetch(site.start)).status, 403)
      const page = await open('/index.html')
      assert.equal(page.status, 200)
      assert.match(page.headers.get('content-security-policy')!, /frame-src 'none'/)
      assert.equal(await page.text(), testBody)
      assert.equal(await (await open('/base.css')).text(), 'a {}')
      assert.equal((await open('/safe.png')).status, 200)
      for (const asset of [
        'skip.js',
        'linked.css',
        'image.png',
        'token.jpg',
        'sensitive.js',
        '.env',
        '@fs/tmp/open.js',
        '%252e%252e/private.html'
      ]) {
        const response = await open('/' + asset)
        assert(response.status >= 400)
        assert(!(await response.text()).includes(key))
      }
      assert.equal((await fetch(site.url, { headers: { cookie }, method: 'POST' })).status, 405)
      controller.abort()
      await assert.rejects(fetch(site.url))
    } finally {
      site.close()
    }
  }))
test('dev preview forwards GET only to the configured port without cookies, authorization or following external redirects', () =>
  fixture(async (p) => {
    const requests: string[] = []
    const server = createServer((req, res) => {
      requests.push(
        [req.method, req.url, req.headers.cookie || '-', req.headers.authorization || '-'].join(' ')
      )
      if (req.url === '/redirect') {
        res.writeHead(302, { location: 'https://example.invalid/' }).end()
        return
      }
      res
        .writeHead(200, { 'Content-Type': 'text/html', 'Set-Cookie': 'private=do-not-forward' })
        .end('local')
    })
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    try {
      const address = server.address() as { port: number }
      const dev = { ...config, target: 'http://localhost:' + address.port + '/' }
      await assert.rejects(makePreview(p, dev, key, 'other', signal))
      const site = await makePreview(p, dev, key, '127.0.0.1', signal)
      try {
        const seed = await fetch(site.start)
        const cookie = seed.headers.get('set-cookie')!.split(';')[0]
        const headers = { cookie, authorization: 'private' }
        const reply = await fetch(site.url, { headers })
        assert.equal(await reply.text(), 'local')
        assert.equal(reply.headers.get('set-cookie'), null)
        assert.equal((await fetch(site.url + 'api', { method: 'PUT', headers })).status, 405)
        assert.equal((await fetch(site.url + 'redirect', { headers })).status, 403)
        assert.deepEqual(requests, ['GET / - -', 'GET /redirect - -'])
        assert(site.blocked.length === 2)
      } finally {
        site.close()
      }
    } finally {
      server.closeAllConnections()
      server.close()
    }
  }))
test('Vite cache entries are restricted to generated resources and package imports in this project', () =>
  fixture((p) => {
    const dir = join(p.path, 'node_modules', 'demo')
    mkdirSync(dir, { recursive: true })
    const file = join(dir, 'index.js')
    writeFileSync(file, '1')
    assert(allowedResource('/node_modules/.vite/deps/react-dom.js', p, true))
    assert(allowedResource('/@fs' + file, p, true))
    for (const resource of [
      '/.git/config',
      '/node_modules/.vite/deps/.env',
      '/@fs/tmp/app.js',
      '/@fs/tmp/node_modules/demo/index.js',
      '/node_modules/.vite/deps/../other.js',
      '/@fs' + file + '.old',
      '/secrets/x.js'
    ])
      assert(!allowedResource(resource, p, true))
    assert(!allowedResource('/@fs' + file, p, false))
  }))

test('plans have bounded declarative steps, no arbitrary code or passwords, and a final pinned assertion', () => {
  const plain = { ...config, expected: '' }
  assert.deepEqual(
    validatePlan({ steps: expected.slice(0, 1) }, config, key).map((s) => s.action),
    ['click', 'text']
  )
  assert.equal(
    validatePlan({ steps: [...expected, { action: 'click', target: 'Показать' }] }, config, key).at(-1)
      ?.target,
    'Готово'
  )
  for (const steps of [
    [],
    [{ action: 'eval', target: 'one' }],
    [{ action: 'click', target: 'A', url: 'other' }, expected[1]],
    [{ action: 'click', target: 'Купить' }, expected[1]],
    [{ action: 'click', target: 'Удалить' }, expected[1]],
    [{ action: 'fill', target: 'Пароль', value: 'hi' }, expected[1]],
    [{ action: 'press', target: 'Форма', value: 'Meta+W' }, expected[1]],
    [{ action: 'click', target: 'A' }],
    [{ action: 'text', target: key }],
    [{ action: 'text', target: 'https://example.invalid' }],
    [{ action: 'fill', target: 'Имя', value: key }, expected[1]],
    Array(11).fill(expected[1])
  ]) {
    assert.throws(() => validatePlan({ steps }, plain, key))
  }
})
test('browser data sent to the model excludes screenshots, field values, absolute paths and credentials', () =>
  fixture(async (p) => {
    const page = {
      ...state,
      text:
        'Open ' +
        p.path +
        '\nBearer ' +
        key +
        '\nEmail someone@example.test\nhttps://example.invalid/path?key=oops',
      controls: [
        { ...controls[0], value: 'private-value' },
        { ...controls[0], unsafe: true, name: 'must-exclude' }
      ]
    }
    const summary = JSON.stringify(webSummary(page, p, key))
    assert.deepEqual(webSummary({ ...page, private: true }, p, key), {
      title: '',
      text: '',
      controls: []
    })
    for (const item of [
      key,
      p.path,
      'private-value',
      'must-exclude',
      'someone@example.test',
      'example.invalid',
      'nth-child'
    ])
      assert(!summary.includes(item))
    assert(!JSON.stringify(webData(report('failed'))).includes('data:image'))
    let rounds = 0
    const plan = await planScenario(
      async (_, input) => {
        rounds++
        assert(!JSON.stringify(input).includes(key))
        assert(!JSON.stringify(input).includes(p.path))
        return rounds === 1
          ? call('run_command', { command: 'bad' })
          : call('plan_ui', { steps: expected })
      },
      'demo',
      config,
      '',
      page,
      p,
      key,
      signal
    )
    assert.equal(plan.length, 2)
    assert.equal(rounds, 2)
    const passive = await planScenario(
      async () => {
        throw Error('No AI call expected')
      },
      'demo',
      { ...config, interactive: false, scenario: '' },
      '',
      page,
      p,
      key,
      signal
    )
    assert.equal(passive.length, 1)
  }))
test('action matching rejects ambiguous, external and private controls and only passes a selected control to the driver', async () => {
  const actions: string[] = []
  const page = {
    observe: async () => state,
    act: async (verb: string) => {
      actions.push(verb)
    }
  }
  const [step] = validatePlan({ steps: expected }, config, key)
  await performStep(page, step, signal)
  assert.deepEqual(actions, ['click'])
  for (const observed of [
    { ...state, private: true },
    { ...state, controls: [controls[0], controls[0]] },
    { ...state, controls: [{ ...controls[0], unsafe: true }] }
  ]) {
    await assert.rejects(performStep({ ...page, observe: async () => observed }, step, signal))
  }
  await assert.rejects(performStep(page, step, AbortSignal.abort()))
  assert.deepEqual(actions, ['click'])
})
function fakeOrca(
  p: Project,
  sequence: string[][],
  options: {
    wrongProfile?: boolean
    redirect?: boolean
    errors?: boolean
    cancel?: AbortController
  } = {}
): BrowserCommand {
  return async (args, signal) => {
    sequence.push(args)
    const name = args[0],
      option = (flag: string) => args[args.indexOf(flag) + 1]
    if (args.slice(0, 3).join(' ') === 'tab profile create')
      return { profile: { id: 'isolated-qa', scope: 'isolated', label: option('--label') } }
    if (name === 'tab' && args[1] === 'create') {
      assert.equal(option('--profile'), 'isolated-qa')
      assert.equal(option('--worktree'), 'id:' + p.workspace)
      options.cancel?.abort()
      return { browserPageId: 'page-qa' }
    }
    if (name === 'tab' && args[2] === 'delete') {
      assert.equal(option('--profile'), 'isolated-qa')
      return { deleted: true }
    }
    assert.equal(option('--page'), 'page-qa')
    if (name === 'tab' && args[1] === 'close') return { closed: true }
    if (name === 'tab' && args[2] === 'show')
      return {
        browserPageId: 'page-qa',
        profileId: options.wrongProfile ? 'other' : 'isolated-qa',
        worktreeId: p.workspace
      }
    if (name === 'capture') return {}
    if (name === 'viewport')
      return { width: Number(option('--width')), height: Number(option('--height')) }
    if (name === 'goto') return { url: options.redirect ? 'https://example.invalid/' : option('--url') }
    if (name === 'console') return { entries: [] }
    if (name === 'exec') {
      assert.equal(option('--command'), 'errors')
      return { errors: options.errors ? [{ text: 'failure ' + key }] : [] }
    }
    if (name === 'screenshot') return {}
    assert(signal && !signal.aborted)
    assert(/^http:\/\/127\.0\.0\.1:\d+/.test(option('--expect-url')))
    if (name === 'eval') return { result: JSON.stringify({ ...state, width: 390, text: 'Готово' }) }
    if (name === 'click') {
      assert.equal(option('--selector'), controls[0].path)
      return {}
    }
    throw Error('unapproved browser verb')
  }
}

test('fresh page ids, no current tab, one plan per task and cleanup on cancellation, wrong profile and redirect', () =>
  fixture(async (p) => {
    for (const kind of ['success', 'errors', 'wrongProfile', 'redirect', 'cancel']) {
      const sequence: string[][] = []
      const cancel = new AbortController()
      const cli = fakeOrca(p, sequence, {
        cancel: kind === 'cancel' ? cancel : undefined,
        wrongProfile: kind === 'wrongProfile',
        redirect: kind === 'redirect',
        errors: kind === 'errors'
      })
      let plans = 0
      const verify = browserRunner({
        check,
        cli,
        turn: async () => {
          plans++
          return call('plan_ui', { steps: expected })
        }
      })
      const request = { ...input(p), signal: cancel.signal }
      if (kind === 'cancel') await assert.rejects(verify(request))
      else {
        const result = await verify(request)
        if (kind === 'success') {
          assert.equal(result.status, 'passed')
          assert.equal(result.views.length, 2)
          assert.equal((await verify(request)).status, 'passed')
          assert.equal(plans, 1)
        } else if (kind === 'errors') {
          assert.equal(result.status, 'failed')
          assert(!JSON.stringify(result).includes(key))
        } else assert.equal(result.status, 'blocked')
      }
      assert(!JSON.stringify(sequence).includes(key))
      assert(!sequence.some((x) => x[0] === 'tab' && x[1] === 'current'))
      assert.equal(
        sequence.filter((x) => x[0] === 'tab' && x[1] === 'create').length,
        sequence.filter((x) => x[0] === 'tab' && x[1] === 'close').length
      )
      assert.deepEqual(sequence.at(-2), ['tab', 'close', '--page', 'page-qa'])
      assert.deepEqual(sequence.at(-1), ['tab', 'profile', 'delete', '--profile', 'isolated-qa'])
      if (['wrongProfile', 'redirect', 'cancel'].includes(kind))
        assert(!sequence.some((x) => x[0] === 'click' || x[0] === 'eval'))
    }
  }))
test('driver refuses selectors outside the generated numeric path grammar', () =>
  fixture(async (p) => {
    const site = await makePreview(p, config, key, undefined, signal)
    const calls: string[][] = []
    const page = new OrcaPage(site, signal, fakeOrca(p, calls))
    try {
      await page.open(p, site, 'desktop')
      await assert.rejects(page.act('click', { ...controls[0], path: 'body>input[type=password]' }, ''))
      assert(!calls.some((x) => x[0] === 'click'))
    } finally {
      await page.close()
      site.close()
    }
  }))

test('a green terminal cannot finish auto mode before the selected browser check passes on the actual files', () =>
  fixture(async (p) => {
    const command = 'node --test'
    const status: CommandResult = {
      command,
      exitCode: 0,
      timedOut: false,
      output: '1 passed',
      truncated: false,
      durationMs: 3
    }
    const turns = [
      call('read_file', { path: 'index.html' }),
      call('edit_file', { path: 'index.html', old_text: 'Показать', new_text: 'Готово' }),
      { text: 'Готово', calls: [] }
    ]
    const events: string[] = []
    const agent = new Agents(
      check,
      async (_, req) => {
        if (!turns.length) throw Error('Unexpected extra turn')
        assert(JSON.stringify(req).includes('Кнопка не работает'))
        assert(!JSON.stringify(req).includes('data:image'))
        return turns.shift()!
      },
      async () => {
        events.push('terminal')
        return status
      },
      async (request) => {
        events.push('browser')
        if (!request.memory.plan) request.memory.plan = validatePlan({ steps: expected }, config, key)
        else assert.equal(request.memory.plan[0].target, 'Показать')
        return report(new Files(p).read('index.html')?.text.includes('Готово') ? 'passed' : 'failed')
      }
    )
    const { task } = await agent.automatic.start(
      'demo',
      { project: p, command, browser: config, model: 'demo' },
      key
    )
    const start = { ...init(p), auto: task, verify: command, preferred: command }
    try {
      for (const different of [
        { browser: undefined },
        { browser: { ...config, expected: 'x' } },
        { checkBrowser: false },
        { verify: undefined },
        { browser: { ...config, target: 'x.html' } }
      ])
        await assert.rejects(agent.step('demo', { ...start, ...different }, key, signal))
      for (let pass = 0; pass < 2; pass++) {
        let req: AgentStart | AgentNext = start
        for (let i = 0; i < 10; i++) {
          const reply = await agent.step('demo', req, key, signal)
          if (reply.result) {
            assert(reply.more && reply.checkingBrowser)
            assert.throws(() => agent.automatic.offer('demo', task, []))
          }
          if (reply.more) {
            req = { run: reply.run, ...(reply.command ? { decision: { approved: true, command } } : {}) }
            continue
          }
          if (pass === 0) {
            assert(reply.batch)
            await agent.automatic.apply('demo', task, reply.batch.id, signal)
          } else {
            assert.equal(reply.web?.status, 'passed')
            assert(!reply.batch)
          }
          break
        }
      }
      assert.deepEqual(events, ['terminal', 'browser', 'terminal', 'browser'])
      assert(!turns.length)
    } finally {
      agent.automatic.end('demo', task)
    }
  }))
test('a dedicated browser-only session works without granting a terminal and a blocked check cannot trigger edits', () =>
  fixture(async (p) => {
    for (const status of ['passed', 'blocked'] as const) {
      let probes = 0
      const agent = new Agents(
        check,
        async () => {
          throw Error('Unexpected model request')
        },
        undefined,
        async () => {
          probes++
          return report(status)
        }
      )
      const { task } = await agent.automatic.start(
        'demo',
        { project: p, command: '', browser: config, model: 'demo' },
        key
      )
      try {
        const first = await agent.step('demo', { ...init(p), auto: task }, key, signal)
        assert(first.more && first.checkingBrowser && !first.command)
        await assert.rejects(agent.step('other', { run: first.run }, key, signal))
        const result = await agent.step('demo', { run: first.run }, key, signal)
        assert(!result.more && !result.reviews.length)
        assert.equal(result.web?.status, status)
        assert.equal(probes, 1)
        await assert.rejects(agent.step('demo', { run: first.run }, key, signal))
      } finally {
        agent.automatic.end('demo', task)
      }
    }
  }))
test('a model can request the granted browser check without specifying a URL or changing the selected target', () =>
  fixture(async (p) => {
    let probes = 0
    const responses = [
      call('verify_ui', { url: 'http://localhost:9000' }),
      call('verify_ui', {}),
      call('verify_ui', {}),
      { text: 'OK', calls: [] }
    ]
    const agent = new Agents(
      check,
      async (_, input) => {
        const message = (input.messages[1] as { content: string }).content
        assert(message.includes('"page":"index.html"'))
        assert(message.includes('"expectedText":"Готово"'))
        assert(!JSON.stringify(input.messages[0]).includes('Нажми «Показать»'))
        return responses.shift()!
      },
      undefined,
      async (req) => {
        assert.equal(req.config.target, 'index.html')
        probes++
        return report('passed')
      }
    )
    let reply = await agent.step('panel', { ...init(p), checkBrowser: false }, key, signal)
    while (reply.more) reply = await agent.step('panel', { run: reply.run }, key, signal)
    assert.equal(responses.length, 0)
    assert.equal(probes, 1)
  }))
test('a server script can only be started with an exact one-use decision', () =>
  fixture(async (p) => {
    writeFileSync(join(p.path, 'package.json'), JSON.stringify({ scripts: { dev: 'vite' } }))
    const holder = createServer()
    await new Promise<void>((r) => holder.listen(0, '127.0.0.1', r))
    const port = (holder.address() as { port: number }).port
    await new Promise<void>((r) => holder.close(() => r()))
    const browser = { ...config, target: 'http://127.0.0.1:' + port + '/', server: 'npm run dev' }
    let probes = 0
    const agent = new Agents(
      check,
      async () => {
        throw Error('Unexpected model request')
      },
      undefined,
      async (req) => {
        assert(req.serverApproved)
        probes++
        return report('passed', browser.target)
      }
    )
    for (const mode of ['wrong', 'no', 'yes', 'no', 'changed']) {
      const start = await agent.step('demo', { ...init(p), browser }, key, signal)
      assert(start.more)
      const ask = await agent.step('demo', { run: start.run }, key, signal)
      assert(ask.more && ask.command && !ask.command.check)
      assert.equal(ask.command.command, 'npm run dev')
      if (mode === 'changed')
        writeFileSync(join(p.path, 'package.json'), JSON.stringify({ scripts: { dev: 'other' } }))
      const result = agent.step(
        'demo',
        {
          run: ask.run,
          decision: {
            approved: mode === 'yes' || mode === 'changed',
            command: mode === 'wrong' ? 'npm run other' : 'npm run dev'
          }
        },
        key,
        signal
      )
      if (mode === 'wrong' || mode === 'changed') await assert.rejects(result)
      else assert(!(await result).more)
      await assert.rejects(agent.step('demo', { run: ask.run }, key, signal))
    }
    assert.equal(probes, 1)
  }))

test('a configured input plus click cannot be replaced with just a click or a check of the starting page', () =>
  fixture(async (p) => {
    const steps = [{ action: 'fill', target: 'Имя', value: 'Тест' }, ...expected]
    const request = { ...config, scenario: 'Введи Тест и нажми «Показать»' }
    for (const partial of [[...expected], [steps[0], steps[2]]]) {
      let count = 0
      const plan = await planScenario(
        async () => call('plan_ui', { steps: ++count === 1 ? partial : steps }),
        'demo',
        request,
        '',
        state,
        p,
        key,
        signal
      )
      assert.equal(count, 2)
      assert.deepEqual(
        plan.map((s) => s.action),
        ['fill', 'click', 'text']
      )
    }
  }))
test('a disappearance assertion needs prior evidence and cannot use a truncated snapshot', async () => {
  const after = { ...state, controls: [], text: 'Готово' }
  const page = { observe: async () => after, act: async () => {} }
  const text = { action: 'not_text' as const, target: 'Пример', value: '' }
  const hidden = { action: 'hidden' as const, target: 'Показать', value: '' }
  await Promise.all([
    performStep(page, text, signal, [state]),
    performStep(page, hidden, signal, [state])
  ])
  await assert.rejects(
    performStep(
      { ...page, observe: async () => ({ ...after, clippedControls: true }) },
      hidden,
      signal,
      [state]
    )
  )
  await assert.rejects(
    performStep({ ...page, observe: async () => ({ ...after, clippedText: true }) }, text, signal, [
      state
    ])
  )
  await assert.rejects(performStep(page, text, signal, []), /До проверки не найдено/)
})
test('late navigation, profile changes and newly private inputs cannot supply a screenshot', () =>
  fixture(async (p) => {
    for (const stage of ['private', 'profile', 'navigation', 'cancel']) {
      const sequence: string[][] = []
      const controller = new AbortController()
      const site = await makePreview(p, config, key, undefined, controller.signal)
      const base = fakeOrca(p, sequence)
      let capturing = false
      const page = new OrcaPage(site, controller.signal, async (args, s) => {
        const response = await base(args, s)
        if (args[0] === 'screenshot') {
          capturing = true
          if (stage === 'cancel') controller.abort()
        }
        if (capturing && args[2] === 'show' && stage === 'profile')
          return { ...response, profileId: 'wrong-profile' }
        if (args[0] === 'eval') {
          if (stage === 'private') return { result: JSON.stringify({ ...state, private: true }) }
          if (capturing && stage === 'navigation')
            return { ...response, effects: { url: 'https://example.invalid/' } }
        }
        return response
      })
      try {
        await page.open(p, site, 'desktop')
        if (stage === 'private') {
          assert.equal(await page.screenshot(), undefined)
          assert(!capturing)
        } else {
          await assert.rejects(page.screenshot())
          assert(capturing)
        }
      } finally {
        assert(await page.close())
        site.close()
      }
    }
  }))

test('the model can report the observed automatic server port and its lifetime without receiving the guessed address', async () =>
  fixture(async (p) => {
    writeFileSync(join(p.path, 'package.json'), JSON.stringify({ scripts: { dev: 'vite' } }))
    const browser = {
      ...config,
      target: 'http://localhost:5173/account',
      autoPort: true,
      server: 'npm run dev'
    }
    const result: WebReport = {
      ...report('passed', browser.target),
      autoPort: true,
      resolvedTarget: 'http://localhost:49072/account',
      serverStopped: true,
      serverMode: 'started'
    }
    assert(!webData({ ...result, autoPort: false }).server)
    assert(!webData({ ...result, resolvedTarget: undefined }).server)
    assert(!webData({ ...result, resolvedTarget: 'http://external.invalid:4000/' }).server)
    assert.deepEqual(webData({ ...result, serverMode: 'existing' }).server, {
      port: 49072,
      temporary: false
    })
    let steps = 0
    const agent = new Agents(
      check,
      async (_, input) => {
        const text = JSON.stringify(input)
        assert(
          !text.includes(':5173') &&
            !text.includes('localhost') &&
            !text.includes('data:image') &&
            !text.includes('npm run dev')
        )
        if (!steps++) return call('verify_ui', {})
        const last = input.messages.at(-1) as { content: string }
        assert.deepEqual(JSON.parse(last.content).server, {
          port: 49072,
          temporary: true,
          stopped: true
        })
        return { text: 'Для проверки использовался порт 49072.', calls: [] }
      },
      undefined,
      async () => result
    )
    let response = await agent.step('p', { ...init(p), browser, checkBrowser: false }, key, signal)
    while (response.more)
      response = await agent.step(
        'p',
        {
          run: response.run,
          ...(response.command
            ? { decision: { approved: true, command: response.command.command } }
            : {})
        },
        key,
        signal
      )
    assert.equal(steps, 2)
    assert(response.text.includes('49072'))
  }))
