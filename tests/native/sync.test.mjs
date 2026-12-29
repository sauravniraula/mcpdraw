// The sync of the real app with a real server, which has to run already: see cloud/README.md.
// WHITEPAPER_CLOUD_URL=http://localhost:8787 node --test tests/native/sync.test.mjs
// The browser is played by this test. The session is in a file of the test and not in the keychain.
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { App, person, scratch, SERVER, sleep, until } from './app.mjs'

const NAME = JSON.parse(readFileSync(new URL('../../src-tauri/tauri.conf.json', import.meta.url), 'utf8')).productName

const everything = (dir) => readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => join(e.parentPath, e.name))

test('signs in through the browser and syncs both ways', { skip: !SERVER && 'WHITEPAPER_CLOUD_URL is not set', timeout: 300_000 }, async () => {
  const maya = await person('Maya'), data = scratch()
  mkdirSync(join(data, 'Library'), { recursive: true })
  await maya.add('From the web.md', '# Web')
  let app = await App.start({ data })
  const status = () => app.run('return window.api.sync.status()')
  const state = (want) => until(`the state ${want}`, async () => { const s = await status(); return s.state === want && s }).catch(async (e) => { throw new Error(`${e.message}, found ${JSON.stringify(await status())}`) })
  try {
    assert.equal((await status()).state, 'signed-out')
    const asked = await app.run('return window.api.sync.signIn()')
    assert.equal(asked.state, 'signing-in')
    assert.equal(new URL(asked.link).origin, new URL(SERVER).origin)
    await maya.allow(asked.code)
    const { user, workspaces } = await state('idle')
    assert.deepEqual([user.name, workspaces.map((w) => [w.id, w.synced])], ['Maya', [[maya.team.id, false]]])
    // The token is only in its own place, and the page never has it.
    const { token } = JSON.parse(readFileSync(join(data, 'session'), 'utf8'))
    assert.ok(token.length > 20 && !JSON.stringify(await status()).includes(token))

    const { workspaces: [{ folder }] } = await app.run(`return window.api.sync.setWorkspace(${JSON.stringify(maya.team.id)}, true)`)
    const here = (name) => join(folder, name), read = (name) => existsSync(here(name)) && readFileSync(here(name), 'utf8')
    await until('the download', () => read('From the web.md') === '# Web')
    mkdirSync(here('Notes'))
    writeFileSync(here('Notes/Desk.md'), '# Desk')
    await until('the upload', async () => await maya.read('Desk.md') === '# Desk')
    assert.equal((await maya.find('Desk.md')).parent, (await maya.find('Notes')).id)
    await maya.write('Desk.md', '# Desk, from the web')
    await until('the change of the browser', () => read('Notes/Desk.md') === '# Desk, from the web')

    // Changed on both sides while the app is not running.
    await sleep(1000)
    await app.stop()
    await maya.write('Desk.md', 'theirs')
    writeFileSync(here('Notes/Desk.md'), 'mine')
    await maya.remove('From the web.md')
    app = await App.start({ data })
    await until('a conflict', async () => (await status()).conflicts.length === 1)
    const [{ path }] = (await status()).conflicts
    assert.ok(path.startsWith(here('Notes/Desk (conflict, Maya ')) && readFileSync(path, 'utf8') === 'mine' && read('Notes/Desk.md') === 'theirs', path)
    await until('the copy in the cloud', async () => (await maya.files()).length === 3)
    await until('the deletion', () => !existsSync(here('From the web.md')))
    assert.ok(readdirSync(join(data, 'Trash')).some((n) => n.endsWith('From the web.md')))

    const out = await app.run('return window.api.sync.signOut()')
    assert.deepEqual([out.state, out.user, out.workspaces], ['signed-out', null, []])
    assert.ok(!existsSync(join(data, 'session')) && read('Notes/Desk.md') === 'theirs')
    assert.equal((await fetch(`${SERVER}/api/v1/me`, { headers: { authorization: `Bearer ${token}` } })).status, 401)
    assert.deepEqual(everything(data).filter((f) => /\.json$/.test(f) && readFileSync(f, 'utf8').includes(token)), [])
  } finally { await app.stop(); rmSync(data, { recursive: true, force: true }) }
})

test('makes, converts, downloads and removes workspaces of the cloud', { skip: !SERVER && 'WHITEPAPER_CLOUD_URL is not set', timeout: 300_000 }, async () => {
  const maya = await person('Maya'), data = scratch(), library = join(data, NAME)
  const app = await App.start({ data })
  const spaces = () => app.run('return window.api.spaces.list()'), short = (all) => all.map((s) => `${s.name}${s.kind === 'local' ? '' : s.away ? ' (away)' : ' (cloud)'}`)
  const call = (name, ...args) => app.run(`return window.api.spaces.${name}(${args.map((a) => JSON.stringify(a)).join(', ')})`)
  const there = async (id) => (await (await maya.ask('GET', `/api/v1/w/${id}/changes?since=0`)).json()).files.filter((f) => !f.deleted).map((f) => f.name).sort()
  const holds = (id, want) => until(`${want} in the cloud`, async () => JSON.stringify(await there(id)) === JSON.stringify(want)).catch(async (e) => { throw new Error(`${e.message}, found ${JSON.stringify(await there(id))}`) })
  const settled = (id) => until('the sync', async () => { const s = (await spaces()).find((s) => s.id === id); return s && !s.state && !s.moving && s })
  try {
    writeFileSync(join(library, 'own.md'), '# Own')
    const garden = await call('create', 'Garden')
    writeFileSync(join(library, 'Garden/seeds.md'), '# Seeds')
    const { code } = await app.run('return window.api.sync.signIn()')
    await maya.allow(code)
    await until('the account', async () => (await app.run('return window.api.sync.status()')).state === 'idle')
    assert.deepEqual(short(await spaces()), ['My workspace', 'Garden', `${maya.team.name} (away)`])

    // The routes that make and rename them take the session of the app.
    assert.deepEqual(await call('makeCloud', garden), { id: garden, moved: [] })
    const { cloud } = await settled(garden)
    await holds(cloud, ['seeds.md'])
    await call('rename', garden, 'Allotment')
    assert.equal((await (await maya.ask('GET', '/api/v1/me')).json()).workspaces.find((w) => w.id === cloud).name, 'Allotment')

    // The files of the library move into a folder of their own, without those of the other workspaces.
    const mine = await call('makeCloud', 'mine')
    assert.deepEqual(mine.moved, [{ from: join(library, 'own.md'), to: join(library, 'My workspace/own.md') }])
    await holds((await settled(mine.id)).cloud, ['own.md'])
    assert.deepEqual(readdirSync(library).filter((n) => !n.startsWith('.')).sort(), ['Garden', 'My workspace'])

    // Only here from now on, and downloaded again into another folder.
    await call('keepLocal', garden)
    writeFileSync(join(library, 'Garden/seeds.md'), 'only here')
    const again = await call('download', cloud)
    await settled(again)
    assert.equal(readFileSync(join(library, 'Allotment/seeds.md'), 'utf8'), '# Seeds')
    assert.equal(readFileSync(join(library, 'Garden/seeds.md'), 'utf8'), 'only here')

    // Removed with something new in it: that is sent first, and nothing is deleted there.
    writeFileSync(join(library, 'Allotment/late.md'), '# Late')
    await app.eval(`(window.__gone = undefined, void window.api.spaces.remove(${JSON.stringify(again)}, false).then((v) => { window.__gone = v }, (e) => { window.__gone = String(e) }))`)
    await app.answer('Remove')
    assert.equal(await until('the answer', () => app.eval('window.__gone')), true)
    assert.ok(!existsSync(join(library, 'Allotment')))
    await app.run('return window.api.sync.now()')
    await sleep(1500)
    assert.deepEqual(await there(cloud), ['late.md', 'seeds.md'])
    const made = await call('createCloud', 'Studio')
    assert.equal((await settled(made)).folder, join(library, 'Studio'))
    assert.deepEqual(short(await spaces()), ['My workspace', 'Allotment', 'Allotment (away)', `${maya.team.name} (away)`, 'My workspace (cloud)', 'Studio (cloud)'])
  } finally { await app.stop(); rmSync(data, { recursive: true, force: true }) }
})
