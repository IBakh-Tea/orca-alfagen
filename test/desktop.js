// Run the actual production HTML, JS and CSS in Chromium. Only the Orca IPC
// boundary and network model are substituted. No access to a user's workspace.
import { strict as assert } from 'node:assert'
import { mkdtempSync, realpathSync, readFileSync, rmSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createRequire } from 'node:module'
import { execFileSync } from 'node:child_process'
import { DshProvider } from '../src/dsh.ts'
import { register } from '../src/worker.ts'
import { ClientError } from '../src/api.ts'
import { pluginVersion } from '../src/version.ts'
const { chromium } = createRequire(import.meta.url)('playwright')
export const fn = (name, args) => ({
  type: 'function',
  id: 'call-' + name,
  function: { name, arguments: JSON.stringify(args) }
})
export const tool = (name, args) => ({ text: '', calls: [fn(name, args)] })
export const done = (text) => ({ text, calls: [] })
export const run = (command) =>
  tool('run_command', { command, purpose: 'Проверить <img src=outside> на диске' })
export async function desktop(t, opts = {}) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'alfagen-ui-'))
  const project = join(root, 'sample')
  mkdirSync(project)
  mkdirSync(join(root, '.ssh'))
  const browser = await chromium.launch()
  const page = await browser.newPage({ viewport: { width: 330, height: 740 } })
  page.setDefaultTimeout(4500)
  const errors = []
  const queue = []
  const calls = []
  const launched = []
  const closed = []
  const handlers = {}
  const contexts = new Map()
  const workspaceId = opts.orcaBrowserWorkspace || 'test-local'
  const state = {
    saved: opts.saved ?? null,
    dshKey: null,
    dshBar: null,
    historyKey: opts.historyKey ?? null,
    models: ['fast', 'slow'],
    protection: opts.protection || 'os-keyring',
    hubKey: opts.hubKey ?? null,
    workspaceId,
    active: '',
    hold: false
  }
  t.after(async () => {
    for (const ctrl of contexts.values()) ctrl.abort()
    await browser.close()
    dsh?.dispose()
    rmSync(root, { recursive: true, force: true })
    assert.deepEqual(errors, [])
    assert.equal(state.active, '')
  })
  let lines = []
  const bridge = {
    host: {
      async call(name, params) {
        switch (name) {
          case 'statusBar.update':
            state.dshBar = params
            return { ok: true }
          case 'secrets.protection':
            return { status: state.protection }
          case 'workspace.readContext':
            return { workspaceId: state.workspaceId }
          case 'workspace.list':
            return { workspaces: [{ id: workspaceId, hostId: 'local', path: root }] }
          case 'terminal.create': {
            assert(!state.active)
            assert.equal(params.workspaceId, state.workspaceId)
            assert(!params.command.includes('temporary-key'))
            const path = params.command.split("'").at(-2)
            const ticket = JSON.parse(readFileSync(join(path, 'request.json'), 'utf8'))
            assert.equal(ticket.path, project)
            const command = ticket.argv.join(' ')
            assert(
              ['node --test', 'node --version', 'node --check math.cjs', 'npm test'].includes(
                command
              )
            )
            launched.push(command)
            state.active = 'owned-' + launched.length
            lines = state.hold
              ? []
              : execFileSync('/bin/sh', ['-c', params.command], {
                  encoding: 'utf8',
                  timeout: 8000
                }).split('\n')
            return { terminalId: state.active }
          }
          case 'terminal.read':
            assert.equal(params.terminalId, state.active)
            return { lines, truncated: false }
          case 'terminal.close':
            assert.equal(params.terminalId, state.active)
            closed.push(state.active)
            state.active = ''
            return { closed: true }
          default:
            throw Error('Unexpected host operation ' + name)
        }
      }
    },
    secrets: {
      get: async (id) =>
        id === 'alfagen-dsh-v1'
          ? state.dshKey
          : id === 'alfagen-history-v1'
            ? state.historyKey
            : id === 'alfagen-mcp-key'
              ? state.hubKey
              : state.saved,
      set: async (id, v) => {
        if (id === 'alfagen-dsh-v1') state.dshKey = v
        else if (id === 'alfagen-history-v1') state.historyKey = v
        else if (id === 'alfagen-mcp-key') state.hubKey = v
        else state.saved = v
      },
      delete: async (id) => {
        if (id === 'alfagen-dsh-v1') state.dshKey = null
        else if (id === 'alfagen-history-v1') state.historyKey = null
        else if (id === 'alfagen-mcp-key') state.hubKey = null
        else state.saved = null
      }
    },
    panels: {
      handle: (name, fn) => {
        handlers[name] = fn
      },
      post: (name, data) =>
        void page.evaluate(([n, d]) => window.dispatchPlugin(n, d), [name, data]).catch(() => {})
    }
  }
  const dsh =
    opts.dsh === undefined
      ? undefined
      : new DshProvider(bridge, {
          root: join(root, '.dsh'),
          available: opts.dsh,
          list: async () => state.models,
          send: async () => {
            throw Error('Unexpected DSH request')
          }
        })
  if (dsh) await dsh.sync()
  register(bridge, {
    dsh,
    historyRoot: opts.historyRoot || join(root, '.history'),
    installer: opts.installer || {
      commit: async () => {
        throw Error('Unexpected release review')
      },
      apply: async () => {
        errors.push('Unexpected install')
        throw Error('Unexpected install')
      }
    },
    readRelease:
      opts.readRelease ||
      (async () => ({ tag_name: 'v' + pluginVersion, draft: false, prerelease: false })),
    hub: opts.hub || {
      list: async () => {
        throw Error('Unexpected MCP request')
      },
      call: async () => {
        throw Error('Unexpected MCP request')
      }
    },
    browser: opts.orcaBrowserWorkspace
      ? undefined
      : opts.browser ||
        (async () => {
          errors.push('Unexpected browser session')
          throw new Error()
        }),
    listModels: async (key) => {
      if (key === 'bad') throw new ClientError('Ключ недействителен', true)
      return state.models
    },
    turn: async (_, input) => {
      calls.push(structuredClone(input))
      assert(!JSON.stringify(input).includes('temporary-key'))
      assert(!JSON.stringify(input).includes(root))
      if (!queue.length) {
        errors.push('Unexpected model request')
        throw new Error()
      }
      return queue.shift()
    },
    complete: opts.complete || (async () => ({ text: 'chat', truncated: false }))
  })
  page.on('pageerror', (e) => errors.push(e.message))
  await page.route('**/*', (route) => {
    const loc = new URL(route.request().url())
    const file = loc.pathname.slice(1)
    if (loc.host !== 'alfagen.test' || !['panel.css', 'panel.js', 'panel.html'].includes(file)) {
      errors.push('Unexpected resource ' + file)
      return route.abort()
    }
    return route.fulfill({
      body: readFileSync(new URL('../src/' + file, import.meta.url)),
      contentType: file.endsWith('html')
        ? 'text/html'
        : file.endsWith('css')
          ? 'text/css'
          : 'text/javascript'
    })
  })
  await page.exposeFunction('abortAction', (id) => contexts.get(id)?.abort())
  await page.exposeFunction('requestAction', async (id, name, data) => {
    const ctrl = new AbortController()
    contexts.set(id, ctrl)
    try {
      // The desktop bridge validates inputs as JSON before dispatch. Omitting
      // an argument is allowed, but a nested undefined rejects the whole call.
      if (data !== undefined) {
        assert.deepEqual(data, JSON.parse(JSON.stringify(data)), name + ' requires plain JSON')
        assert(
          Buffer.byteLength(JSON.stringify(data)) <= 64 * 1024,
          name + ' exceeds Orca request limit'
        )
      }
      const answer = await handlers[name](data, {
        panel: { id: 'test', surface: 'panel', contributionId: 'alfagen' },
        signal: ctrl.signal
      })
      return answer
    } catch (e) {
      errors.push(name + ': ' + e.message)
      throw e
    } finally {
      contexts.delete(id)
    }
  })
  await page.addInitScript(() => {
    const listeners = {}
    let sequence = 0
    const on = (name, fn) => {
      listeners[name] = fn
      return {
        dispose() {
          delete listeners[name]
        }
      }
    }
    window.dispatchPlugin = (name, data) => listeners[name]?.(data)
    window.orca = {
      on,
      plugin: {
        on,
        request: (name, data, options) => {
          const id = ++sequence
          const abort = () => void window.abortAction(id)
          options?.signal?.addEventListener('abort', abort, { once: true })
          return window
            .requestAction(id, name, data)
            .finally(() => options?.signal?.removeEventListener('abort', abort))
        }
      }
    }
  })
  await page.goto('http://alfagen.test/panel.html')
  const by = (id) => page.locator('#' + id)
  const click = (id) => by(id).click()
  const type = (id, text) => by(id).fill(text)
  const text = (s) => page.getByText(s, { exact: true })
  const model = async (name) => {
    await page.locator('.model-select').click()
    await page.getByText(name, { exact: true }).last().click()
    await page.waitForFunction(
      (name) => document.querySelector('.model-select').textContent.includes(name),
      name
    )
  }
  async function login() {
    await type('key', 'temporary-key')
    await click('connect')
    await by('chat').waitFor()
  }
  async function folder() {
    await page.locator('.folder-item').first().waitFor()
    assert.equal(await page.locator('.folder-item').count(), 1)
    await page.locator('.folder-item').first().click()
    await page.waitForFunction(
      (path) => document.querySelector('#folder-path')?.value === path,
      project
    )
    await click('select-dir')
    await by('project-picker').waitFor({ state: 'detached' })
  }
  async function code() {
    await login()
    await text('Код').click()
    await folder()
    await by('checks').waitFor()
  }
  async function submit(query) {
    await type('prompt', query)
    await click('send')
  }
  async function idle() {
    await page.waitForFunction(
      () =>
        document.querySelector('#send')?.getAttribute('title') === 'Отправить' &&
        !document.querySelector('#prompt')?.readOnly
    )
  }
  async function changeWorkspace() {
    state.workspaceId = 'other'
    await page.evaluate(() =>
      window.dispatchPlugin('workspace.changed', { context: { workspaceId: 'other' } })
    )
    await by('checks').waitFor({ state: 'detached' })
    await idle()
  }
  return {
    page,
    root,
    project,
    queue,
    calls,
    launched,
    closed,
    state,
    by,
    click,
    type,
    text,
    model,
    login,
    folder,
    code,
    submit,
    idle,
    changeWorkspace
  }
}
