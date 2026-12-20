import { parse } from '../vendor/jsx-parser.mjs'
import { Files } from './files.ts'
import type { Audit, Finding, Project } from './protocol.ts'

export const coreRules = [
  'For React UI use the official Alfa-Bank Core DS @alfalab/core-components (https://core-ds.github.io/core-components/master/) and @alfalab/icons-glyph. This applies to every new or edited React component.',
  'Check existing package imports and local wrappers. Use actual Core components, e.g. import { Button } from "@alfalab/core-components/button"; Input from its input subpath via named import, Checkbox, Select, Textarea, Switch, Typography.Text and Typography.Title. Match the installed API. Do not fetch external assets.',
  'No native HTML controls, hand-rolled clickable divs, inline icons or other UI kits. Semantic layout containers, code blocks and project components composed from Core DS are fine. Do not add a dummy import, bypass the audit, change tests to hide a failure, or pretend a package is installed.',
  'Use audit_core_ds to inspect existing React UI when asked to audit the project. Its report is local static analysis, not a guarantee of runtime behavior. Fix any reported issues in your proposed files before finishing.'
].join('\n')
const native: Record<string, string> = {
  button: 'Button или IconButton',
  input: 'Input, Checkbox или Radio',
  textarea: 'Textarea',
  select: 'Select',
  option: 'Select',
  optgroup: 'Select',
  datalist: 'InputAutocomplete',
  a: 'Link',
  label: 'FormControl или Typography.Text',
  progress: 'ProgressBar',
  meter: 'ProgressBar',
  dialog: 'Modal',
  details: 'Accordion',
  summary: 'Accordion',
  h1: 'Typography.Title',
  h2: 'Typography.Title',
  h3: 'Typography.Title',
  h4: 'Typography.Title',
  h5: 'Typography.Title',
  h6: 'Typography.Title',
  p: 'Typography.Text',
  table: 'Table',
  hr: 'Divider',
  svg: '@alfalab/icons-glyph'
}
const approved =
  /^@alfalab\/(?:core-components(?:-[\w-]+)?|icons-(?:glyph|logotype|illustration|rocky))(?:\/|$)/
const foreign =
  /^(?:@(?:mui|material-ui|chakra-ui|mantine|radix-ui|headlessui|ant-design|blueprintjs|fluentui|nextui-org|heroui|arco-design|fortawesome|carbon|atlaskit|nextui|adobe|react-spectrum)\/|(?:antd|antd-mobile|react-bootstrap|bootstrap|semantic-ui-react|react-select|lucide-react|react-icons|primereact|reactstrap|react-native-paper|evergreen-ui|shadcn|rsuite)(?:\/|$))/
const controlName =
  /(?:Button|Input|Checkbox|Radio|Switch|Menu|Select|Textarea|TextField|Slider|Link|Tooltip|Modal|Dropdown|Pagination|Table|Calendar|DatePicker|Tabs|Accordion|Dialog|Chip|Tag)$/
const sourceFile = /\.[cm]?[jt]sx?$/i
type Node = {
  type: string
  loc?: { start: { line: number } }
  name?: string | Node
  value?: unknown
  source?: Node
  object?: Node
  property?: Node
  local?: Node
  init?: Node
  id?: Node
  callee?: Node
  specifiers?: Node[]
  attributes?: Node[]
  arguments?: Node[]
  properties?: Node[]
  tag?: Node
  expression?: Node
  declaration?: Node
  openingElement?: Node
  importKind?: string
  children?: Node[]
}
function name(node?: Node): string {
  if (!node) return ''
  if (typeof node.name === 'string') return node.name
  if (typeof node.value === 'string') return node.value
  if (
    node.type === 'TSAsExpression' ||
    node.type === 'TSSatisfiesExpression' ||
    node.type === 'JSXExpressionContainer'
  )
    return name(node.expression)
  if (node.type === 'JSXMemberExpression' || node.type === 'MemberExpression')
    return name(node.object) + '.' + name(node.property)
  if (node.type === 'JSXOpeningElement' && typeof node.name === 'object') return name(node.name)
  return ''
}
function* nodes(root: Node) {
  const stack = [root]
  while (stack.length) {
    const current = stack.pop()!
    yield current
    for (const entry of Object.values(current)) {
      if (Array.isArray(entry)) {
        for (const item of entry) if (item && typeof item.type === 'string') stack.push(item)
      } else if (entry && typeof entry === 'object' && 'type' in entry) stack.push(entry as Node)
    }
  }
}

export function inspectReact(path: string, text: string) {
  const findings: Finding[] = []
  let react = false
  let core = false
  const report = () => ({ react, core, findings })
  if (!sourceFile.test(path) || /\.d\.[cm]?ts$/i.test(path)) return report()
  const jsx = /\.[jt]sx$/i.test(path)
  if (
    !jsx &&
    !/<[a-zA-Z>]|createElement|jsx(?:s|DEV)?\s*\(|styled[.(]|react\/jsx|@alfalab\/core-components/.test(
      text
    )
  )
    return report()
  let ast: Node
  try {
    ast = parse(text, {
      sourceType: 'unambiguous',
      attachComment: false,
      allowReturnOutsideFunction: true,
      plugins: [
        'decorators-legacy',
        ...(/\.[cm]?tsx?$/i.test(path) ? ['typescript'] : []),
        ...(!/\.[cm]?ts$/i.test(path) ? ['jsx'] : [])
      ]
    }) as Node
  } catch (e) {
    if (jsx || /(?:from\s+['"]react|<[A-Za-z][\w.:-]*[^<>\n]*\/?>)/.test(text)) {
      react = true
      findings.push({
        path,
        line: (e as { loc?: { line: number } }).loc?.line || 1,
        message: 'Ошибка синтаксиса. Не удалось проверить React-код.'
      })
    }
    return report()
  }
  const sources = new Map<string, string>()
  const aliases = new Map<string, string>()
  const factories = new Set([
    'React.createElement',
    'createElement',
    'jsx',
    'jsxs',
    '_jsx',
    '_jsxs',
    'jsxDEV',
    '_jsxDEV'
  ])
  const styled = new Set(['styled'])
  const add = (node: Node, message: string) => {
    const line = node.loc?.start.line ?? 1
    if (findings.length < 100 && !findings.some((f) => f.line === line && f.message === message))
      findings.push({ path, line, message })
  }
  for (const node of nodes(ast)) {
    if (node.type === 'ImportDeclaration' && node.importKind !== 'type') {
      const source = name(node.source)
      for (const spec of node.specifiers || []) {
        if (spec.importKind === 'type') continue
        const local = name(spec.local)
        sources.set(local, source)
        const imported = name((spec as Node & { imported?: Node }).imported)
        if (
          (source === 'react' && imported === 'createElement') ||
          (/^react\/jsx(-dev)?-runtime$/.test(source) && /^jsx(s|DEV)?$/.test(imported))
        )
          factories.add(local)
        if (source === 'react') factories.add(local + '.createElement')
        if (['@emotion/styled', 'styled-components'].includes(source)) styled.add(local)
      }
    }
    if (
      node.type === 'VariableDeclarator' &&
      node.id?.type === 'Identifier' &&
      Object.hasOwn(native, name(node.init))
    )
      aliases.set(name(node.id), name(node.init))
    if (
      node.type === 'VariableDeclarator' &&
      node.init?.type === 'CallExpression' &&
      name(node.init.callee) === 'require'
    ) {
      const source = name(node.init.arguments?.[0])
      if (node.id?.type === 'ObjectPattern')
        for (const prop of node.id.properties || []) {
          const local = name(prop.value as Node)
          sources.set(local, source)
          const imported = name((prop as Node & { key?: Node }).key)
          if (
            (source === 'react' && imported === 'createElement') ||
            (/^react\/jsx(-dev)?-runtime$/.test(source) && /^jsx(s|DEV)?$/.test(imported))
          )
            factories.add(local)
        }
      else {
        sources.set(name(node.id), source)
        if (source === 'react') factories.add(name(node.id) + '.createElement')
      }
    }
  }
  let composed = false
  let visibleText: Node | undefined
  for (const node of nodes(ast)) {
    let tag = ''
    let attrs: Node[] = []
    if (node.type === 'JSXElement' || node.type === 'JSXFragment') {
      const wrapper = name(node.openingElement)
      if (node.type === 'JSXFragment') react = true
      if (!['code', 'pre', 'kbd', 'samp'].includes(wrapper)) {
        for (const child of node.children || []) {
          if (child.type === 'JSXText' && String(child.value).trim()) visibleText = child
          if (
            child.type === 'JSXExpressionContainer' &&
            child.expression &&
            [
              'StringLiteral',
              'NumericLiteral',
              'Identifier',
              'MemberExpression',
              'TemplateLiteral'
            ].includes(child.expression.type) &&
            !/(?:^|\.)children$/.test(name(child.expression))
          )
            visibleText = child
        }
      }
    }
    if (node.type === 'JSXOpeningElement') {
      react = true
      tag = name(node)
      attrs = node.attributes || []
    } else if (
      node.type === 'CallExpression' &&
      factories.has(name(node.callee)) &&
      node.arguments?.length
    ) {
      react = true
      tag = name(node.arguments[0])
      attrs = node.arguments[1]?.properties || []
      if (!['code', 'pre', 'kbd', 'samp'].includes(tag) && node.arguments[2]?.type === 'StringLiteral')
        visibleText = node
    } else if (node.type === 'TaggedTemplateExpression' && styled.has(name(node.tag).split('.')[0])) {
      tag = name(node.tag).split('.')[1] || ''
      react = true
    } else if (
      node.type === 'CallExpression' &&
      styled.has(name(node.callee)) &&
      node.arguments?.[0]?.type === 'StringLiteral'
    ) {
      tag = name(node.arguments[0])
      react = true
    } else continue
    tag = aliases.get(tag) || tag
    const base = tag.split('.')[0]
    const source = sources.get(base) || ''
    if (Object.hasOwn(native, tag)) {
      add(node, 'Замените <' + tag + '> на ' + native[tag] + ' из Core DS.')
      continue
    }
    if (approved.test(source)) {
      core = true
      composed = true
      continue
    }
    if (
      foreign.test(source) ||
      (source && !/^(?:\.|@\/|~\/|#|src\/)/.test(source) && controlName.test(tag))
    ) {
      add(node, 'Компонент ' + tag.slice(0, 72) + ' из другой UI-библиотеки. Используйте Core DS.')
      continue
    }
    if (/^[A-Z]/.test(base) && !['React', 'Fragment', 'Suspense', 'StrictMode'].includes(base))
      composed = true
    if (/^[a-z]/.test(tag)) {
      for (const attr of attrs) {
        const prop =
          typeof attr.name === 'object' ? name(attr.name) : name((attr as Node & { key?: Node }).key)
        const value = attr.value as Node | undefined
        if (
          /^on(?:Click|DoubleClick|MouseDown|PointerDown|KeyDown|KeyUp|TouchStart)$/.test(prop) ||
          (prop === 'role' &&
            /^(?:button|switch|textbox|checkbox|radio|combobox|tab|link|slider)$/.test(
              name(value) || name(value?.expression)
            ))
        ) {
          add(
            node,
            'Самодельный элемент управления. Используйте Button, Link или другой компонент Core DS.'
          )
        }
        if (prop === 'dangerouslySetInnerHTML')
          add(node, 'Вставка HTML обходит проверку компонентов. Используйте JSX и Core DS.')
      }
    }
  }
  if (react && !composed && visibleText && !findings.length)
    add(visibleText, 'Оформите текст через Typography.Text из Core DS.')
  findings.sort((a, b) => a.line - b.line)
  return report()
}

// No module from the project is imported or evaluated. Report paths, lines and
// diagnostics only. Cap traversal and yield regularly to support cancellation.
export async function auditProject(
  project: Project,
  key: string,
  signal: AbortSignal,
  dir = ''
): Promise<Audit> {
  const files = new Files(project)
  const report: Audit = {
    scanned: 0,
    react: 0,
    core: 0,
    affected: 0,
    skipped: 0,
    issueCount: 0,
    limited: false,
    findings: []
  }
  let size = 0
  for (const entry of files.walk(dir, true, 18000)) {
    signal.throwIfAborted()
    if (entry.directory || !sourceFile.test(entry.path) || /\.d\.[cm]?ts$/i.test(entry.path)) continue
    if (report.scanned >= 2200 || size >= 32 * 1024 * 1024) {
      report.limited = true
      break
    }
    if (report.scanned % 16 === 0) await new Promise<void>((resolve) => setImmediate(resolve))
    let source
    try {
      source = files.read(entry.path, key)
    } catch {
      report.skipped++
      continue
    }
    if (!source) continue
    size += Buffer.byteLength(source.text)
    report.scanned++
    const { react, core, findings } = inspectReact(entry.path, source.text)
    if (react) report.react++
    if (core) report.core++
    if (findings.length) report.affected++
    report.issueCount += findings.length
    if (report.findings.length < 80)
      report.findings.push(...findings.slice(0, 80 - report.findings.length))
  }
  report.limited ||= files.limited
  signal.throwIfAborted()
  return report
}
