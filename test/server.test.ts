import { test, assert } from 'orca/testing'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, realpathSync, rmSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { identity } from '../src/projects.ts'
import {
  cwdProcesses,
  localSockets,
  locate,
  selectSocket,
  stillOwned,
  serverStopped
} from '../src/server.ts'
import { serverProof, webConfig, webOptions } from '../src/web-config.ts'
import type { Project, WebConfig } from '../src/protocol.ts'

const key = 'temporary-server-key'
const auto: WebConfig = {
  target: 'http://localhost:5173/profile#demo',
  server: 'npm run dev',
  autoPort: true,
  viewport: 'both',
  expected: '',
  scenario: '',
  interactive: false
}
async function fixture(fn: (p: Project) => unknown) {
  const path = mkdtempSync(join(realpathSync(tmpdir()), 'alfagen-проект тест-'))
  writeFileSync(join(path, 'package.json'), JSON.stringify({ scripts: { dev: 'vite' } }))
  const p = { path, identity: identity(path), workspace: 'local-workspace' }
  try {
    await fn(p)
  } finally {
    rmSync(path, { recursive: true, force: true })
  }
}
test('automatic server selection requires an existing script and scopes its permission to this project and manifest', () =>
  fixture((p) => {
    const proof = serverProof(p, key, auto.server!)
    const configured = webConfig(p, key, { ...auto, serverProof: proof })
    assert.equal(configured.serverProof, proof)
    assert(!webConfig(p, key, auto).serverProof)
    assert.throws(() => webConfig(p, key, { ...auto, server: undefined }))
    assert.throws(() => webConfig(p, key, { ...auto, autoPort: 'yes' as unknown as true }))
    assert.throws(() => webConfig({ ...p, workspace: 'other' }, key, configured))
    assert.throws(() => webConfig(p, key, { ...configured, serverProof: 'bad-proof' }))
    writeFileSync(
      join(p.path, 'package.json'),
      JSON.stringify({ scripts: { dev: 'other', 'dev:local': 'vite --port 8890', deploy: 'publish' } })
    )
    assert.throws(() => webConfig(p, key, configured))
    assert.throws(() => webConfig(p, key, { ...auto, server: 'npm run deploy' }))
    assert.deepEqual(webOptions(p, key).servers, ['npm run dev', 'npm run dev:local'])
    writeFileSync(
      join(p.path, 'package.json'),
      JSON.stringify({ packageManager: 'pnpm@10.0.0', scripts: { 'start:local': 'vite --port 8412' } })
    )
    assert.deepEqual(webOptions(p, key).servers, ['pnpm run start:local'])
    assert.equal(webOptions(p, key).config.target, 'http://localhost:8412/')
  }))
test('only app processes in the chosen cwd or exact launched process group can supply listeners', () => {
  const path = '/tmp/demo'
  assert.deepEqual(
    cwdProcesses(
      'p7654301\ncnode\nfcwd\nn/tmp/demo\np222\ncbun\nn/tmp/demo2\np333\ncOrca\nn/tmp/demo\np444\ncnext-server\nn/tmp/demo',
      path
    ),
    [7654301, 444]
  )
  const raw =
    'p12\ng33\nf1\ntIPv4\nn127.0.0.1:5182\np15\ng45\nf2\ntIPv4\nn*:5173\np22\ng33\nf3\ntIPv6\nn[::1]:8079\nn10.10.10.1:8080\nn127.0.0.1:80\nn127.0.0.1:99999\n'
  const found = localSockets(raw, { group: 33 })
  assert.deepEqual(found, [
    { pid: 12, port: 5182, host: '127.0.0.1' },
    { pid: 22, port: 8079, host: '::1' }
  ])
  assert.equal(selectSocket(found, 8079)?.pid, 22)
  assert.throws(() => selectSocket(found, 5173))
  assert.equal(selectSocket([found[0]], 5173)?.port, 5182)
  assert.deepEqual(localSockets(raw, { pids: [15] }), [{ pid: 15, port: 5173, host: '127.0.0.1' }])
  assert.deepEqual(localSockets(raw, { pids: [] }), [])
})
test('real local server with a silent dynamic port is located by cwd or group and stays alive when reused', () =>
  fixture(async (p) => {
    if (process.platform !== 'darwin') return
    const otherDir = join(p.path, 'other')
    mkdirSync(otherDir)
    const source =
      "const s=require('node:http').createServer((req,res)=>{res.writeHead(200,{'Content-Type':'text/html'}).end('<main>Ready</main>')});s.listen(0,'127.0.0.1',()=>console.log(s.address().port))"
    const start = (cwd: string) =>
      spawn(process.execPath, ['-e', source], { cwd, detached: true, stdio: 'pipe' })
    const own = start(p.path)
    const other = start(otherDir)
    const signal = AbortSignal.timeout(14000)
    try {
      const [[a], [b]] = await Promise.all([
        once(own.stdout, 'data', { signal }),
        once(other.stdout, 'data', { signal })
      ])
      const ours = Number(String(a).trim()),
        theirs = Number(String(b).trim())
      assert.notEqual(ours, theirs)
      const config = { ...auto, target: 'http://localhost:' + theirs + '/profile#demo' }
      const result = await locate(p, config, signal)
      assert(result)
      assert.equal(result.pid, own.pid)
      assert.equal(result.url, 'http://localhost:' + ours + '/profile#demo')
      assert(await stillOwned(p, result, signal))
      const fromChild = await locate(p, config, signal, { group: own.pid!, port: theirs })
      assert.deepEqual(fromChild, result)
      assert(!own.killed && !other.killed)
      assert(!(await serverStopped(p, { group: own.pid! }, AbortSignal.timeout(420))))
      const closed = once(own, 'close')
      own.kill()
      await closed
      assert(!(await stillOwned(p, result, signal)))
      assert(await serverStopped(p, { group: own.pid! }))
      assert(!other.killed)
      assert.equal(await locate(p, config, signal), undefined)
      await assert.rejects(locate(p, config, AbortSignal.abort()))
    } finally {
      for (const child of [own, other])
        if (!child.killed) {
          const done = once(child, 'close')
          child.kill()
          await done
        }
    }
  }))
