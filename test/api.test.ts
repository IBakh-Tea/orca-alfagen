import { test, assert } from 'orca/testing'
import { X509Certificate } from 'node:crypto'
import { existsSync } from 'node:fs'
import { rootCertificates } from 'node:tls'
import { corporateCA, selectCA } from '../src/certificates.ts'
import {
  chatBody,
  complete,
  failure,
  listModels,
  modelIds,
  readCompletion,
  validateKey
} from '../src/api.ts'
import { context, bytes, MESSAGE_LIMIT, MAX_TURNS } from '../src/protocol.ts'
import type { Message } from '../src/protocol.ts'

async function* parts(...pieces: string[]) {
  for (const piece of pieces) yield piece
}

const ignore = () => {}
const event = (content: string | null, finish_reason: string | null = null) =>
  'data: ' +
  JSON.stringify({
    choices: [{ delta: { content, reasoning_content: 'hidden' }, finish_reason }]
  }) +
  '\r\n\r\n'

test('CA selection fails closed without the pinned root and rejects foreign or malformed bundles', () => {
  const unrelated = rootCertificates[0]
  assert.throws(() => selectCA(undefined, undefined, () => []))
  assert.throws(() => selectCA(undefined, undefined, () => [unrelated]))
  assert.throws(() => selectCA(unrelated, undefined, () => []))
  assert.throws(() => selectCA('invalid', 'invalid', () => []))
})
test('packaged chain and OS fallback use the same corporate root when the bundle is present', () => {
  const files = ['root', 'sub1'].map((id) =>
    existsSync(new URL('../certs/st-ca-' + id + '.pem', import.meta.url))
  )
  if (!files.some(Boolean)) return // a Git checkout has no enterprise CA files
  assert.ok(files.every(Boolean))
  const certs = corporateCA()
  assert.equal(certs.length, 2)
  const [root, sub] = certs.map((file) => {
    assert.equal(file.match(/BEGIN CERTIFICATE/g)?.length, 1)
    assert(!file.includes('PRIVATE KEY'))
    const cert = new X509Certificate(file)
    assert.ok(cert.ca)
    assert(Date.parse(cert.validFrom) <= Date.now() && Date.parse(cert.validTo) > Date.now())
    return cert
  })
  assert.ok(root.verify(root.publicKey))
  assert.ok(sub.checkIssued(root) && sub.verify(root.publicKey))
  assert.deepEqual(
    selectCA(undefined, undefined, () => ['bad', root.toString()]),
    [root.toString()]
  )
  assert.throws(() => selectCA(root.toString() + sub.toString(), undefined, () => []))
  assert.throws(() => selectCA(root.toString(), rootCertificates[0], () => []))
})

test('EVC stream accepts fragmented CRLF, Unicode and stop without a DONE event', async () => {
  const raw = ': comment\r\n\r\n' + event('При') + event('вет!') + event(null, 'stop')
  let deltas = ''
  const reply = await readCompletion(parts(...raw), true, (s) => (deltas += s))
  assert.deepEqual(reply, { text: 'Привет!', truncated: false })
  assert.equal(deltas, reply.text)
})

test('consumes SSE DONE and ignores usage, empty deltas and reasoning', async () => {
  const raw = event(null) + event('ab') + 'data: {"choices":[],"usage":{}}\n\ndata: [DONE]'
  assert.deepEqual(await readCompletion(parts(raw), true, ignore), { text: 'ab', truncated: false })
})

test('reports model length limit and handles multi-line SSE', async () => {
  const raw = 'data: {"choices":\ndata: [{"delta":{"content":"yes"},"finish_reason":"length"}]}\n\n'
  const reply = await readCompletion(parts(raw), true, ignore)
  assert.deepEqual(reply, { text: 'yes', truncated: true })
})

test('supports regular JSON without exposing model reasoning', async () => {
  const raw = JSON.stringify({
    choices: [{ message: { content: 'visible', reasoning_content: 'hidden' } }]
  })
  const result = await readCompletion(parts(raw.slice(0, 7), raw.slice(7)), false, ignore)
  assert.equal(result.text, 'visible')
})

test('rejects broken, incomplete, filtered or empty streams and oversized content', async () => {
  for (const raw of [
    event('partial'),
    event(null, 'stop'),
    event('x', 'content_filter'),
    event(null, 'tool_calls'),
    'data: invalid\n\n',
    'data: {"error":"secret"}\n\n',
    event('x'.repeat(100001), 'stop')
  ]) {
    await assert.rejects(
      readCompletion(parts(raw), true, ignore),
      (e) => e instanceof Error && !e.message.includes('secret')
    )
  }
})

test('lists unique IDs dynamically and does not invent fallback models', () => {
  assert.deepEqual(
    modelIds({ data: [{ id: 'A' }, { id: 'vendor/B' }, { id: 'A' }, { id: '' }, {}] }),
    ['A', 'vendor/B']
  )
  assert.throws(() => modelIds({ data: [] }))
  assert.throws(() => modelIds('bad'))
})

test('only serializes the expected API fields and roles', () => {
  const input = {
    key: 'test-key',
    id: '123',
    model: 'test',
    messages: [{ role: 'user' as const, content: 'Привет', extra: 'private' }]
  }
  assert.deepEqual(JSON.parse(chatBody(input)), {
    stream: true,
    model: 'test',
    messages: [{ role: 'user', content: 'Привет' }]
  })
  assert.throws(() => chatBody({ ...input, messages: [{ role: 'assistant', content: 'bad' }] }))
  assert.throws(() => chatBody({ ...input, model: 'test\n' }))
  assert.throws(() => chatBody({ ...input, messages: [] }))
  assert.throws(() => chatBody({ ...input, id: '<test>' }))
  assert.throws(() =>
    chatBody({ ...input, messages: [{ role: 'user', content: 'я'.repeat(33000) }] })
  )
})

test('rejects header injection, empty, prefixed or overlong keys', () => {
  for (const bad of [null, '', 'Bearer a', 'a\r\nx-header: y', 'a\n', 'x'.repeat(1025), ' a']) {
    assert.throws(() => validateKey(bad))
  }
})

test('pre-cancelled calls stop before sending anything', async () => {
  const signal = AbortSignal.abort()
  await assert.rejects(listModels('test-key', signal))
  await assert.rejects(
    complete(
      'test-key',
      { id: 'id', model: 'a', messages: [{ role: 'user', content: 'x' }] },
      signal,
      ignore
    )
  )
})

test('localizes TLS failures without passing raw details through', () => {
  const err = Object.assign(new Error('secret'), { code: 'SELF_SIGNED_CERT_IN_CHAIN' })
  const result = failure(err)
  assert.match(result.error, /сертификат/)
  assert(!result.error.includes('secret'))
})

test('context retains complete recent pairs within the IPC byte limit', () => {
  const pair: Message[] = [
    { role: 'user', content: 'Вопрос' },
    { role: 'assistant', content: 'Ответ' }
  ]
  const history: Message[] = [
    { role: 'user', content: 'A' },
    { role: 'assistant', content: '🥑'.repeat(15000) },
    ...pair
  ]
  const next = context(history, 'Ещё')!
  assert.ok(next.shortened)
  assert.deepEqual(next.messages, [...pair, { role: 'user', content: 'Ещё' }])
  assert(bytes(next.messages) <= MESSAGE_LIMIT)
  assert.equal(context([], 'Я'.repeat(MESSAGE_LIMIT)), null)
  const long = context(Array.from({ length: 60 }, () => pair).flat(), 'next')!
  assert.equal(long.messages.length, 2 * MAX_TURNS + 1)
  assert(long.shortened)
})
