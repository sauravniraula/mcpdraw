import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { McpToolInfo, Role } from '../../src/shared/cloud'
import type { Schema } from '../../src/renderer/src/lib/commands/schema'

vi.mock('dompurify', () => ({ default: { addHook() {}, sanitize: (s: string) => s } }))
// Drawing needs a real page. What matters here is what would be drawn, and with whose fonts.
vi.mock('../../src/renderer/src/lib/export', () => {
  const drawn = (as: (...a: unknown[]) => unknown) => async (...args: unknown[]) => { used.push(JSON.stringify(args.filter((a) => typeof a !== 'object' || Array.isArray(a)))); return as(...args) }
  return { base64: () => 'aGk=', boardSvg: drawn(() => '<svg width="10" height="10">'), exportBoard: drawn(() => 'file'), exportText: drawn(() => 'file') }
})
/** What the drawing and the server were asked for. */
const used: string[] = []

/**
 * An AI app was let into one workspace, and everything else is not there for it. These tests go through every tool of the web version,
 * so one that is added later is held to the same.
 */

const A = 'wa', B = 'wb', C = 'wc'
let tools: McpToolInfo[], run: (name: string, args: unknown, space: string | string[] | null) => Promise<unknown>
let docs: typeof import('../../src/renderer/src/lib/docs'), spaces: typeof import('../../src/renderer/src/lib/spaces'), path: string, library: typeof import('../../src/renderer/src/lib/workspace'), fonts: typeof import('../../src/renderer/src/lib/fonts')
/** Everything in B has this in its name, so nothing of it can come out unseen. */
const SECRET = /secret|doc-of-b|\bwb\b/i
const content: Record<string, string> = {}
const kinds = { board: 'canvas', md: 'markdown', html: 'html' } as const
const file = (at: string) => { const name = at.split('/').pop()!; return { path: at, name, kind: kinds[name.split('.').pop() as 'md'], content: content[at] ?? '', version: 'v1' } }
const names: Record<string, string> = { [A]: 'Studio', [B]: 'Secret lab', [C]: 'Garden' }, roots: Record<string, string> = { [A]: '/Studio', [B]: '/Secret lab', [C]: '/Garden' }
const rect = (id: string, x: number) => ({ id, type: 'shape', shape: 'rect', x, y: 0, w: 100, h: 60, rotation: 0, opacity: 1, fill: '#ffffff', stroke: '#111111', strokeWidth: 1, dash: 'solid', text: '', color: '#111111', radius: 0, fontSize: 16, align: 'center' })
const board = (name: string) => JSON.stringify({ type: 'canvas-board', version: 1, background: '#ffffff', elements: [{ ...rect('r1', 0), name }, { ...rect('r2', 50), name }], groups: [] })

const called = (method: string, answer: (...a: never[]) => unknown = () => undefined) => async (...args: unknown[]) => {
  used.push(`${method} ${JSON.stringify(args.map((a) => (a instanceof Uint8Array ? 'bytes' : a)))}`)
  return answer(...(args as never[]))
}
const entry = (at: string) => ({ path: at, name: at.split('/').pop()!, kind: 'folder' })
const api = {
  setDirty() {}, setTheme() {}, setAutoSave() {}, recentFiles: async () => [], noteRecent: async () => [],
  mcpOpenPath: called('open', file), openPath: called('open', file), mcpWritePath: called('write', (at: string) => file(at)), mcpReadFile: called('read', () => new Uint8Array(3)), mcpAddFont: called('font', () => ['New']),
  listDir: called('list', (at: string) => [entry(`${at}/Docs`)]), createEntry: called('create', (at: string, name: string) => ({ ...file(`${at}/${name}`) })), renameEntry: called('rename', (at: string, name: string) => entry(`${at.slice(0, at.lastIndexOf('/'))}/${name}`)), moveEntry: called('move', (at: string, to: string) => entry(`${to}/${at.split('/').pop()}`)), trashEntry: called('trash'),
  setPreview: called('preview', () => 'https://x.test/preview/'), svgToPng: called('png', () => new Uint8Array(3)),
  fontList: async () => ({ system: ['Arial'], added: [{ family: 'Ours', source: 'file', faces: [], space: A }, { family: 'Secret Sans', source: 'file', faces: [], space: B }] }), fontCatalog: async () => [{ family: 'Inter', category: 'sans-serif' }], fontGoogle: called('google', (f: string) => f), fontRemove: called('remove font'),
  web: { user: { id: 'u' }, live: async () => null, at: (id: string) => { const s = spaces.useSpaces.getState().list.find((x) => x.id === id); return s ? { workspace: s, root: roots[id] } : null } }
}

beforeAll(async () => {
  const element = { dataset: {}, style: { setProperty() {}, removeProperty() {} }, getContext: () => ({ measureText: (t: string) => ({ width: t.length * 8 }) }) }
  vi.stubGlobal('localStorage', { getItem: () => null, setItem() {} })
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {} }))
  vi.stubGlobal('CSS', { supports: () => true })
  vi.stubGlobal('Image', class { onload = () => {}; naturalWidth = 10; naturalHeight = 10; set src(_: string) { setTimeout(() => this.onload()) } })
  vi.stubGlobal('document', Object.assign(new EventTarget(), { documentElement: element, createElement: () => element, querySelector: () => null }))
  vi.stubGlobal('window', Object.assign(new EventTarget(), { api, devicePixelRatio: 1 }))
  const m = await import('../../src/renderer/src/lib/commands')
  tools = m.webTools()
  run = m.runCommand
  docs = await import('../../src/renderer/src/lib/docs')
  spaces = await import('../../src/renderer/src/lib/spaces')
  library = await import('../../src/renderer/src/lib/workspace')
  fonts = await import('../../src/renderer/src/lib/fonts')
  path = (await import('../../src/renderer/src/lib/commands/schema')).PATH
})

const { stringify } = JSON
const open = (at: string, id: string) => {
  docs.openFile(file(at))
  docs.useDocs.setState((s) => ({ docs: s.docs.map((d) => (d.id === s.active ? { ...d, id } : d)), active: id }))
}
const docOf = (id: string) => docs.useDocs.getState().docs.find((d) => d.id === id)!
const state = (id: string) => { const d = docOf(id); return d && [d.path, d.name, d.dirty, d.kind === 'canvas' ? d.board.serialize() + stringify(d.board.get().selection) + stringify(d.board.get().camera) : d.text] }
const others = () => ['doc-of-b', 'doc-of-b-text'].map(state)
/** B is chosen in the sidebar and has its board in front, as when the person goes there while the app of A works. */
function page(ours: string[] = ['/Studio/plan.md', '/Studio/map.board']) {
  docs.useDocs.setState({ docs: [], active: null, toast: null })
  Object.assign(content, { '/Studio/map.board': board('ours'), '/Studio/plan.md': 'our words', '/Studio/other.board': board('ours'), '/Secret lab/secret.board': board('secret'), '/Secret lab/secret.md': 'secret words' })
  spaces.useSpaces.setState({ open: B, on: { open: called('show') as never, rename: called('name'), make: called('make', (name: string) => { roots.wn = `/${name}`; spaces.useSpaces.setState((s) => ({ list: [...s.list, { id: 'wn', name, role: 'owner', kind: 'cloud' }] })); return 'wn' }) as never, erase: called('erase') as never }, list: [A, B].map((id) => ({ id, name: names[id], role: 'owner' as Role, kind: 'cloud' as const })), of: (at) => (at.startsWith('/Studio/') ? A : at.startsWith('/Secret lab/') ? B : null) })
  library.useWorkspace.setState({ root: { path: roots[B], name: names[B], isDefault: true } })
  for (const at of ours) open(at, at.split('/').pop()!)
  open('/Secret lab/secret.md', 'doc-of-b-text')
  open('/Secret lab/secret.board', 'doc-of-b')
  used.length = 0
}
beforeEach(() => page())

/** Arguments with which each tool does something, without naming a document wherever it can be left out. */
const SAMPLES: Record<string, object[]> = {
  get_design_guide: [{}], get_status: [{}], set_theme: [{ theme: 'dark' }], show_document: [{ document: 'plan.md' }],
  create_document: [{ kind: 'markdown', path: '/Studio/new.md', text: 'x' }, { kind: 'board' }], open_document: [{ path: '/Studio/other.board' }], close_document: [{}, { document: 'plan.md', unsaved: 'discard' }],
  read_text: [{ document: 'plan.md' }], edit_text: [{ document: 'plan.md', text: 'new words' }], save_document: [{}, { document: 'plan.md', path: '/Studio/copy.md' }],
  export_document: [{ path: '/Studio/map.png' }, { document: 'plan.md', path: '/Studio/plan.pdf' }], take_picture: [{}], undo_redo: [{ action: 'undo' }],
  get_board: [{}], read_elements: [{}, { search: 'secret' }], create_elements: [{ elements: [{ type: 'rectangle' }, { type: 'image', path: '/Studio/a.png' }, { type: 'markdown', path: '/Studio/plan.md' }] }], update_elements: [{ updates: [{ ids: ['r1'], fill: '#ff0000' }] }],
  transform_elements: [{ ids: ['r1'], dx: 5 }], arrange_elements: [{ ids: ['r1', 'r2'], action: 'align_left' }], duplicate_elements: [{ ids: ['r1'] }, { ids: ['r1'], to_document: 'map.board' }], delete_elements: [{ ids: ['r1'] }],
  edit_layers: [{ action: 'group', ids: ['r1', 'r2'] }], change_variables: [{ kind: 'color', set: [{ name: 'Ink', light: '#123456' }] }], select_elements: [{ ids: ['r1'] }], set_board: [{ background: '#eeeeee' }], edit_pages: [{ action: 'add' }],
  combine_elements: [{ ids: ['r1', 'r2'], action: 'union' }], add_svg: [{ svg: '<svg/>' }], list_fonts: [{}, { from: 'google' }], change_fonts: [{ action: 'add_google', font: 'Inter' }, { action: 'add_file', path: '/Studio/f.ttf' }, { action: 'remove', font: 'Ours' }],
  set_panels: [{ layers: true }], list_folder: [{}, { path: '/Studio/Docs' }], change_workspaces: [{ action: 'open', workspace: 'Studio' }, { action: 'create', name: 'New' }, { action: 'rename', workspace: A, name: 'Atelier' }, { action: 'delete', workspace: 'Studio', confirm: 'Studio' }],
  change_files: [{ action: 'create_folder', path: '/Studio', name: 'New' }, { action: 'create_file', path: '/Studio', name: 'n.md' }, { action: 'rename', path: '/Studio/plan.md', name: 'p.md' }, { action: 'move', path: '/Studio/plan.md', to: '/Studio/Docs' }, { action: 'trash', path: '/Studio/plan.md' }]
}
/** Reading SVG needs the parser of a browser. */
const FAILS: Record<string, RegExp> = { add_svg: /DOMParser/ }

/** Every place in the input of a tool that a test can put something into, as the arguments with it there. */
function places(schema: Schema, is: (name: string, s: Schema) => boolean, value: string, name = ''): unknown[] {
  if (is(name, schema)) return [value]
  if (schema.items) return places(schema.items, is, value, name).map((v) => [v])
  return Object.entries(schema.properties ?? {}).flatMap(([k, s]) => places(s, is, value, k).map((v) => ({ [k]: v })))
}
const isDocument = (name: string) => /(^|_)document$/.test(name), isPath = (_: string, s: Schema) => s.pattern === path
const tried = async (name: string, args: unknown, space: string | string[] | null = A) => { try { return { result: await run(name, args, space) } } catch (e) { return { error: (e as Error).message } } }
const each = async (check: (t: McpToolInfo) => Promise<void>) => { for (const t of tools) { page(); await check(t) } }

describe('what an app of one workspace sees while another is chosen', () => {
  it('is covered here for every tool', () => {
    expect(Object.keys(SAMPLES).toSorted()).toEqual(tools.map((t) => t.name).toSorted())
    // `within` finds documents and paths by these marks. A field without them would slip through.
    const fields = (s: Schema, name = ''): [string, Schema][] => [[name, s] as [string, Schema], ...(s.items ? fields(s.items, name) : []), ...Object.entries(s.properties ?? {}).flatMap(([k, x]) => fields(x, k))]
    for (const t of tools) for (const [name, s] of fields(t.inputSchema as Schema)) {
      const words = `${t.name}.${name}: ${s.description}`
      if (/\bpath\b(?! \()|\bfile\b|\bfolder of the library/i.test(s.description ?? '') && s.type === 'string' && /absolute/i.test(s.description!)) expect(s.pattern, words).toBe(path)
      if (/^(path|to|file|folder_path)$/.test(name) && s.type === 'string' && !s.enum) expect(s.pattern, words).toBe(path)
      if (/id of (an open|the|a) (document|board)\b/i.test(s.description ?? '')) expect(isDocument(name), words).toBe(true)
    }
  })

  it('is only its own, whatever tool it uses, and the rest stays as it is', async () => {
    await each(async (t) => {
      for (const args of SAMPLES[t.name]) {
        page()
        const before = others(), { result, error } = await tried(t.name, args), what = `${t.name} ${stringify(args)}`
        if (FAILS[t.name]) expect(error, what).toMatch(FAILS[t.name])
        else expect(error, what).toBeUndefined()
        expect(stringify(result) ?? '', what).not.toMatch(SECRET)
        expect(used.join('\n').replace('"search":"secret"', ''), what).not.toMatch(SECRET)
        expect(others(), what).toEqual(before)
        // The sidebar stays with the person.
        expect([spaces.useSpaces.getState().open, library.useWorkspace.getState().root!.path], what).toEqual([B, roots[B]])
      }
    })
  }, 30_000)

  it('is nothing when none of its documents is open, and never the one in front', async () => {
    for (const t of tools) for (const { document: _, ...args } of SAMPLES[t.name] as { document?: string }[]) {
      page([])
      const before = others(), { result, error } = await tried(t.name, args), needs = !!(t.inputSchema as Schema).properties?.document
      if (needs) expect(error, t.name).toBe('No document is open. Use create_document or open_document first.')
      expect(`${stringify(result)} ${error}`, t.name).not.toMatch(SECRET)
      expect(others(), t.name).toEqual(before)
    }
  })

  it('does not have the documents of the other by their id', async () => {
    let count = 0
    await each(async (t) => {
      for (const id of ['doc-of-b', 'doc-of-b-text', 'no-such']) for (const where of places(t.inputSchema as Schema, isDocument, id)) for (const sample of SAMPLES[t.name]) {
        const before = others(), { error } = await tried(t.name, { ...sample, ...(where as object) }), field = Object.keys(where as object)[0]
        // Word for word what an id says that never was.
        expect(error, t.name).toBe(`${field}: no open document has the id "${id}". Open documents: plan.md (plan.md), map.board (map.board).`)
        expect([used, others()], t.name).toEqual([[], before])
        count++
      }
    })
    expect(count).toBeGreaterThan(60)
  })

  it('does not have the files of the other by their path, however deep the path is in the input', async () => {
    const seen: string[] = []
    await each(async (t) => {
      for (const at of ['/Secret lab/secret.md', '/Secret lab', '/Studio (2)/a.md', '/Studiox/a.md', '/studio/a.md', '/', 'C:\\a.md']) for (const where of places(t.inputSchema as Schema, isPath, at)) {
        const { error } = await tried(t.name, where)
        expect(error, `${t.name} ${stringify(where)}`).toBe(`“${at}” is not in this workspace, where every path starts with “/Studio”.`)
        expect(used, t.name).toEqual([])
        seen.push(t.name)
      }
    })
    expect([...new Set(seen)]).toEqual(['create_document', 'open_document', 'save_document', 'export_document', 'create_elements', 'update_elements', 'change_fonts', 'list_folder', 'change_files'])
  })
})

describe('the document that is meant', () => {
  it('is the one of the workspace that was in front last', async () => {
    expect(await tried('get_board', {})).toMatchObject({ result: { document: 'map.board' } })
    docs.activate('plan.md')
    docs.activate('doc-of-b')
    expect(await tried('read_text', {})).toMatchObject({ result: { text: 'our words' } })
    expect(await run('read_text', { document: 'doc-of-b-text' }, B)).toMatchObject({ text: 'secret words' })
    expect(await run('get_status', {}, A)).toMatchObject({ library: { path: '/Studio', name: 'Studio' }, read_only: false, documents: [{ id: 'plan.md', active: true }, { id: 'map.board', active: false }] })
  })
  it('stays the same while the person goes elsewhere during the call', async () => {
    docs.activate('map.board')
    let read = () => {}
    api.mcpReadFile = async () => { await new Promise<void>((ok) => { read = ok }); return new Uint8Array(3) }
    const before = others(), call = run('create_elements', { elements: [{ type: 'image', path: '/Studio/a.png' }] }, A), theirs = run('get_board', {}, B)
    await vi.waitFor(() => { read(); expect(read.name).toBe('') })
    docs.activate('doc-of-b')
    spaces.useSpaces.setState({ open: B })
    await new Promise((done) => setTimeout(done, 5))
    read()
    expect(await call).toMatchObject({ created: [{ type: 'image' }] })
    expect(await theirs).toMatchObject({ document: 'doc-of-b', elements: 2 })
    expect(others()).toEqual(before)
    expect(state('map.board')![3]).toContain('"image"')
  })
  it('shows what is selected only while the person looks at it', async () => {
    for (const id of ['map.board', 'doc-of-b']) { const d = docOf(id); if (d.kind === 'canvas') d.board.select(['r1']) }
    expect(await run('get_status', {}, A)).not.toHaveProperty('selection')
    expect(await run('get_status', {}, B)).toMatchObject({ selection: { document: 'doc-of-b' } })
    docs.activate('map.board')
    expect(await run('get_status', {}, A)).toMatchObject({ selection: { document: 'map.board' } })
    expect(await run('get_status', {}, B)).not.toHaveProperty('selection')
  })
  it('is given up when it went to another workspace meanwhile, before anything in it changes', async () => {
    const move = () => docs.useDocs.setState((s) => ({ docs: s.docs.map((d) => (d.id === 'map.board' ? { ...d, path: '/Secret lab/moved.board' } : d)) }))
    const before = state('map.board')![3], left = { error: 'The document was moved out of this workspace in the meantime.' }, args = { document: 'map.board', elements: [{ type: 'image', path: '/Studio/a.png' }] }
    api.mcpReadFile = async () => { move(); return new Uint8Array(3) }
    expect(await tried('create_elements', args)).toEqual(left)
    expect(state('map.board')![3]).toBe(before)
    // It is one of the other from now on, for an app of that one as well.
    expect(await tried('get_board', { document: 'map.board' })).toEqual({ error: 'document: no open document has the id "map.board". Open documents: plan.md (plan.md).' })
    expect(await tried('set_board', { document: 'map.board', background: '#eeeeee' }, B)).toHaveProperty('result')
  })
})

describe('names that could come out on the side', () => {
  it('fonts are those of the workspace, also in what is made', async () => {
    await fonts.loadFonts()
    expect(await run('list_fonts', {}, A)).toMatchObject({ total: 2, fonts: [{ font: 'Ours' }, { font: 'Arial' }] })
    const text = (font: string) => ({ elements: [{ type: 'rectangle', font }] })
    expect(await tried('create_elements', { document: 'map.board', ...text('Secret Sans') })).toEqual({ error: 'elements[0].font: "Secret Sans" is not available. list_fonts has the names, and change_fonts can add one from Google Fonts or a file.' })
    const named = (font: string) => tried('change_variables', { document: 'map.board', kind: 'font', set: [{ name: 'Body', font }] })
    expect(await named('Secret Sans')).toHaveProperty('error', expect.stringContaining('"Secret Sans" is not available'))
    expect(await named('ours')).toMatchObject({ result: { fonts: [{ name: 'Body', font: 'Ours' }] } })
    expect(await tried('change_fonts', { action: 'remove', font: 'Secret Sans' })).toEqual({ error: '"Secret Sans" was not added, so it cannot be removed.' })
    used.length = 0
    await run('change_fonts', { action: 'add_google', font: 'Inter' }, A)
    expect(used).toEqual(['google ["Inter","wa"]'])
  })
  it('a notice about something else is not the reason of a failure', async () => {
    docs.toast('secret.md: The file no longer exists.', true)
    content['/Studio/broken.board'] = '{'
    const { error } = await tried('open_document', { path: '/Studio/broken.board' })
    expect(error).toMatch(/^Could not open broken\.board/)
    docs.toast('secret.md: The file no longer exists.', true)
    api.mcpWritePath = async () => null as never
    expect(await tried('save_document', { document: 'plan.md', path: '/Studio/x.md' })).toEqual({ error: 'Could not save.' })
  })
  it('a role in one says nothing about the other', async () => {
    const role = (id: string, role: Role) => spaces.useSpaces.setState((s) => ({ list: s.list.map((w) => (w.id === id ? { ...w, role } : w)) }))
    role(B, 'viewer')
    expect(await tried('set_board', { background: '#eeeeee' })).toHaveProperty('result')
    expect(await tried('set_board', { background: '#eeeeee' }, B)).toEqual({ error: 'The person can only view "Secret lab", so set_board does not work here. Commands that only read or show something do.' })
    role(A, 'viewer'); role(B, 'owner')
    expect(await tried('set_board', { background: '#eeeeee' })).toMatchObject({ error: expect.stringContaining('The person can only view "Studio"') })
  })
  it('without a workspace, or one that the person is not in, nothing runs', async () => {
    for (const space of [null, 'wx']) for (const t of tools) expect(await tried(t.name, SAMPLES[t.name][0], space), t.name).toEqual({ error: 'The person is not in this workspace any more.' })
    expect(used).toEqual([])
  })
})

describe('an app of several workspaces', () => {
  const both = [A, C]
  function garden() {
    page()
    api.mcpWritePath = called('write', (at: string) => file(at))
    api.mcpReadFile = called('read', () => new Uint8Array(3)) as never
    Object.assign(content, { '/Garden/herbs.md': 'mint', '/Garden/beds.board': board('beds') })
    spaces.useSpaces.setState((s) => ({ list: [...s.list, { id: C, name: 'Garden', role: 'owner' as Role, kind: 'cloud' as const }], of: (at) => (at.startsWith('/Garden/') ? C : at.startsWith('/Studio/') ? A : at.startsWith('/Secret lab/') ? B : null) }))
    open('/Garden/herbs.md', 'herbs')
    open('/Garden/beds.board', 'beds')
    open('/Secret lab/secret.board', 'doc-of-b')
    used.length = 0
  }
  beforeEach(garden)
  const role = (id: string, role: Role) => spaces.useSpaces.setState((s) => ({ list: s.list.map((w) => (w.id === id ? { ...w, role } : w)) }))

  it('sees all of them at once, and nothing else', async () => {
    const status = await run('get_status', {}, both)
    expect(status).toMatchObject({ workspaces: [{ id: A, name: 'Studio', path: '/Studio', read_only: false, open: false }, { id: C, name: 'Garden', path: '/Garden' }], documents: [{ id: 'plan.md' }, { id: 'map.board' }, { id: 'herbs' }, { id: 'beds', active: true }] })
    expect(stringify(status)).not.toMatch(SECRET)
    expect([await run('read_text', { document: 'plan.md' }, both), await run('read_text', { document: 'herbs' }, both)]).toMatchObject([{ text: 'our words' }, { text: 'mint' }])
    for (const t of tools) for (const args of SAMPLES[t.name]) {
      garden()
      const before = others(), { result, error } = await tried(t.name, args, both), what = `${t.name} ${stringify(args)}`
      expect(`${stringify(result)} ${error}`, what).not.toMatch(SECRET)
      expect(used.join('\n').replace('"search":"secret"', ''), what).not.toMatch(SECRET)
      expect(others(), what).toEqual(before)
    }
    expect(await tried('open_document', { path: '/Secret lab/secret.md' }, both)).toEqual({ error: '“/Secret lab/secret.md” is in none of the workspaces that this app may use. Every path starts with the one it is in: “/Studio”, “/Garden”.' })
    expect(await tried('read_text', { document: 'doc-of-b-text' }, both)).toHaveProperty('error', expect.stringContaining('no open document has the id'))
  }, 30_000)

  it('works from one into another', async () => {
    expect(await tried('save_document', { document: 'herbs', path: '/Studio/herbs.md' }, both)).toHaveProperty('result')
    expect(used.join()).toContain('/Studio/herbs.md')
    garden()
    expect(await tried('duplicate_elements', { document: 'map.board', ids: ['r1'], to_document: 'beds' }, both)).toHaveProperty('result')
    expect(stringify(state('beds'))).toContain('ours')
    expect(await tried('list_folder', { path: '/Garden' }, both)).toHaveProperty('result.path', '/Garden')
  })

  it('uses in each the role that the person has there', async () => {
    role(A, 'viewer')
    expect(await tried('set_board', { document: 'beds', background: '#eeeeee' }, both)).toHaveProperty('result')
    expect(await tried('set_board', { document: 'map.board', background: '#eeeeee' }, both)).toMatchObject({ error: expect.stringContaining('can only view "Studio"') })
    expect(await tried('change_files', { action: 'trash', path: '/Studio/plan.md' }, both)).toMatchObject({ error: expect.stringContaining('can only view "Studio"') })
    expect(await tried('duplicate_elements', { document: 'map.board', ids: ['r1'], to_document: 'beds' }, both)).toHaveProperty('result')
    expect(await tried('duplicate_elements', { document: 'beds', ids: ['r1'], to_document: 'map.board' }, both)).toMatchObject({ error: expect.stringContaining('can only view "Studio"') })
    expect(await tried('export_document', { document: 'map.board', path: '/Garden/map.png' }, both)).toHaveProperty('result')
    expect(await tried('export_document', { document: 'beds', path: '/Studio/beds.png' }, both)).toMatchObject({ error: expect.stringContaining('can only view "Studio"') })
  })

  it('makes, renames and deletes workspaces, only its own and as an owner', async () => {
    const change = (args: object) => tried('change_workspaces', args, both)
    role(C, 'admin')
    for (const [args, error] of [
      [{ action: 'delete', workspace: 'Secret lab', confirm: 'Secret lab' }, 'There is no workspace "Secret lab". get_status lists them.'], [{ action: 'open', workspace: B }, 'There is no workspace "wb". get_status lists them.'],
      [{ action: 'rename', workspace: 'Garden', name: 'x' }, 'The person is not an owner of "Garden", so they can’t rename it.'], [{ action: 'delete', workspace: 'Garden', confirm: 'Garden' }, 'The person is not an owner of "Garden", so they can’t delete it.'],
      [{ action: 'delete', workspace: 'Studio' }, 'confirm is required for action delete.'], [{ action: 'delete', workspace: A, confirm: 'studio' }, 'confirm must be the exact name of the workspace, "Studio". Nothing was deleted.'], [{ action: 'create' }, 'name is required for action create.']
    ] as const) expect(await change(args), stringify(args)).toEqual({ error })
    expect(used).toEqual([])
    expect(await change({ action: 'rename', workspace: 'Studio', name: ' Atelier ' })).toMatchObject({ result: { id: A, name: 'Atelier', path: '/Studio' } })
    expect(await change({ action: 'delete', workspace: A, confirm: 'Studio' })).toEqual({ result: { deleted: A, name: 'Studio' } })
    expect(used).toEqual(['name ["wa","Atelier"]', 'erase ["wa"]'])
    spaces.useSpaces.setState((s) => ({ list: s.list.filter((w) => w.id === A) }))
    expect(await change({ action: 'delete', workspace: A, confirm: 'Studio' })).toHaveProperty('error', expect.stringContaining('the only workspace'))
  })
})
