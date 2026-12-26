import type { CloudWorkspace, Me } from '../../../shared/cloud'
import { activate, activeDoc, detach, spaceOf, toast, useDocs } from '../lib/docs'
import { useLive } from '../lib/live'
import { loadRecent } from '../lib/recent'
import { mayEditIn, useSpaces } from '../lib/spaces'
import { changeWorkspace } from '../lib/workspace'
import { fileAt, showInAddress, useTabsOf } from './api'
import { LAST, whoAmI } from './session'

/** The workspaces of the account while the app is open: which one is chosen, and what happens when one comes, goes or changes. */

const { getState: get, setState: set } = useSpaces

/** Shows the files of another workspace. The tabs stay as they are. `push` is for what a person chose, so that the back button undoes it. */
export function choose(id: string, push = true): void {
  if (id === get().open || !get().list.some((s) => s.id === id)) return
  if (push) history.pushState({ space: id }, '', location.pathname)
  set({ open: id })
  try { localStorage.setItem(LAST, id) } catch { /* Then the next visit begins with another one. */ }
  showInAddress(activeDoc()?.path ?? null)
  void changeWorkspace()
  void loadRecent()
  void refresh(60_000)
}

/** The person is no longer in some workspaces. Tabs with edits that were not saved stay, without a file, and the others close. */
function gone(ids: string[]): void {
  const { list, open } = get(), left = list.filter((s) => !ids.includes(s.id)), roots = ids.map((id) => window.api.web!.at(id)?.root)
  // Before the workspace is forgotten, so that the tabs still know where they are from.
  roots.forEach((root) => root && detach(root))
  // An account always has a workspace. Without one here, the page begins again and finds out why.
  if (!left.length) return location.assign('/app')
  set({ list: left })
  if (open && ids.includes(open)) {
    choose(left[0].id, false)
    history.replaceState({ space: left[0].id }, '', location.pathname)
  }
}
/** After leaving or deleting a workspace. */
export const forgetWorkspace = (id: string) => gone([id])

export function addWorkspace(w: CloudWorkspace): void { set((s) => ({ list: [...s.list.filter((x) => x.id !== w.id), { ...w, kind: 'cloud' }] })) }
export function nameWorkspace(id: string, name: string): void { set((s) => ({ list: s.list.map((w) => (w.id === id ? { ...w, name } : w)) })) }

let me: Me['user'] | null = null, askedAt = Date.now(), asking: Promise<void> | null = null
/** Asks for the workspaces and roles of the account again, unless that was less than `after` milliseconds ago. */
export function refresh(after = 0): Promise<void> {
  if (asking || Date.now() - askedAt < after) return asking ?? Promise.resolve()
  askedAt = Date.now()
  const before = get().list.map((s) => s.id)
  return (asking = whoAmI().then((now) => {
    // Signed out, or somebody else signed in: what is open stays, and another dialog says so.
    if (!now || now.user.id !== me?.id) return
    const { list } = get(), next = now.workspaces.map(({ id, name, role }) => ({ id, name, role, kind: 'cloud' as const }))
    // One that was made while the answer was on its way is not in it.
    const made = list.filter((s) => !before.includes(s.id) && !next.some((n) => n.id === s.id)), lost = list.filter((s) => before.includes(s.id) && !next.some((n) => n.id === s.id))
    if (lost.length) {
      gone(lost.map((s) => s.id))
      toast(`You are no longer in ${new Intl.ListFormat('en').format(lost.map((s) => `“${s.name}”`))}.`, true)
    }
    const all = [...next, ...made]
    if (all.length && JSON.stringify(all) !== JSON.stringify(get().list)) set({ list: all })
  }, () => { /* The next look finds out. */ }).finally(() => { asking = null }))
}

let timer: ReturnType<typeof setTimeout> | undefined
/** Something speaks for a change, so the account is asked soon, but not again and again. */
function soon(): void {
  timer ??= setTimeout(() => { timer = undefined; void refresh() }, Math.max(0, askedAt + 10_000 - Date.now()))
}

/** The workspaces that this page has something open of, the chosen one first. */
export const inUse = (): string[] => [...new Set([get().open, ...useDocs.getState().docs.map(spaceOf)])].filter((id): id is string => !!id)

/** Keeps everything in line with the account, the tabs and the buttons of the browser. `changed` hears when other workspaces are in use. Returns what ends it. */
export function startAccount(user: Me['user'], changed: () => void): () => void {
  me = user
  let used = ''
  const look = () => {
    const now = inUse()
    if (now.join() === used) return
    used = now.join()
    useTabsOf(now.filter((id) => useDocs.getState().docs.some((d) => spaceOf(d) === id)))
    changed()
  }
  const back = (e: PopStateEvent) => {
    const id = (e.state as { space?: string } | null)?.space ?? /^\/w\/([^/]+)/.exec(location.pathname)?.[1], file = /\/f\/([^/]+)/.exec(location.pathname)?.[1]
    const tab = file && useDocs.getState().docs.find((d) => d.path && fileAt(d.path)?.id === file)
    if (tab) activate(tab.id)
    if (id) choose(id, false)
    showInAddress(activeDoc()?.path ?? null)
  }
  const focus = () => void refresh(5 * 60_000)
  history.replaceState({ space: get().open }, '', location.pathname)
  look()
  const off = [
    useDocs.subscribe((s, was) => { if (s.docs !== was.docs) look() }), useSpaces.subscribe(look),
    // A room hears first when the role changes, or when the person was removed.
    useLive.subscribe((s) => {
      if (useDocs.getState().docs.some((d) => { const live = s[d.id]; return live?.state === 'forbidden' || (live?.state === 'live' && live.canEdit !== mayEditIn(spaceOf(d))) })) soon()
    })
  ]
  window.addEventListener('popstate', back)
  window.addEventListener('openpleat:workspaces', soon)
  window.addEventListener('focus', focus)
  return () => { off.forEach((f) => f()); clearTimeout(timer); timer = undefined; window.removeEventListener('popstate', back); window.removeEventListener('openpleat:workspaces', soon); window.removeEventListener('focus', focus) }
}
