import { expect, test as base, type BrowserContext, type Page, type WebSocketRoute } from '@playwright/test'
import * as decoding from 'lib0/decoding'
import * as encoding from 'lib0/encoding'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { extname, join } from 'node:path'
import { messageYjsUpdate, readSyncMessage, writeSyncStep1, writeUpdate } from 'y-protocols/sync'
import * as Y from 'yjs'
import { kindFromName } from '../../src/shared/api'
import { MESSAGE, reaches, type CloudFile, type FromTab, type McpApp, type McpToolInfo, type Role } from '../../src/shared/cloud'
import { fileOfDoc, fillDoc, type LiveKind } from '../../src/shared/collab'

/**
 * The tools of AI apps in the web version as it is built, called as the server calls them. Files, rooms and the hub are small
 * stand-ins that keep to docs/cloud/PLAN.md and MCP.md; the real ones have their own tests.
 */

const TYPES: Record<string, string> = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.woff2': 'font/woff2' }
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64')
const TOOLS = JSON.parse(readFileSync(join(__dirname, '../../cloud/src/tools.json'), 'utf8')) as McpToolInfo[]
const user = { id: 'u1', name: 'Mira Chen', email: 'mira@example.com', image: null }
const app = (more: Partial<McpApp> = {}): McpApp => ({ id: 'a1', name: 'Claude Code', host: '127.0.0.1', workspaces: ['w1'], access: 'edit', created: 1, used: null, ...more })

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any
interface Tab { ws: WebSocketRoute; hello: Extract<FromTab, { type: 'hello' }>; fronts: number; open: boolean }

class Cloud {
  role: Role = 'owner'
  /** The second workspace, of the same person. Null when they are not in it. */
  second: { name: string; role: Role } | null = { name: 'Client work', role: 'viewer' }
  /** Whether rooms can't be joined, and those that were are left. */
  away = false
  cut() { this.away = true; for (const ws of this.joined.keys()) void ws.close({ code: 1012 }); this.joined.clear() }
  /** Requests of the workspace that do not get an answer. */
  dead: string | null = null
  apps: McpApp[] = [app()]
  readonly files = new Map<string, CloudFile>()
  private readonly content = new Map<string, Buffer>()
  private readonly rooms = new Map<string, Y.Doc>()
  private readonly joined = new Map<WebSocketRoute, string>()
  /** One that an app made. */
  third: { name: string; role: Role } | null = null
  roleIn = (workspace: string) => (workspace === 'w1' ? this.role : workspace === 'w3' ? this.third?.role : this.second?.role)
  /** Everything that changes something, as method and path. */
  readonly changes: string[] = []
  readonly tabs: Tab[] = []
  asked = 0
  private seq = 0
  private calls = 0
  private readonly waiting = new Map<string, (r: Extract<FromTab, { type: 'reply' }>) => void>()
  constructor(readonly context: BrowserContext, readonly url: string) {}

  put(name: string, data: string | Buffer | null, parent: string | null = null, id = `f${this.files.size + 1}`, workspace = this.files.get(id)?.workspace ?? 'w1'): CloudFile {
    const bytes = data === null ? null : Buffer.from(data as string)
    const f: CloudFile = { id, workspace, parent, name, kind: bytes ? kindFromName(name) ?? 'other' : 'folder', size: bytes?.length ?? 0, version: bytes && createHash('sha256').update(bytes).digest('hex'), seq: ++this.seq, updated: Date.now(), updatedBy: 'u1', deleted: false }
    this.files.set(id, f)
    if (bytes) this.content.set(id, bytes)
    return f
  }
  /** What a file holds, with what is in its room. */
  read(f: CloudFile): Buffer {
    const doc = this.rooms.get(f.id)
    if (doc) this.put(f.name, fileOfDoc(doc, f.kind as LiveKind), f.parent, f.id)
    return this.content.get(f.id)!
  }
  at(path: string): CloudFile | undefined {
    let found: CloudFile | undefined
    const workspace = path.startsWith('/Studio/') ? 'w1' : 'w2'
    for (const name of path.split('/').slice(2)) found = [...this.files.values()].find((f) => !f.deleted && f.workspace === workspace && f.parent === (found?.id ?? null) && f.name === name)
    return found
  }
  text = (path: string) => this.read(this.at(path)!).toString()

  private room(ws: WebSocketRoute, f: CloudFile) {
    if (this.away) return void ws.close({ code: 1012 })
    let doc = this.rooms.get(f.id)
    if (!doc) { this.rooms.set(f.id, (doc = new Y.Doc())); fillDoc(doc, f.kind as LiveKind, this.content.get(f.id)!.toString()) }
    const message = (write: (e: encoding.Encoder) => void) => { const e = encoding.createEncoder(); encoding.writeVarUint(e, MESSAGE.sync); write(e); ws.send(Buffer.from(encoding.toUint8Array(e))) }
    const tell = (u: Uint8Array, from: unknown) => { if (from !== ws) message((e) => writeUpdate(e, u)) }
    doc.on('update', tell)
    ws.onClose(() => doc.off('update', tell))
    ws.onMessage((data) => {
      if (typeof data === 'string') return ws.send('pong')
      const d = decoding.createDecoder(new Uint8Array(data)), answer = encoding.createEncoder()
      if (decoding.readVarUint(d) !== MESSAGE.sync) return
      if (this.roleIn(f.workspace) === 'viewer' && data[1] === messageYjsUpdate) throw new Error('A viewer sent a change')
      encoding.writeVarUint(answer, MESSAGE.sync)
      readSyncMessage(d, answer, doc, ws)
      if (encoding.length(answer) > 1) ws.send(Buffer.from(encoding.toUint8Array(answer)))
    })
    this.joined.set(ws, f.workspace)
    this.access(ws, f.workspace)
    message((e) => writeSyncStep1(e, doc))
  }
  private access = (ws: WebSocketRoute, workspace: string) => ws.send(Buffer.concat([Buffer.from([MESSAGE.note]), Buffer.from(JSON.stringify({ type: 'access', canEdit: this.roleIn(workspace) !== 'viewer' }))]))
  /** Someone gets another role while documents are open. */
  become(role: Role) { this.role = role; this.joined.forEach((w, ws) => this.access(ws, w)) }
  /** The person is taken out of the second workspace. */
  remove() { this.second = null; for (const [ws, w] of this.joined) if (w === 'w2') { this.joined.delete(ws); void ws.close({ code: 4403 }) } }

  async start() {
    await this.context.routeWebSocket(/\/files\/\w+\/live$/, (ws) => this.room(ws, this.files.get(/files\/(\w+)\/live$/.exec(ws.url())![1])!))
    await this.context.routeWebSocket(/\/api\/v1\/hub$/, (ws) => {
      const tab: Tab = { ws, hello: null as never, fronts: 0, open: true }
      ws.onClose(() => { tab.open = false })
      ws.onMessage((data) => {
        if (data === 'ping') return ws.send('pong')
        const m = JSON.parse(String(data)) as FromTab
        if (m.type === 'hello') { tab.hello = m; this.tabs.push(tab) }
        else if (m.type === 'front') tab.fronts++
        else this.waiting.get(m.id)!(m)
      })
    })
    await this.context.route('**/api/**', async (route) => {
      const req = route.request(), url = new URL(req.url()), path = url.pathname.replace(/^\/api\/(v1|auth)/, ''), method = req.method(), q = url.searchParams
      const json = (value: unknown, status = 200) => route.fulfill({ status, json: value })
      const fail = (code: string, status: number, message = code, file?: CloudFile) => json({ error: { code, message }, file }, status)
      const body = () => req.postDataBuffer() ?? Buffer.alloc(0)
      const workspace = /^\/w\/(w\d)\//.exec(path)?.[1]
      if (workspace && workspace === this.dead) return fail('unavailable', 503, 'The server had a problem.')
      if (workspace && !this.roleIn(workspace)) return fail('not-found', 404, 'This workspace does not exist, or you are not in it.')
      if (path === '/config') return json({ google: true, password: true, email: true })
      if (path === '/me') return json({ user, workspaces: [{ id: 'w1', name: 'Studio', role: this.role }, ...(this.second ? [{ id: 'w2', ...this.second }] : []), ...(this.third ? [{ id: 'w3', ...this.third }] : [])] })
      if (path === '/organization/create') { this.third = { name: req.postDataJSON().name, role: 'owner' }; return json({ id: 'w3', name: this.third.name }) }
      if (path === '/organization/delete') { this.changes.push(`delete ${req.postDataJSON().organizationId}`); this.third = null; return json({ id: 'w3' }) }
      if (path === '/organization/update') { const { data, organizationId } = req.postDataJSON(); if (organizationId === 'w2') this.second!.name = data.name; if (organizationId === 'w3') this.third!.name = data.name; return json({ id: organizationId }) }
      if (path === '/mcp/request') return json({ name: 'Claude Code', host: '127.0.0.1', local: true })
      if (path === '/mcp/decide') { const { workspaces, access } = req.postDataJSON(); this.apps = [app({ workspaces, access })]; return json({ to: 'http://127.0.0.1:5123/callback?code=abc' }) }
      if (path === '/mcp/apps') { this.asked++; return json(this.apps) }
      if (path.startsWith('/mcp/apps/')) { this.apps = this.apps.filter((a) => a.id !== path.split('/').at(-1)); return route.fulfill({ status: 204 }) }
      if (path.endsWith('/changes')) { const since = Number(q.get('since')); return json({ files: [...this.files.values()].filter((f) => f.workspace === workspace && f.seq > since && (since || !f.deleted)), seq: this.seq, more: false }) }
      if (path.endsWith('/fonts') && method === 'GET') return json([])
      if (path.endsWith('/previews')) return json({ url: '/preview/token/' })
      if (path.endsWith('/render')) return route.fulfill({ body: PNG, contentType: 'image/png' })
      if (method !== 'GET') { this.changes.push(`${method} ${path}`); if (workspace && this.roleIn(workspace) === 'viewer') return fail('forbidden', 403) }
      const taken = (name: string, parent: string | null) => [...this.files.values()].some((f) => !f.deleted && f.workspace === workspace && f.parent === parent && f.name.toLowerCase() === name.toLowerCase())
      if (path === `/w/${workspace}/files`) {
        const name = q.get('name')!, parent = q.get('parent')
        return taken(name, parent) ? fail('name-taken', 409, `“${name}” already exists here.`) : json(this.put(name, q.has('folder') ? null : body(), parent, undefined, workspace), 201)
      }
      const [, id, part, sha] = /^\/w\/w\d\/files\/(\w+)(?:\/(\w+))?(?:\/(\w+))?$/.exec(path) ?? [], f = this.files.get(id)
      if (!f || f.deleted || f.workspace !== workspace) return fail('not-found', 404, 'This no longer exists.')
      if (part === 'blobs') return sha ? route.fulfill({ status: 204 }) : fail('not-found', 404)
      if (part && method === 'GET') { const data = this.read(f); return route.fulfill({ body: data, headers: { etag: `"${this.files.get(id)!.version}"` } }) }
      if (part) return req.headers()['if-match'] === `"${f.version}"` ? json(this.put(f.name, body(), f.parent, id)) : fail('conflict', 412, 'conflict', f)
      const next = { ...f, ...(method === 'DELETE' ? { deleted: true } : req.postDataJSON()), seq: ++this.seq }
      this.files.set(id, next)
      return json(next)
    })
  }

  /** The tab that calls go to: the one that was in front last is not told apart here, the newest is taken. */
  get tab(): Tab { return this.tabs.filter((t) => t.open).at(-1)! }
  /** Calls a tool as an app does. Fails with what the app is told. */
  async call(name: string, args: object = {}): Promise<Any> {
    expect(TOOLS.map((t) => t.name)).toContain(name)
    const id = `c${++this.calls}`, reply = await new Promise<Extract<FromTab, { type: 'reply' }>>((done) => { this.waiting.set(id, done); this.tab.ws.send(JSON.stringify({ type: 'call', id, name, args, app: 'Claude Code', spaces: ['w1', 'w2', 'w3'].filter((w) => this.roleIn(w) && reaches(this.apps[0].workspaces, w)) })) })
    if (reply.error !== undefined) throw new Error(reply.error)
    return reply.result
  }
  async open(page: Page, path = '/w/w1') {
    const before = this.tabs.length
    await page.goto(this.url + path)
    await expect.poll(() => this.tabs.length).toBe(before + 1)
  }
}

const test = base.extend<{ cloud: Cloud }, { site: string }>({
  site: [async ({}, use) => {
    const dir = mkdtempSync(join(tmpdir(), 'whitepaper-mcp-'))
    for (;;) try {
      execFileSync(process.execPath, ['node_modules/vite/bin/vite.js', 'build', '--logLevel', 'error', '--outDir', dir], { env: { ...process.env, VITE_TARGET: 'web' }, stdio: 'pipe' })
      break
    } catch (e) {
      // Vite builds a project once at a time, and another test file can be building it just now.
      if (!/another Vite build/.test(String((e as { stderr?: Buffer }).stderr))) throw e
      await new Promise((done) => setTimeout(done, 500))
    }
    const rule = /^\/\*\n((?: {2}.+\n)+)/m.exec(readFileSync(join(dir, '_headers'), 'utf8'))![1]
    const headers = Object.fromEntries(rule.trim().split('\n').map((l) => /^\s*([^:]+): (.+)$/.exec(l)!.slice(1)))
    const server = createServer((req, res) => {
      // As the server does: other people's HTML never runs as a page of the app.
      if (req.url!.startsWith('/preview/')) { res.writeHead(200, { 'content-type': 'text/html', 'content-security-policy': 'sandbox allow-scripts allow-popups allow-forms' }).end('<h1>Hi</h1>'); return }
      const path = new URL(req.url!, 'http://x').pathname, file = path !== '/' && existsSync(join(dir, path)) ? join(dir, path) : join(dir, 'index.html')
      res.writeHead(200, { ...headers, 'content-type': TYPES[extname(file)] ?? 'text/plain' }).end(readFileSync(file))
    })
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
    await use(`http://localhost:${(server.address() as AddressInfo).port}`)
    server.close()
    rmSync(dir, { recursive: true, force: true })
  }, { scope: 'worker', timeout: 120_000 }],
  cloud: async ({ context, site }, use) => {
    const errors: string[] = []
    context.on('weberror', (e) => { if (!e.error().stack?.includes('expectHitTarget')) errors.push(`${e.error().message}\n${e.error().stack}`) })
    context.on('console', (m) => { if (/Content Security Policy|Refused to/i.test(m.text())) errors.push(m.text()) })
    const cloud = new Cloud(context, site)
    await cloud.start()
    await use(cloud)
    expect(errors, 'errors in the page').toEqual([])
  }
})

test('writes, changes and reads a document that saves itself', async ({ cloud, page }) => {
  await cloud.open(page)
  expect(cloud.tab.hello).toEqual({ type: 'hello', id: expect.any(String), front: expect.any(Boolean) })
  expect(await cloud.call('get_status')).toMatchObject({ documents: [], library: { path: '/Studio', name: 'Studio' }, read_only: false })

  const made = await cloud.call('create_document', { kind: 'markdown', path: '/Studio/Plan.md', text: '# Plan\n\none two\n' })
  expect(made).toMatchObject({ name: 'Plan.md', path: '/Studio/Plan.md', unsaved: false, active: true })
  await expect(page.getByRole('tab', { name: 'Plan.md' })).toBeVisible()
  expect(await cloud.call('edit_text', { edits: [{ old: 'one', new: '1' }] })).toMatchObject({ changed: true })
  await expect(page.locator('.cm-content')).toContainText('1 two')
  // Nobody pressed save: this only waits for the room.
  expect(await cloud.call('save_document')).toMatchObject({ id: made.id, unsaved: false })
  expect(cloud.text('/Studio/Plan.md')).toBe('# Plan\n\n1 two\n')
  expect(cloud.changes).toEqual(['POST /w/w1/files'])
  expect(await cloud.call('read_text')).toMatchObject({ text: '# Plan\n\n1 two\n' })
  await cloud.call('undo_redo', { action: 'undo' })
  await cloud.call('save_document')
  expect(cloud.text('/Studio/Plan.md')).toBe('# Plan\n\none two\n')
  expect((await cloud.call('take_picture', { max_size: 400 })).image).toMatch(/^iVBOR/)

  // Saving under another name goes on with the copy.
  await expect(cloud.call('create_document', { kind: 'markdown', path: '/Studio/Plan.md' })).rejects.toThrow('open in another tab')
  expect(await cloud.call('save_document', { path: '/Studio/Copy.md' })).toMatchObject({ id: made.id, path: '/Studio/Copy.md', unsaved: false })
  await cloud.call('edit_text', { text: 'copy' })
  // Closing right after an edit loses nothing and asks nothing.
  await cloud.call('close_document')
  expect([cloud.text('/Studio/Copy.md'), cloud.text('/Studio/Plan.md')]).toEqual(['copy', '# Plan\n\none two\n'])
  await expect(cloud.call('create_document', { kind: 'markdown', path: '/Studio/Plan.md' })).rejects.toThrow('“/Studio/Plan.md” already exists.')
  await expect(cloud.call('open_document', { path: '/Users/mira/Plan.md' })).rejects.toThrow('every path starts with “/Studio”')

  // Without a path it is only in the tab, until it gets one.
  const loose = await cloud.call('create_document', { kind: 'html', text: '<h1>Hi</h1>' })
  expect(loose).toMatchObject({ path: null, unsaved: true })
  await expect(cloud.call('save_document')).rejects.toThrow('path is required')
  await expect(cloud.call('close_document')).rejects.toThrow('has unsaved changes')
  expect(await cloud.call('save_document', { path: '/Studio/Hi.html' })).toMatchObject({ id: loose.id, unsaved: false })
  expect(cloud.text('/Studio/Hi.html')).toBe('<h1>Hi</h1>')
  expect((await cloud.call('take_picture')).image).toMatch(/^iVBOR/)
})

test('draws on a board, takes a picture of it and works with files', async ({ cloud, page }) => {
  await cloud.open(page)
  await cloud.call('create_document', { kind: 'board', path: '/Studio/Map.board' })
  const { created } = await cloud.call('create_elements', { elements: [{ type: 'rectangle', ref: 'a', x: 0, y: 0, width: 200, height: 100, fill: '#dbe7ff', text: 'Start' }, { type: 'sticky', ref: 'b', x: 400, y: 0, text: 'Next' }, { type: 'arrow', from: { element: 'a' }, to: { element: 'b' } }] })
  await expect(page.locator(`[data-element="${created[0].id}"]`)).toContainText('Start')
  expect((await cloud.call('read_elements')).total).toBe(3)
  const picture = Buffer.from((await cloud.call('take_picture', { max_size: 600 })).image, 'base64')
  expect([picture.readUInt32BE(16), picture.length > 1000]).toEqual([600, true])
  await cloud.call('save_document')
  expect(JSON.parse(cloud.text('/Studio/Map.board')).elements.map((e: { id: string }) => e.id)).toEqual(created.map((e: { id: string }) => e.id))

  expect(await cloud.call('change_files', { action: 'create_folder', path: '/Studio', name: 'Exports' })).toMatchObject({ entry: { path: '/Studio/Exports', kind: 'folder' } })
  expect(await cloud.call('export_document', { path: '/Studio/Exports/map.png' })).toEqual({ path: '/Studio/Exports/map.png', format: 'png' })
  await cloud.call('export_document', { path: '/Studio/Exports/map.svg' })
  expect(cloud.text('/Studio/Exports/map.svg')).toContain('<svg')
  await expect(cloud.call('export_document', { path: '/Studio/Exports/map.svg' })).rejects.toThrow('already exists')
  await cloud.call('export_document', { path: '/Studio/Exports/map.svg', overwrite: true })
  // A picture of the workspace, and a document, onto the board.
  cloud.put('Note.md', '# Note')
  const more = await cloud.call('create_elements', { elements: [{ type: 'image', path: '/Studio/Exports/map.png', width: 100 }, { type: 'markdown', path: '/Studio/Note.md' }] })
  expect(more.created).toMatchObject([{ type: 'image', width: 100 }, { type: 'markdown' }])
  await expect(cloud.call('create_elements', { elements: [{ type: 'image', path: '/Studio/none.png' }] })).rejects.toThrow('There is no file “/Studio/none.png”')

  expect((await cloud.call('list_folder', { path: '/Studio/Exports' })).entries.map((e: { name: string }) => e.name)).toEqual(['map.png', 'map.svg'])
  await cloud.call('change_files', { action: 'rename', path: '/Studio/Map.board', name: 'Launch.board' })
  await cloud.call('change_files', { action: 'move', path: '/Studio/Launch.board', to: '/Studio/Exports' })
  expect((await cloud.call('get_status')).documents).toMatchObject([{ name: 'Launch.board', path: '/Studio/Exports/Launch.board' }])
  await cloud.call('change_files', { action: 'trash', path: '/Studio/Exports' })
  expect(await cloud.call('list_folder')).toMatchObject({ total: 1, entries: [{ name: 'Note.md' }] })
  expect((await cloud.call('get_status')).documents).toEqual([])
})

test('a viewer’s tab shows and reads, and refuses everything else', async ({ cloud, page }) => {
  cloud.role = 'viewer'
  cloud.put('Plan.md', '# Plan')
  cloud.put('Map.board', JSON.stringify({ type: 'canvas-board', version: 1, background: '#ffffff', elements: [{ id: 'n1', type: 'sticky', x: 0, y: 0, w: 180, h: 180, rotation: 0, opacity: 1, text: 'Ask Lee', fontSize: 16, color: '#1f2430', align: 'left', fill: '#ffe58a' }] }))
  await cloud.open(page)
  const no = 'The person can only view "Studio"'
  await cloud.call('open_document', { path: '/Studio/Plan.md' })
  expect(await cloud.call('get_status')).toMatchObject({ read_only: true, documents: [{ name: 'Plan.md', unsaved: false }] })
  expect(await cloud.call('read_text')).toMatchObject({ text: '# Plan' })
  await expect(cloud.call('edit_text', { text: 'mine' })).rejects.toThrow(no)
  await cloud.call('open_document', { path: '/Studio/Map.board' })
  expect((await cloud.call('select_elements', { ids: ['n1'] })).selection.ids).toEqual(['n1'])
  expect((await cloud.call('take_picture')).image).toMatch(/^iVBOR/)
  expect(await cloud.call('set_panels', { layers: false })).toMatchObject({ layers: false })
  for (const [name, args] of [['create_elements', { elements: [{ type: 'sticky' }] }], ['delete_elements', { ids: ['n1'] }], ['create_document', { kind: 'markdown' }], ['create_document', { kind: 'markdown', path: '/Studio/New.md' }], ['save_document', { path: '/Studio/Copy.board' }], ['export_document', { path: '/Studio/map.png' }], ['change_files', { action: 'trash', path: '/Studio/Plan.md' }], ['undo_redo', { action: 'undo' }], ['set_board', { background: '#000000' }]] as const) await expect(cloud.call(name, args), name).rejects.toThrow(no)
  expect((await cloud.call('get_status')).documents).toMatchObject([{ unsaved: false }, { unsaved: false, elements: 1 }])
  expect([cloud.changes, cloud.text('/Studio/Plan.md')]).toEqual([[], '# Plan'])
  await expect(page.getByLabel('Unsaved changes')).toHaveCount(0)
})

test('a document that can no longer be edited refuses changes with the reason', async ({ cloud, page }) => {
  cloud.put('Plan.md', '# Plan')
  await cloud.open(page, '/w/w1/f/f1')
  await cloud.call('edit_text', { text: 'before' })
  await cloud.call('save_document')
  // The room says that the person only views from now on, while the page still knows the old role.
  cloud.become('viewer')
  await expect(page.getByText('View only')).toBeVisible()
  await expect(cloud.call('edit_text', { text: 'after' })).rejects.toThrow('"Plan.md" cannot be changed now, because the person can only view it.')
  expect(await cloud.call('get_status')).toMatchObject({ documents: [{ unsaved: false }] })
  expect(cloud.text('/Studio/Plan.md')).toBe('before')
})

test('a tab is only connected while an app is', async ({ cloud, page, context }) => {
  cloud.apps = []
  const loaded: string[] = []
  page.on('request', (r) => loaded.push(r.url()))
  await page.goto(`${cloud.url}/w/w1`)
  await expect(page.getByText('What are you making?')).toBeVisible()
  await expect.poll(() => cloud.asked).toBe(1)
  await page.waitForLoadState('networkidle')
  expect(cloud.tabs).toEqual([])
  const chunks = loaded.filter((u) => u.endsWith('.js')).length

  // Another tab of the browser connects one, or disconnects it.
  const other = await context.newPage()
  await other.goto(`${cloud.url}/sign-in?error=x`)
  const tell = () => other.evaluate(() => { const c = new BroadcastChannel('whitepaper-mcp'); c.postMessage('changed'); c.close() })
  cloud.apps = [app()]
  await tell()
  await expect.poll(() => cloud.tabs.length).toBe(1)
  // Only now it has loaded the tools.
  expect(loaded.filter((u) => u.endsWith('.js')).length).toBeGreaterThan(chunks)
  expect((await cloud.call('get_status')).documents).toEqual([])
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  await expect.poll(() => cloud.tabs[0].fronts).toBeGreaterThan(0)

  // The server restarts, and the tab comes back under the same name.
  await cloud.tab.ws.close({ code: 1012 })
  await expect.poll(() => cloud.tabs.length).toBe(2)
  expect(cloud.tabs[1].hello.id).toBe(cloud.tabs[0].hello.id)
  cloud.apps = []
  await tell()
  await expect.poll(() => cloud.tabs[1].open).toBe(false)
  await page.waitForTimeout(1500)
  expect(cloud.tabs).toHaveLength(2)
})

test('allowing an app in one tab connects the other, and disconnecting it there ends that', async ({ cloud, page, context }) => {
  cloud.apps = []
  await page.goto(`${cloud.url}/w/w1`)
  await expect.poll(() => cloud.asked).toBe(1)
  const asks = await context.newPage()
  await context.route('http://127.0.0.1:5123/**', (route) => route.fulfill({ body: 'You can close this page.' }))
  await asks.goto(`${cloud.url}/connect?client_id=c&redirect_uri=${encodeURIComponent('http://127.0.0.1:5123/callback')}`)
  await asks.getByRole('button', { name: 'Allow', exact: true }).click()
  await expect(asks.getByText('You can close this page.')).toBeVisible()
  await expect.poll(() => cloud.tabs.length).toBe(1)
  await cloud.call('create_document', { kind: 'markdown', path: '/Studio/Plan.md' })
  await expect(page.getByRole('tab', { name: 'Plan.md' })).toBeVisible()

  await page.getByRole('button', { name: 'AI apps: Claude Code is working in Studio' }).click()
  await expect(page.getByRole('dialog', { name: 'AI apps' })).toContainText('Working now, reads and changes')
  await page.getByRole('button', { name: 'All connected apps…' }).click()
  await page.getByRole('region', { name: 'Connected AI apps' }).getByRole('button', { name: 'Disconnect Claude Code from all your workspaces' }).click()
  await expect.poll(() => cloud.tabs[0].open).toBe(false)
})

const tab = (page: Page, name: string) => page.getByRole('tab', { name })
const choose = (page: Page, name: string) => page.getByRole('option', { name: new RegExp(`^${name}`) }).click()
const files = (page: Page) => page.getByRole('tree').getByRole('treeitem')
const at = (page: Page) => new URL(page.url()).pathname
/** A mark that only a page has that was not loaded again. */
const mark = (page: Page) => page.evaluate(() => { (window as { same?: boolean }).same = true })
const same = (page: Page) => page.evaluate(() => (window as { same?: boolean }).same === true)

test('another workspace is chosen without loading the page, and the tabs stay what they are', async ({ cloud, page }) => {
  cloud.apps = []
  cloud.put('Plan.md', '# Plan')
  cloud.put('Brief.md', '# Brief', null, 'b1', 'w2')
  await page.goto(`${cloud.url}/w/w1`)
  await files(page).filter({ hasText: 'Plan.md' }).click()
  await mark(page)
  await page.locator('.cm-content').click()
  await page.keyboard.press('ControlOrMeta+End')
  await page.keyboard.type(' typed')
  // In the middle of it: nothing asks, and nothing is lost.
  await choose(page, 'Client work')
  await expect(files(page)).toHaveText(['Brief.md'])
  await expect(page.getByRole('button', { name: 'Client work', exact: true })).toBeVisible()
  await expect(tab(page, 'Plan.md')).toHaveAttribute('title', 'Plan.md, in Studio')
  await expect.poll(() => cloud.text('/Studio/Plan.md')).toBe('# Plan typed')
  expect(at(page)).toBe('/w/w1/f/f1')
  await page.locator('.cm-content').click()
  await page.keyboard.press('ControlOrMeta+End')
  await page.keyboard.type(' more')
  await expect.poll(() => cloud.text('/Studio/Plan.md')).toBe('# Plan typed more')

  // What is only read there is only read, beside a tab that can be edited.
  await files(page).filter({ hasText: 'Brief.md' }).click()
  await expect(page.getByText('View only')).toBeVisible()
  await expect(page.getByRole('button', { name: 'New document' })).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Share' })).toHaveCount(0)
  expect(at(page)).toBe('/w/w2/f/b1')
  await expect(page).toHaveTitle('Brief.md')
  await tab(page, 'Plan.md').click()
  await expect(page.getByText('View only')).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Share' })).toBeVisible()
  // Coming to a tab leaves the sidebar alone.
  await expect(files(page)).toHaveText(['Brief.md'])

  await tab(page, 'Brief.md').click()
  await page.goBack()
  await expect(files(page)).toHaveText(['Plan.md'])
  await expect(tab(page, 'Plan.md')).toHaveAttribute('aria-selected', 'true')
  await expect.poll(() => at(page)).toBe('/w/w1/f/f1')
  await page.goForward()
  await expect(files(page)).toHaveText(['Brief.md'])
  expect(await same(page)).toBe(true)
  for (const name of ['Plan.md', 'Brief.md']) await page.getByRole('button', { name: `Close ${name}` }).click()
  await expect.poll(() => at(page)).toBe('/w/w2')
  await expect(page).toHaveTitle('Client work – Whitepaper')
  // The page that is loaded again begins where it was.
  await page.reload()
  await expect(files(page)).toHaveText(['Brief.md'])
})

test('two workspaces of one name stay apart, and a new name changes no tab', async ({ cloud, page }) => {
  cloud.apps = []
  cloud.second = { name: 'Studio', role: 'owner' }
  cloud.put('Plan.md', 'first')
  cloud.put('Plan.md', 'second', null, 'b1', 'w2')
  await page.goto(`${cloud.url}/w/w2/f/b1`)
  await expect(page.locator('.cm-content')).toHaveText('second')
  await page.getByRole('option', { name: 'Studio' }).first().click()
  await files(page).filter({ hasText: 'Plan.md' }).click()
  await expect(page.getByRole('tab')).toHaveCount(2)
  await expect(page.locator('section:not([hidden]) .cm-content')).toHaveText('first')
  await page.locator('section:not([hidden]) .cm-content').click()
  await page.keyboard.type('the ')
  await expect.poll(() => cloud.text('/Studio/Plan.md')).toContain('the ')
  expect(cloud.read(cloud.files.get('b1')!).toString()).toBe('second')
  await page.getByRole('option', { name: 'Studio' }).last().dblclick()
  await page.getByLabel('Workspace name').fill('Harbour')
  await page.keyboard.press('Enter')
  await expect(page.getByRole('option', { name: 'Harbour' })).toBeVisible()
  await expect(page.getByRole('tab').filter({ hasText: 'Studio' })).toHaveCount(1)
  await page.getByRole('tab').first().click()
  await page.locator('section:not([hidden]) .cm-content').click()
  await page.keyboard.type('x')
  await expect.poll(() => cloud.read(cloud.files.get('b1')!).toString()).toContain('x')
})

test('someone who is taken out of a workspace keeps what was not saved', async ({ cloud, page }) => {
  cloud.apps = []
  cloud.second = { name: 'Client work', role: 'member' }
  cloud.put('Plan.md', '# Plan')
  cloud.put('Brief.md', '# Brief', null, 'b1', 'w2')
  cloud.put('Notes.md', '# Notes', null, 'b2', 'w2')
  await page.goto(`${cloud.url}/w/w2/f/b1`)
  await files(page).filter({ hasText: 'Notes.md' }).click()
  await expect(page.getByRole('tab')).toHaveCount(2)
  await expect.poll(() => page.locator('.live-state').getAttribute('data-state')).toBe('live')
  await mark(page)
  // Typed while there is no connection, and before anyone here knows.
  cloud.cut()
  await expect(page.getByText('Offline')).toBeVisible()
  await page.locator('section:not([hidden]) .cm-content').click()
  await page.keyboard.press('ControlOrMeta+End')
  await page.keyboard.type(' precious')
  await expect(page.getByLabel('Unsaved changes')).toHaveCount(1)
  cloud.remove()
  await page.evaluate(() => window.dispatchEvent(new Event('whitepaper:workspaces')))
  await expect(page.getByText('You are no longer in “Client work”.')).toBeVisible({ timeout: 20_000 })
  await expect(page.getByRole('option')).toHaveText(['Studio'])
  await expect(files(page)).toHaveText(['Plan.md'])
  // What was saved is closed, and the rest waits for a place that can be written.
  await expect(tab(page, 'Brief.md')).toHaveCount(0)
  await expect(page.getByLabel('Unsaved changes')).toHaveCount(1)
  await expect(page.locator('.cm-content')).toHaveText('# Notes precious')
  expect(await same(page)).toBe(true)
  cloud.away = false
  await page.keyboard.press('ControlOrMeta+s')
  await expect.poll(() => cloud.at('/Studio/Notes.md') && cloud.text('/Studio/Notes.md')).toBe('# Notes precious')
  await expect(page.getByLabel('Unsaved changes')).toHaveCount(0)
})

test('a server that is away while another workspace is chosen says so, and the tabs go on', async ({ cloud, page }) => {
  cloud.apps = []
  cloud.dead = 'w2'
  cloud.put('Plan.md', '# Plan')
  cloud.put('Brief.md', '# Brief', null, 'b1', 'w2')
  await page.goto(`${cloud.url}/w/w1/f/f1`)
  await expect(page.locator('.cm-content')).toHaveText('# Plan')
  await choose(page, 'Client work')
  await expect(page.getByText('This workspace can’t be shown')).toBeVisible()
  await expect(files(page)).toHaveCount(0)
  await page.locator('.cm-content').click()
  await page.keyboard.type('x')
  await expect.poll(() => cloud.text('/Studio/Plan.md')).toContain('x')
  cloud.dead = null
  await page.getByRole('button', { name: 'Try again' }).click()
  await expect(files(page)).toHaveText(['Brief.md'])
  // Going to and fro quickly ends where the last click went.
  for (const name of ['Studio', 'Client work', 'Studio']) await choose(page, name)
  await expect(files(page)).toHaveText(['Plan.md'])
})

test('an app of one workspace works there while the person is in another', async ({ cloud, page }) => {
  cloud.second = { name: 'Secret lab', role: 'owner' }
  cloud.put('Plan.md', '# Plan')
  cloud.put('Secret.md', '# Secret', null, 'b1', 'w2')
  await cloud.open(page)
  // Also with nothing open of the workspace.
  await choose(page, 'Secret lab')
  expect(await cloud.call('list_folder')).toMatchObject({ path: '/Studio', total: 1 })
  await cloud.call('open_document', { path: '/Studio/Plan.md' })
  await choose(page, 'Secret lab')
  await files(page).filter({ hasText: 'Secret.md' }).click()
  await expect(page.getByRole('tab')).toHaveCount(2)
  expect(cloud.tab.open).toBe(true)
  await expect(page.getByRole('button', { name: 'AI apps: No AI app is working in Secret lab' })).toBeVisible()

  const status = await cloud.call('get_status')
  expect(status).toMatchObject({ library: { path: '/Studio', name: 'Studio' }, documents: [{ name: 'Plan.md', active: true }] })
  expect(JSON.stringify(status)).not.toMatch(/secret/i)
  expect(await cloud.call('read_text')).toMatchObject({ text: '# Plan' })
  await cloud.call('edit_text', { text: '# New' })
  await cloud.call('save_document')
  expect([cloud.text('/Studio/Plan.md'), cloud.read(cloud.files.get('b1')!).toString()]).toEqual(['# New', '# Secret'])
  for (const [name, args] of [['open_document', { path: '/Secret lab/Secret.md' }], ['list_folder', { path: '/Secret lab' }], ['change_files', { action: 'move', path: '/Studio/Plan.md', to: '/Secret lab' }], ['save_document', { path: '/Secret lab/x.md' }]] as const)
    await expect(cloud.call(name, args), name).rejects.toThrow('is not in this workspace, where every path starts with “/Studio”.')
  const id = await page.getByRole('tab', { name: 'Secret.md' }).getAttribute('id')
  await expect(cloud.call('close_document', { document: id!.slice(4), unsaved: 'discard' })).rejects.toThrow('no open document has the id')

  // What it opens comes to the front, and the sidebar stays with the person.
  await cloud.call('create_document', { kind: 'board', path: '/Studio/Map.board' })
  await expect(tab(page, 'Map.board')).toHaveAttribute('title', 'Map.board, in Studio')
  await expect(files(page)).toHaveText(['Secret.md'])
  await expect(page.getByRole('button', { name: 'Secret lab', exact: true })).toBeVisible()
  await choose(page, 'Studio')
  await expect(files(page)).toHaveText(['Map.board', 'Plan.md'])
  await expect(page.getByRole('button', { name: 'AI apps: Claude Code is working in Studio' })).toBeVisible()
})

test('one app works in several workspaces at once, and makes, renames and deletes them', async ({ cloud, page }) => {
  cloud.apps = [app({ workspaces: 'all' })]
  cloud.second = { name: 'Client work', role: 'member' }
  cloud.put('Notes.md', '# Notes')
  await cloud.open(page)
  expect(await cloud.call('get_status')).toMatchObject({ workspaces: [{ id: 'w1', name: 'Studio', path: '/Studio', role: 'owner', open: true }, { id: 'w2', name: 'Client work', path: '/Client work', role: 'member', open: false }] })
  // From one into the other, while the sidebar stays with the person.
  const notes = await cloud.call('open_document', { path: '/Studio/Notes.md' }), { text } = await cloud.call('read_text', { document: notes.id })
  const board = await cloud.call('create_document', { kind: 'board', path: '/Client work/Plan.board' })
  await cloud.call('create_elements', { document: board.id, elements: [{ type: 'sticky', text }] })
  await cloud.call('save_document', { document: board.id })
  await cloud.call('save_document', { document: notes.id, path: '/Client work/Notes.md' })
  expect(cloud.text('/Client work/Plan.board')).toContain('# Notes')
  expect([cloud.text('/Client work/Notes.md'), cloud.text('/Studio/Notes.md')]).toEqual(['# Notes', '# Notes'])
  await expect(page.getByRole('tree', { name: 'Studio' }).getByRole('treeitem')).toHaveText(['Notes.md'])
  await expect(page.getByRole('option', { name: 'Studio', selected: true })).toBeVisible()

  const change = (args: object) => cloud.call('change_workspaces', args)
  expect(await change({ action: 'create', name: 'Garden' })).toMatchObject({ id: 'w3', path: '/Garden', role: 'owner', open: false })
  await expect(page.getByRole('listbox', { name: 'Workspaces' }).getByRole('option')).toHaveText(['Studio', 'Client work', 'Garden'])
  await cloud.call('create_document', { kind: 'markdown', path: '/Garden/Herbs.md', text: 'mint' })
  expect(await change({ action: 'open', workspace: 'Garden' })).toMatchObject({ open: true })
  await expect(files(page)).toHaveText(['Herbs.md'])
  expect(await change({ action: 'rename', workspace: 'w3', name: 'Allotment' })).toMatchObject({ name: 'Allotment', path: '/Garden' })
  await expect(page.getByRole('listbox', { name: 'Workspaces' }).getByRole('option')).toHaveText(['Studio', 'Client work', 'Allotment'])
  await expect(change({ action: 'delete', workspace: 'w3', confirm: 'Garden' })).rejects.toThrow('confirm must be the exact name')
  await expect(change({ action: 'delete', workspace: 'w2', confirm: 'Client work' })).rejects.toThrow('not an owner')
  expect(await change({ action: 'delete', workspace: 'w3', confirm: 'Allotment' })).toEqual({ deleted: 'w3', name: 'Allotment' })
  await expect(page.getByRole('listbox', { name: 'Workspaces' }).getByRole('option')).toHaveText(['Studio', 'Client work'])
  await expect(tab(page, 'Herbs.md')).toHaveCount(0)
  expect(cloud.changes.filter((c) => c.startsWith('delete'))).toEqual(['delete w3'])
})

test('on a phone the bar keeps what is needed, and an open document covers the files', async ({ cloud, page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  cloud.put('Map.board', '')
  await cloud.open(page)
  const fits = async (name: string | RegExp, role: 'button' | 'dialog' = 'button') => { const box = (await page.getByRole(role, { name }).boundingBox())!; expect([box.x >= 0, box.x + box.width <= 390], String(name)).toEqual([true, true]) }
  await page.getByRole('button', { name: /^AI apps:/ }).click()
  await fits('AI apps', 'dialog')
  await page.keyboard.press('Escape')
  await files(page).filter({ hasText: 'Map.board' }).click()
  await expect(page.getByRole('tree', { name: 'Studio' })).toBeHidden()
  await expect(tab(page, 'Map.board')).toBeVisible()
  for (const name of [/^Account:/, 'Show sidebar', 'Share', 'Export']) await fits(name)
  await expect(page.getByRole('button', { name: /^AI apps:|^Theme|^New document/ })).toHaveCount(0)
  await cloud.call('get_status')
  await fits('AI apps: Claude Code is working in Studio')
  await fits('Export')
  await page.getByRole('button', { name: 'Show sidebar' }).click()
  await expect(page.getByRole('tree', { name: 'Studio' })).toBeVisible()
})
