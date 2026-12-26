import { kindFromName, type AddedFont, type Api, type DocKind, type Entry, type OpenedFile, type RecentFile } from '../../../shared/api'
import { canEdit, MAX_DOCUMENT, MAX_FILE, type CloudFile, type CloudUser } from '../../../shared/cloud'
import { useSpaces } from '../lib/spaces'
import { askConflict, askPlace, askReplace, type Place } from './dialogs'
import { exporter } from './export'
import { call, callBytes, CloudFailure, json } from './http'
import { badName, cleanName, endings, entryOf, openTree, sameName } from './tree'

/** Everything about one workspace: its files, previews, exports and fonts. api.ts makes one for each that is needed. */

const KEPT = 20, SHOWN = 8
/** What an AI app may read as a picture and write, as in the desktop app. */
const PICTURES = /\.(png|jpe?g|gif|webp|svg|avif|bmp)$/i, WRITABLE = /\.(board|md|markdown|html?|pdf|png|svg)$/i

export const reason = (e: unknown) => (e instanceof Error ? e.message : String(e))
const size = (bytes: number) => `${bytes / 1024 / 1024} MB`
export const nameOf = (path: string) => path.slice(path.lastIndexOf('/') + 1)
export const folderOf = (path: string) => path.slice(0, path.lastIndexOf('/'))
const withEnding = (name: string, kind: DocKind) => (kindFromName(name) === kind ? name : `${name}.${endings(kind)[0]}`)
const hash = async (data: Uint8Array<ArrayBuffer>) => [...new Uint8Array(await crypto.subtle.digest('SHA-256', data))].map((b) => b.toString(16).padStart(2, '0')).join('')
function decode(data: Uint8Array): string {
  try { return new TextDecoder('utf-8', { fatal: true }).decode(data) } catch { throw new Error('This file is not UTF-8 text. Convert it to UTF-8 in another editor, then open it again.') }
}

/** The workspace as the account has it now, or undefined once the person is not in it any more. */
export const memberOf = (id: string) => useSpaces.getState().list.find((s) => s.id === id)
export const writes = (id: string) => { const role = memberOf(id)?.role; return !!role && canEdit(role) }

export type SpaceFiles = ReturnType<typeof openSpace>
/** `root` is what every path in it starts with. It stays the same while the page is open, also when the workspace gets another name. */
export function openSpace(id: string, root: string, user: CloudUser) {
  const w = `/w/${id}`, tree = openTree(id, root), { files } = tree, title = () => memberOf(id)?.name ?? nameOf(root)

  // Finding things.

  const missing = (path: string) => new Error(path.startsWith(`${files.root}/`) ? `“${nameOf(path)}” no longer exists.` : `“${path}” is not in this workspace, where every path starts with “${files.root}”.`)
  /** A folder by its path. Null is the workspace itself. */
  function folder(path: string): string | null {
    const f = files.at(path)
    if (f === undefined) throw missing(path)
    if (f && f.kind !== 'folder') throw new Error(`“${f.name}” is not a folder.`)
    return f && f.id
  }
  function item(path: string): CloudFile {
    const f = files.at(path)
    if (f === null) throw new Error('The library itself can’t be changed.')
    if (!f) throw missing(path)
    return f
  }
  /** A file that an AI app names. Somebody may have made it a moment ago. */
  async function named(path: string): Promise<CloudFile> {
    await tree.load()
    if (files.at(path) === undefined) await tree.sync()
    const f = files.at(path)
    if (f === undefined && path.startsWith(`${files.root}/`)) throw new Error(`There is no file “${path}”. list_folder shows what there is.`)
    if (f === null || f?.kind === 'folder') throw new Error(`“${path}” is a folder.`)
    return item(path)
  }
  /** A folder as a person would write it. */
  const label = (path: string) => [title(), ...path.slice(files.root.length + 1).split('/')].filter(Boolean).join(' / ')
  const entry = (f: CloudFile): Entry => entryOf(f, tree.took(f))

  // Reading and writing.

  async function open(path: string): Promise<OpenedFile> {
    const f = item(path)
    if (f.kind === 'folder') throw new Error('This is a folder.')
    if (f.kind === 'other') throw new Error('Only Markdown, HTML and .board files can be opened.')
    const { data, version } = await callBytes(`${w}/files/${f.id}/content`), content = decode(data)
    // It may have been renamed while it was on its way.
    const now = files.get(f.id) ?? f
    return { path: files.pathOf(f.id) ?? path, name: now.name, kind: f.kind, content, version: version ?? now.version ?? undefined }
  }
  const post = (parent: string | null, name: string, more: Record<string, string>, body?: Uint8Array<ArrayBuffer>) =>
    call<CloudFile>(`${w}/files?${new URLSearchParams({ name, ...(parent ? { parent } : {}), ...more })}`, { method: 'POST', body })
  const put = (f: CloudFile, data: Uint8Array<ArrayBuffer>, version: string | null | undefined) =>
    call<CloudFile>(`${w}/files/${f.id}/content`, { method: 'PUT', headers: { 'if-match': `"${version}"` }, body: data })
  /** Never replaces anything: a name that is taken gets a number. */
  const make = (parent: string | null, name: string, kind: DocKind, data: Uint8Array<ArrayBuffer>) =>
    post(parent, withEnding(badName(name) ? 'Untitled' : name, kind), { unique: '1' }, data)

  /** Copies a file of this computer into the workspace. */
  async function upload(file: File): Promise<OpenedFile> {
    const name = cleanName(file.name), kind = kindFromName(name)
    if (!kind) throw new Error('Only Markdown, HTML and .board files can be opened.')
    if (file.size > MAX_DOCUMENT) throw new Error(`It is larger than ${size(MAX_DOCUMENT)}, the most a document can have here.`)
    const wrong = badName(name)
    if (wrong) throw new Error(wrong)
    const data = new Uint8Array(await file.arrayBuffer().catch(() => { throw new Error('It could not be read. Folders can’t be opened.') })), content = decode(data)
    await tree.load()
    const f = await make(null, name, kind, data)
    return { path: tree.took(f), name: f.name, kind, content, version: f.version ?? undefined }
  }

  const save: Api['save'] = async ({ path, name, kind, content, version, taken = [], choose, quiet }) => {
    const data = new TextEncoder().encode(content)
    if (data.length > MAX_DOCUMENT) throw new Error(`“${name}” is larger than ${size(MAX_DOCUMENT)}, the most a document can have here.`)
    const done = (f: CloudFile) => ({ path: tree.took(f), name: f.name, version: f.version ?? undefined })
    if (quiet && !path) throw new Error('Save it yourself to choose a place.')
    await tree.load()
    if (!path && !choose) return done(await make(null, name, kind, data))

    let file = path && !choose ? files.at(path) : null, base = version
    while (file && !choose) {
      try { return done(await put(file, data, base ?? file.version)) } catch (e) {
        if (!(e instanceof CloudFailure) || (e.code !== 'conflict' && e.code !== 'not-found')) throw e
        if (!e.file) await tree.sync()
        const now: CloudFile | undefined = e.code === 'conflict' ? (e.file ?? files.get(file.id)) : undefined
        file = now
        if (!now) break
        // Finding exactly what is about to be written is no conflict.
        if (now.version === await hash(data)) return done(now)
        if (quiet) throw new Error(`“${now.name}” was changed by someone else. Save it yourself to choose which version to keep.`)
        const answer = await askConflict(now.name)
        if (answer === 'cancel') return null
        if (answer === 'save-as') choose = true
        else base = now.version ?? undefined
      }
    }
    if (path && !choose) {
      if (quiet) throw new Error(`“${nameOf(path)}” was moved or deleted. Save it yourself to write it again.`)
      // A deleted file is simply written again, unless its folder is gone too or the name is taken by now.
      const parent = files.at(folderOf(path))
      if (parent === null || parent?.kind === 'folder') {
        try { return done(await post(parent && parent.id, nameOf(path), {}, data)) } catch (e) { if (!(e instanceof CloudFailure) || e.code !== 'name-taken') throw e }
      }
    }

    const start = path && files.at(folderOf(path)) ? folderOf(path) : files.root
    let place: Place | null = { folder: start, name: withEnding(name, kind) }
    const there = (p: Place) => files.in(files.at(p.folder)?.id ?? null).find((f) => sameName(f.name, withEnding(p.name, kind)))
    for (;;) {
      const folders = [{ path: files.root, label: title() }, ...files.all().filter(({ file }) => file.kind === 'folder').map(({ path }) => ({ path, label: label(path) })).sort((a, b) => a.label.localeCompare(b.label))]
      place = await askPlace(place, folders, (p) => badName(p.name) ?? (there(p)?.kind === 'folder' ? `“${there(p)!.name}” is a folder.` : null))
      if (!place) return null
      const old = there(place)
      if (old && taken.includes(files.pathOf(old.id)!)) throw new Error(`“${old.name}” is open in another tab. Choose another name, or close that tab first.`)
      if (old && !(await askReplace(old.name))) continue
      try { return done(await (old ? put(old, data, old.version) : post(folder(place.folder), withEnding(place.name, kind), {}, data))) } catch (e) {
        // Someone was faster. With what is there now, the question is another one.
        if (!(e instanceof CloudFailure) || !['conflict', 'not-found', 'name-taken'].includes(e.code)) throw e
        await tree.sync()
      }
    }
  }

  /** Writes a file that an AI app names, without a question. */
  async function writeAt(path: string, content: Uint8Array | string, overwrite: boolean) {
    const name = nameOf(path), data = typeof content === 'string' ? new TextEncoder().encode(content) : content.slice(), max = kindFromName(name) ? MAX_DOCUMENT : MAX_FILE
    if (!WRITABLE.test(name)) throw new Error('The types that can be written are .board, .md, .markdown, .html, .htm, .pdf, .png and .svg files.')
    if (data.length > max) throw new Error(`“${name}” is larger than ${size(max)}, the most a file of this type can have here.`)
    await tree.load()
    if (files.at(folderOf(path)) === undefined) await tree.sync()
    for (let tries = 0, now: CloudFile | undefined; ; tries++) {
      const parent = folder(folderOf(path)), there = files.in(parent).find((f) => sameName(f.name, name)), wrong = badName(name)
      if (wrong) throw new Error(wrong)
      if (there?.kind === 'folder') throw new Error(`“${path}” is a folder.`)
      if (there && !overwrite) throw new Error(`“${path}” already exists. Ask to overwrite it or choose another name.`)
      try {
        const f = await (there ? put(there, data, now?.id === there.id ? now.version : there.version) : post(parent, name, {}, data))
        return { path: tree.took(f), name: f.name, version: f.version ?? undefined }
      } catch (e) {
        // Someone wrote, made or deleted it just now, and the next try knows of that.
        if (tries === 3 || !(e instanceof CloudFailure) || !['conflict', 'not-found', 'name-taken'].includes(e.code)) throw e
        now = e.file
        await tree.sync()
      }
    }
  }

  // Recent files, by id, so they stay right when a file is renamed.

  const RECENT = `recent.${id}`
  const remembered = (): { id: string; opened: number }[] => { try { const list = JSON.parse(localStorage.getItem(RECENT) ?? '[]'); return Array.isArray(list) ? list : [] } catch { return [] } }
  const recentFiles = async () => {
    await tree.load()
    return remembered().flatMap(({ id: file, opened }): RecentFile[] => {
      const f = files.get(file), path = f && files.pathOf(file)
      return path && f.kind !== 'folder' && f.kind !== 'other' ? [{ path, name: f.name, kind: f.kind, folder: label(folderOf(path)), opened }] : []
    }).slice(0, SHOWN)
  }

  // Previews.

  /** The server lets a link work for 12 hours. */
  const FRESH = 6 * 60 * 60 * 1000
  const previews = new Map<string, { html: string; file: string | null; at: number; url: Promise<string> }>()
  function setPreview(id: string, html: string, basePath: string | null): Promise<string> {
    const file = (basePath && files.at(basePath)?.id) || null, known = previews.get(id)
    if (known?.html === html && known.file === file && Date.now() - known.at < FRESH) return known.url
    // One after the other, because the server keeps one page for each id: the last to arrive.
    const url = Promise.resolve(known?.url).catch(() => {}).then(() => call<{ url: string }>(`${w}/previews`, json('POST', { id, html, file }))).then((r) => new URL(r.url, location.origin).href)
    const made = { html, file, at: Date.now(), url }
    previews.set(id, made)
    // The next try asks again.
    url.catch(() => { if (previews.get(id) === made) previews.delete(id) })
    return url
  }

  // Entries of the sidebar.

  async function createEntry(parent: string, name: string, isFolder: boolean): Promise<Entry> {
    const wrong = badName(name) ?? (isFolder || kindFromName(name) ? null : 'End the name in .board, .md or .html.')
    if (wrong) throw new Error(wrong)
    return entry(await post(folder(parent), name, isFolder ? { folder: '1' } : {}))
  }
  async function renameEntry(path: string, name: string): Promise<Entry> {
    const f = item(path), wrong = badName(name)
    if (wrong) throw new Error(wrong)
    // An open tab keeps its editor, so a document can't become another kind of document.
    if (f.kind !== 'folder' && f.kind !== 'other' && kindFromName(name) !== f.kind) throw new Error(`Keep the .${endings(f.kind).join(' or .')} ending.`)
    return name === f.name ? entryOf(f, path) : entry(await call<CloudFile>(`${w}/files/${f.id}`, json('PATCH', { name })))
  }
  async function moveEntry(path: string, newParent: string): Promise<Entry> {
    const f = item(path), parent = folder(newParent)
    if (newParent === path || newParent.startsWith(`${path}/`)) throw new Error('A folder can’t be moved into itself.')
    return parent === f.parent ? entryOf(f, path) : entry(await call<CloudFile>(`${w}/files/${f.id}`, json('PATCH', { parent })))
  }

  const fontFiles = new Map<string, Promise<Uint8Array>>()
  return {
    id, root, tree, files, title, label, item, open, upload, save, writeAt, recentFiles, setPreview, createEntry, renameEntry, moveEntry,
    dropPreview: (preview: string) => { previews.delete(preview) },
    ...exporter(async (job) => (await callBytes(`${w}/render`, json('POST', job))).data, (path) => setPreview(`base-${files.at(path)?.id ?? 'none'}`, '', path), id),
    /** The content of a file as it is. */
    read: async (f: CloudFile) => (await callBytes(`${w}/files/${f.id}/content`)).data,
    noteRecent(path: string) {
      const f = files.at(path)
      if (f) try { localStorage.setItem(RECENT, JSON.stringify([{ id: f.id, opened: Date.now() }, ...remembered().filter((r) => r.id !== f.id)].slice(0, KEPT))) } catch { /* Without room for it there is no list. */ }
    },
    async listDir(path: string) { await tree.load(); return files.in(folder(path)).map((f) => entryOf(f, `${path}/${f.name}`)) },
    createDocument: async (parent: string, name: string, kind: DocKind, content: string) => entry(await make(folder(parent), name, kind, new TextEncoder().encode(content))),
    async trashEntry(path: string) { tree.took(await call<CloudFile>(`${w}/files/${item(path).id}`, { method: 'DELETE' })) },

    fonts: async () => (await call<AddedFont[]>(`${w}/fonts`)).map((f) => ({ ...f, space: id })),
    fontFile(file: string) {
      // A file never changes under its name.
      const known = fontFiles.get(file) ?? callBytes(`${w}/fonts/${encodeURIComponent(file)}`).then((r) => r.data)
      fontFiles.set(file, known)
      known.catch(() => fontFiles.delete(file))
      return known
    },
    addFont: (file: BodyInit) => call<string[]>(`${w}/fonts`, { method: 'POST', body: file }),
    addGoogleFont: (family: string) => call<string>(`${w}/fonts/google`, json('POST', { family })),
    removeFont: (family: string) => call<void>(`${w}/fonts/${encodeURIComponent(family)}`, { method: 'DELETE' }),

    // For AI apps, which name files by their path: see mcp.ts.
    openNamed: async (path: string) => { await named(path); return open(path) },
    async readPicture(path: string) {
      if (!PICTURES.test(path)) throw new Error('The images that can be read are .png, .jpg, .jpeg, .gif, .webp, .svg, .avif and .bmp files.')
      return (await callBytes(`${w}/files/${(await named(path)).id}/content`)).data
    },
    async readFont(path: string) {
      if (!/\.(ttf|otf)$/i.test(path)) throw new Error('A font is a .ttf or .otf file.')
      return (await callBytes(`${w}/files/${(await named(path)).id}/content`)).data
    },

    /** How to join the room of a document, or null when it has none. */
    async live(path: string) {
      await tree.load()
      const f = files.at(path)
      if (!f || f.kind === 'folder' || f.kind === 'other') return null
      const at = new URL(`/api/v1${w}/files/${f.id}`, location.href)
      return { url: `${at.href.replace(/^http/, 'ws')}/live`, blobs: `${at.href}/blobs`, canEdit: writes(id), me: { id: user.id, name: user.name, image: user.image } }
    }
  }
}
