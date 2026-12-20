import { randomBytes } from 'node:crypto'
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
  existsSync
} from 'node:fs'
import { homedir } from 'node:os'
import { join, dirname, isAbsolute, resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { isMap, isSeq, parseDocument, visit } from '../vendor/dsh-yaml.mjs'

const maxBytes = 2 * 1024 * 1024
const reference = 'ORCA_ALFAGEN_DSH_TOKEN'
const service = 'llm-pi-ai'
const route = 'alfagen'

export class DshConfigError extends Error {}
function check(
  ok: unknown,
  reason = 'Профиль DSH имеет неподдерживаемый формат. Проверьте настройки ACP.'
): asserts ok {
  if (!ok) throw new DshConfigError(reason)
}
const collision = 'В DSH уже есть другая настройка AlfaGen. Она оставлена без изменений.'
const unsafe =
  'Не удалось безопасно обновить профиль DSH. Проверьте владельца, права и ссылки в папке DSH.'
const changed = 'Настройки DSH изменились во время записи. Повторите синхронизацию.'

export function dshHome() {
  const env = process.env.DSH_HOME?.trim()
  if (env) check(isAbsolute(env), unsafe)
  return env ? resolve(env) : join(homedir(), '.dsh')
}
export function installedDsh(root: string) {
  return [
    join(root, 'profiles', 'acp'),
    '/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh',
    join(homedir(), 'Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh'),
    '/opt/homebrew/bin/dsh',
    '/usr/local/bin/dsh',
    join(homedir(), '.local/bin/dsh')
  ].some((file) => existsSync(file))
}

type FileVersion = { path: string; data: string; mode: number; exists: boolean }
function ownedDirectory(path: string, create: boolean) {
  if (create)
    try {
      mkdirSync(path, { mode: 0o700 })
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e
    }
  if (!existsSync(path) && !create) return false
  const st = lstatSync(path)
  check(
    st.isDirectory() &&
      !st.isSymbolicLink() &&
      st.uid === process.getuid?.() &&
      !(st.mode & 0o022) &&
      realpathSync.native(path) === path,
    unsafe
  )
  return true
}

function current(path: string, privateFile = false): FileVersion {
  try {
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const meta = fstatSync(fd)
      check(
        meta.isFile() &&
          meta.nlink === 1 &&
          meta.uid === process.getuid?.() &&
          meta.size <= maxBytes &&
          !(meta.mode & (privateFile ? 0o077 : 0o022)),
        unsafe
      )
      const data = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(
        readFileSync(fd)
      )
      return { data, path, exists: true, mode: meta.mode & 0o777 }
    } finally {
      closeSync(fd)
    }
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT')
      return { data: '', exists: false, path, mode: 0o600 }
    throw e
  }
}
function write(file: FileVersion, data: string | undefined) {
  if (data === file.data) return
  const verify = () => check(isDeepStrictEqual(current(file.path), file), changed)
  if (data === undefined) {
    verify()
    if (file.exists) unlinkSync(file.path)
    return
  }
  check(Buffer.byteLength(data) <= maxBytes)
  const tmp = join(dirname(file.path), '.alfagen-' + randomBytes(12).toString('hex') + '.tmp')
  const fd = openSync(tmp, 'wx', file.mode & 0o666)
  try {
    try {
      writeFileSync(fd, data)
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
    verify()
    renameSync(tmp, file.path)
  } catch (e) {
    try {
      unlinkSync(tmp)
    } catch {}
    throw e
  }
}

function document(text: string) {
  const doc = parseDocument(text, { logLevel: 'silent', uniqueKeys: true, strict: true })
  check(!doc.errors.length)
  // Never run custom DSH tags. Avoid modifying graphs of shared nodes.
  visit(doc, {
    Alias() {
      throw new DshConfigError('В профиле DSH есть YAML-ссылки. Автоматическая запись остановлена.')
    }
  })
  return doc
}
type Doc = ReturnType<typeof document>
function serialized(doc: Doc, old: string) {
  const text = doc.toString({ lineWidth: 0 })
  check(isDeepStrictEqual(doc.toJS(), document(text).toJS()))
  return old.includes('\r\n') ? text.replace(/\n/g, '\r\n') : text
}

export type DshRoute = { port: number; models: string[]; token: string }
function provider(target: Pick<DshRoute, 'port' | 'models'>) {
  return {
    displayName: 'AlfaGen',
    apiKeyEnv: reference,
    api: 'openai-completions',
    baseURL: 'http://127.0.0.1:' + target.port + '/v1',
    defaultContextWindow: 65536,
    defaultMaxTokens: 8192,
    compat: {
      supportsStore: false,
      supportsDeveloperRole: false,
      supportsReasoningEffort: false,
      supportsStrictMode: false,
      supportsUsageInStreaming: false,
      maxTokensField: 'max_tokens'
    },
    retryPolicy: { mode: 'normal', maxRetries: 0 },
    // Orca may flatten the provider groups when rendering its model picker.
    models: target.models.map((id) => ({ id, name: 'AlfaGen · ' + id }))
  }
}

// ACP can answer the first session/new before the async credential service
// becomes available. Order its startup after credentials on a stock profile.
// Never replace a custom startup entry or remove a user-authored dependency.
const startupId = 'acp-app-startup'
const marker = ' Managed by Orca AlfaGen'
const startup = { id: startupId, inject: ['credentials'] }
function orderStartup(doc: Doc, target: boolean) {
  const rows: unknown = doc.contents
  check(isSeq(rows))
  const index = rows.items.findIndex((row) => isMap(row) && row.get('id') === startupId)
  if (index < 0 && target) {
    const node = doc.createNode(startup)
    const id = node.get('id', true)
    check(id)
    id.comment = marker
    rows.add(node)
  } else if (index >= 0 && !target) {
    const node = rows.items[index]
    if (!isMap(node)) return
    const id = node.get('id', true) as { comment?: string } | undefined
    if (id?.comment === marker && isDeepStrictEqual(doc.toJS()[index], startup)) rows.delete(index)
  }
}

function patch(text: string, target: DshRoute | undefined, owns: boolean) {
  const doc = document(text || '[]')
  const rows: unknown = doc.contents
  check(isSeq(rows))
  const matches = rows.items.filter((row) => isMap(row) && row.get('id') === service)
  check(matches.length <= 1, collision)
  let entry: unknown = matches[0]
  if (!entry) {
    if (!target) return text
    if (!rows.items.length) rows.flow = false
    const node = doc.createNode({ id: service, config: { providers: {} } })
    const id = node.get('id', true)
    check(id)
    id.comment = marker
    rows.add(node)
    entry = node
  }
  check(isMap(entry))
  if (!entry.has('config') && target) entry.set('config', doc.createNode({}))
  const config = entry.get('config')
  if (!target && !config) return text
  check(isMap(config))
  if (!config.has('providers') && target) config.set('providers', doc.createNode({}))
  const providers = config.get('providers')
  if (!target && !providers) return text
  check(isMap(providers))
  const old = providers.get(route)
  if (providers.has(route)) {
    check(owns && isMap(old), collision)
    const previous = doc.toJS()[rows.items.indexOf(entry)].config.providers[route]
    const port = /^http:\/\/127\.0\.0\.1:(\d+)\/v1$/.exec(previous.baseURL)?.[1]
    check(port && Array.isArray(previous.models), collision)
    const models = previous.models.map((item: { id: string }) => item?.id)
    check(
      models.every((id: unknown) => typeof id === 'string') &&
        isDeepStrictEqual(previous, provider({ port: Number(port), models })),
      collision
    )
  }
  if (target) {
    const value = provider(target)
    if (
      isMap(old) &&
      isDeepStrictEqual(doc.toJS()[rows.items.indexOf(entry)].config.providers[route], value)
    )
      return text // Already synchronized.
    providers.set(route, doc.createNode(value))
  } else {
    if (!providers.has(route)) return text
    providers.delete(route)
    if (!providers.items.length) config.delete('providers')
    const id = entry.get('id', true) as { comment?: string } | undefined
    if (!config.items.length && entry.items.length === 2 && id?.comment === marker) {
      // YAML associates a leading file comment with the first sequence item.
      if (entry.commentBefore)
        rows.commentBefore = [rows.commentBefore, entry.commentBefore].filter(Boolean).join('\n')
      rows.delete(rows.items.indexOf(entry))
    }
  }
  orderStartup(doc, !!target)
  return serialized(doc, text)
}

// Only a random loopback token goes into the DSH credential store. Neither
// the AlfaGen credential nor MCP credentials are arguments to these functions.
function credentials(text: string, target: DshRoute | undefined, previous: string | undefined) {
  const doc = document(text || 'version: 1\nrefs: {}\n')
  const map: unknown = doc.contents
  check(isMap(map) && map.get('version') === 1)
  if (!map.has('refs') && target) map.set('refs', doc.createNode({}))
  const refs = map.get('refs')
  if (!target && !refs) return { text, owns: false }
  check(isMap(refs))
  const existing = refs.get(reference)
  check(!refs.has(reference) || (!!previous && existing === previous), collision)
  if (target) {
    if (existing === target.token) return { text, owns: true }
    refs.set(reference, target.token)
  } else {
    if (!refs.has(reference)) return { text, owns: false }
    refs.delete(reference)
  }
  return { text: serialized(doc, text), owns: !!existing }
}

export function updateDshProfile(root: string, target: DshRoute | undefined, previous?: string) {
  const profiles = join(root, 'profiles'),
    folder = join(profiles, 'acp')
  for (const path of [root, profiles, folder]) if (!ownedDirectory(path, !!target)) return
  const settings = current(join(folder, 'cordis.patch.yml'))
  const secrets = current(join(root, '.credentials.yaml'), true)
  // A home overlay can override the ACP route. Never merge across scopes.
  const global = current(join(root, 'cordis.patch.yml'))
  if (target) check(!/llm-pi-ai|ORCA_ALFAGEN_DSH_TOKEN/.test(global.data), collision)
  const next = credentials(secrets.data, target, previous)
  const config = patch(settings.data, target, next.owns)
  const changes: [FileVersion, string][] = [
    [secrets, next.text],
    [settings, config]
  ]
  if (!target) changes.reverse()
  const [[first, a], [second, b]] = changes
  write(first, a)
  try {
    write(second, b)
  } catch (e) {
    if (first.data !== a) {
      const now = current(first.path)
      if (now.data === a) write(now, first.exists ? first.data : undefined)
    }
    throw e
  }
}
