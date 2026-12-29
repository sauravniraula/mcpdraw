import { create } from 'zustand'
import type { SpaceInfo, SpaceSize } from '../../../shared/api'
import { detach, relocate, toast, useDocs } from './docs'
import { connectSpaces, useSpaces, type Space } from './spaces'
import { useSync } from './sync'
import { attempt, changeLibrary, chooseWith, folderMoved, loseFolder, reason, rebase, renaming, showFolder, showMissing, toggleSidebar, useWorkspace } from './workspace'

/**
 * Fills the list of workspaces in the desktop app. Rust says which ones there are and where their folders are. Here is which one
 * is open, what follows when one changes, and the questions that come before.
 */

const MINE = 'mine', KEY = 'workspace'

/** What the person is asked about a workspace. */
export type Question =
  | ({ what: 'cloud'; id: string; name: string; email: string; mine: boolean; place: string | null } & SpaceSize)
  | { what: 'local'; id: string; name: string; unsent: number }
  | { what: 'new'; email: string }
export const useQuestion = create<{ question: Question | null }>(() => ({ question: null }))
const ask = (question: Question) => useQuestion.setState({ question })

/** Whether to show that something is at work: after a second of it, and then for a second at least. `again` is called when that changes by itself. */
export function calm(again: () => void, now: () => number = Date.now) {
  const since = new Map<string, number>(), shown = new Map<string, number>(), timers = new Map<string, ReturnType<typeof setTimeout>>()
  const later = (id: string, ms: number) => { clearTimeout(timers.get(id)); timers.set(id, setTimeout(again, ms)) }
  return (id: string, busy: boolean): boolean => {
    const t = now(), at = shown.get(id)
    if (busy) {
      const from = since.get(id) ?? t
      since.set(id, from)
      if (at !== undefined) return true
      if (t - from < 1000) { later(id, 1000 - (t - from)); return false }
      shown.set(id, t)
      return true
    }
    since.delete(id)
    if (at === undefined) return false
    if (t - at < 1000) { later(id, 1000 - (t - at)); return true }
    shown.delete(id)
    return false
  }
}

const missing = (s: SpaceInfo) => s.outside ? `${s.place} is not there. If it is on a disk that isn’t connected, connect it. If it was moved, choose it again.`
  : `Its folder is not in your library any more. Put it back, ${s.kind === 'local' ? 'or choose it where it is now' : 'or remove the workspace from this computer and download it again'}.`

let all: SpaceInfo[] = [], open = MINE
/** Ids in the cloud of workspaces whose folder is being made. */
const coming = new Set<string>()
/** Whether the library was opened, or it is known why that is not possible. */
let begun = false
/** While the folder of one changes, nobody knows whether its files go along, so what is heard of it waits here. */
let changing: { heard: SpaceInfo[] | null } | null = null
/** What was asked for before signing in. */
let waiting: (() => void) | null = null

const find = (id: string) => all.find((s) => s.id === id)
export const spaces = () => all
export const openSpace = () => find(open)
const busy = calm(() => draw())

function draw() {
  const list = all.map((s): Space => {
    const arrives = coming.has(s.id), works = busy(s.id, s.state === 'busy')
    return {
      id: s.id, name: s.name, kind: s.kind, role: s.role ?? undefined, away: s.away && !arrives, home: s.id === MINE, elsewhere: s.id === MINE ? useWorkspace.getState().library?.isDefault === false : s.outside, out: s.out, gone: s.gone,
      state: arrives || works ? 'busy' : s.state === 'busy' ? undefined : (s.state ?? undefined), copies: s.copies, moving: s.moving ?? undefined
    }
  })
  useSpaces.setState({ list, open })
}

const show = (s: SpaceInfo) => (s.folder ? showFolder(s.folder, s.name) : Promise.resolve(s.gone ? loseFolder(missing(s)) : showMissing('Your library is not available.')))

/** Shows the files of a workspace. Tabs stay as they are. */
export async function choose(id: string) {
  const s = find(id) ?? find(MINE)
  open = s?.id ?? MINE
  localStorage.setItem(KEY, open)
  draw()
  // Until the library was opened there is nothing to show, and then it asks which one.
  if (s && begun) await show(s)
}

/** `left` is one whose files stayed where they were. */
function take(next: SpaceInfo[], left?: string) {
  if (changing) { changing.heard = next; return }
  const before = all
  all = next
  for (const s of next) {
    const old = before.find((b) => b.id === s.id), from = old?.folder ?? old?.place
    // Where the library itself goes is known to whoever moves it, and whether its files go along.
    if (s.id !== MINE && s.id !== left && from && s.folder && from !== s.folder) void folderMoved(from, s.folder)
  }
  const now = find(open), was = before.find((b) => b.id === open)
  // One that was away gets another id with its folder.
  if (!now) {
    const next = all.find((s) => s.cloud === open)?.id ?? MINE
    if (before.length) return void choose(next)
    // The one from last time is not there any more, and the library is about to be opened.
    open = next
  }
  draw()
  if (now && was && (now.gone !== was.gone || (now.id === left && begun))) void show(now)
  watchGone()
}

let again: ReturnType<typeof setTimeout> | undefined
/** Nothing says when a disk is connected, so it is looked for while a folder on one is missing. */
function watchGone() {
  clearTimeout(again)
  if (all.some((s) => s.gone && s.outside)) again = setTimeout(() => void refreshSpaces().catch(watchGone), 4000)
}
export const refreshSpaces = async () => take(await window.api.spaces!.list())

/** Sign-in comes first, and then what it was for. */
function signedIn(next: () => void) {
  if (useSync.getState().status?.user) return next()
  waiting = next
  useSync.setState({ open: true, begin: true })
}
const email = () => useSync.getState().status?.user?.email ?? ''

async function download(id: string) {
  const back = open
  coming.add(id)
  open = id
  draw()
  try {
    const made = await window.api.spaces!.download(id)
    await refreshSpaces()
    // Somebody may have chosen another one meanwhile.
    if (open === id || open === made) await choose(made)
  } catch (e) {
    toast(reason(e), true)
    if (open === id) await choose(back)
  } finally { coming.delete(id); draw() }
}

export async function createLocal(name?: string): Promise<SpaceInfo> {
  const id = await window.api.spaces!.create(name)
  await refreshSpaces()
  return find(id)!
}

export function rename(id: string, name: string) {
  const done = giveName(id, name)
  // Only the folder of a local one gets the name too.
  return find(id)?.kind === 'local' ? renaming(done) : done
}
async function giveName(id: string, name: string) {
  // The new name shows at once. The cloud takes a moment to agree.
  all = all.map((s) => (s.id === id ? { ...s, name } : s))
  draw()
  try { await window.api.spaces!.rename(id, name) } finally { await refreshSpaces() }
}

export async function makeCloud(id: string) {
  const made = await window.api.spaces!.makeCloud(id)
  made.moved.forEach(({ from, to }) => relocate(from, to))
  await refreshSpaces()
  await choose(made.id)
}
export async function createCloud(name: string) {
  const id = await window.api.spaces!.createCloud(name)
  await refreshSpaces()
  await choose(id)
}
export async function keepLocal(id: string) {
  await window.api.spaces!.keepLocal(id)
  await refreshSpaces()
  await choose(id)
}

/** Rust asks for the folder, and whether the files go along. Tabs follow those that do. */
async function changeFolder(id: string, toDefault: boolean) {
  if (id === MINE) return void (await changeLibrary(toDefault))
  if (changing) return
  const waits = (changing = { heard: null as SpaceInfo[] | null })
  let done: { moved: boolean } | null = null
  try { done = await window.api.spaces!.changeFolder(id, toDefault) } finally {
    changing = null
    if (waits.heard) take(waits.heard, done && !done.moved ? id : undefined)
  }
  if (done) take(await window.api.spaces!.list(), done.moved ? undefined : id)
}

/** Makes one from the File menu, with its name ready to type. */
export async function newSpace() {
  if (useWorkspace.getState().collapsed) toggleSidebar()
  const { id } = await createLocal()
  await choose(id)
  window.dispatchEvent(new CustomEvent('whitepaper:rename-workspace', { detail: id }))
}

/** Rust asks. Tabs with unsaved edits stay open without a file, as when a folder goes to the trash. */
async function remove(id: string) {
  const folder = find(id)?.folder, unsaved = !!folder && useDocs.getState().docs.some((d) => d.dirty && d.path && rebase(d.path, folder, folder) !== null)
  if (await window.api.spaces!.remove(id, unsaved)) await removed(folder)
}
async function removed(folder?: string | null) {
  if (folder) detach(folder)
  await refreshSpaces()
}
/** The same for an AI app, which was asked by the person, so nobody asks again. */
export async function trash(id: string) {
  const folder = find(id)?.folder
  await window.api.mcpRemoveWorkspace(id)
  await removed(folder)
}

/** The workspace a file is in. One that was moved into a folder of another is the inner one. */
function of(path: string): string | null {
  const around = all.filter((s) => s.folder && rebase(path, s.folder, s.folder) !== null)
  return around.sort((a, b) => b.folder!.length - a.folder!.length)[0]?.id ?? null
}

/** What can be done depends on whether somebody is signed in. */
function connect() {
  const cloud = !!window.api.sync, name = (id: string) => find(id)?.name ?? ''
  connectSpaces({
    open: (id) => { if (coming.has(id)) return; void (find(id)?.away ? download(id) : choose(id)) },
    rename,
    newLocal: async () => { const { id } = await createLocal(); await choose(id); return id },
    ...(cloud && {
      newCloud: () => signedIn(() => ask({ what: 'new', email: email() })),
      makeCloud: (id) => signedIn(() => void attempt(window.api.spaces!.measure(id).then((size) => ask({ what: 'cloud', id, name: name(id), email: email(), mine: id === MINE, place: find(id)?.outside ? find(id)!.place : null, ...size })))),
      explain: () => useSync.setState({ open: true })
    }),
    ...(cloud && !useSync.getState().status?.user && { signIn: () => signedIn(() => {}) }),
    keepLocal: (id) => void attempt(window.api.spaces!.unsent(id).then((unsent) => ask({ what: 'local', id, name: name(id), unsent }))),
    remove: (id) => void attempt(remove(id)),
    trash: (id) => void attempt(remove(id)),
    reveal: (id) => { const folder = find(id)?.folder; if (folder) void attempt(window.api.revealEntry(folder)) },
    browse: (id) => { const there = find(id)?.cloud; if (there) void attempt(window.api.spaces!.browse(there)) },
    changeFolder: (id) => void attempt(changeFolder(id, false)),
    usualFolder: (id) => void attempt(changeFolder(id, true))
  }, of)
}

/** Called before the window is drawn, so that the files of the open workspace are the first to show. Returns a function that stops it. */
export function startSpaces(): () => void {
  open = localStorage.getItem(KEY) ?? MINE
  connect()
  chooseWith(async (library) => {
    await refreshSpaces()
    begun = true
    const s = openSpace()
    if (!s || s.id === MINE || (!library && !s.outside)) return library
    if (!s.folder) throw new Error(missing(s))
    return { path: s.folder, name: s.name, isDefault: library?.isDefault ?? true }
  })
  // A person can rename, move and delete folders with other programs.
  const check = () => void refreshSpaces().catch(() => {})
  const off = [
    window.api.spaces!.onList(take),
    window.api.onWorkspaceChange((dirs) => { if (all.some((s) => s.folder && dirs.includes(s.folder))) check() }),
    useWorkspace.subscribe((s, before) => { if (s.library?.isDefault !== before.library?.isDefault) draw() }),
    useSync.subscribe((s, before) => {
      if (s.status?.user?.id !== before.status?.user?.id) connect()
      const next = waiting, state = s.status?.state
      if (next && s.status?.user) { waiting = null; useSync.setState({ open: false }); next() }
      // Given up, or it did not work, which the dialog says.
      else if ((before.open && !s.open && state !== 'signing-in') || (before.status?.state === 'signing-in' && state === 'signed-out')) waiting = null
    })
  ]
  window.addEventListener('focus', check)
  return () => { off.forEach((f) => f()); clearTimeout(again); window.removeEventListener('focus', check) }
}
