import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  readdirSync,
  renameSync,
  unlinkSync,
  writeFileSync
} from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import { dirname, join } from 'node:path'
import ignore from '../vendor/ignore.mjs'
import { ClientError } from './api.ts'
import { allowedName, filePath, verifyRoot } from './projects.ts'
import type { Project } from './protocol.ts'

export const MAX_FILE = 384 * 1024
export const conflict = () =>
  new ClientError('Файл изменился после чтения. Обновите задачу, чтобы не потерять чужие изменения.')
const blocked = () =>
  new ClientError('Файл исключён из доступа, содержит секреты или имеет неподдерживаемый формат.')
const unsafe = () =>
  new ClientError('Символические ссылки, жёсткие ссылки и специальные файлы недоступны.')
const digest = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex')
export function fingerprint(text: string | null) {
  return text === null ? null : digest(text)
}

export function checkText(text: string, key?: string) {
  if (Buffer.byteLength(text) > MAX_FILE) throw new ClientError('Файл больше 384 КиБ.')
  if (
    /[\x00-\x08\x0b\x0e-\x1f\u202a-\u202e\u2066-\u2069]/.test(text) ||
    /-----BEGIN [^-]{0,40}PRIVATE KEY-----/.test(text) ||
    /(?:\b(?:password|passwd|secret|access[_-]?token|api[_-]?key|client[_-]?secret|auth[_-]?token)["']?\s*[:=]\s*["']?[\w./+=-]{10,}|\bBearer\s+[a-z0-9._~+\/=-]{16,}|\b(?:ghp_|github_pat_|sk-(?:proj-)?)[\w-]{20,}|:\/\/[^/\s:]{1,60}:[^@\s/]{4,}@)/i.test(
      text
    ) ||
    (key && key.length >= 8 && text.includes(key))
  )
    throw blocked()
  if (Buffer.from(text, 'utf8').toString('utf8') !== text) throw blocked()
}

type Item = { text: string; mode: number; ino: number; dev: number }
type Scope = { base: string; matcher: ReturnType<typeof ignore> }

// No special file is opened before lstat. Recheck the opened inode and refuse all hard links.
function localBytes(path: string, limit: number) {
  const prior = lstatSync(path, { throwIfNoEntry: false })
  if (!prior) return null
  if (prior.isSymbolicLink() || !prior.isFile() || prior.nlink !== 1) throw unsafe()
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const st = fstatSync(fd)
    if (!st.isFile() || st.nlink !== 1 || st.ino !== prior.ino || st.dev !== prior.dev) throw unsafe()
    if (st.size > limit) throw new ClientError('Файл превышает лимит чтения.')
    const data = Buffer.alloc(st.size + 1)
    let offset = 0
    while (offset < data.length) {
      const n = readSync(fd, data, offset, data.length - offset, null)
      if (!n) break
      offset += n
    }
    const after = fstatSync(fd)
    if (offset !== st.size || st.mtimeMs !== after.mtimeMs || after.nlink !== 1) throw conflict()
    return { data: data.subarray(0, offset), mode: st.mode & 0o777, ino: st.ino, dev: st.dev }
  } finally {
    closeSync(fd)
  }
}
function localFile(path: string, limit: number): Item | null {
  const raw = localBytes(path, limit)
  if (!raw) return null
  const { data, ...info } = raw
  try {
    return { ...info, text: new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(data) }
  } catch {
    throw blocked()
  }
}

// Each model tool gets a fresh view of the project's exclusion rules. Re-read them at apply time too.
export class Files {
  readonly root: Project
  limited = false
  private scopes = new Map<string, Scope[]>()
  constructor(project: Project) {
    this.root = project
    verifyRoot(project)
  }

  private rules(dir: string): Scope[] {
    const known = this.scopes.get(dir)
    if (known) return known
    const scopes = dir
      ? this.rules(dir.includes('/') ? dir.slice(0, dir.lastIndexOf('/')) : '').slice()
      : []
    for (const local of ['.gitignore', '.alfagenignore']) {
      const content = localFile(join(this.root.path, dir, local), 65536)
      if (!content) continue
      const patterns = content.text.split(/\r?\n/)
      if (patterns.some((p) => p.length > 1024 || (p.match(/\*/g)?.length ?? 0) > 30)) {
        throw new ClientError('Слишком сложные правила исключений. Проверьте файлы ignore.')
      }
      scopes.push({ base: dir ? dir + '/' : '', matcher: ignore().add(patterns) })
    }
    this.scopes.set(dir, scopes)
    return scopes
  }

  private ignored(parent: string, path: string, directory: boolean) {
    return this.rules(parent).some((rule) =>
      rule.matcher.ignores(path.slice(rule.base.length) + (directory ? '/' : ''))
    )
  }

  private resolve(path: string, kind: 'directory' | 'file' | 'asset', createParents = false) {
    verifyRoot(this.root)
    // Validate the same restricted filename and parents. Only this read-only
    // preview path permits a raster image or font extension, never a model tool.
    const rel = filePath(path, kind === 'directory', kind === 'asset')
    let parent = ''
    const parts = rel ? rel.split('/') : []
    for (const [i, part] of parts.entries()) {
      const directory = kind === 'directory' || i < parts.length - 1
      const next = parent ? parent + '/' + part : part
      if (this.ignored(parent, next, directory)) throw blocked()
      const full = join(this.root.path, next)
      const st = lstatSync(full, { throwIfNoEntry: false })
      if (st?.isSymbolicLink()) throw unsafe()
      if (directory) {
        if (st && !st.isDirectory()) throw unsafe()
        if (!st && kind === 'directory') throw new ClientError('Каталог не найден.')
        if (!st && createParents) mkdirSync(full, { mode: 0o755 })
      } else if (st && (!st.isFile() || st.nlink !== 1)) throw unsafe()
      parent = next
    }
    return join(this.root.path, rel)
  }

  read(path: string, key?: string): Item | null {
    const result = localFile(this.resolve(path, 'file'), MAX_FILE)
    if (result) checkText(result.text, key)
    return result
  }
  previewAsset(path: string, key: string) {
    const data = localBytes(this.resolve(path, 'asset'), 5 * 1024 * 1024)?.data
    if (data && ((key && data.includes(key)) || data.includes('PRIVATE KEY-----'))) throw blocked()
    return data
  }

  // Bounded breadth-first traversal. Never descend into hidden, ignored or linked directories.
  *walk(input: string, recursive: boolean, limit = 5000) {
    const queue = [filePath(input, true)]
    let visited = 0
    for (let index = 0; index < queue.length; index++) {
      const dir = queue[index]
      const path = this.resolve(dir, 'directory')
      const entries = readdirSync(path, { withFileTypes: true })
      entries.sort(
        (a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name)
      )
      for (const item of entries) {
        if (++visited > limit) {
          this.limited = true
          return
        }
        if (!allowedName(item.name) || item.isSymbolicLink() || (!item.isFile() && !item.isDirectory()))
          continue
        const next = dir ? dir + '/' + item.name : item.name
        const directory = item.isDirectory()
        if (this.ignored(dir, next, directory) || next.length > 700) continue
        if (!directory) {
          const st = lstatSync(join(path, item.name), { throwIfNoEntry: false })
          if (!st?.isFile() || st.nlink !== 1 || st.size > MAX_FILE) continue
        }
        yield { path: next, directory }
        if (directory && recursive && next.split('/').length < 30) queue.push(next)
      }
    }
  }

  // Only the review and the user-enabled automatic workflow can commit changes.
  commit(path: string, expected: string | null, next: string | null) {
    if (next !== null) checkText(next)
    const current = this.read(path)
    if (fingerprint(current?.text ?? null) !== expected) throw conflict()
    if (next === null) {
      // Only a confirmed undo of an unchanged file newly created by the plugin.
      if (!current) throw conflict()
      const target = this.resolve(path, 'file')
      const st = lstatSync(target)
      if (st.dev !== current.dev || st.ino !== current.ino || st.nlink !== 1) throw conflict()
      unlinkSync(target)
      return
    }
    const target = this.resolve(path, 'file', true)
    const temporary = join(dirname(target), '.alfagen-' + randomUUID() + '.tmp')
    const fd = openSync(
      temporary,
      constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW | constants.O_WRONLY,
      0o600
    )
    let moved = false
    try {
      try {
        writeFileSync(fd, next, 'utf8')
        fchmodSync(fd, current ? current.mode : 0o644 & ~process.umask())
        fsyncSync(fd)
      } finally {
        closeSync(fd)
      }
      this.scopes.clear()
      const latest = this.read(path)
      if (
        fingerprint(latest?.text ?? null) !== expected ||
        latest?.ino !== current?.ino ||
        latest?.dev !== current?.dev ||
        latest?.mode !== current?.mode
      )
        throw conflict()
      if (current) {
        renameSync(temporary, target)
        moved = true
      } else {
        // link refuses an existing target even if one arrived after the check.
        linkSync(temporary, target)
      }
    } finally {
      if (!moved) {
        try {
          const parent = path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : ''
          if (this.resolve(parent, 'directory') === dirname(temporary)) unlinkSync(temporary)
        } catch {
          /* Never follow a changed directory during cleanup. */
        }
      }
    }
  }
}
