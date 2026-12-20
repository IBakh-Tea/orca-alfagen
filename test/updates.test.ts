import { test, assert, mockHost, mountWorker } from 'orca/testing'
import { readFileSync } from 'node:fs'
import { GITHUB_REPO, releaseUrl, stableVersion } from '../src/protocol.ts'
import { compareRelease, updateChecker, githubRequest, githubIssue } from '../src/updates.ts'
import { pluginVersion } from '../src/version.ts'
import { register } from '../src/worker.ts'

const release = (tag_name: unknown) => ({ tag_name, draft: false, prerelease: false })
const unavailable = { current: pluginVersion, status: 'unavailable' }

test('the installed manifest, package and trusted GitHub release repository agree', () => {
  const read = (file: string) =>
    JSON.parse(readFileSync(new URL('../' + file, import.meta.url), 'utf8'))
  const manifest = read('orca-plugin.json')
  assert.equal(pluginVersion, manifest.version)
  assert.equal(pluginVersion, read('package.json').version)
  assert.equal(stableVersion(pluginVersion), pluginVersion)
  assert.equal(manifest.repository, 'https://github.com/' + GITHUB_REPO)
  assert.equal(
    releaseUrl('v' + pluginVersion),
    manifest.repository + '/releases/tag/v' + pluginVersion
  )
})

test('release tags compare numerically across major, minor and patch boundaries', () => {
  for (const [current, tag, status] of [
    ['1.9.9', 'v1.10.0', 'available'],
    ['1.9.9', '1.9.10', 'available'],
    ['1.99.99', 'v2.0.0', 'available'],
    ['1.10.0', 'v1.9.99', 'ahead'],
    ['2.0.0', '1.100.111', 'ahead'],
    ['1.8.1', 'v1.8.1', 'current'],
    ['0.0.0', '0.0.0', 'current']
  ]) {
    assert.deepEqual(compareRelease(current, release(tag)), {
      current,
      tag,
      latest: tag.replace(/^v/, ''),
      status
    })
  }
})

test('ignore malformed tags, drafts, prereleases and external URLs supplied by a release', () => {
  for (const tag of [
    undefined,
    null,
    12,
    true,
    {},
    ['v2.0.0'],
    'v02.0.0',
    'v1.2',
    'v2.3.4-beta',
    '1.2.3+ok',
    '2.3.4/path',
    '2.3.4\n',
    '1.2.3#test',
    'v1234567890.0.1',
    'https://outside.test/'
  ]) {
    assert.deepEqual(compareRelease(pluginVersion, release(tag)), {
      ...unavailable,
      reason: 'format'
    })
    if (typeof tag === 'string') assert.equal(releaseUrl(tag), undefined)
  }
  for (const payload of [
    null,
    {},
    { tag_name: 'v2.0.0' },
    { ...release('v2.0.0'), draft: true },
    { ...release('v2.0.0'), prerelease: true },
    { ...release('v2.0.0'), draft: 'false' }
  ]) {
    assert.deepEqual(compareRelease(pluginVersion, payload), { ...unavailable, reason: 'format' })
  }
  const result = compareRelease('1.0.0', {
    ...release('v2.0.0'),
    html_url: 'https://outside.test/',
    body: 'untrusted'
  })
  assert.deepEqual(result, {
    current: '1.0.0',
    tag: 'v2.0.0',
    latest: '2.0.0',
    status: 'available'
  })
  assert.equal(
    releaseUrl('v2.0.0'),
    'https://github.com/IBakh-Tea/orca-alfagen/releases/tag/v2.0.0'
  )
})

test('gh uses a fixed read-only command outside the project with a clean environment and timeout', () => {
  const { file, args, options } = githubRequest((path) => path === '/usr/local/bin/gh')
  assert.equal(file, '/usr/local/bin/gh')
  assert.deepEqual(args, [
    'api',
    '--hostname',
    'github.com',
    '--method',
    'GET',
    'repos/IBakh-Tea/orca-alfagen/releases/latest',
    '--jq',
    '{tag_name,draft,prerelease}'
  ])
  assert.equal(options.shell, false)
  assert.equal(options.cwd, '/')
  assert.equal(options.timeout, 8000)
  assert.equal(options.maxBuffer, 8192)
  assert.equal(options.env.GH_PROMPT_DISABLED, '1')
  assert.deepEqual(Object.keys(options.env).sort(), [
    'GH_NO_EXTENSION_UPDATE_NOTIFIER',
    'GH_NO_UPDATE_NOTIFIER',
    'GH_PROMPT_DISABLED',
    'HOME',
    'LANG',
    'PATH'
  ])
})

test('classify missing CLI, private repository access, rate limit and network errors without logging details', async () => {
  const check = updateChecker(async () => githubRequest(() => false))
  assert.deepEqual(await check(), { ...unavailable, reason: 'cli' })
  assert.equal(githubIssue('ENOENT', ''), 'cli')
  assert.equal(githubIssue('EACCES', ''), 'cli')
  assert.equal(githubIssue(4, ''), 'access')
  assert.equal(githubIssue(1, 'Run gh auth login'), 'access')
  assert.equal(githubIssue(1, 'Not Found (HTTP 404)'), 'access')
  assert.equal(githubIssue(1, 'Bad credentials (HTTP 401)'), 'access')
  assert.equal(githubIssue(1, 'API rate limit exceeded (HTTP 403)'), 'limit')
  assert.equal(githubIssue(1, 'HTTP 429'), 'limit')
  assert.equal(githubIssue(undefined, 'timeout'), 'network')
})

test('simultaneous checks share a single request and a failed lookup can be retried', async () => {
  let count = 0
  const check = updateChecker(async () => {
    if (++count === 1) throw Error('private account information')
    return release(pluginVersion)
  })
  const a = check()
  const b = check()
  assert.equal(a, b)
  assert.deepEqual(await a, { ...unavailable, reason: 'network' })
  assert.equal(count, 1)
  assert.equal((await check()).status, 'current')
  assert.equal(count, 2)
})

test('updates.check requires no model, project, saved key or GitHub credentials in panel inputs', async () => {
  let reads = 0
  const host = mockHost()
  const worker = await mountWorker(
    {
      default: (orca) =>
        register(orca, {
          listModels: async () => {
            throw Error('Unexpected request')
          },
          complete: async () => {
            throw Error('Unexpected request')
          },
          readRelease: async () => {
            reads++
            return { ...release('v' + pluginVersion), body: 'private text' }
          }
        })
    },
    { host }
  )
  try {
    assert.equal(reads, 0)
    assert.deepEqual(await worker.request('updates.check'), {
      current: pluginVersion,
      latest: pluginVersion,
      tag: 'v' + pluginVersion,
      status: 'current'
    })
    assert.equal(reads, 1)
    assert.deepEqual(host.data().secrets, {})
    assert.deepEqual(host.data().storage, {})
    assert.deepEqual(worker.logs, [])
  } finally {
    await worker.deactivate()
  }
})
