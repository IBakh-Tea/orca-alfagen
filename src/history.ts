import type { OrcaWorkerApi } from 'orca/worker'
import { createCipheriv, createDecipheriv, createHmac, randomBytes } from 'node:crypto'
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync
} from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { ClientError } from './api.ts'
import { HISTORY_BYTES, HISTORY_LIMIT, HISTORY_PAIRS, HISTORY_PART, chatScope } from './protocol.ts'
import type { ChatEdit, ChatPage, ChatPart, ChatSaved, Project, SavedChat } from './protocol.ts'

const keyName = 'alfagen-history-v1'
const header = Buffer.from('AGH1')
const maxFile = 8 * 1024 * 1024
const bad = 'Не удалось прочитать историю. Существующий файл оставлен без изменений.'
const unavailable =
  'Защищённое хранилище Orca недоступно. Новые сообщения останутся только в памяти.'
const conflict =
  'История изменилась в другой панели. Перезапустите панель, чтобы загрузить изменения.'
const invalid = 'Не удалось проверить данные истории.'
const size = (value: unknown) => Buffer.byteLength(JSON.stringify(value))
const nonce = () => randomBytes(16).toString('hex')
const validId = (s: unknown) => typeof s === 'string' && /^[a-f0-9]{32}$/.test(s)
const validText = (s: unknown, max: number) =>
  typeof s === 'string' && s.length > 0 && s.length <= max && !/[\x00-\x1f\x7f]/.test(s)
function requireValue(value: unknown, message = invalid): asserts value {
  if (!value) throw new ClientError(message)
}
function projectRef(p?: Project) {
  if (p === undefined) return
  requireValue(
    p &&
      validText(p.path, 1400) &&
      p.path.startsWith('/') &&
      validText(p.workspace, 512) &&
      validText(p.identity, 128)
  )
  return { path: p.path, workspace: p.workspace, identity: p.identity }
}
type Snapshot = { revision: string; chats: SavedChat[] }
type Profile = { file: string; key: Buffer; initial: string }
type Fragment = { revision: string; data: string; expires: number }
function validate(chat: SavedChat) {
  requireValue(
    chat &&
      validId(chat.id) &&
      validText(chat.model, 256) &&
      typeof chat.draft === 'string' &&
      Number.isSafeInteger(chat.updated) &&
      Array.isArray(chat.turns) &&
      chat.turns.length <= HISTORY_PAIRS &&
      chat.turns.every((p) => p && typeof p.query === 'string' && typeof p.answer === 'string') &&
      size(chat) <= HISTORY_BYTES,
    bad
  )
  projectRef(chat.project)
}

// The API credential selects a private profile but is never used as a file
// name or stored in history. The independent random master key lives in Orca.
function profile(dir: string, master: Buffer, credential: string): Profile {
  const derive = (purpose: string) =>
    createHmac('sha256', master)
      .update('alfagen.history.v1:' + purpose + '\0')
      .update(credential)
      .digest()
  return {
    file: join(dir, derive('file').toString('hex') + '.bin'),
    key: derive('key'),
    initial: derive('empty').toString('hex').slice(0, 32)
  }
}
function read(p: Profile): Snapshot {
  try {
    const fd = openSync(p.file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    let bytes: Buffer
    try {
      const file = fstatSync(fd)
      requireValue(
        file.isFile() &&
          file.nlink === 1 &&
          file.uid === process.getuid?.() &&
          file.size <= maxFile + 32,
        bad
      )
      bytes = readFileSync(fd)
    } finally {
      closeSync(fd)
    }
    requireValue(bytes.length > 32 && bytes.subarray(0, 4).equals(header), bad)
    const decipher = createDecipheriv('aes-256-gcm', p.key, bytes.subarray(4, 16))
    decipher.setAAD(header)
    decipher.setAuthTag(bytes.subarray(16, 32))
    const data = Buffer.concat([decipher.update(bytes.subarray(32)), decipher.final()])
    const doc: Snapshot = JSON.parse(data.toString('utf8'))
    requireValue(
      validId(doc.revision) && Array.isArray(doc.chats) && doc.chats.length <= HISTORY_LIMIT,
      bad
    )
    doc.chats.forEach(validate)
    return doc
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { revision: p.initial, chats: [] }
    throw new ClientError(bad)
  }
}
function write(p: Profile, snapshot: Snapshot) {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', p.key, iv)
  cipher.setAAD(header)
  const body = Buffer.concat([cipher.update(JSON.stringify(snapshot), 'utf8'), cipher.final()])
  requireValue(body.length <= maxFile)
  const temp = p.file + '.' + nonce() + '.tmp'
  const fd = openSync(temp, 'wx', 0o600)
  try {
    try {
      writeFileSync(fd, Buffer.concat([header, iv, cipher.getAuthTag(), body]))
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
    renameSync(temp, p.file)
  } catch (e) {
    try {
      unlinkSync(temp)
    } catch {}
    throw e
  }
}

// Only these fields cross the persistence boundary. In particular there are
// no file snapshots, terminal logs, MCP payloads, tool calls or retry plans.
function mutate(doc: Snapshot, edit: ChatEdit, keys: string[]): ChatSaved {
  const clean = (text: string) => {
    requireValue(typeof text === 'string')
    for (const key of keys) if (key) text = text.replaceAll(key, '[скрыто]')
    return text
  }
  const removed: string[] = []
  let shortened = false
  if (edit.type === 'delete') {
    requireValue(validId(edit.id))
    doc.chats = doc.chats.filter((c) => c.id !== edit.id)
    removed.push(edit.id)
  } else {
    requireValue(
      edit.type === 'save' && edit.chat && validId(edit.chat.id) && validText(edit.chat.model, 256)
    )
    const { id, model } = edit.chat
    const project = projectRef(edit.chat.project)
    const previous = doc.chats.find((c) => c.id === id)
    const scope = chatScope(model, project)
    requireValue(!previous || chatScope(previous.model, previous.project) === scope)
    const chat: SavedChat = {
      id,
      model,
      project,
      draft: clean(edit.chat.draft),
      updated: Date.now(),
      turns: previous?.turns || []
    }
    if (previous?.shortened) chat.shortened = true
    if (edit.pair) {
      const query = clean(edit.pair.query),
        answer = clean(edit.pair.answer)
      requireValue(query && answer)
      chat.turns.push({ query, answer })
    }
    let bytes = size(chat)
    while (chat.turns.length > HISTORY_PAIRS || bytes > HISTORY_BYTES) {
      requireValue(chat.turns.length > 1, 'Сообщение слишком большое для локальной истории.')
      if (!chat.shortened) bytes += Buffer.byteLength(',"shortened":true')
      bytes -= size(chat.turns.shift()) + 1
      chat.shortened = true
      shortened = true
    }
    validate(chat)
    doc.chats = doc.chats.filter((c) => {
      if (c.id === id) return false
      if (!c.draft && !c.turns.length && chatScope(c.model, c.project) === scope) {
        removed.push(c.id)
        return false
      }
      return true
    })
    doc.chats.unshift(chat)
    let total = size(doc)
    while (doc.chats.length > HISTORY_LIMIT || total > maxFile) {
      const last = doc.chats.pop()!
      removed.push(last.id)
      total -= size(last) + 1
      shortened = true
    }
  }
  doc.revision = nonce()
  return { revision: doc.revision, removed, shortened }
}

export class HistoryVault {
  private host: OrcaWorkerApi
  private dir: string
  private chain: Promise<unknown> = Promise.resolve()
  private fragments = new Map<string, Fragment>()
  constructor(host: OrcaWorkerApi, dir = join(homedir(), '.orca-alfagen')) {
    this.host = host
    this.dir = dir
  }
  private async unlock(key: string) {
    try {
      const { status } = await this.host.host.call('secrets.protection', {})
      requireValue(status === 'os-keyring', unavailable)
      let master = await this.host.secrets.get(keyName)
      if (!master) {
        master = randomBytes(32).toString('base64')
        await this.host.secrets.set(keyName, master)
        requireValue((await this.host.secrets.get(keyName)) === master, unavailable)
      }
      const raw = Buffer.from(master, 'base64')
      requireValue(raw.length === 32, unavailable)
      try {
        mkdirSync(this.dir, { mode: 0o700 })
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e
      }
      const folder = lstatSync(this.dir)
      requireValue(
        folder.isDirectory() && folder.uid === process.getuid?.() && (folder.mode & 0o077) === 0,
        unavailable
      )
      return profile(this.dir, raw, key)
    } catch {
      throw new ClientError(unavailable)
    }
  }
  private serial<T>(key: string, fn: (profile: Profile) => T | Promise<T>): Promise<T> {
    const task = this.chain.then(async () => {
      try {
        return await fn(await this.unlock(key))
      } catch (e) {
        if (e instanceof ClientError) throw e
        throw new ClientError(
          'Не удалось сохранить историю на этом Mac. Проверьте свободное место и доступ к папке.'
        )
      }
    })
    this.chain = task.catch(() => {})
    return task
  }
  page(key: string, offset = 0, revision?: string): Promise<ChatPage> {
    return this.serial(key, (p) => {
      const doc = read(p)
      requireValue(Number.isInteger(offset) && offset >= 0 && offset <= doc.chats.length)
      if (offset) requireValue(revision === doc.revision, conflict)
      const chats: SavedChat[] = []
      let bytes = 0
      for (const row of doc.chats.slice(offset)) {
        bytes += size(row)
        if (bytes > 600 * 1024 || chats.length >= 24) break
        chats.push(row)
      }
      const next = offset + chats.length
      return { revision: doc.revision, chats, ...(next < doc.chats.length ? { next } : {}) }
    })
  }
  async part(panel: string, key: string, part: ChatPart): Promise<ChatSaved | null> {
    const { revision, offset, data, more } = part
    for (const [id, f] of this.fragments) if (f.expires <= Date.now()) this.fragments.delete(id)
    const prior = this.fragments.get(panel)
    this.fragments.delete(panel)
    requireValue(
      validId(revision) &&
        typeof data === 'string' &&
        data.length &&
        data.length <= HISTORY_PART &&
        typeof more === 'boolean'
    )
    requireValue(offset === 0 || (prior?.revision === revision && prior.data.length === offset))
    const json = (offset ? prior!.data : '') + data
    requireValue(json.length <= HISTORY_BYTES + 4096)
    if (more) {
      requireValue(this.fragments.size < 16)
      this.fragments.set(panel, { data: json, revision, expires: Date.now() + 30000 })
      return null
    }
    let edit: ChatEdit
    try {
      edit = JSON.parse(json)
    } catch {
      throw new ClientError(invalid)
    }
    requireValue(edit && typeof edit === 'object')
    return this.serial(key, async (p) => {
      const hub = await this.host.secrets.get('alfagen-mcp-key')
      const doc = read(p)
      requireValue(doc.revision === revision, conflict)
      const result = mutate(
        doc,
        edit,
        [key, hub || ''].sort((a, b) => b.length - a.length)
      )
      write(p, doc)
      return result
    })
  }
  clear(panel: string, key: string, confirmed: boolean, expected?: string): Promise<ChatSaved> {
    this.fragments.delete(panel)
    return this.serial(key, (p) => {
      requireValue(confirmed === true)
      if (expected !== undefined) requireValue(read(p).revision === expected, conflict)
      // A fresh revision also prevents another panel restoring a deleted chat.
      const revision = nonce()
      write(p, { revision, chats: [] })
      return { revision, removed: [] }
    })
  }
}
