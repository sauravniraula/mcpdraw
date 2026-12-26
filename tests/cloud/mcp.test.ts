import type { CloudFile } from '../../src/shared/cloud'
import { AiApp, press, type Content } from './ai-app'
import { expect, test, type Person } from './server'

const list = async (who: Person) => (await (await who.request.get(`${who.url}/api/v1/w/${who.team.id}/changes?since=0`)).json() as { files: CloudFile[] }).files

test('an AI app is let in, works in the open tab, and is out once it is disconnected', async ({ person, server }) => {
  const ada = await person('Ada'), app = await AiApp.arrive(server.url)
  expect(await app.signIn(ada, press('Don’t allow'))).toBe('access_denied')
  expect(await app.signIn(ada, async (page) => {
    await expect(page.getByText('Claude Code')).toBeVisible()
    await expect(page.getByText('127.0.0.1', { exact: true })).toBeVisible()
    await press('Allow')(page)
  })).toBe('allowed')

  // The tools are known without a tab, and say what to do.
  expect(await app.tools()).toEqual(expect.arrayContaining(['get_status', 'create_document', 'create_elements', 'take_picture']))
  await expect(app.use('get_status')).rejects.toThrow(`${server.url}/app`)

  const page = await ada.context.newPage()
  await page.goto(`${server.url}/w/${ada.team.id}`)
  await expect.poll(() => app.use('get_status').then((s) => (s.documents as unknown[]).length, () => 'no tab')).toBe(0)

  const root = `/${ada.team.name}`, note = await app.use<{ id: string }>('create_document', { kind: 'markdown', path: `${root}/Plan.md`, text: '# From the app' })
  await expect(page.getByRole('tab', { name: 'Plan.md' })).toBeVisible()
  await expect(page.locator('.cm-content')).toContainText('From the app')
  // What the person writes is what the app reads, and the server has it.
  await page.locator('.cm-content').click(); await page.keyboard.press('ControlOrMeta+End'); await page.keyboard.type(' and Ada')
  await expect.poll(async () => JSON.stringify(await app.use('read_text', { document: note.id }))).toContain('From the app and Ada')
  await expect.poll(async () => { const f = (await list(ada)).find((x) => x.name === 'Plan.md'); return f && ada.read(f) }).toBe('# From the app and Ada')

  const board = await app.use<{ id: string }>('create_document', { kind: 'board', path: `${root}/Sketch.board` })
  await app.use('create_elements', { document: board.id, elements: [{ type: 'rectangle', x: 0, y: 0, width: 200, height: 120, text: 'Made by an app' }] })
  await expect(page.locator('.canvas [data-element]')).toHaveCount(1)
  const picture = await app.use<Content>('take_picture', { document: board.id })
  expect([picture.mimeType, Buffer.from(picture.data!, 'base64').subarray(1, 4).toString()]).toEqual(['image/png', 'PNG'])
  await expect.poll(async () => { const f = (await list(ada)).find((x) => x.name === 'Sketch.board'); return f ? await ada.read(f) : '' }).toContain('Made by an app')

  await app.renew()
  expect(await app.status()).toBe(200)

  // The token of an app opens nothing else.
  const token = (app as unknown as { token: string }).token
  expect((await fetch(`${server.url}/api/v1/me`, { headers: { authorization: `Bearer ${token}` } })).status).toBe(401)

  await page.getByRole('button', { name: /^Account: / }).click()
  await page.getByRole('menuitem', { name: /^Account…/ }).click()
  const apps = page.getByRole('dialog', { name: 'Account' })
  await expect(apps.getByText('Claude Code').first()).toBeVisible()
  await apps.getByRole('button', { name: /^Disconnect/ }).first().click()
  await expect.poll(() => app.status()).toBe(401)
})

test('one app uses all workspaces at once, and makes, renames and deletes them', async ({ person, server }) => {
  const ada = await person('Ada'), app = await AiApp.arrive(server.url), names = async () => ((await (await ada.request.get(`${server.url}/api/v1/me`)).json()) as { workspaces: { name: string }[] }).workspaces.map((w) => w.name).toSorted()
  await app.signIn(ada, press('Allow'))
  const page = await ada.context.newPage()
  await page.goto(`${server.url}/app`)
  await expect.poll(() => app.use('get_status').then(() => 'there', () => 'no tab')).toBe('there')
  const made = await app.use<{ id: string; path: string }>('change_workspaces', { action: 'create', name: 'Garden' })
  expect(made.path).toBe('/Garden')
  const note = await app.use<{ id: string }>('create_document', { kind: 'markdown', path: '/Garden/Herbs.md', text: 'mint' })
  await app.use('save_document', { document: note.id, path: `/${ada.team.name}/Herbs.md` })
  await expect.poll(async () => { const f = (await list(ada)).find((x) => x.name === 'Herbs.md'); return f && ada.read(f) }).toBe('mint')
  await app.use('change_workspaces', { action: 'rename', workspace: made.id, name: 'Allotment' })
  expect(await names()).toEqual(['Allotment', ada.team.name].toSorted())
  await expect(app.use('change_workspaces', { action: 'delete', workspace: made.id, confirm: 'Garden' })).rejects.toThrow('exact name')
  await app.use('change_workspaces', { action: 'delete', workspace: made.id, confirm: 'Allotment' })
  expect(await names()).toEqual([ada.team.name])
  await expect(app.use('change_workspaces', { action: 'delete', workspace: ada.team.id, confirm: ada.team.name })).rejects.toThrow('only workspace')
})

test('an app may never do more than the person, whose role can change', async ({ person, server }) => {
  const ada = await person('Ada'), ben = await person('Ben'), app = await AiApp.arrive(server.url)
  await ada.invite(ben, 'member')
  await ada.add('Shared.md', 'kept')
  await app.signIn(ben, async (page) => { await page.getByRole('checkbox', { name: /^All my workspaces/ }).uncheck(); await page.getByRole('checkbox', { name: ada.team.name }).check(); await press('Allow')(page) })
  const page = await ben.context.newPage()
  await page.goto(`${server.url}/w/${ada.team.id}`)
  await expect.poll(() => app.use('get_status').then(() => 'there', () => 'no tab')).toBe('there')
  expect(await app.tools()).toContain('edit_text')

  const members = async () => (await (await ada.request.get(`${server.url}/api/auth/organization/get-full-organization?organizationId=${ada.team.id}`)).json() as { members: { id: string; user: { email: string } }[] }).members
  const memberId = (await members()).find((m) => m.user.email === ben.email)!.id
  await ada.post('/api/auth/organization/update-member-role', { organizationId: ada.team.id, memberId, role: 'viewer' })
  expect(await app.tools()).not.toContain('edit_text')
  const doc = await app.use<{ id: string }>('open_document', { path: `/${ada.team.name}/Shared.md` })
  expect(JSON.stringify(await app.use('read_text', { document: doc.id }))).toContain('kept')
  await expect(app.use('edit_text', { document: doc.id, text: 'gone' })).rejects.toThrow()
  await expect(app.use('create_document', { kind: 'markdown', path: `/${ada.team.name}/New.md` })).rejects.toThrow()

  await ada.post('/api/auth/organization/remove-member', { organizationId: ada.team.id, memberIdOrEmail: ben.email })
  expect(await app.status()).toBe(401)
  expect((await list(ada)).map((f) => f.name)).toEqual(['Shared.md'])
})
