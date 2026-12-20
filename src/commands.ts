import { lstatSync, realpathSync } from 'node:fs'
import { join, sep } from 'node:path'
import { ClientError } from './api.ts'
import { Files, checkText } from './files.ts'
import type { Command, Project } from './protocol.ts'

// This is an argv grammar, not a shell parser. The visible string and the executed
// arguments have a single representation. Only check commands may be remembered.
const invalid = () =>
  new ClientError(
    'Нужна одна команда без оболочки, секретов и внешних путей. Например, npm test или node --test.'
  )
const script =
  /^(?:test|check|lint|typecheck|type-check|build|verify|validate|ci|coverage|unit|integration|e2e|format:check)(?:[:_-][a-z0-9][a-z0-9._:-]*)?$/i
const unsafeFlag =
  /^(?:--?(?:eval|exec|require|import|(?:experimental-)?loader|config-file|prefix|cwd|chdir|dir|directory|global|install|watch(?:all)?|fix|update(?:snapshot)?|output(?:-file)?|debug|inspect(?:-brk|-port)?|shell|script-shell|userconfig|root|rootdir|work-tree|git-dir|env-file(?:-if-exists)?|test-reporter-destination|redirect-warnings|diagnostic-dir|report-directory|user-data-dir)|-[ecCr])(?:=|$)/i
const sensitive =
  /(?:password|passwd|secret|token|credential|private[-_]?key|api[-_]?key|authorization|\.pem\b|\.key\b|\.env\b|id_rsa|id_ed25519|\.p12\b)/i
const unsupported = () =>
  new ClientError(
    'Команда недоступна. Можно запускать тесты, сборку, проверку типов, линтер, проектные скрипты или локальную диагностику.'
  )
const js = new Set(['npm', 'pnpm', 'yarn', 'bun'])
const python = new Set(['python', 'python3'])
const localTool =
  /^\.\/(?:node_modules\/\.bin\/(jest|vitest|eslint|tsc|prettier|biome)|\.venv\/bin\/(pytest|ruff|mypy))$/
const executables = new Set([
  'pytest',
  'py.test',
  'jest',
  'vitest',
  'eslint',
  'tsc',
  'ruff',
  'mypy',
  'prettier',
  'biome',
  'gradle',
  './gradlew',
  'mvn',
  './mvnw',
  'dotnet',
  'swift',
  'make',
  'cargo',
  'go',
  'deno',
  'node',
  'ruby',
  'php',
  'git',
  'ls',
  'pwd',
  'java',
  'javac',
  'rustc',
  ...python,
  ...js
])

function classify(args: string[]): boolean {
  const [bin, first = '', second = '', ...rest] = args
  const one = args.length === 2
  if (!executables.has(bin)) throw unsupported()
  if (one && first === '--version' && !bin.startsWith('.')) return false
  if (js.has(bin)) {
    const name = first === 'run' ? second : first
    if (first === 'ci' || first === 'install') throw unsupported()
    if (
      !/^[\w][\w:.-]*$/.test(name) ||
      /(?:^|[:_-])(?:install|i|ci:install|add|publish|release|deploy|push|remove|delete|reset|uninstall|update|clean|exec|dlx|login|link|unlink|pack|postinstall)(?:$|[:_-])/i.test(
        name
      )
    )
      throw unsupported()
    if (
      first === 'run' ||
      first === 'test' ||
      first === 't' ||
      ((bin === 'pnpm' || bin === 'yarn') && script.test(name))
    ) {
      return (
        (script.test(name) || name === 't') &&
        !args
          .slice(first === 'run' ? 2 : 1)
          .some((arg) => /^(?:--?w|--workspace|--filter|--recursive|-r)$/.test(arg))
      )
    }
    throw unsupported()
  }
  if (bin === 'node') {
    if (first === '--test' || (first === '--check' && second && !rest.length)) return true
    if (/^(?:\.\/)?[^-].*\.(?:[mc]?[jt]s)$/.test(first)) return false
  }
  if (python.has(bin)) {
    if (first === '-m' && /^(?:pytest|unittest|compileall|py_compile|ruff|mypy)$/.test(second))
      return true
    if (first && !first.startsWith('-') && first.endsWith('.py')) return false
  }
  if (['pytest', 'py.test', 'mypy', 'jest', 'eslint'].includes(bin)) return true
  if (bin === 'vitest' && (first === 'run' || first === '--run' || !first)) return true
  if (bin === 'tsc' && (args.includes('--noEmit') || args.includes('--build') || !first)) return true
  if (bin === 'prettier' && ['--check', '--list-different'].includes(first)) return true
  if ((bin === 'biome' || bin === 'ruff') && ['check', 'lint'].includes(first)) return true
  if (bin === 'go' && ['test', 'vet', 'build'].includes(first)) return true
  if (bin === 'cargo' && ['test', 'check', 'build', 'clippy', 'bench'].includes(first)) return true
  if (bin === 'deno' && ['test', 'check', 'lint'].includes(first)) return true
  if (bin === 'swift' && ['test', 'build'].includes(first)) return true
  if (bin === 'dotnet' && ['test', 'build'].includes(first)) return true
  if (
    ['make', 'gradle', './gradlew', 'mvn', './mvnw'].includes(bin) &&
    first &&
    args
      .slice(1)
      .every(
        (arg) =>
          /^(?:test|check|build|compile|verify|validate|lint|typecheck|integration[-:]test|testClasses|assemble|classes|package|--no-daemon|-q|--quiet|--offline|--stacktrace|--info)$/.test(
            arg
          ) || /^:?[a-zA-Z0-9_:-]+:(?:test|check|build|lint)$/.test(arg)
      )
  )
    return true
  if (
    bin === 'git' &&
    /^(?:status(?: --(?:short|branch|porcelain)| -s| -sb)?|diff (?:--stat|--name-only|--check)|branch --show-current|rev-parse --short HEAD)$/.test(
      args.slice(1).join(' ')
    )
  )
    return false
  if ((bin === 'pwd' && !first) || (bin === 'ls' && (!first || (one && /^-[lht]+$/.test(first)))))
    return false
  if (bin === 'go' && first === 'run' && second && !second.startsWith('-')) return false
  if (bin === 'cargo' && first === 'run') return false
  if (
    ((bin === 'ruby' && first.endsWith('.rb')) || (bin === 'php' && first.endsWith('.php'))) &&
    !first.startsWith('-')
  )
    return false
  throw unsupported()
}

export function prepareCommand(value: unknown, key: string, reason: unknown = ''): Command {
  if (
    typeof value !== 'string' ||
    value.length > 360 ||
    !/^[\p{L}\p{N} _.:=@+/-]+$/u.test(value) ||
    (key && value.includes(key)) ||
    sensitive.test(value)
  )
    throw invalid()
  const command = value.trim().replace(/ +/g, ' ')
  const args = command.split(' ')
  const local = localTool.exec(args[0])
  if (local) args[0] = local[1] || local[2]
  if (
    args.length > 32 ||
    args.some((arg) => {
      if (
        arg.length > 180 ||
        !arg ||
        unsafeFlag.test(arg) ||
        /^-[^=]*\//.test(arg) ||
        /^-[a-zA-Z]?\.\./.test(arg) ||
        /^(?:--(?:write|save|upload|publish|force|allow-all|allow-run|allow-net|disable-sandbox)|-u)(?:=|$)/.test(
          arg
        )
      )
        return true
      // Allow relative ./paths and Go's ./... package selector.
      return arg
        .split('=')
        .some(
          (part) =>
            !part ||
            part.startsWith('/') ||
            part.includes('//') ||
            part.includes(':/') ||
            part.split('/').some((s) => s.startsWith('.') && s !== '.' && s !== '...')
        )
    })
  )
    throw invalid()
  checkText(command, key)
  let purpose = ''
  if (typeof reason === 'string' && reason && reason.length <= 180 && !/[\n\r]/.test(reason)) {
    try {
      checkText(reason, key)
      if (!reason.includes(key)) purpose = reason.trim()
    } catch {}
  }
  return { command, check: classify(args), purpose }
}

export function verification(value: unknown, key: string): Command {
  const plan = prepareCommand(value, key)
  if (!plan.check)
    throw new ClientError(
      'Для повтора выберите команду проверки, например npm test, pnpm run lint или python3 -m pytest.'
    )
  return plan
}

function present(project: Project, path: string) {
  const stat = lstatSync(join(project.path, path), { throwIfNoEntry: false })
  return !!stat && stat.isFile() && stat.nlink === 1
}

export function requireLocalProject(project: Project, plan: Command) {
  const [bin, arg] = plan.command.split(' ')
  if (localTool.test(bin)) {
    try {
      const file = realpathSync.native(join(project.path, bin))
      if (file.startsWith(project.path + sep) && lstatSync(file).isFile()) return
    } catch {}
    throw new ClientError('В выбранном проекте нет этой локальной программы проверки.')
  }
  if (arg === '--version') return
  if (js.has(bin) && !(bin === 'bun' && arg === 'test') && !present(project, 'package.json'))
    throw new ClientError('В выбранном проекте нет обычного package.json. Выберите папку со скриптами.')
  if (bin.startsWith('./') && !present(project, bin))
    throw new ClientError('В проекте нет локального файла запуска.')
  if (bin === 'git' && !lstatSync(join(project.path, '.git'), { throwIfNoEntry: false }))
    throw new ClientError('Выберите корневую папку репозитория Git.')
}

// Read only local, visible configuration. Suggestions do not grant any permission.
export function suggestCheck(project: Project, key: string, changed: string[] = []): Command | null {
  try {
    const files = new Files(project)
    const pkg = files.read('package.json', key)
    if (pkg) {
      const { scripts } = JSON.parse(pkg.text)
      const pm = present(project, 'pnpm-lock.yaml')
        ? 'pnpm'
        : present(project, 'yarn.lock')
          ? 'yarn'
          : present(project, 'bun.lock') || present(project, 'bun.lockb')
            ? 'bun'
            : 'npm'
      for (const name of ['test', 'test:unit', 'check', 'typecheck', 'lint', 'build']) {
        if (
          typeof scripts?.[name] === 'string' &&
          scripts[name].trim() &&
          !scripts[name].includes('no test specified')
        )
          return verification(pm + (name === 'test' ? ' test' : ' run ' + name), key)
      }
    }
  } catch {}
  try {
    for (const [file, command] of [
      ['go.mod', 'go test ./...'],
      ['Cargo.toml', 'cargo test'],
      ['pytest.ini', 'python3 -m pytest'],
      ['pyproject.toml', 'python3 -m pytest'],
      ['gradlew', './gradlew test'],
      ['mvnw', './mvnw test'],
      ['pom.xml', 'mvn test'],
      ['Package.swift', 'swift test']
    ])
      if (present(project, file)) return verification(command, key)
    if (changed.some((p) => /(?:^|\/)(?:test\/|test-|.*\.(?:test|spec)\.)[^/]*[mc]?js$/.test(p)))
      return verification('node --test', key)
    if (changed.some((p) => /(?:^|\/)(?:test_.*|.*_test)\.py$/.test(p)))
      return verification('python3 -m pytest', key)
    if (changed.length !== 1 || /\s/.test(changed[0]) || changed[0].startsWith('-')) return null
    if (/\.[mc]?js$/.test(changed[0])) return verification('node --check ' + changed[0], key)
    if (changed[0].endsWith('.py')) return verification('python3 -m py_compile ' + changed[0], key)
  } catch {}
  return null
}
