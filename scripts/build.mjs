// Production assets embedded in the installed plugin. Build tools never run in the panel.
import { createRequire } from 'node:module'
import { readFileSync, writeFileSync, readdirSync } from 'node:fs'
import { delimiter, resolve, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
const require = createRequire(import.meta.url)
const { build } = require('esbuild')
const base = fileURLToPath(new URL('../', import.meta.url))
process.chdir(base)
const manifest = JSON.parse(readFileSync('orca-plugin.json', 'utf8'))
if (manifest.version !== JSON.parse(readFileSync('package.json', 'utf8')).version)
  throw Error('Mismatch between package.json and orca-plugin.json versions')
const paths = (process.env.NODE_PATH || '').split(delimiter).filter(Boolean)
const common = {
  bundle: true,
  minify: true,
  charset: 'utf8',
  metafile: true,
  legalComments: 'inline',
  logLevel: 'error',
  nodePaths: paths,
  define: { 'process.env.NODE_ENV': '"production"' }
}
const parser = await build({
  ...common,
  stdin: { contents: "export {parse} from '@babel/parser'", resolveDir: base, loader: 'js' },
  platform: 'node',
  format: 'esm',
  target: 'node20',
  outfile: 'vendor/jsx-parser.mjs'
})
if (process.argv.includes('--parser')) process.exit(0)
// Preserve comments and user-defined keys in the ACP provider list. DSH
// configuration is data only. No plugin or expression from a profile is executed.
const yamlBuild = await build({
  ...common,
  stdin: {
    contents: "export {parseDocument,isMap,isSeq,isAlias,visit} from 'yaml'",
    resolveDir: base,
    loader: 'js'
  },
  platform: 'neutral',
  format: 'esm',
  target: 'node20',
  outfile: 'vendor/dsh-yaml.mjs'
})
// Self-contained so the helper can finish when Orca unloads the old worker.
await build({
  ...common,
  entryPoints: ['src/install-main.ts'],
  platform: 'node',
  format: 'esm',
  target: 'node18',
  outfile: 'src/installer.mjs'
})
const { inspectReact } = await import('../src/core-ds.ts')
for (const file of readdirSync('ui').filter((file) => file.endsWith('.tsx'))) {
  const analysis = inspectReact(file, readFileSync(join('ui', file), 'utf8'))
  if (!analysis.core || analysis.findings.length)
    throw Error('Core DS validation failed for ' + file + ' ' + JSON.stringify(analysis.findings))
  console.log('Core DS OK', file)
}
const ui = await build({
  ...common,
  entryPoints: ['ui/panel.tsx'],
  platform: 'browser',
  format: 'iife',
  jsx: 'automatic',
  jsxImportSource: 'react',
  target: 'chrome120',
  // Keep multiline CSS in dependency strings escaped in the generated JS.
  supported: { 'template-literal': false },
  outfile: 'src/panel.js',
  tsconfigRaw: { compilerOptions: { jsx: 'react-jsx', jsxImportSource: 'react' } },
  plugins: [
    {
      name: 'scope-core-dark',
      setup(ctx) {
        ctx.onLoad({ filter: /core-components-themes\/dark\.css$/ }, ({ path }) => ({
          contents: readFileSync(path, 'utf8').replace(/:root\b/g, ':root.dark'),
          loader: 'css',
          resolveDir: dirname(path)
        }))
      }
    }
  ]
})
const packages = new Map()
const all = [parser, yamlBuild, ui].flatMap((b) => Object.keys(b.metafile.inputs))
for (const file of all) {
  const match = resolve(file).match(/^(.*\/node_modules\/(?:@[^/]+\/)?[^/]+)\//)
  if (!match) continue
  const root = match[1]
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
  const name = pkg.name + '@' + pkg.version
  if (packages.has(name)) continue
  const license = readdirSync(root).find((s) =>
    /^(?:license|licence|copying)(?:\.(?:md|txt))?$/i.test(s)
  )
  const source = pkg.name.startsWith('@alfalab/core-components')
    ? 'https://github.com/core-ds/core-components · see core-ds.LICENSE'
    : pkg.name.startsWith('@alfalab/icons-')
      ? 'https://github.com/core-ds/icons'
      : pkg.repository?.url || pkg.homepage || 'https://www.npmjs.com/package/' + pkg.name
  packages.set(
    name,
    [
      name + ' · ' + pkg.license,
      license ? readFileSync(join(root, license), 'utf8').replace(/\r\n?/g, '\n').trim() : source
    ].join('\n')
  )
}
const list = [...packages.keys()].sort()
writeFileSync(
  'vendor/THIRD_PARTY.txt',
  list.map((k) => packages.get(k)).join('\n\n-----------------\n\n') + '\n'
)
const core = list.filter((s) => s.startsWith('@alfalab/core-components-'))
if (core.length < 8 || !all.some((s) => s.includes('core-components-themes/dark.css')))
  throw Error('Missing Core DS assets')
console.log('Bundled libraries:', list.length, 'Core DS packages:', core.length)
console.log(
  'Output:',
  Object.entries(ui.metafile.outputs).map(([p, item]) => p + ' ' + item.bytes + ' B')
)
