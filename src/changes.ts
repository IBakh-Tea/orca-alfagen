import { structuredPatch } from '../vendor/diff.mjs'
import { ClientError } from './api.ts'
import { checkText, conflict, Files, fingerprint } from './files.ts'
import { bytes } from './protocol.ts'
import type { Change, Operation, Project, Review } from './protocol.ts'
import { filePath } from './projects.ts'
import { inspectReact } from './core-ds.ts'

const limit = 48 * 1024
const bad = () => new ClientError('Не удалось проверить правку. Сформируйте её заново.')
const normalize = (s: string) => s.replace(/\r\n/g, '\n')

function replay(source: string, operation: Operation, undo = false) {
  const { offset } = operation
  const expected = undo ? operation.after : operation.before
  const replacement = undo ? operation.before : operation.after
  if (
    typeof expected !== 'string' ||
    typeof replacement !== 'string' ||
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    offset > source.length ||
    !source.startsWith(expected, offset)
  )
    throw bad()
  return source.slice(0, offset) + replacement + source.slice(offset + expected.length)
}

export class Draft {
  readonly original: string | null
  readonly path: string
  private edits: Operation[] = []
  private observed: string[] = []
  text: string

  constructor(path: string, original: string | null) {
    this.original = original
    this.path = path
    this.text = original ?? ''
  }

  get changed() {
    return this.original !== this.text && this.edits.length > 0
  }

  read(start: number, end?: number) {
    const lines = normalize(this.text).split('\n')
    if (
      !Number.isInteger(start) ||
      start < 1 ||
      start > lines.length ||
      (end !== undefined && (!Number.isInteger(end) || end < start))
    )
      throw new ClientError('Проверьте диапазон строк.')
    const last = Math.min(end ?? lines.length, lines.length, start + 199)
    let selected = lines.slice(start - 1, last).join('\n')
    if (selected.length > 16000) {
      const breakAt = selected.lastIndexOf('\n', 16000)
      if (breakAt <= 0) throw new ClientError('Слишком длинная строка. Выберите другой диапазон.')
      selected = selected.slice(0, breakAt)
    }
    const through = start + selected.split('\n').length - 1
    this.observed.push(selected)
    return {
      path: this.path,
      start_line: start,
      end_line: through,
      total_lines: lines.length,
      content: selected
    }
  }

  create(content: string, key: string) {
    if (this.original !== null || this.edits.length)
      throw new ClientError('Файл уже существует. Воспользуйтесь edit_file.')
    this.add({ offset: 0, before: '', after: content }, key)
    this.observed.push(content)
  }

  replace(find: string, replacement: string, key: string) {
    const eol = this.text.includes('\r\n') ? '\r\n' : '\n'
    const before = normalize(find).replace(/\n/g, eol)
    const after = normalize(replacement).replace(/\n/g, eol)
    if ((!before && this.text !== '') || before === after)
      throw new ClientError('Укажите уникальный изменяемый фрагмент и отличающуюся замену.')
    if (!this.observed.some((text) => text.includes(normalize(before))))
      throw new ClientError('Сначала прочитайте изменяемые строки через read_file.')
    const offset = this.text.indexOf(before)
    if (offset < 0 || this.text.lastIndexOf(before) !== offset) {
      throw new ClientError(
        'Фрагмент не найден или неоднозначен. Прочитайте файл и добавьте уникальный контекст.'
      )
    }
    this.add({ offset, before, after }, key)
    this.observed.push(normalize(after))
  }

  private add(operation: Operation, key: string) {
    const next = replay(this.text, operation)
    checkText(next, key)
    if (!next.trim() && this.original !== null)
      throw new ClientError('Нельзя удалить всё содержимое файла.')
    if (this.edits.length >= 30 || bytes([...this.edits, operation]) > limit) {
      throw new ClientError('Слишком много изменений для одного файла. Предложите меньшую правку.')
    }
    this.edits.push(operation)
    this.text = next
  }

  review(): Review {
    if (!this.changed) throw bad()
    const result = structuredPatch(
      this.path,
      this.path,
      this.original ?? '',
      this.text,
      undefined,
      undefined,
      { context: 3, maxEditLength: 6000, timeout: 350 }
    )
    if (!result) throw new ClientError('Слишком большая разница. Разбейте задачу на части.')
    let added = 0,
      removed = 0
    const lines: string[] = []
    for (const hunk of result.hunks) {
      lines.push(
        '@@ -' + hunk.oldStart + ',' + hunk.oldLines + ' +' + hunk.newStart + ',' + hunk.newLines + ' @@'
      )
      for (const line of hunk.lines) {
        if (line.startsWith('+')) added++
        if (line.startsWith('-')) removed++
        lines.push(line.replace(/\r$/, ''))
      }
    }
    const change = {
      path: this.path,
      original: fingerprint(this.original),
      proposed: fingerprint(this.text)!,
      edits: this.edits
    }
    return { change, patch: lines.join('\n'), added, removed }
  }
}

// Compute and verify the whole change before any write, including automatic batches.
export function prepareChange(project: Project, change: Change, undo: boolean) {
  if (
    !change ||
    !Array.isArray(change.edits) ||
    !change.edits.length ||
    change.edits.length > 30 ||
    bytes(change.edits) > limit ||
    typeof undo !== 'boolean'
  )
    throw bad()
  const path = filePath(change.path)
  const files = new Files(project)
  const current = files.read(path)?.text ?? null
  const expected = undo ? change.proposed : change.original
  if (fingerprint(current) !== expected) throw conflict()
  const operations = undo ? change.edits.slice().reverse() : change.edits
  let next = current ?? ''
  for (const operation of operations) next = replay(next, operation, undo)
  if (undo && change.original === null) {
    if (next !== '' || current === null || change.edits[0].before !== '') throw bad()
    return { path, expected, next: null, current }
  } else {
    if (fingerprint(next) !== (undo ? change.original : change.proposed)) throw bad()
    if (!undo) {
      checkText(next)
      const issue = inspectReact(path, next).findings[0]
      if (issue)
        throw new ClientError('Core DS · ' + path + ' · строка ' + issue.line + '. ' + issue.message)
    }
    return { path, expected, next, current }
  }
}

export function applyChange(project: Project, change: Change, undo: boolean) {
  const { path, expected, next } = prepareChange(project, change, undo)
  new Files(project).commit(path, expected, next)
}
