// Workspaces of the real app, without the cloud: node --test tests/native/spaces.test.mjs
// sync.test.mjs has what needs a server.
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { App, scratch, sleep, until } from './app.mjs'

const NAME = JSON.parse(readFileSync(new URL('../../src-tauri/tauri.conf.json', import.meta.url), 'utf8')).productName

test('local workspaces are folders of the library that are found wherever they go', { timeout: 240_000 }, async () => {
  const data = scratch(), library = join(data, NAME)
  let app = await App.start({ data })
  const seen = () => app.eval(`[...document.querySelectorAll('.space')].map((r) => r.getAttribute('aria-label'))`)
  const files = () => app.eval(`[...document.querySelectorAll('.workspace-row')].map((r) => r.getAttribute('aria-label'))`)
  const is = (what, read, want) => until(`${what} ${JSON.stringify(want)}`, async () => JSON.stringify(await read()) === JSON.stringify(want)).catch(async (e) => { throw new Error(`${e.message}, found ${JSON.stringify(await read())}`) })
  const choose = (name) => app.eval(`document.querySelector('.space[aria-label="${name}"]').click()`)
  const list = () => app.run('return window.api.spaces.list()')
  try {
    await is('the workspaces', seen, ['My workspace'])
    await app.menu('New Markdown Document')
    await is('the files', files, ['Untitled note.md'])

    // Made from the menu, with the name ready to type.
    await app.menu('New Local Workspace')
    await until('the name', () => app.eval(`document.activeElement?.getAttribute('aria-label') === 'Workspace name'`))
    await app.eval(`(document.execCommand('insertText', false, 'Garden'), document.activeElement.blur())`)
    await is('the workspaces', seen, ['My workspace', 'Garden'])
    await until('the folder', () => existsSync(join(library, 'Garden')))
    await is('the files', files, [])
    await app.menu('New Markdown Document')
    await until('the note', () => existsSync(join(library, 'Garden/Untitled note.md')))
    await is('the files', files, ['Untitled note.md'])

    // It is not in the list of the library, and nothing there takes its name.
    await choose('My workspace')
    await is('the files', files, ['Untitled note.md'])
    assert.match(await app.run(`return window.api.createEntry(${JSON.stringify(library)}, 'garden', true).then(() => '', String)`), /A workspace has a folder with the name/)
    assert.match(await app.run(`return window.api.trashEntry(${JSON.stringify(join(library, 'Garden'))}).then(() => '', String)`), /is the folder of a workspace/)

    // Renamed by another program while the app runs: the open tab saves to the new place.
    renameSync(join(library, 'Garden'), join(library, 'Beds'))
    await until('the new place', async () => (await list())[1].folder === join(library, 'Beds'))
    await sleep(800)
    await app.type('still here ')
    await app.menu('Save')
    await until('the text', () => readFileSync(join(library, 'Beds/Untitled note.md'), 'utf8').includes('still here'))
    assert.ok(!existsSync(join(library, 'Garden')))
    await choose('Garden')
    await is('the files', files, ['Untitled note.md'])

    // Moved while it does not run, with something else in its old place.
    await app.stop()
    mkdirSync(join(library, 'Work'))
    renameSync(join(library, 'Beds'), join(library, 'Work/Beds'))
    mkdirSync(join(library, 'Garden'))
    app = await App.start({ data })
    await is('the workspaces', seen, ['My workspace', 'Garden'])
    assert.equal(await app.eval(`document.querySelector('.space[aria-selected=true]').textContent`), 'Garden')
    await is('the files', files, ['Untitled note.md'])
    assert.equal((await list())[1].folder, join(library, 'Work/Beds'))

    // Gone: said so, and never made again.
    rmSync(join(library, 'Work'), { recursive: true })
    await until('the message', () => app.eval(`document.querySelector('.space[aria-selected=true]').getAttribute('aria-label') === 'Garden. Its folder is missing'`))
    assert.deepEqual(readdirSync(join(library, 'Garden')), [])
    assert.ok(!existsSync(join(library, 'Work')))

    // Into the trash of the test, after a question.
    const id = await app.run(`return window.api.spaces.create('Scratch')`)
    writeFileSync(join(library, 'Scratch/x.md'), 'x')
    const ask = () => app.eval(`(window.__gone = undefined, void window.api.spaces.remove(${JSON.stringify(id)}, false).then((v) => { window.__gone = v }, (e) => { window.__gone = String(e) }))`)
    await ask()
    assert.match(JSON.stringify(await app.sheet()), /Move “Scratch” to the trash\?.*1 file goes to the trash/)
    await app.answer('Cancel')
    assert.ok(await until('the answer', async () => (await app.eval('window.__gone')) === false) && existsSync(join(library, 'Scratch/x.md')))
    await choose('My workspace')
  } finally { await app.stop(); rmSync(data, { recursive: true, force: true }) }
})

test('the folder of a local workspace is changed to one outside the library, with an edited document open', { timeout: 240_000 }, async () => {
  const data = scratch(), other = scratch(), library = join(data, NAME), plans = join(other, 'Plans')
  let app = await App.start({ data })
  const files = () => app.eval(`[...document.querySelectorAll('.workspace-row')].map((r) => r.getAttribute('aria-label'))`)
  const shows = (want) => until(`the files ${want}`, async () => JSON.stringify(await files()) === JSON.stringify(want)).catch(async (e) => { throw new Error(`${e.message}, found ${JSON.stringify(await files())}`) })
  const change = (item) => app.run(`
    document.querySelector('.space[aria-label="Garden"]').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 60, clientY: 100 }))
    await new Promise((ok) => setTimeout(ok, 200)); [...document.querySelectorAll('[role=menuitem]')].find((b) => b.textContent.startsWith('${item}')).click()`)
  const unsaved = () => app.eval(`!!document.querySelector('[aria-label="Unsaved changes"]')`)
  try {
    mkdirSync(plans)
    writeFileSync(join(plans, 'there.md'), '# There before')
    const id = await app.run(`return window.api.spaces.create('Garden')`)
    mkdirSync(join(library, 'Garden/docs'))
    writeFileSync(join(library, 'Garden/docs/seeds.md'), '# Seeds')
    writeFileSync(join(library, 'Garden/plan.md'), '# Plan')
    await until('the workspace', () => app.eval(`!!document.querySelector('.space[aria-label="Garden"]')`))
    await app.eval(`document.querySelector('.space[aria-label="Garden"]').click()`)
    await shows(['docs', 'plan.md'])
    await app.eval(`document.querySelector('.workspace-row[aria-label="plan.md"]').click()`)
    await until('the document', () => app.eval(`!!document.querySelector('.cm-content')`))
    await sleep(400)
    await app.type('edited ')
    await until('the edit', unsaved)

    // Cancelled, and refused with the reason.
    await change('Change folder…'); await app.choose(plans)
    assert.match(JSON.stringify(await app.sheet()), /Move the files of “Garden” to “Plans”\?.*Something is in the new folder already/)
    await app.answer('Cancel')
    assert.deepEqual(readdirSync(plans), ['there.md'])
    await change('Change folder…'); await app.choose(join(library, 'Garden/docs'))
    await until('the reason', async () => (await app.eval('document.querySelector(".toast")?.textContent ?? ""')).includes('inside the current one'))

    await change('Change folder…'); await app.choose(plans); await app.answer('Move Files')
    await shows(['docs', 'plan.md', 'there.md'])
    assert.ok(!existsSync(join(library, 'Garden')) && await unsaved(), 'nothing is saved or lost on the way')
    await app.menu('Save')
    await until('the text', () => readFileSync(join(plans, 'plan.md'), 'utf8') === 'edited # Plan')
    assert.ok(!existsSync(join(library, 'Garden')))
    // Changes by other programs show there as well.
    writeFileSync(join(plans, 'late.md'), '# Late')
    await shows(['docs', 'late.md', 'plan.md', 'there.md'])
    assert.equal((await app.run('return window.api.recentFiles()')).find((r) => r.name === 'plan.md').path, join(plans, 'plan.md'))
    // The page names a path, and Rust decides whether it may.
    assert.match(await app.run(`return window.api.listDir(${JSON.stringify(other)}).then(() => '', String)`), /outside your workspaces/)

    await app.stop()
    app = await App.start({ data })
    await shows(['docs', 'late.md', 'plan.md', 'there.md'])
    const [, garden] = await app.run('return window.api.spaces.list()')
    assert.deepEqual([garden.id, garden.folder, garden.outside, garden.gone], [id, plans, true, false])
    assert.equal(readFileSync(join(plans, 'docs/seeds.md'), 'utf8'), '# Seeds')

    // Gone while it runs, with something else in its place, and back again.
    renameSync(plans, join(other, 'Away'))
    mkdirSync(plans)
    await app.run('window.dispatchEvent(new Event("focus"))')
    await until('the message', () => app.eval(`document.querySelector('.workspace [role=alert]')?.textContent.includes('is not there')`))
    assert.match(await app.run(`return window.api.listDir(${JSON.stringify(plans)}).then(() => '', String)`), /outside your workspaces|can’t be found/)
    assert.deepEqual(readdirSync(plans), [])
    rmSync(plans, { recursive: true })
    renameSync(join(other, 'Away'), plans)
    await shows(['docs', 'late.md', 'plan.md', 'there.md'])
    await app.eval(`document.querySelector('.space[aria-label="My workspace"]').click()`)
  } finally { await app.stop(); for (const dir of [data, other]) rmSync(dir, { recursive: true, force: true }) }
})
