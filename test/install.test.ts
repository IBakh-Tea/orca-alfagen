import { test, assert, mockHost, mountWorker } from 'orca/testing'
import { installService } from '../src/install.ts'
import { InstallProblem } from '../src/install-shared.ts'
import { register } from '../src/worker.ts'
import { pluginVersion } from '../src/version.ts'
import { githubRequest, updateChecker, CheckError } from '../src/updates.ts'
import type { ReleaseTarget } from '../src/protocol.ts'

const future = Number(pluginVersion.split('.')[0]) + 1 + '.0.0'
const tag = 'v' + future
const sha = 'a'.repeat(40)
const release = { tag_name: tag, draft: false, prerelease: false }
const signal = new AbortController().signal
const approved = (id: string) => ({ id, approved: true as const })

function fixture() {
  const applied: ReleaseTarget[] = []
  const state = { time: 1, release: { ...release }, sha, commits: 0, finish: async () => {} }
  const service = installService(
    updateChecker(async () => state.release),
    {
      commit: async () => {
        state.commits++
        return state.sha
      },
      apply: async (target) => {
        applied.push(target)
        await state.finish()
      }
    },
    () => state.time
  )
  async function review(panel = 'first') {
    const reply = await service.review(panel, tag, signal)
    assert(reply.ok)
    return reply.data
  }
  return { service, review, applied, state }
}

test('the real worker requires a preview, explicit approval and a ticket for that panel', async () => {
  const applied: ReleaseTarget[] = []
  const host = mockHost()
  let resolutions = 0
  const worker = await mountWorker(
    {
      default: (orca) =>
        register(orca, {
          listModels: async () => {
            throw Error('must not use a model')
          },
          complete: async () => {
            throw Error('must not use a model')
          },
          readRelease: async () => ({ ...release, html_url: 'https://outside.test/' }),
          installer: {
            commit: async () => {
              resolutions++
              return sha
            },
            apply: async (target) => {
              applied.push(target)
            }
          }
        })
    },
    { host }
  )
  const request = (id: string, panel = 'alfagen') =>
    worker.request('updates.install', approved(id), { panel })
  try {
    assert.equal((await worker.request('updates.check')).status, 'available')
    assert.equal(resolutions, 0)
    assert(!(await request('forged')).ok)
    const preview = await worker.request('updates.review', { tag }, { panel: 'alfagen' })
    assert(preview.ok && preview.data.commit === sha && preview.data.latest === future)
    assert.equal(resolutions, 1)
    assert(!(await request(preview.data.id, 'other')).ok)
    assert.equal(applied.length, 0)
    assert((await request(preview.data.id)).ok)
    assert.equal(resolutions, 2)
    assert(!(await request(preview.data.id)).ok)
    assert.deepEqual(applied, [{ tag, current: pluginVersion, latest: future, commit: sha }])
    const next = await worker.request('updates.review', { tag }, { panel: 'alfagen' })
    assert(next.ok)
    await worker.request('updates.check', undefined, { panel: 'alfagen' })
    assert(!(await request(next.data.id)).ok)
    assert.equal(applied.length, 1)
    assert.deepEqual(worker.logs, [])
    assert.deepEqual(host.data().secrets, {})
    assert.deepEqual(host.data().storage, {})
  } finally {
    await worker.deactivate()
  }
})

test('cancelled, missing, expired, stale or aborted confirmations never start an installer', async () => {
  const { service, review, applied, state } = fixture()
  const run = (id: string) => service.install('first', approved(id), signal)
  const a = await review()
  service.cancel('first', a.id)
  assert(!(await run(a.id)).ok)
  const b = await review()
  assert(!(await service.install('first', { id: b.id, approved: false as true }, signal)).ok)
  assert(!(await run(b.id)).ok)
  const c = await review()
  state.time += 300000
  assert.deepEqual(await run(c.id), { ok: false, reason: 'expired' })
  const d = await review()
  await review()
  assert(!(await run(d.id)).ok)
  const abort = new AbortController()
  abort.abort()
  const e = await review()
  assert(!(await service.install('first', approved(e.id), abort.signal)).ok)
  assert(!(await service.review('first', tag, abort.signal)).ok)
  assert.deepEqual(applied, [])
})

test('decline a moved tag, a different release, a draft, a prerelease or a bad SHA', async () => {
  const { service, review, applied, state } = fixture()
  for (const change of [
    () => {
      state.sha = 'b'.repeat(40)
    },
    () => {
      state.release.tag_name = 'v123.0.0'
    },
    () => {
      state.release.draft = true
    },
    () => {
      state.release.prerelease = true
    },
    () => {
      state.sha = 'bad'
    }
  ]) {
    const plan = await review()
    change()
    assert(!(await service.install('first', approved(plan.id), signal)).ok)
    state.release = { ...release }
    state.sha = sha
  }
  const reads = state.commits
  for (const name of ['v0.0.1', '../../main', 'refs/heads/main', 'v' + pluginVersion, '--all']) {
    assert(!(await service.review('first', name, signal)).ok)
  }
  assert.equal(state.commits, reads)
  assert.deepEqual(applied, [])
})

test('only one update can run and the worker ignores all caller-supplied install parameters', async () => {
  const { service, review, applied, state } = fixture()
  const a = await review()
  const b = await review('second')
  let finish!: () => void
  const blocked = new Promise<void>((resolve) => {
    finish = resolve
  })
  state.finish = () => blocked
  a.commit = 'b'.repeat(40)
  const forged = {
    ...approved(a.id),
    url: 'https://outside.test/',
    commit: a.commit,
    source: '/elsewhere',
    tag: 'v9.0.0'
  }
  const pending = service.install('first', forged, signal)
  assert.deepEqual(await service.install('second', approved(b.id), signal), {
    ok: false,
    reason: 'busy'
  })
  assert.deepEqual(await service.review('other', tag, signal), { ok: false, reason: 'busy' })
  finish()
  assert((await pending).ok)
  assert(!(await service.install('second', approved(b.id), signal)).ok)
  assert.deepEqual(applied, [{ current: pluginVersion, latest: future, tag, commit: sha }])
})

test('installer failures are sanitized, require a new confirmation and can be retried', async () => {
  const { service, review, applied, state } = fixture()
  state.finish = async () => {
    throw new InstallProblem('permissions')
  }
  const first = await review()
  assert.deepEqual(await service.install('first', approved(first.id), signal), {
    ok: false,
    reason: 'permissions'
  })
  assert(!(await service.install('first', approved(first.id), signal)).ok)
  state.finish = async () => {
    throw Error('private account details')
  }
  const second = await review()
  assert.deepEqual(await service.install('first', approved(second.id), signal), {
    ok: false,
    reason: 'network'
  })
  assert.equal(applied.length, 2)
})

test('commit lookups use only the trusted repository and validate version tags before calling gh', async () => {
  const { args } = githubRequest(() => true, tag)
  assert.deepEqual(args.slice(5), ['repos/IBakh-Tea/orca-alfagen/commits/' + tag, '--jq', '{sha}'])
  assert.throws(() => githubRequest(() => true, '../../elsewhere'))
  const service = installService(
    updateChecker(async () => release),
    {
      commit: async () => {
        throw new CheckError('access')
      },
      apply: async () => {
        throw Error('unexpected')
      }
    }
  )
  assert.deepEqual(await service.review('first', tag, signal), { ok: false, reason: 'access' })
})
