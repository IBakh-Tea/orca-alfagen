import { test } from 'node:test'
import { strict as assert } from 'node:assert'
import { desktop } from './desktop.js'
import { pluginVersion } from '../src/version.ts'
import { githubRequest } from '../src/updates.ts'

const future = Number(pluginVersion.split('.')[0]) + 1 + '.0.0'
const release = (v = pluginVersion) => ({ tag_name: 'v' + v, draft: false, prerelease: false })
const link = 'https://github.com/IBakh-Tea/orca-alfagen/releases/tag/v' + future

test('startup checks once and allows login and chat while GitHub is still pending', async (t) => {
  let reads = 0,
    finish
  const deferred = new Promise((resolve) => {
    finish = resolve
  })
  const { by, click, login, submit, idle, page } = await desktop(t, {
    readRelease: async () => {
      reads++
      return deferred
    }
  })
  await by('update-status').filter({ hasText: 'Проверяю релизы' }).waitFor()
  assert(await by('update-check').isDisabled())
  await login()
  await submit('Проверка')
  await idle()
  assert.match(await by('messages').textContent(), /chat/)
  await click('settings')
  assert.equal(reads, 1)
  finish(release())
  await by('update-status').filter({ hasText: 'Установлена последняя версия' }).waitFor()
  assert((await by('update-settings').textContent()).includes('AlfaGen ' + pluginVersion))
  // Core DS keeps the button disabled through the end of its spinner animation.
  await page.locator('#update-check:enabled').waitFor()
  await click('back')
  assert.equal(await by('update-banner').count(), 0)
  assert.equal(reads, 1)
  await page.reload()
  await by('update-status').filter({ hasText: 'Установлена последняя версия' }).waitFor()
  assert.equal(reads, 2)
})

test('new stable version is announced without opening anything, links to the fixed repository and can be dismissed', async (t) => {
  let version = future
  const { page, by, click, state, launched, calls } = await desktop(t, {
    saved: 'fixture-api',
    readRelease: async () => ({
      ...release(version),
      html_url: 'https://outside.test/',
      body: 'private text'
    })
  })
  await by('update-banner').waitFor()
  assert((await by('update-banner').textContent()).includes('Доступна версия ' + future))
  assert(!(await page.locator('body').textContent()).includes('private text'))
  assert.deepEqual(launched, [])
  assert.deepEqual(calls, [])
  assert.equal(state.saved, 'fixture-api')
  for (const width of [260, 330, 450]) {
    await page.setViewportSize({ width, height: 620 })
    assert(await by('update-banner').evaluate((el) => el.scrollWidth <= el.clientWidth + 1))
    assert(await by('release-open').isVisible())
    assert(await by('update-dismiss').isVisible())
  }
  await page.evaluate(() => {
    window.opened = []
    window.orca.shell = {
      openExternal: async (url) => {
        window.opened.push(url)
        return { opened: true }
      }
    }
  })
  await click('release-open')
  assert.deepEqual(await page.evaluate(() => window.opened), [link])
  await click('update-dismiss')
  await by('update-banner').waitFor({ state: 'detached' })
  await click('settings')
  assert.match(await by('update-status').textContent(), /вручную/)
  await click('release-open')
  assert.deepEqual(await page.evaluate(() => window.opened), [link, link])
  await click('back')
  await by('chat').waitFor()
  assert.equal(await by('update-banner').count(), 0)
  await click('settings')
  version = future.replace(/0$/, '1')
  await click('update-check')
  await by('update-status').filter({ hasText: version }).waitFor()
  await click('back')
  await by('update-banner').filter({ hasText: version }).waitFor()
})

test('honour a cancelled external link and offer a copy when the host cannot open a release', async (t) => {
  const { by, page, click } = await desktop(t, { readRelease: async () => release(future) })
  await by('release-open').waitFor()
  await page.evaluate(() => {
    window.orca.shell = { openExternal: async () => ({ opened: false, reason: 'cancelled' }) }
  })
  await click('release-open')
  assert.equal(await page.locator('.release-copy').count(), 0)
  await page.evaluate(() => {
    delete window.orca.shell
  })
  await click('release-open')
  await page.locator('.release-copy').filter({ hasText: link }).waitFor()
  assert.equal(await by('release-open').count(), 0)
  assert.equal(await page.getByRole('button', { name: 'Скопировать ссылку на релиз' }).count(), 1)
})

test('offline startup stays quiet in chat and retry handles a missing CLI, a draft and recovery', async (t) => {
  let reads = 0
  const { page, by, click, submit, idle } = await desktop(t, {
    saved: 'fixture-api',
    readRelease: async () => {
      switch (++reads) {
        case 1:
          throw Error('private account information')
        case 2:
          return githubRequest(() => false)
        case 3:
          return { ...release(future), draft: true }
        default:
          return release()
      }
    }
  })
  await by('chat').waitFor()
  await submit('Привет')
  await idle()
  assert.match(await by('messages').textContent(), /chat/)
  assert.equal(await by('update-banner').count(), 0)
  await click('settings')
  await by('update-status').filter({ hasText: 'GitHub не ответил' }).waitFor()
  assert(!(await page.locator('body').textContent()).includes('private account information'))
  for (const label of [
    'GitHub CLI',
    'поддерживаемую стабильную версию',
    'Установлена последняя версия'
  ]) {
    assert.equal(await by('release-open').count(), 0)
    await click('update-check')
    await by('update-status').filter({ hasText: label }).waitFor()
  }
  assert.equal(reads, 4)
  assert(await by('release-open').isVisible())
  await click('back')
  assert.match(await by('messages').textContent(), /chat/)
})
