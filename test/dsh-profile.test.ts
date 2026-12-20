import { test, assert } from 'orca/testing'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync
} from 'node:fs'
import { parseDocument } from '../vendor/dsh-yaml.mjs'
import { updateDshProfile } from '../src/dsh-profile.ts'

const raw = (file: string) => readFileSync(file, 'utf8')
const read = (file: string) => parseDocument(raw(file)).toJS()
const ref = 'ORCA_ALFAGEN_DSH_TOKEN'
const token = '9'.repeat(64)
const route = {
  port: 53288,
  token,
  models: ['обычная', 'org/model', '!!js not-code', '0', 'fast: test', '- item']
}
function fixture(test: (root: string, config: string, cred: string) => void) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'alfagen-yaml-'))
  const acp = join(root, 'profiles', 'acp')
  mkdirSync(acp, { recursive: true })
  try {
    test(root, join(acp, 'cordis.patch.yml'), join(root, '.credentials.yaml'))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

test('ACP sync keeps the default model, existing providers, credentials, records and comments', () => {
  fixture((root, file, cred) => {
    writeFileSync(
      file,
      '# default choice\n- id: acp\n  config: {provider: existing, model: my-model}\n' +
        '- id: llm-pi-ai\n  config:\n    providers:\n      existing: {api: openai-completions, displayName: "My API"} # keep\n'
    )
    writeFileSync(
      cred,
      'version: 1\nrefs:\n  EXISTING_REF: "old-test-key" # important\nrecords: {owner: {source: local}}\n',
      { mode: 0o600 }
    )
    const before = read(file)
    const secrets = read(cred)
    updateDshProfile(root, route)
    const after = read(file)
    assert.deepEqual(after[0], before[0])
    assert.deepEqual(after[1].config.providers.existing, before[1].config.providers.existing)
    const group = after[1].config.providers.alfagen
    assert.deepEqual(
      group.models,
      route.models.map((id) => ({ id, name: 'AlfaGen · ' + id }))
    )
    assert.equal(group.baseURL, 'http://127.0.0.1:53288/v1')
    assert.equal(group.apiKeyEnv, ref)
    assert.equal(group.retryPolicy.maxRetries, 0)
    assert(!raw(file).includes(token))
    assert(!raw(file).includes('old-test-key'))
    assert(raw(file).includes('# keep') && raw(cred).includes('# important'))
    assert.equal(statSync(cred).mode & 0o777, 0o600)
    assert.equal(read(cred).refs[ref], token)
    const original = raw(file),
      ino = statSync(file).ino
    updateDshProfile(root, route, token)
    assert.equal(statSync(file).ino, ino)
    assert.equal(raw(file), original)
    updateDshProfile(root, { ...route, models: ['next'] }, token)
    assert(!raw(file).includes('org/model'))
    updateDshProfile(root, undefined, token)
    assert.deepEqual(read(file), before)
    assert.deepEqual(read(cred), secrets)
  })
})

test('the stock empty ACP overlay round-trips with its header and no local token', () => {
  fixture((root, file, cred) => {
    const original = '# first\r\n# second\r\n[]\r\n'
    writeFileSync(file, original)
    updateDshProfile(root, route)
    assert.equal(read(file).length, 2)
    assert.equal(statSync(cred).mode & 0o777, 0o600)
    assert.equal(read(file)[1].id, 'acp-app-startup')
    assert.deepEqual(read(file)[1].inject, ['credentials'])
    updateDshProfile(root, undefined, token)
    assert.equal(raw(file), original)
    assert(!raw(cred).includes(ref))
  })
})

test('a custom ACP startup is preserved through refresh and removal', () => {
  fixture((root, file) => {
    const original = '- id: acp-app-startup\n  inject: [custom]\n'
    writeFileSync(file, original)
    updateDshProfile(root, route)
    updateDshProfile(root, { ...route, models: ['changed'] }, token)
    updateDshProfile(root, undefined, token)
    assert.deepEqual(read(file), parseDocument(original).toJS())
  })
})

test('never claim a foreign provider, duplicate entry, shared alias or existing credential', () => {
  fixture((root, file, cred) => {
    for (const text of [
      '- id: llm-pi-ai\n  config:\n    providers:\n      alfagen: {apiKeyEnv: USER}\n',
      '- id: llm-pi-ai\n- id: llm-pi-ai\n',
      '- id: &alias example\n- id: *alias\n',
      '- id: x\n  id: y\n',
      'invalid: ['
    ]) {
      writeFileSync(file, text)
      assert.throws(() => updateDshProfile(root, route))
      assert.equal(raw(file), text)
      assert(!existsSync(cred))
    }
    writeFileSync(file, '[]')
    const foreign = 'version: 1\nrefs:\n  ' + ref + ': user-value\n'
    writeFileSync(cred, foreign, { mode: 0o600 })
    assert.throws(() => updateDshProfile(root, route))
    assert.equal(raw(cred), foreign)
    assert.equal(raw(file), '[]')
    unlinkSync(cred)
    writeFileSync(join(root, 'cordis.patch.yml'), '- id: llm-pi-ai\n')
    assert.throws(() => updateDshProfile(root, route))
    assert(!existsSync(cred))
  })
})

test('edited provider or token is never silently overwritten or deleted', () => {
  fixture((root, file, cred) => {
    updateDshProfile(root, route)
    const old = raw(file)
    const modified = old.replace('displayName: AlfaGen', 'displayName: Modified')
    writeFileSync(file, modified)
    assert.throws(() => updateDshProfile(root, undefined, token))
    assert.throws(() => updateDshProfile(root, route, token))
    assert.equal(raw(file), modified)
    writeFileSync(file, old)
    const manual = raw(cred).replace(token, 'user-supplied')
    writeFileSync(cred, manual)
    assert.throws(() => updateDshProfile(root, undefined, token))
    assert.throws(() => updateDshProfile(root, route, token))
    assert.equal(raw(cred), manual)
    assert.equal(raw(file), old)
  })
})

test('links, other writers and readable credentials cannot redirect or expose a DSH edit', () => {
  fixture((root, file, cred) => {
    const target = join(root, 'outside.yml')
    writeFileSync(target, '[]')
    symlinkSync(target, file)
    assert.throws(() => updateDshProfile(root, route))
    unlinkSync(file)
    linkSync(target, file)
    assert.throws(() => updateDshProfile(root, route))
    unlinkSync(file)
    assert.equal(raw(target), '[]')
    writeFileSync(cred, 'version: 1\nrefs: {}\n')
    chmodSync(cred, 0o644)
    assert.throws(() => updateDshProfile(root, route))
    chmodSync(cred, 0o600)
    chmodSync(join(root, 'profiles'), 0o777)
    assert.throws(() => updateDshProfile(root, route))
    assert(!existsSync(file))
    assert(!raw(cred).includes(ref))
  })
})
