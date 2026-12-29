// AI apps and the workspaces of the real app: node --test tests/native/mcp.test.mjs
// The app signs in over HTTP as any AI app does, and is allowed with the button in the dialog.
import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { App, person, scratch, SERVER, sleep, until } from './app.mjs'

const NAME = JSON.parse(readFileSync(new URL('../../src-tauri/tauri.conf.json', import.meta.url), 'utf8')).productName
const BACK = 'http://127.0.0.1:47123/callback'

/** Lets an AI app in and returns how it uses a tool. What a tool refuses is thrown. */
async function connect(app) {
  await app.run(`await window.api.mcpSetPort(${20000 + Math.floor(Math.random() * 20000)})`)
  const { url, enabled, error } = await app.run('return window.api.mcpSetEnabled(true)'), at = new URL(url).origin
  assert.ok(enabled && !error, error)
  assert.equal((await fetch(url, { method: 'POST', body: '{}' })).status, 401)
  const { client_id } = await (await fetch(`${at}/register`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ client_name: 'Claude Code', redirect_uris: [BACK], token_endpoint_auth_method: 'none' }) })).json()
  const verifier = randomBytes(32).toString('base64url'), challenge = createHash('sha256').update(verifier).digest('base64url')
  const page = await (await fetch(`${at}/authorize?${new URLSearchParams({ response_type: 'code', client_id, redirect_uri: BACK, state: 's', resource: url, code_challenge_method: 'S256', code_challenge: challenge })}`)).text()
  const secret = /data-id="([^"]+)"/.exec(page)?.[1]
  assert.ok(secret, page)
  await until('the dialog', () => app.eval(`(() => { const b = [...document.querySelectorAll('.approval button')].find((b) => b.textContent === 'Allow' && !b.disabled); b?.click(); return !!b })()`))
  const { redirect } = await until('the answer', async () => { const r = await (await fetch(`${at}/authorize/status?id=${secret}`)).json(); return r.state === 'done' && r })
  const token = await (await fetch(`${at}/token`, { method: 'POST', body: new URLSearchParams({ grant_type: 'authorization_code', code: new URL(redirect).searchParams.get('code'), redirect_uri: BACK, code_verifier: verifier, client_id, resource: url }) })).json()
  assert.ok(token.access_token, JSON.stringify(token))
  let id = 0
  return async (name, args = {}) => {
    const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${token.access_token}` }, body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method: 'tools/call', params: { name, arguments: args } }) })
    const { result, error: refused } = await r.json()
    if (refused || result.isError) throw new Error(refused?.message ?? result.content[0].text)
    return JSON.parse(result.content[0].text)
  }
}
const seen = (app) => app.eval(`[...document.querySelectorAll('.space')].map((r) => r.getAttribute('aria-label'))`)
const own = (dir) => readdirSync(dir).filter((n) => !n.startsWith('.')).sort()

test('an AI app makes, opens, renames and deletes workspaces on this computer', { timeout: 240_000 }, async () => {
  const data = scratch(), library = join(data, NAME), app = await App.start({ data })
  try {
    writeFileSync(join(library, 'mine.md'), '# Mine')
    const use = await connect(app), change = (action, args) => use('change_workspaces', { action, ...args })
    const made = await change('create', { name: 'Garden' })
    // The sidebar stays where the person is until the app opens it.
    assert.deepEqual([made.name, made.kind, made.folder, made.open], ['Garden', 'local', join(library, 'Garden'), false])
    assert.equal((await change('open', { workspace: 'Garden' })).open, true)
    assert.equal(await app.eval(`document.querySelector('.space[aria-selected=true]').getAttribute('aria-label')`), 'Garden')
    const note = await use('create_document', { kind: 'markdown', path: join(library, 'Garden/Herbs.md'), text: 'mint' })
    assert.equal(readFileSync(join(library, 'Garden/Herbs.md'), 'utf8'), 'mint')
    // The folder gets the new name too, and the open document follows it.
    const renamed = await change('rename', { workspace: 'Garden', name: 'Allotment' })
    assert.deepEqual([renamed.name, renamed.folder, own(library)], ['Allotment', join(library, 'Allotment'), ['Allotment', 'mine.md']])
    await until('the name', async () => JSON.stringify(await seen(app)) === '["My workspace","Allotment"]')

    // The library is no workspace to delete, and the page can't do it by itself.
    await assert.rejects(change('delete', { workspace: 'My workspace' }))
    assert.match(await app.run(`return window.api.mcpRemoveWorkspace(${JSON.stringify(made.id)}).then(() => '', String)`), /Only a connected agent/)
    await assert.rejects(change('create', { name: 'Shared', in_cloud: true }), /Nobody is signed in/)
    assert.ok(existsSync(join(library, 'mine.md')) && existsSync(join(library, 'Allotment/Herbs.md')))

    // Without a question, into the trash with everything in it.
    assert.deepEqual(await change('delete', { workspace: made.id }), { deleted: made.id, name: 'Allotment', in_trash: true })
    assert.equal((await app.info()).sheet ?? null, null)
    assert.deepEqual(own(library), ['mine.md'])
    const [gone] = own(join(data, 'Trash'))
    assert.equal(readFileSync(join(data, 'Trash', gone, 'Herbs.md'), 'utf8'), 'mint')
    await until('the list', async () => JSON.stringify(await seen(app)) === '["My workspace"]')
    const { workspaces, documents } = await use('get_status')
    assert.deepEqual([workspaces.map((w) => [w.name, w.open]), documents.filter((d) => d.id === note.id)], [[['My workspace', true]], []])
  } finally { await app.stop(); rmSync(data, { recursive: true, force: true }) }
})

test('an AI app makes and renames workspaces of the cloud, and removes them only here', { skip: !SERVER && 'WHITEPAPER_CLOUD_URL is not set', timeout: 300_000 }, async () => {
  const maya = await person('Maya'), data = scratch(), library = join(data, NAME), app = await App.start({ data })
  const cloud = async () => (await (await maya.ask('GET', '/api/v1/me')).json()).workspaces.map((w) => w.name).sort()
  try {
    const { code } = await app.run('return window.api.sync.signIn()')
    await maya.allow(code)
    await until('the account', async () => (await app.run('return window.api.sync.status()')).state === 'idle')
    const use = await connect(app), change = (action, args) => use('change_workspaces', { action, ...args })
    const made = await change('create', { name: 'Studio', in_cloud: true })
    assert.deepEqual([made.name, made.kind, made.role], ['Studio', 'cloud', 'owner'])
    await change('rename', { workspace: made.id, name: 'Together' })
    assert.deepEqual(await cloud(), ['Together', maya.team.name].sort())
    await use('create_document', { kind: 'markdown', path: join(library, 'Studio/Late.md'), text: '# Late' })
    const { id: there } = (await (await maya.ask('GET', '/api/v1/me')).json()).workspaces.find((w) => w.name === 'Together')
    const files = async () => (await (await maya.ask('GET', `/api/v1/w/${there}/changes?since=0`)).json()).files.filter((f) => !f.deleted).map((f) => f.name)
    await until('the note in the cloud', async () => (await files()).includes('Late.md'))

    await assert.rejects(change('delete', { workspace: made.id }), /only works in the web version/)
    assert.ok(existsSync(join(library, 'Studio/Late.md')))
    assert.deepEqual(await change('remove_from_computer', { workspace: made.id }), { removed: made.id, name: 'Together', still_in_cloud: true })
    assert.ok(!existsSync(join(library, 'Studio')) && own(join(data, 'Trash')).length === 1)
    await app.run('return window.api.sync.now()')
    await sleep(1500)
    assert.deepEqual([await cloud(), await files()], [['Together', maya.team.name].sort(), ['Late.md']])
  } finally { await app.stop(); rmSync(data, { recursive: true, force: true }) }
})
