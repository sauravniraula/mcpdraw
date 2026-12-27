import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Page } from '@playwright/test'
import type { SpaceInfo } from '../../src/shared/api'
import { expect, space, test, type Harness } from './harness'

const user = { id: 'u1', name: 'Mira Chen', email: 'mira@example.com', image: null }
const section = (page: Page) => page.getByRole('region', { name: 'Workspaces' })
const rows = (page: Page) => section(page).getByRole('option')
const row = (page: Page, name: string | RegExp) => section(page).getByRole('option', { name, exact: true })
const file = (page: Page, name: string) => page.getByRole('treeitem', { name, exact: true })
const title = (page: Page) => page.locator('.workspace').getByRole('heading')
const item = (page: Page, name: string | RegExp) => page.getByRole('menuitem', { name })
const menu = async (page: Page, name: string | RegExp) => { await row(page, name).click({ button: 'right' }) }

/** A library with a file of its own and the folders of other workspaces, each with one file. */
async function open(app: Harness, more: (Partial<SpaceInfo> & { id: string; name: string })[] = [], signedIn = false) {
  const root = join(app.dir, 'Library')
  mkdirSync(root)
  writeFileSync(join(root, 'own.md'), '# Own')
  app.spaces = more.map((s) => {
    if (s.away) return space({ kind: 'cloud', cloud: s.id, role: 'owner', ...s })
    const folder = join(root, s.name)
    mkdirSync(folder)
    writeFileSync(join(folder, `${s.name}.md`), `# ${s.name}`)
    return space({ folder, ...(s.kind === 'cloud' && { cloud: `c-${s.id}`, role: 'owner' as const }), ...s })
  })
  await app.openLibrary(root)
  if (signedIn) await app.startSync({ state: 'idle', user, lastSynced: Date.now() })
  await expect(file(app.page, 'own.md')).toBeVisible()
  return root
}

test('shows the files of the chosen workspace, and what is new goes there', async ({ app, page }) => {
  const root = await open(app, [{ id: 'g', name: 'Garden' }, { id: 't', name: 'Studio', kind: 'cloud' }], true)
  await expect(rows(page)).toHaveCount(3)
  expect(await rows(page).evaluateAll((all) => all.map((e) => e.getAttribute('aria-label')))).toEqual(['My workspace', 'Garden', 'Studio. In the cloud, up to date'])
  await expect(row(page, 'My workspace')).toHaveAttribute('aria-selected', 'true')
  // Everything would be there twice.
  await expect(page.getByRole('treeitem')).toHaveCount(1)
  await file(page, 'own.md').click()

  await row(page, 'Garden').click()
  await expect(title(page)).toHaveText('Garden')
  await expect(file(page, 'Garden.md')).toBeVisible()
  await expect(file(page, 'own.md')).toHaveCount(0)
  // The tab stays, and says where it is from.
  await expect(page.getByRole('tab', { name: 'own.md' })).toContainText('My workspace')
  await app.menu('new-markdown')
  await expect(page.getByRole('tab', { name: 'Untitled note.md' })).toHaveAttribute('aria-selected', 'true')
  expect(existsSync(join(root, 'Garden/Untitled note.md'))).toBe(true)
  await app.call('create_document', { kind: 'markdown', text: 'without a place' })
  await app.menu('save')
  await expect.poll(() => existsSync(join(root, 'Garden/Untitled note 2.md'))).toBe(true)

  await page.reload()
  await expect(title(page)).toHaveText('Garden')
  await expect(file(page, 'Garden.md')).toBeVisible()
  expect(readdirSync(root).sort()).toEqual(['Garden', 'Studio', 'own.md'])
  // What was unfolded in one is there again after a look at another.
  mkdirSync(join(root, 'Garden/deep'))
  writeFileSync(join(root, 'Garden/deep/end.md'), '')
  await app.emit('workspace-change', [join(root, 'Garden')])
  await file(page, 'deep').click()
  await expect(file(page, 'end.md')).toBeVisible()
  await row(page, 'My workspace').click()
  await expect(file(page, 'own.md')).toBeVisible()
  await row(page, 'Garden').click()
  await expect(file(page, 'end.md')).toBeVisible()
})

test('makes a local workspace with its name ready to type, and tabs follow a new name', async ({ app, page }) => {
  const root = await open(app)
  await section(page).getByRole('button', { name: 'New workspace' }).click()
  // This app can't sync, so the cloud is not offered.
  await expect(page.getByRole('menuitem')).toHaveCount(1)
  await item(page, 'New local workspace').click()
  const input = page.getByRole('textbox', { name: 'Workspace name' })
  await expect(input).toHaveValue('New workspace')
  await expect(input).toBeFocused()
  await page.keyboard.type('Garden')
  await page.keyboard.press('Enter')
  await expect(row(page, 'Garden')).toHaveAttribute('aria-selected', 'true')
  await expect.poll(() => readdirSync(root).sort()).toEqual(['Garden', 'own.md'])
  await expect(page.getByText('Nothing here yet')).toBeVisible()

  await app.menu('new-markdown')
  await expect(file(page, 'Untitled note.md')).toBeVisible()
  await row(page, 'Garden').dblclick()
  await input.fill('Beds')
  await input.press('Enter')
  await expect.poll(() => existsSync(join(root, 'Beds/Untitled note.md'))).toBe(true)
  await expect(file(page, 'Untitled note.md')).toBeVisible()
  await page.locator('.cm-content').click()
  await page.keyboard.type('followed ')
  await app.menu('save')
  await expect.poll(() => readFileSync(join(root, 'Beds/Untitled note.md'), 'utf8')).toContain('followed')
  expect(existsSync(join(root, 'Garden'))).toBe(false)

  // Refused, the old name is back.
  app.spaceFailure = 'Enter a shorter name.'
  await row(page, 'Beds').dblclick()
  await input.fill('Something else')
  await input.press('Enter')
  await expect(page.getByRole('status')).toContainText('Enter a shorter name.')
  await expect(row(page, 'Beds')).toBeVisible()

  // From the File menu, also with the sidebar hidden.
  await page.getByRole('button', { name: 'Hide sidebar' }).click()
  await app.menu('new-workspace')
  await expect(input).toHaveValue('New workspace')
  await expect(input).toBeFocused()
})

test('the library itself can be renamed and moved, but never removed', async ({ app, page }) => {
  const root = await open(app, [{ id: 'g', name: 'Garden' }]), other = join(app.dir, 'Other')
  await menu(page, 'My workspace')
  await expect(item(page, 'Move to trash')).toBeDisabled()
  await item(page, 'Rename').click()
  await page.keyboard.type('Desk')
  await page.keyboard.press('Enter')
  await expect(title(page)).toHaveText('Desk')
  expect(existsSync(join(root, 'own.md'))).toBe(true)
  await row(page, 'Desk').focus()
  await page.keyboard.press('Delete')
  expect(app.spaceCalls).toEqual(['rename mine Desk'])

  // With the library go all that are in it.
  await menu(page, 'Garden')
  await expect(item(page, 'Reveal in Finder').or(item(page, 'Show in file manager'))).toBeVisible()
  await expect(item(page, 'Change folder…')).toBeVisible()
  await expect(item(page, 'Use default folder')).toHaveCount(0)
  await page.keyboard.press('Escape')
  await row(page, 'Garden').click()
  await file(page, 'Garden.md').click()
  app.nextLibrary = { path: other, move: false }
  await menu(page, 'Desk')
  await item(page, 'Change folder…').click()
  await expect.poll(() => existsSync(join(other, 'Garden/Garden.md'))).toBe(true)
  await expect(file(page, 'Garden.md')).toBeVisible()
  await page.locator('.cm-content').click()
  await page.keyboard.type('moved ')
  await app.menu('save')
  await expect.poll(() => readFileSync(join(other, 'Garden/Garden.md'), 'utf8')).toContain('moved')
  expect(readdirSync(root)).toEqual(['own.md'])
})

test('a workspace goes to the trash after a question, and unsaved text stays open', async ({ app, page }) => {
  await open(app, [{ id: 'g', name: 'Garden' }])
  await file(page, 'own.md').click()
  await row(page, 'Garden').click()
  await file(page, 'Garden.md').click()
  await page.locator('.cm-content:visible').click()
  await page.keyboard.type('precious ')
  app.removeAnswer = false
  await row(page, 'Garden').focus()
  await page.keyboard.press('Delete')
  await expect.poll(() => app.spaceCalls).toEqual(['remove g true'])
  await expect(row(page, 'Garden')).toHaveAttribute('aria-selected', 'true')

  app.removeAnswer = true
  await menu(page, 'Garden')
  await item(page, 'Move to trash').click()
  await expect(rows(page)).toHaveCount(1)
  await expect(row(page, 'My workspace')).toHaveAttribute('aria-selected', 'true')
  await expect(file(page, 'own.md')).toBeVisible()
  await expect(page.getByRole('tab')).toHaveCount(2)
  await expect(page.locator('.cm-content:visible')).toContainText('precious')
  await expect(page.getByLabel('Unsaved changes')).toHaveCount(1)
})

test('signs in first, then makes a local workspace one of the cloud', async ({ app, page }) => {
  await open(app, [{ id: 'g', name: 'Garden' }])
  await app.startSync()
  await expect(section(page).getByRole('button', { name: 'Sign in to the cloud…' })).toBeVisible()
  await menu(page, 'Garden')
  await item(page, 'Make it a cloud workspace…').click()
  // Signing in starts by itself.
  await expect(page.locator('.device-code')).toHaveText('BCDF-2345')
  await app.setSync({ state: 'idle', code: undefined, link: undefined, user })
  const dialog = page.getByRole('dialog', { name: 'Make “Garden” a cloud workspace' })
  await expect(dialog).toContainText('Its one file (1 KB) is uploaded and stored privately in the cloud, in the account of mira@example.com.')
  await expect(dialog).toContainText('The folder stays on this computer. Changes go both ways.')
  await expect(page.getByRole('dialog')).toHaveCount(1)
  expect(app.spaceCalls).toEqual([])

  app.spaceFailure = 'The cloud can’t be reached. Nothing was changed, so try again when you are connected.'
  await dialog.getByRole('button', { name: 'Upload' }).click()
  await expect(dialog.getByRole('alert')).toContainText('The cloud can’t be reached')
  await expect(row(page, 'Garden')).toBeVisible()
  await dialog.getByRole('button', { name: 'Upload' }).click()
  await expect(dialog).toHaveCount(0)
  await expect(row(page, 'Garden. In the cloud, up to date')).toHaveAttribute('aria-selected', 'true')
  await app.setSpaces((all) => all.map((s) => ({ ...s, moving: { what: 'up', done: 31, of: 48 } })))
  await expect(page.getByRole('progressbar', { name: 'Uploading' })).toHaveAttribute('aria-valuetext', '31 of 48 files')
  await expect(section(page).getByRole('button', { name: 'Sign in to the cloud…' })).toHaveCount(0)
})

test('giving up the sign-in gives up what it was for', async ({ app, page }) => {
  await open(app, [{ id: 'g', name: 'Garden' }])
  await app.startSync()
  await section(page).getByRole('button', { name: 'New workspace' }).click()
  await item(page, /New cloud workspace…/).click()
  await page.getByRole('dialog', { name: 'Sync' }).getByRole('button', { name: 'Cancel' }).click()
  await page.keyboard.press('Escape')
  await app.setSync({ state: 'idle', code: undefined, link: undefined, user })
  await expect(section(page).getByRole('button', { name: 'Sign in to the cloud…' })).toHaveCount(0)
  await expect(page.getByRole('dialog')).toHaveCount(0)

  await section(page).getByRole('button', { name: 'New workspace' }).click()
  await item(page, 'New cloud workspace…').click()
  const dialog = page.getByRole('dialog', { name: 'New cloud workspace' })
  await dialog.getByRole('textbox', { name: 'Name' }).fill('Studio')
  await dialog.getByRole('button', { name: 'Create workspace' }).click()
  await expect(row(page, 'Studio. In the cloud, up to date')).toHaveAttribute('aria-selected', 'true')
  expect(app.spaceCalls).toEqual(['createCloud Studio'])
})

test('the files of My workspace move into the cloud workspace it becomes, and open tabs follow', async ({ app, page }) => {
  const root = await open(app, [{ id: 'g', name: 'Garden' }], true)
  await file(page, 'own.md').click()
  await page.locator('.cm-content').click()
  await page.keyboard.type('unsaved ')
  await menu(page, 'My workspace')
  await item(page, 'Make it a cloud workspace…').click()
  const dialog = page.getByRole('dialog')
  await expect(dialog).toContainText('Your files move into a new folder in your library, which is this cloud workspace from then on, and “My workspace” stays here, empty.')
  await dialog.getByRole('button', { name: 'Upload' }).click()
  await expect(row(page, 'My workspace. In the cloud, up to date')).toHaveAttribute('aria-selected', 'true')
  await expect(file(page, 'own.md')).toBeVisible()
  await app.menu('save')
  await expect(page.getByLabel('Unsaved changes')).toHaveCount(0)
  expect(readFileSync(join(root, 'My workspace/own.md'), 'utf8')).toContain('unsaved')
  expect(readdirSync(root).sort()).toEqual(['Garden', 'My workspace'])
  await row(page, 'My workspace').click()
  await expect(page.getByText('Nothing here yet')).toBeVisible()
})

test('downloads a workspace when it is chosen, and says how far it is', async ({ app, page }) => {
  const root = await open(app, [{ id: 'c1', name: 'Studio', away: true }], true)
  let go = () => {}
  app.beforeSpace = () => new Promise<void>((ok) => { go = ok })
  await row(page, 'Studio. In the cloud, not on this computer').click()
  await expect(row(page, 'Studio. Syncing')).toHaveAttribute('aria-selected', 'true')
  // Clicked again it is not downloaded twice.
  await row(page, 'Studio. Syncing').click()
  await expect.poll(() => app.spaceCalls).toEqual(['download c1'])
  go()
  await expect.poll(() => existsSync(join(root, 'Studio'))).toBe(true)
  await expect(title(page)).toHaveText('Studio')
  await app.setSpaces((all) => all.map((s) => ({ ...s, state: 'busy', moving: { what: 'down', done: 12, of: 48 } })))
  await expect(page.getByText('Downloading 12 of 48 files')).toBeVisible()
  await expect(page.getByText('Nothing here yet')).toHaveCount(0)
  // Files are there as they arrive.
  writeFileSync(join(root, 'Studio/a.md'), '# A')
  await app.emit('workspace-change', [join(root, 'Studio')])
  await file(page, 'a.md').click()
  await expect(page.getByRole('tab', { name: 'a.md' })).toBeVisible()
  await app.setSpaces((all) => all.map((s) => ({ ...s, state: null, moving: null })))
  await expect(page.getByRole('progressbar')).toHaveCount(0)
})

test('a download that fails goes back to what was open', async ({ app, page }) => {
  await open(app, [{ id: 'c1', name: 'Studio', away: true }], true)
  app.spaceFailure = 'The disk is full.'
  await row(page, /^Studio/).click()
  await expect(page.getByRole('status')).toContainText('The disk is full.')
  await expect(row(page, 'My workspace')).toHaveAttribute('aria-selected', 'true')
  await expect(row(page, 'Studio. In the cloud, not on this computer')).toBeVisible()
  await expect(file(page, 'own.md')).toBeVisible()
})

test('kept only on this computer, both are in the list and a new download gets its own folder', async ({ app, page }) => {
  const root = await open(app, [{ id: 't', name: 'Studio', kind: 'cloud' }], true)
  app.unsent = 2
  await menu(page, /^Studio/)
  await item(page, 'Keep only on this computer…').click()
  const dialog = page.getByRole('dialog', { name: 'Keep “Studio” only on this computer' })
  await expect(dialog).toContainText('2 changes have not been sent yet and will stay only in this folder.')
  await dialog.getByRole('button', { name: 'Stop syncing' }).click()
  await expect(row(page, 'Studio')).toHaveAttribute('aria-selected', 'true')
  await row(page, 'Studio. In the cloud, not on this computer').click()
  await expect.poll(() => readdirSync(root).sort()).toEqual(['Studio', 'Studio 2', 'own.md'])
  expect(readdirSync(join(root, 'Studio'))).toEqual(['Studio.md'])

  // Removed from here, one of the cloud stays there. A refusal says why.
  app.spaceFailure = 'Some changes have not been sent yet, so “Studio” stays.'
  await menu(page, 'Studio. In the cloud, up to date')
  await item(page, 'Remove from this computer').click()
  await expect(page.getByRole('status')).toContainText('Some changes have not been sent yet')
  await menu(page, 'Studio. In the cloud, up to date')
  await item(page, 'Remove from this computer').click()
  await expect(row(page, 'Studio. In the cloud, not on this computer')).toBeVisible()
  expect(readdirSync(root).sort()).toEqual(['Studio', 'own.md'])
})

test('says when a folder is gone and shows it when it is back', async ({ app, page }) => {
  const root = await open(app, [{ id: 'g', name: 'Garden' }])
  await row(page, 'Garden').click()
  await expect(file(page, 'Garden.md')).toBeVisible()
  renameSync(join(root, 'Garden'), join(app.dir, 'Away'))
  await app.emit('spaces', [app.space('mine'), app.space('g')])
  await expect(row(page, 'Garden. Its folder is missing')).toBeVisible()
  await expect(page.locator('.workspace').getByRole('alert')).toContainText('“Garden” can’t be found')
  await expect(page.locator('.workspace').getByRole('button', { name: /folder…/ })).toHaveText('Choose folder…')
  // There is no folder for new things, so they stay in their tab.
  await app.menu('new-markdown')
  await expect(page.getByRole('tab', { name: 'Untitled note' })).toBeVisible()
  expect(existsSync(join(root, 'Garden'))).toBe(false)
  await page.reload()
  await expect(page.locator('.workspace').getByRole('alert')).toContainText('Put it back, or choose it where it is now.')

  renameSync(join(app.dir, 'Away'), join(root, 'Garden'))
  await page.locator('.workspace').getByRole('button', { name: 'Try again' }).click()
  await expect(file(page, 'Garden.md')).toBeVisible()
  await expect(row(page, 'Garden')).toBeVisible()
})

test('signed out, the folders of the cloud stay in the list with what still works', async ({ app, page }) => {
  await open(app, [{ id: 't', name: 'Studio', kind: 'cloud', out: true }])
  await app.startSync()
  const studio = row(page, 'Studio. Not synced while you are signed out of its account')
  await studio.click()
  await expect(file(page, 'Studio.md')).toBeVisible()
  await studio.click({ button: 'right' })
  await expect(page.getByRole('menuitem')).toHaveText([/Reveal in Finder|Show in file manager/, 'Keep only on this computer…'])
})

test('the mark of a sync neither blinks nor stays away', async ({ app, page }) => {
  await open(app, [{ id: 't', name: 'Studio', kind: 'cloud' }], true)
  const state = (state: SpaceInfo['state']) => app.setSpaces((all) => all.map((s) => ({ ...s, state })))
  const calm = row(page, 'Studio. In the cloud, up to date'), busy = row(page, 'Studio. Syncing')
  // Every change of the name of the row, with the time.
  await calm.evaluate((e) => {
    const seen: [string, number][] = [], w = window as unknown as { __seen: typeof seen }
    w.__seen = seen
    new MutationObserver(() => seen.push([e.getAttribute('aria-label')!, performance.now()])).observe(e, { attributeFilter: ['aria-label'] })
  })
  await state('busy')
  await page.waitForTimeout(300)
  await state(null)
  await page.waitForTimeout(1200)
  expect(await page.evaluate(() => (window as unknown as { __seen: unknown[] }).__seen)).toEqual([])
  await state('busy')
  await expect(busy).toBeVisible()
  await state(null)
  await expect(calm).toBeVisible()
  const [[, from], [, to]] = await page.evaluate(() => (window as unknown as { __seen: [string, number][] }).__seen)
  expect(to - from).toBeGreaterThan(900)
  await state('look')
  await expect(row(page, 'Studio. 0 files changed in two places')).toBeVisible()
})

test('AI apps list, open, make, rename and delete workspaces', async ({ app, page }) => {
  const root = await open(app, [{ id: 'g', name: 'Garden' }, { id: 't', name: 'Studio', kind: 'cloud' }, { id: 'c1', name: 'Far', away: true }], true)
  const change = (action: string, args: object = {}) => app.call('change_workspaces', { action, ...args })
  expect((await app.call('get_status')).workspaces).toEqual([
    { id: 'mine', name: 'My workspace', kind: 'local', folder: root, open: true }, { id: 'g', name: 'Garden', kind: 'local', folder: join(root, 'Garden'), open: false },
    { id: 'c1', name: 'Far', kind: 'cloud', folder: null, open: false, role: 'owner', on_this_computer: false }, { id: 't', name: 'Studio', kind: 'cloud', folder: join(root, 'Studio'), open: false, role: 'owner' }
  ])
  // The folders are not in the list of the library, and can be named in full.
  expect((await app.call('list_folder')).entries.map((e: { name: string }) => e.name)).toEqual(['own.md'])
  expect(await app.call('list_folder', { path: join(root, 'Garden') })).toMatchObject({ total: 1, entries: [{ path: join(root, 'Garden/Garden.md') }] })
  await app.call('change_files', { action: 'create_file', path: join(root, 'Garden'), name: 'seeds.md' })
  await expect(page.getByRole('tab', { name: 'seeds.md' })).toContainText('Garden')
  await expect(row(page, 'My workspace')).toHaveAttribute('aria-selected', 'true')
  await expect(page.locator('.workspace [aria-selected=true]')).toHaveCount(0)

  expect(await change('open', { workspace: 'Garden' })).toMatchObject({ id: 'g', open: true })
  await expect(file(page, 'seeds.md')).toBeVisible()
  expect((await app.call('list_folder')).path).toBe(join(root, 'Garden'))
  expect((await app.call('get_status')).library).toMatchObject({ path: root })

  const made = await change('create', { name: 'Recipes' })
  expect(made).toMatchObject({ name: 'Recipes', kind: 'local', folder: join(root, 'Recipes'), open: false })
  expect(await change('rename', { workspace: made.id, name: 'Cooking' })).toMatchObject({ name: 'Cooking', folder: join(root, 'Cooking') })
  await expect(row(page, 'Cooking')).toBeVisible()
  await expect(row(page, 'Garden')).toHaveAttribute('aria-selected', 'true')
  for (const [action, args, why] of [
    ['delete', { workspace: 'Studio' }, 'only works in the web version'], ['remove_from_computer', { workspace: 'Garden' }, 'is a local workspace'], ['open', { workspace: 'Far' }, 'is not on this computer'], ['stop_sync', { workspace: 'Garden' }, 'is a local workspace'],
    ['open', { workspace: 'nope' }, 'There is no workspace "nope"'], ['create', {}, 'name is required for action create'], ['open', { workspace: 'g', name: 'x' }, 'name does not apply'], ['delete', { workspace: 'g', in_cloud: true }, 'in_cloud does not apply']
  ] as const) await expect(change(action, args)).rejects.toThrow(why)

  // What was the switch in the sync dialog, by the id of the cloud too.
  const near = await change('download', { workspace: 'c1' })
  expect(near).toMatchObject({ name: 'Far', kind: 'cloud', folder: join(root, 'Far') })
  expect(await change('stop_sync', { workspace: 'c-t' })).toMatchObject({ id: 't', kind: 'local', folder: join(root, 'Studio') })
  await expect(change('open', { workspace: 'Studio' })).rejects.toThrow('Several workspaces are named "Studio"')
  await app.setSpaces((all) => all.map((s) => (s.id === near.id ? { ...s, out: true } : s)))
  await expect(change('stop_sync', { workspace: 'Far' })).rejects.toThrow('signed out')
  expect(app.spaceCalls).toEqual(['create Recipes', `rename ${made.id} Cooking`, 'download c1', 'keepLocal t'])
  // What was open in it closes, and the open workspace is the library again.
  await change('open', { workspace: 'Garden' })
  expect(await change('delete', { workspace: 'Garden' })).toEqual({ deleted: 'g', name: 'Garden', in_trash: true })
  await expect(row(page, 'Garden')).toHaveCount(0)
  await expect(page.getByRole('tab', { name: 'seeds.md' })).toHaveCount(0)
  await expect(row(page, 'My workspace')).toHaveAttribute('aria-selected', 'true')
  expect(await change('remove_from_computer', { workspace: 'Far' })).toEqual({ removed: near.id, name: 'Far', still_in_cloud: true })
  const cloud = await change('create', { name: 'Shared', in_cloud: true })
  expect(cloud).toMatchObject({ name: 'Shared', kind: 'cloud', role: 'owner' })
  expect(await change('rename', { workspace: cloud.id, name: 'Together' })).toMatchObject({ name: 'Together' })
})

test('a local workspace gets another folder, and what is open and edited goes along', async ({ app, page }) => {
  const plans = join(app.dir, 'Documents/Plans')
  await open(app, [{ id: 'g', name: 'Garden' }])
  mkdirSync(plans, { recursive: true })
  await row(page, 'Garden').click()
  await file(page, 'Garden.md').click()
  await page.locator('.cm-content').click()
  await page.keyboard.type('unsaved ')
  // Cancelled: nothing changes.
  await menu(page, 'Garden')
  await item(page, 'Change folder…').click()
  await expect.poll(() => app.spaceCalls).toEqual(['changeFolder g false'])
  await expect(file(page, 'Garden.md')).toBeVisible()

  app.nextFolder = { path: plans, move: true }
  await menu(page, 'Garden')
  await item(page, 'Change folder…').click()
  await expect.poll(() => existsSync(join(plans, 'Garden.md'))).toBe(true)
  await expect(file(page, 'Garden.md')).toBeVisible()
  await expect(page.locator('.cm-content')).toContainText('unsaved')
  await app.menu('save')
  await expect(page.getByLabel('Unsaved changes')).toHaveCount(0)
  expect(readFileSync(join(plans, 'Garden.md'), 'utf8')).toContain('unsaved')

  // New documents go there, and the tab says where it is from.
  await app.menu('new-markdown')
  await expect(page.getByRole('tab', { name: 'Untitled note.md' })).toHaveAttribute('aria-selected', 'true')
  await app.call('create_document', { kind: 'markdown', text: 'without a place' })
  await app.menu('save')
  await expect.poll(() => existsSync(join(plans, 'Untitled note 2.md'))).toBe(true)
  await row(page, 'My workspace').click()
  await expect(page.getByRole('tab', { name: 'Garden.md' })).toContainText('Garden')
  await expect(page.getByRole('treeitem')).toHaveCount(2)
  await page.reload()
  await row(page, 'Garden').click()
  await expect(file(page, 'Untitled note 2.md')).toBeVisible()

  // AI apps see the folder and work in it. Choosing one is left to the person.
  expect((await app.call('get_status')).workspaces[1]).toMatchObject({ id: 'g', folder: plans, open: true })
  expect(await app.call('list_folder')).toMatchObject({ path: plans, total: 3 })
  await app.call('change_files', { action: 'rename', path: join(plans, 'Untitled note 2.md'), name: 'seeds.md' })
  await expect(file(page, 'seeds.md')).toBeVisible()
  await expect(app.call('change_workspaces', { action: 'change_folder', workspace: 'Garden' })).rejects.toThrow('action must be one of')

  // Moving the library leaves it alone, and it can come back into it.
  app.nextLibrary = { path: join(app.dir, 'Other'), move: true }
  await menu(page, 'My workspace')
  await item(page, 'Change folder…').click()
  await expect.poll(() => existsSync(join(app.dir, 'Other/own.md'))).toBe(true)
  expect(existsSync(join(plans, 'seeds.md'))).toBe(true)
  await expect(file(page, 'seeds.md')).toBeVisible()
  app.nextFolder = { path: null, move: true }
  await menu(page, 'Garden')
  await item(page, 'Use default folder').click()
  await expect.poll(() => existsSync(join(app.dir, 'Other/Garden 2/seeds.md')) || existsSync(join(app.dir, 'Other/Garden/seeds.md'))).toBe(true)
  await expect(file(page, 'seeds.md')).toBeVisible()
  expect(app.spaceCalls.at(-1)).toBe('changeFolder g true')
})

test('files that stay behind keep their tabs, and the workspace shows what is in the new folder', async ({ app, page }) => {
  const root = await open(app, [{ id: 'g', name: 'Garden' }]), plans = join(app.dir, 'Plans')
  mkdirSync(plans)
  writeFileSync(join(plans, 'Garden.md'), '# Another one')
  await row(page, 'Garden').click()
  await file(page, 'Garden.md').click()
  await page.locator('.cm-content').click()
  await page.keyboard.type('mine ')
  app.nextFolder = { path: plans, move: false }
  await menu(page, 'Garden')
  await item(page, 'Change folder…').click()
  await expect.poll(() => app.listed.at(-1)).toBe(plans)
  // The tab is still that of the old file, which is an ordinary one now.
  await expect(page.getByRole('tab', { name: 'Garden.md' })).toContainText('My workspace')
  await app.menu('save')
  await expect(page.getByLabel('Unsaved changes')).toHaveCount(0)
  expect(readFileSync(join(root, 'Garden/Garden.md'), 'utf8')).toContain('mine')
  expect(readFileSync(join(plans, 'Garden.md'), 'utf8')).toBe('# Another one')
  await file(page, 'Garden.md').click()
  await expect(page.getByRole('tab')).toHaveCount(2)
  await expect(page.locator('.cm-content:visible')).toContainText('Another one')
})

test('a folder on a disk that is not connected is back by itself, or chosen again', async ({ app, page }) => {
  const root = await open(app), disk = join(app.dir, 'Disk'), plans = join(disk, 'Plans')
  mkdirSync(plans, { recursive: true })
  writeFileSync(join(plans, 'a.md'), '# A')
  await app.setSpaces(() => [space({ id: 'g', name: 'Garden', folder: plans, outside: true })])
  await row(page, 'Garden').click()
  await file(page, 'a.md').click()
  await page.locator('.cm-content').click()
  await page.keyboard.type('unsaved ')
  renameSync(disk, join(app.dir, 'Unplugged'))
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  const said = page.locator('.workspace').getByRole('alert')
  await expect(said).toContainText(`${plans} is not there. If it is on a disk that isn’t connected, connect it. If it was moved, choose it again.`)
  await row(page, 'Garden. Its folder is missing').click({ button: 'right' })
  await expect(page.getByRole('menuitem')).toHaveText([/^Rename/, 'Choose folder…', 'Take off the list…'])
  await page.keyboard.press('Escape')
  renameSync(join(app.dir, 'Unplugged'), disk)
  await expect(file(page, 'a.md')).toBeVisible({ timeout: 10_000 })
  await expect(said).toHaveCount(0)

  // Moved for good: pointed to again, the open tab goes on in the new place.
  const moved = join(app.dir, 'Moved')
  renameSync(plans, moved)
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  app.nextFolder = { path: moved, move: false }
  const choose = said.getByRole('button', { name: 'Choose folder…' })
  await expect(choose).toBeVisible()
  await choose.click()
  await expect(file(page, 'a.md')).toBeVisible()
  expect(existsSync(plans)).toBe(false)
  expect(existsSync(join(root, 'own.md'))).toBe(true)
})

test('one outside the library works while the library is not there, and says that it moves for the cloud', async ({ app, page }) => {
  const root = await open(app, [], true), plans = join(app.dir, 'Plans')
  mkdirSync(plans)
  writeFileSync(join(plans, 'a.md'), '# A')
  await app.setSpaces(() => [space({ id: 'g', name: 'Garden', folder: plans, outside: true })])
  await row(page, 'Garden').click()
  await file(page, 'a.md').click()
  app.library = null
  await page.reload()
  await expect(file(page, 'a.md')).toBeVisible()
  app.library = root
  await page.reload()
  await menu(page, 'Garden')
  await item(page, 'Make it a cloud workspace…').click()
  const dialog = page.getByRole('dialog')
  await expect(dialog).toContainText(`Everything in ${plans} moves into a new folder in your library, where synced workspaces are. Changes go both ways.`)
  await dialog.getByRole('button', { name: 'Upload' }).click()
  await expect(row(page, 'Garden. In the cloud, up to date')).toHaveAttribute('aria-selected', 'true')
  await expect(file(page, 'a.md')).toBeVisible()
  expect(existsSync(join(root, 'Garden/a.md'))).toBe(true)
  await menu(page, /^Garden/)
  await expect(item(page, 'Change folder…')).toHaveCount(0)
})
