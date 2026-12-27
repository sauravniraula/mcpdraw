import { create } from 'zustand'
import type { DocKind, Entry, LibraryChange, Workspace } from '../../../shared/api'
import { activate, detach, keepIn, newDoc, openFile, relocate, reread, STARTER, toast, UNTITLED, useDocs } from './docs'

/** The folder of the open workspace, which is the library itself unless another one was chosen: listings, selection and every file operation. The sidebar only draws this. */

export type NewKind = DocKind | 'folder'
export type Edit = { path: string } | { parent: string; kind: NewKind }

interface State {
  /** The folder all workspaces are in. */
  library: Workspace | null
  /** The one that shows: the library itself, or the folder of another workspace. */
  root: Workspace | null
  /** Sorted children by folder path, for the folders that were opened so far. */
  dirs: Record<string, Entry[]>
  expanded: ReadonlySet<string>
  selected: string | null
  /** Marked to be moved by the next paste. */
  cut: string | null
  /** The name being typed: for an existing entry, or for a new one. */
  edit: Edit | null
  /** Why the library can't be shown. */
  error: string | null
  collapsed: boolean
}

const KEY = 'canvas.workspace'
const saved = (): { path?: string; expanded?: string[]; collapsed?: boolean; others?: Record<string, string[]> } => {
  try { return JSON.parse(localStorage.getItem(KEY) ?? '{}') } catch { return {} }
}
const EMPTY = { dirs: {}, expanded: new Set<string>(), selected: null, cut: null, edit: null, error: null }

export const useWorkspace = create<State>(() => ({ library: null, root: null, collapsed: saved().collapsed ?? false, ...EMPTY }))
const { getState: get, setState: set } = useWorkspace

useWorkspace.subscribe((s, before) => {
  if (s.root === before.root && s.expanded === before.expanded && s.collapsed === before.collapsed) return
  // Until the library is open, what was expanded last time still has to be restored.
  localStorage.setItem(KEY, JSON.stringify({ ...saved(), ...(s.root && { path: s.root.path, expanded: [...s.expanded] }), collapsed: s.collapsed }))
})

const sep = (path: string) => (path.startsWith('/') ? '/' : '\\')
/** `path` after `from` moved to `to`, or null when `path` is not `from` or inside it. */
export function rebase(path: string, from: string, to: string): string | null {
  return path === from ? to : path.startsWith(from + sep(from)) ? to + path.slice(from.length) : null
}
const inside = (path: string, dir: string) => rebase(path, dir, dir) !== null
export const parentOf = (path: string) => path.slice(0, path.lastIndexOf(sep(path))) || '/'

const { compare } = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' })
const order = (a: Entry, b: Entry) => Number(b.kind === 'folder') - Number(a.kind === 'folder') || compare(a.name, b.name) || (a.name < b.name ? -1 : 1)

/** Rust reports errors as plain strings. */
export const reason = (e: unknown) => (e instanceof Error ? e.message : String(e))

/** Runs an action from the interface and shows why it failed. */
export async function attempt<T>(action: Promise<T>): Promise<T | null> {
  try { return await action } catch (e) { toast(reason(e), true); return null }
}

const turns = new Map<string, number>()
/** Lists one folder. Returns why that failed, or null. */
async function load(dir: string): Promise<string | null> {
  const turn = (turns.get(dir) ?? 0) + 1, root = get().root
  turns.set(dir, turn)
  let list: Entry[] = [], error: string | null = null
  try { list = (await window.api.listDir(dir)).sort(order) } catch (e) { error = reason(e) }
  // A newer listing, or another folder, has taken over.
  if (turns.get(dir) !== turn || get().root !== root) return null
  if (error === null) set((s) => ({ dirs: { ...s.dirs, [dir]: list }, error: dir === root?.path ? null : s.error }))
  else if (dir === root?.path) set({ error })
  else forget(dir)
  return error
}

function forget(path: string) {
  set((s) => ({
    dirs: Object.fromEntries(Object.entries(s.dirs).filter(([d]) => !inside(d, path))),
    expanded: new Set([...s.expanded].filter((d) => !inside(d, path)))
  }))
}

/** Lists everything that is showing again. Collapsed folders are listed when they open. */
export async function refresh(dirs?: string[]) {
  const { root, dirs: known, expanded } = get()
  if (!root) return
  const showing = Object.keys(known).concat(root.path).filter((d) => d === root.path || expanded.has(d))
  await Promise.all([...new Set(showing)].filter((d) => !dirs || dirs.includes(d)).map(load))
}

async function show(root: Workspace) {
  const last = saved(), others = { ...last.others, ...(last.path && { [last.path]: last.expanded ?? [] }) }
  localStorage.setItem(KEY, JSON.stringify({ ...last, others: Object.fromEntries(Object.entries(others).filter(([path, open]) => path !== root.path && open.length)) }))
  keepIn(root.path)
  set({ ...EMPTY, root, expanded: new Set(others[root.path]) })
  await Promise.all([root.path, ...get().expanded].map(load))
}

/** Which folder shows when the library is opened. The desktop app has several workspaces in it, see `spaces-host.ts`. */
let chosen = async (library: Workspace | null): Promise<Workspace | null> => library
export const chooseWith = (fn: typeof chosen) => { chosen = fn }

/** Shows the library in its new place. Open tabs and unfolded folders follow files that moved along. */
async function adopt({ moved, library }: LibraryChange) {
  if (moved) relocate(moved, library.path)
  const { expanded, root: before } = get()
  set({ library })
  let root: Workspace
  try { root = (await chosen(library)) ?? library } catch (e) { loseFolder(reason(e)); return library }
  keepIn(root.path)
  // Another workspace than the library itself comes along either way.
  const from = moved ?? (root.path !== library.path ? before?.path : undefined), to = moved ? library.path : root.path
  set({ ...EMPTY, root, expanded: new Set(from ? [...expanded].map((d) => rebase(d, from, to) ?? d) : []) })
  await Promise.all([root.path, ...get().expanded].map(load))
  return library
}
/** Asks for another folder for the library, or goes back to the app's own. */
export async function changeLibrary(toDefault = false) {
  const change = await window.api.libraryChange(toDefault)
  if (change) await adopt(change)
}
export const setLibrary = async (path: string | null, moveFiles: boolean) => adopt(await window.api.mcpSetLibrary(path, moveFiles))

let opening = 0
/** Shows the library. */
export async function openLibrary() {
  const turn = ++opening
  let library: Workspace | null = null, why: unknown
  try { library = await window.api.library() } catch (e) { why = e }
  if (turn !== opening) return
  set({ library })
  try {
    // The open workspace can be somewhere else than a library that is not there.
    const root = await chosen(library)
    if (turn !== opening) return
    if (!root) return showMissing(reason(why))
    await show(root)
  } catch (e) { if (turn === opening) loseFolder(reason(e)) }
}
/** Shows the library of another workspace, on the web. Nothing of the one before may stay under its name while the new one is on its way. */
export function changeWorkspace() {
  set({ ...EMPTY, root: null })
  return openLibrary()
}
/** Shows the folder of another workspace. */
export const showFolder = async (path: string, name: string) => { if (get().root?.path !== path || get().error) await show({ path, name, isDefault: get().library?.isDefault ?? true }) }
/** There is nothing to show. What is made meanwhile has no place either. */
export function showMissing(error: string) { keepIn(''); set({ error }) }
/** The folder of a workspace is not there. It is not listed again until it is found, so a late answer can't hide the reason. */
export function loseFolder(error: string) { keepIn(''); set({ ...EMPTY, root: null, error }) }

/** The folder of a workspace got another name or place. Tabs follow it, and so does the sidebar when it shows it. */
export async function folderMoved(from: string, to: string) {
  relocate(from, to)
  const { root, expanded, selected } = get(), at = (path: string) => rebase(path, from, to) ?? path
  if (root?.path !== from) return
  keepIn(to)
  set({ root: { ...root, path: to }, dirs: {}, expanded: new Set([...expanded].map(at)), selected: selected && at(selected), cut: null, error: null })
  await refresh()
}

let renamed: Promise<unknown> = Promise.resolve()
/** While the folder of a workspace gets another name, the sidebar has its old path. What is made meanwhile waits for the new one. */
export function renaming<T>(work: Promise<T>): Promise<T> {
  renamed = Promise.allSettled([renamed, work])
  return work
}

/** Opens the library and keeps the sidebar current. Returns a function that stops it. */
export function startWorkspace() {
  void openLibrary()
  const off = window.api.onWorkspaceChange((dirs) => { void refresh(dirs); reread(dirs) })
  // Covers network drives and anything else that doesn't report changes.
  const focus = () => void refresh()
  window.addEventListener('focus', focus)
  return () => { off(); window.removeEventListener('focus', focus) }
}

export const toggleSidebar = () => set((s) => ({ collapsed: !s.collapsed }))
export const select = (selected: string | null) => set({ selected })

export async function expand(dir: string, open = !get().expanded.has(dir)) {
  const expanded = new Set(get().expanded)
  if (open) expanded.add(dir)
  else expanded.delete(dir)
  set({ expanded })
  if (!open || dir === get().root?.path) return
  const error = await load(dir)
  if (error) toast(error, true)
}

/** Whether a path is in the library that shows. On the web, AI apps also work with files of other workspaces, and then the sidebar stays as it is. */
const shows = (path: string) => { const root = get().root?.path; return !!root && (root === sep(root) || inside(path, root)) }

/** Expands every folder above `path` and selects it. */
async function reveal(path: string) {
  if (!shows(path)) return
  const root = get().root?.path, above: string[] = []
  // An AI app also works in workspaces that are not open.
  if (!root || !inside(path, root)) return
  for (let d = parentOf(path); d !== root && inside(d, root); d = parentOf(d)) above.push(d)
  set((s) => ({ expanded: new Set([...s.expanded, ...above]), selected: path }))
  await Promise.all([root, ...above].map(load))
}

/** Everything that refers to a path follows it to its new place. */
async function follow(from: string, to: string) {
  relocate(from, to)
  if (!shows(from)) return
  const at = (path: string) => rebase(path, from, to) ?? path
  set((s) => ({
    dirs: Object.fromEntries(Object.entries(s.dirs).map(([d, list]) => [at(d), at(d) === d ? list : list.map((e) => ({ ...e, path: at(e.path) }))])),
    expanded: new Set([...s.expanded].map(at)),
    selected: s.selected && at(s.selected),
    cut: null
  }))
  // The old folder may no longer be listed, in which case there is nothing to refresh.
  if (get().dirs[parentOf(from)]) await load(parentOf(from))
}

export async function openEntry(path: string) {
  const tab = useDocs.getState().docs.find((d) => d.path === path)
  if (tab) return activate(tab.id)
  openFile(await window.api.openPath(path))
}

/** Where new things go: the selected folder, or the folder of the selected file. */
function here(): string {
  const { root, dirs, selected } = get()
  const entry = selected && dirs[parentOf(selected)]?.find((e) => e.path === selected)
  return !entry ? root!.path : entry.kind === 'folder' ? entry.path : parentOf(entry.path)
}

/** Makes a document in the library and opens it. While there is no library, it stays in a tab until it is saved. */
export async function createDoc(kind: DocKind) {
  await renamed
  const { root, error } = get()
  if (!root || error) return newDoc(kind)
  const { path } = await window.api.createDocument(here(), UNTITLED[kind], kind, STARTER[kind])
  await openEntry(path)
  await reveal(path)
}

export async function createEntry(parent: string, name: string, folder: boolean): Promise<Entry> {
  const before = get().root?.path
  await renamed
  const after = get().root?.path
  if (before && after) parent = rebase(parent, before, after) ?? parent
  const entry = await window.api.createEntry(parent, name, folder)
  await reveal(entry.path)
  if (!folder) await openEntry(entry.path)
  return entry
}

export async function renameEntry(path: string, name: string): Promise<Entry> {
  const entry = await window.api.renameEntry(path, name)
  await follow(path, entry.path)
  return entry
}

export async function moveEntry(path: string, parent: string): Promise<Entry> {
  const entry = await window.api.moveEntry(path, parent)
  if (entry.path === path) return entry
  await follow(path, entry.path)
  await reveal(entry.path)
  return entry
}

/** Moves to the system trash without asking. Unsaved edits stay open in a tab that has no file. */
export async function trashEntry(path: string) {
  await window.api.trashEntry(path)
  detach(path)
  if (!shows(path)) return
  forget(path)
  set((s) => ({ selected: s.selected && inside(s.selected, path) ? null : s.selected, cut: s.cut && inside(s.cut, path) ? null : s.cut }))
  await load(parentOf(path))
}

export async function confirmAndTrash(entry: Entry) {
  const unsaved = useDocs.getState().docs.some((d) => d.dirty && d.path && inside(d.path, entry.path))
  if (await window.api.confirmTrash(entry.name, unsaved)) await trashEntry(entry.path)
}
