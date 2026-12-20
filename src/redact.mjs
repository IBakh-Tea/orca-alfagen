import { stripVTControlCharacters } from 'node:util'

// Apply before terminal display, and again in the worker with the actual credential.
// Treat a line with a credential as private, including all of its remaining fields.
export function redact(text, root, home, key = '') {
  let safe = stripVTControlCharacters(text)
    .replace(/\r\n?/g, '\n')
    .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, '')
  if (key) safe = safe.replaceAll(key, '[скрыто]')
  if (root) safe = safe.replaceAll(root, '.')
  if (home) safe = safe.replaceAll(home, '~')
  // An incomplete private key block, e.g. after tail truncation, is also unsafe.
  if (/-----\s*(?:BEGIN|END) [^-\n]{0,40}PRIVATE KEY/i.test(safe))
    return '[Вывод скрыт. Обнаружен закрытый ключ.]'
  return safe
    .split('\n')
    .map((line) =>
      /(?:authorization|set-cookie|cookie|(?:password|passwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|credential|session[_-]?id)["']?\s*[:=]|(?:bearer|basic)\s+[\w.+/=-]{4,}|:\/\/[^/\s:]{1,80}:[^@\s/]{1,180}@|\b(?:ghp_|github_pat_|sk-(?:proj-)?|xox[baprs]-|AKIA|glpat-)[\w-]{10,}|\beyJ[\w-]{8,}\.[\w-]+\.[\w-]+)/i.test(
        line
      )
        ? '[Строка скрыта]'
        : line
    )
    .join('\n')
}
