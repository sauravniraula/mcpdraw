import type { Api, DocKind, GoogleFont, McpStatus, MenuCommand, OpenedFile } from '../../../shared/api'
import { MAX_FILE, type CloudFile, type CloudUser, type CloudWorkspace } from '../../../shared/cloud'
import { useSpaces } from '../lib/spaces'
import { askClose, askOpen, askTrash, pickFiles, tell, type Listed } from './dialogs'
import { folderOf, memberOf, nameOf, openSpace, reason, writes, type SpaceFiles } from './files'
import { call } from './http'
import { sameName, segment, type Moved } from './tree'

/**
 * `window.api` in the browser, on top of the HTTP API of the server. A path starts with its workspace, so everything about a file
 * goes to the workspace the file is in, whichever is chosen in the sidebar. What has no path says for which one it is.
 */

const mac = navigator.platform.startsWith('Mac')
const TYPES: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml', avif: 'image/avif', md: 'text/markdown', markdown: 'text/markdown', html: 'text/html', htm: 'text/html' }
const DOCUMENTS = '.board,.md,.markdown,.html,.htm'
/** Fonts that computers and phones have, whatever their system. A page may not ask which others there are. */
const FONTS = ['Arial', 'Courier New', 'Georgia', 'Times New Roman', 'Trebuchet MS', 'Verdana']

/**
 * The commands that the desktop app has in its menu, for the keys that browsers leave to pages. Those of new windows and tabs
 * are not among them.
 */
export function commandFor(e: Pick<KeyboardEvent, 'key' | 'code' | 'metaKey' | 'ctrlKey' | 'shiftKey' | 'altKey'>, isMac: boolean): MenuCommand | null {
  if (isMac ? !e.metaKey || e.ctrlKey : !e.ctrlKey || e.metaKey) return null
  // By place, because Option types another character on a Mac.
  if (e.altKey) return e.shiftKey ? null : e.code === 'KeyL' ? 'toggle-layers' : e.code === 'KeyP' ? 'toggle-properties' : null
  // By letter, wherever it is, and by place on a keyboard without Latin letters.
  const key = /^[\x20-\x7e]$/.test(e.key) ? e.key.toLowerCase() : e.code.replace(/^Key/, '').toLowerCase()
  if (e.code === 'Backslash' || key === '\\') return e.shiftKey ? null : 'toggle-sidebar'
  if (e.shiftKey) return ({ s: 'save-as', e: 'export-pdf', z: 'redo' } as const)[key] ?? null
  return ({ s: 'save', o: 'open', z: 'undo' } as const)[key] ?? null
}
const TYPING = 'input:not([type=range], [type=checkbox], [type=color]), textarea, [contenteditable]:not([contenteditable=false])'

/** What else the web version needs of its files, besides `window.api`. */
interface Files {
  /** What the server knows a path as. Null when there is nothing. */
  at(path: string): CloudFile | null
  fresh(space: string): Promise<void>
  show(path: string | null): void
  use(ids: string[]): void
  hold(space: string): () => void
}
let web: Files = { at: () => null, fresh: async () => {}, show() {}, use() {}, hold: () => () => {} }
export const fileAt = (path: string): CloudFile | null => web.at(path)
/** Resolves once the list of files of a workspace is current. It is not kept so while nobody sees the page, which is when AI apps use it. */
export const upToDate = (space: string): Promise<void> => web.fresh(space)
/** Keeps the address of the page that of the document in front, so that it can be shared and survives a reload. */
export const showInAddress = (path: string | null): void => web.show(path)
/** The workspaces that have open tabs. Their files are kept current as well, but not as closely as those of the chosen one. */
export const useTabsOf = (ids: string[]): void => web.use(ids)
/** Keeps a workspace in use while an AI app works in it, also when the person goes to another one. Returns what ends that. */
export const holdSpace = (space: string): (() => void) => web.hold(space)

export function createWebApi({ user, workspaces, open: first }: { user: CloudUser; workspaces: CloudWorkspace[]; open: string }): Api {
  // Paths. Two workspaces can have the same name, and names change, so each gets a start of its own that stays while the page is open.

  const roots = new Map<string, string>(), spaces = new Map<string, SpaceFiles>()
  function rootOf({ id, name }: { id: string; name: string }): string {
    const known = roots.get(id)
    if (known) return known
    const taken = [...roots.values()], stem = `/${segment(name)}`
    let root = stem
    for (let i = 2; taken.some((r) => sameName(r, root)); i++) root = `${stem} (${i})`
    roots.set(id, root)
    return root
  }
  const idOf = (path: string): string | null => { const root = `/${path.split('/')[1]}`; return [...roots].find(([, r]) => r === root)?.[0] ?? null }
  useSpaces.setState({ list: workspaces.map(({ id, name, role }) => ({ id, name, role, kind: 'cloud' as const })), open: first, of: idOf })
  // In the order of the account, so that each keeps its paths from one visit to the next.
  workspaces.forEach(rootOf)
  useSpaces.subscribe((s) => s.list.forEach(rootOf))

  /** The files of a workspace, which are only asked for when something needs them. */
  function space(id: string): SpaceFiles {
    let s = spaces.get(id)
    if (!s) {
      s = openSpace(id, rootOf(memberOf(id) ?? { id, name: 'Workspace' }), user)
      s.tree.onChange((moved) => { void follow(moved.files); if (moved.dirs.length) heard.forEach((cb) => cb(moved.dirs)) })
      spaces.set(id, s)
      watch()
    }
    return s
  }
  const chosen = () => space(useSpaces.getState().open ?? first)
  /** The workspace a path is in. One that is in none is looked for in the chosen one, which says that it is not there. */
  const of = (path: string) => { const id = idOf(path); return id ? space(id) : chosen() }
  const for_ = (id?: string) => (id ? space(id) : chosen())
  /** Where something new can go: the workspace it is from, or else one that the person may write in, the chosen one first. */
  function writable(id?: string): SpaceFiles {
    const { open, list } = useSpaces.getState(), to = [id, open, ...list.map((s) => s.id)].find((x) => x && writes(x))
    if (!to) throw new Error('You can only view your workspaces, so there is no place to save this.')
    return space(to)
  }

  let tabs: string[] = []
  const held = new Map<string, number>(), heard = new Set<(dirs: string[]) => void>()
  /** Those that something on this page needs: the chosen one, those of the open tabs, and those that an AI app is working in. */
  const used = () => { const { open, list } = useSpaces.getState(); return [...new Set([open ?? first, ...tabs, ...held.keys()])].filter((id) => list.some((s) => s.id === id)) }
  let fontsOf = used().join()
  function watch() {
    const now = used(), { open } = useSpaces.getState()
    for (const [id, s] of spaces) s.tree.watch(id === open && now.includes(id) ? 'near' : tabs.includes(id) && now.includes(id) ? 'far' : 'off')
    if (now.join() === fontsOf) return
    fontsOf = now.join()
    // Text of a document that comes into view needs the fonts of its workspace.
    void import('../lib/fonts').then((f) => f.loadFonts(), () => {})
  }
  useSpaces.subscribe(watch)

  /** Read now: the page changes its address as soon as it shows a tab. */
  const asked = /^\/w\/([^/]+)\/f\/([^/]+)\/?$/.exec(location.pathname)
  void chosen().tree.load().catch(() => { /* Whoever needs the files asks again and says why. */ })

  /** Opens several files and says in one message which could not be. */
  async function openAll<T>(from: T[], read: (one: T) => Promise<OpenedFile>, name: (one: T) => string): Promise<OpenedFile[]> {
    const out: OpenedFile[] = [], errors: [string, string][] = []
    for (const one of from) try { out.push(await read(one)) } catch (e) { errors.push([name(one), reason(e)]) }
    if (errors.length === 1) void tell(`“${errors[0][0]}” could not be opened`, errors[0][1])
    else if (errors.length) void tell(`${errors.length} files could not be opened`, errors.map((e) => e.join(': ')).join('\n'))
    return out
  }

  /** Open tabs follow a file that someone else renamed or moved. */
  async function follow(moved: Moved['files']) {
    if (!moved.length) return
    const { relocate, useDocs } = await import('../lib/docs'), open = new Set(useDocs.getState().docs.map((d) => d.path)), mine = moved.filter((f) => open.has(f.from))
    // Two that changed places must not meet at one path on the way.
    const clash = mine.some((f) => mine.some((o) => o.from === f.to)), via = (to: string) => (clash ? `${to}\0` : to)
    mine.forEach((f) => relocate(f.from, via(f.to)))
    if (clash) mine.forEach((f) => relocate(via(f.to), f.to))
  }

  // Leaving the page and commands.

  let dirty = false, unsent = () => false
  void import('../lib/live').then((live) => { unsent = live.unsent }, () => {})
  window.addEventListener('beforeunload', (e) => { if (dirty || unsent()) e.preventDefault() })

  const commands = new Set<(cmd: MenuCommand) => void>()
  const run = (cmd: MenuCommand) => commands.forEach((cb) => cb(cmd))
  /** Commands wait until the question on screen is answered. */
  const busy = () => !!document.querySelector('dialog[open]')
  const pressed = (e: KeyboardEvent) => (e.isComposing || (!mac && e.getModifierState('AltGraph')) ? null : commandFor(e, mac))
  // Before the page sees the key, as with the menu of the desktop app.
  window.addEventListener('keydown', (e) => {
    const cmd = pressed(e)
    if (!cmd || cmd === 'undo' || cmd === 'redo') return
    // Also when nothing happens, or the browser would save the page or open a file.
    e.preventDefault()
    e.stopPropagation()
    if (!e.repeat && !busy()) run(cmd)
  }, true)
  // The board, the code editor and fields undo by themselves. Only a key that all of them left alone is for the document in front.
  window.addEventListener('keydown', (e) => {
    const cmd = pressed(e)
    if (cmd !== 'undo' && cmd !== 'redo') return
    setTimeout(() => { if (!e.defaultPrevented && !busy() && !(e.target instanceof Element && e.target.closest(TYPING))) run(cmd) })
  })

  web = {
    at: (path) => { const id = idOf(path); return (id && spaces.get(id)?.files.at(path)) || null },
    fresh: (id) => space(id).tree.fresh(),
    show(path) {
      const id = path && idOf(path), f = path && id ? space(id).files.at(path) : null, to = f ? `/w/${id}/f/${f.id}` : `/w/${useSpaces.getState().open ?? first}`
      // Browsers only take so many changes in a while.
      if (location.pathname !== to) history.replaceState(history.state, '', to)
    },
    use(ids) { tabs = ids; watch() },
    hold(id) {
      held.set(id, (held.get(id) ?? 0) + 1)
      watch()
      return () => { const n = held.get(id)! - 1; if (n) held.set(id, n); else held.delete(id); watch() }
    }
  }

  // Dropping a file of the sidebar.

  /** Where dropped files came from, so documents open in place instead of as copies. */
  const origins = new WeakMap<File, string>()
  /** Which workspace each font file is in. */
  const fontsAt = new Map<string, string>()

  const never = () => () => {}
  /** The app itself has no MCP server here. The one of the web is that of the cloud service. */
  const mcp: McpStatus = { enabled: false, alwaysOn: false, url: '', clients: [] }
  const desktopOnly = (what: string) => async (): Promise<never> => { throw new Error(`${what} only works in the desktop app.`) }
  const noMcp = desktopOnly('The MCP server')
  const open = (path: string) => of(path).open(path)
  const recentFiles = () => chosen().recentFiles()

  return {
    async openDialog() {
      try {
        const s = chosen()
        await s.tree.load()
        const documents = s.files.all().filter(({ file }) => file.kind !== 'folder' && file.kind !== 'other').sort((a, b) => b.file.updated - a.file.updated)
        const picked = await askOpen(documents.map(({ file, path }): Listed => ({ path, name: file.name, kind: file.kind as DocKind, folder: s.label(folderOf(path)) })), writes(s.id) ? () => pickFiles(DOCUMENTS) : null)
        if (!picked) return []
        return 'path' in picked ? openAll([picked.path], open, nameOf) : openAll(picked.upload, s.upload, (f) => f.name)
      } catch (e) { void tell('The documents can’t be shown', reason(e)); return [] }
    },
    openDropped: async (file) => { const from = origins.get(file); return from ? open(from) : chosen().upload(file) },
    save: (args) => (args.path && !args.choose ? of(args.path) : writable((args.path && idOf(args.path)) || args.space)).save(args),
    setPreview: async (id, html, basePath, at) => (basePath ? of(basePath) : for_(at)).setPreview(id, html, basePath),
    dropPreview: (id) => spaces.forEach((s) => s.dropPreview(id)),
    svgToPng: async (svg, scale, at) => for_(at).svgToPng(svg, scale),
    svgToPdf: async (svg, at) => for_(at).svgToPdf(svg),
    svgToPdfPages: async (svg, breaks, at) => for_(at).svgToPdfPages(svg, breaks),
    renderPng: async (req) => (req.basePath ? of(req.basePath) : for_(req.space)).renderPng(req),
    renderPdf: async (req) => (req.basePath ? of(req.basePath) : for_(req.space)).renderPdf(req),
    openExternal(url) {
      if (!/^(https?|mailto):/i.test(url)) return
      Object.assign(document.createElement('a'), { href: url, target: '_blank', rel: 'noopener noreferrer' }).click()
    },
    setTheme() {}, setAutoSave() {},
    async saveExport({ name, format, data }) {
      const file = `${name.replace(/[\\/:\p{Cc}]+/gu, '-')}.${format}`, type = { pdf: 'application/pdf', png: 'image/png', svg: 'image/svg+xml', html: 'text/html' }[format]
      const url = URL.createObjectURL(new Blob([data as BlobPart], { type })), link = Object.assign(document.createElement('a'), { href: url, download: file, hidden: true })
      document.body.append(link)
      link.click()
      link.remove()
      // The download reads it after this.
      setTimeout(() => URL.revokeObjectURL(url), 60_000)
      return file
    },
    confirmClose: askClose,
    setDirty: (now) => { dirty = now },
    finishClose() {}, closeWindow() {},
    async ready() {
      if (!asked || !memberOf(asked[1])) return []
      try {
        const s = space(asked[1])
        await s.tree.load()
        const path = s.files.pathOf(asked[2])
        if (!path) throw new Error('It was deleted, or the link is not complete.')
        return [await open(path)]
      } catch (e) { void tell('This document can’t be opened', reason(e)); return [] }
    },
    onCommand: (cb) => { commands.add(cb); return () => { commands.delete(cb) } },
    onOpenFile: never, onCloseRequest: never,

    async fontList() {
      const ids = used(), lists = await Promise.allSettled(ids.map((id) => space(id).fonts())), failed = lists.find((l) => l.status === 'rejected')
      // One workspace that does not answer must not take the fonts of the others away.
      if (failed && lists.every((l) => l.status === 'rejected')) throw failed.reason
      const added = lists.flatMap((l) => (l.status === 'fulfilled' ? l.value : []))
      for (const a of added) for (const f of a.faces) fontsAt.set(f.file, a.space)
      return { system: FONTS, added }
    },
    fontFile: async (file) => for_(fontsAt.get(file)).fontFile(file),
    async fontImport(at) {
      const s = for_(at), added = new Set<string>(), errors: string[] = []
      for (const file of await pickFiles('.ttf,.otf')) try {
        if (file.size > MAX_FILE) throw new Error('It is too large for a font.')
        for (const family of await s.addFont(file)) added.add(family)
      } catch (e) { errors.push(`“${file.name}” could not be added. ${reason(e)}`) }
      // What did work is there. Only a complete failure is an error.
      if (!added.size && errors.length) throw new Error(errors.join('\n'))
      return [...added]
    },
    fontRemove: async (family, at) => for_(at).removeFont(family),
    fontCatalog: () => call<GoogleFont[]>('/fonts/catalog'),
    fontGoogle: async (family, at) => for_(at).addGoogleFont(family),

    recentFiles,
    async noteRecent(path) { of(path).noteRecent(path); return recentFiles() },
    openRecent: async (path) => (await openAll([path], open, nameOf))[0] ?? null,
    async showWindow() { window.focus() },

    // As if it were the app's own folder, because there is no other to choose.
    library: async () => { const s = chosen(); await s.tree.load(); return { path: s.root, name: s.title(), isDefault: true } },
    libraryChange: async () => null,
    listDir: async (path) => of(path).listDir(path),
    createEntry: async (parent, name, folder) => of(parent).createEntry(parent, name, folder),
    createDocument: async (parent, name, kind, content) => of(parent).createDocument(parent, name, kind, content),
    renameEntry: async (path, name) => of(path).renameEntry(path, name),
    async moveEntry(path, newParent) {
      // The server knows a file only in its workspace, with the people who may see it.
      if (idOf(path) !== idOf(newParent)) throw new Error('Files can’t be moved to another workspace. Open the document and save a copy there.')
      return of(path).moveEntry(path, newParent)
    },
    trashEntry: async (path) => of(path).trashEntry(path),
    confirmTrash: askTrash,
    openPath: async (path) => { const s = of(path); await s.tree.load(); return s.open(path) },
    revealEntry: desktopOnly('Showing a file on this computer'),
    async dropEntry(path, x, y) {
      const s = of(path), f = s.item(path), data = await s.read(f)
      const transfer = new DataTransfer()
      transfer.items.add(new File([data], f.name, { type: TYPES[f.name.split('.').pop()!.toLowerCase()] ?? '' }))
      const event = new DragEvent('drop', { bubbles: true, cancelable: true, clientX: x, clientY: y, dataTransfer: transfer })
      // `files` hands out its own File objects.
      origins.set(event.dataTransfer!.files[0], path)
      ;(document.elementFromPoint(x, y) ?? document.body).dispatchEvent(event)
    },
    onWorkspaceChange: (cb) => { heard.add(cb); return () => { heard.delete(cb) } },

    async mcpRegister() {}, onMcpCall: never, async mcpReply() {},
    mcpStatus: async () => mcp, onMcpStatus: never, onMcpApproval: never,
    mcpSetEnabled: noMcp, mcpSetAlwaysOn: noMcp, mcpSetPort: noMcp, mcpDisconnect: noMcp, mcpApprovalReply: noMcp,
    // The tools run here too: see mcp.ts. `runCommand` has checked that the path is in the workspace of the app.
    mcpSetLibrary: noMcp, mcpRemoveWorkspace: noMcp,
    mcpOpenPath: async (path) => of(path).openNamed(path),
    mcpReadFile: async (path) => of(path).readPicture(path),
    mcpAddFont: async (path) => { const s = of(path); return s.addFont(await s.readFont(path) as Uint8Array<ArrayBuffer>) },
    mcpWritePath: async (path, data, overwrite) => of(path).writeAt(path, data, overwrite),

    web: {
      user,
      at: (id) => { const s = memberOf(id); return s?.role ? { workspace: { id, name: s.name, role: s.role }, root: rootOf(s) } : null },
      live: async (path) => of(path).live(path)
    }
  }
}
