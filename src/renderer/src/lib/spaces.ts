import { createContext } from 'react'
import { create } from 'zustand'
import { canEdit, type Role } from '../../../shared/cloud'

/**
 * The workspaces of the sidebar and which of them is open. Whoever knows them calls `connectSpaces` and keeps `list` and `open`
 * current: the sync in the desktop app, the account on the web. Until then the sidebar only has the files.
 */

export interface Space {
  id: string
  name: string
  /** `local` is a folder on this computer and nothing else. The web only has `cloud`. */
  kind: 'local' | 'cloud'
  /** One's role in a cloud workspace. */
  role?: Role
  /** Desktop: in the cloud, and not kept on this computer yet. */
  away?: boolean
  /** Desktop: what there is to say about its sync. Nothing while it is up to date. */
  state?: 'busy' | 'offline' | 'look' | 'error'
  /** Files that were changed in two places. */
  copies?: number
  /** The first download, or the upload when it becomes a cloud workspace. */
  moving?: { what: 'down' | 'up'; done: number; of: number }
  /** A cloud workspace that nobody else owns, so it can't be left. */
  last?: boolean
  /** Desktop: the library itself. It is always there. */
  home?: boolean
  /** Desktop: the person chose its folder, which is not the usual one. */
  elsewhere?: boolean
  /** Desktop: kept here for an account that is not signed in, so it is not synced. */
  out?: boolean
  /** Desktop: its folder can’t be found. */
  gone?: boolean
}

/** What the host can do. What it leaves out is not offered. */
export interface SpaceActions {
  /** Shows its files. Downloads it first when it is `away`. */
  open(id: string): void
  rename(id: string, name: string): Promise<unknown>
  /** Makes one with a name that is free, opens it and returns its id. The name is typed right after. */
  newLocal?(): Promise<string>
  /** Asks for the name, or for signing in first. */
  newCloud?(): void
  /** Desktop, signed out: the way to the cloud workspaces. */
  signIn?(): void
  makeCloud?(id: string): void
  keepLocal?(id: string): void
  remove?(id: string): void
  trash?(id: string): void
  reveal?(id: string): void
  /** Another folder for a local one, or the usual one again. For the library, with all workspaces that are in it. */
  changeFolder?(id: string): void
  usualFolder?(id: string): void
  browse?(id: string): void
  /** Opens the sync dialog, which has the reason and the way out. */
  explain?(id: string): void
  people?(id: string): void
  copyLink?(id: string): void
  leave?(id: string): void
  /** Web, for AI apps, without a question: makes one and returns its id, or deletes one for everyone. */
  make?(name: string): Promise<string>
  erase?(id: string): Promise<void>
  delete?(id: string): void
}

interface State {
  list: Space[]
  open: string | null
  on: SpaceActions | null
  /** The workspace a document is in, or null for a file from somewhere else. */
  of: (path: string) => string | null
}
export const useSpaces = create<State>(() => ({ list: [], open: null, on: null, of: () => null }))
export const connectSpaces = (on: SpaceActions, of: State['of'] = () => null) => useSpaces.setState({ on, of })

/** The workspace of the document that something is drawn for. It need not be the open one. */
export const InSpace = createContext<string | null>(null)
/** Whether the person may change what is in a workspace of the cloud. Not in one that they are no longer in. */
export const mayEditIn = (id: string | null) => { const role = useSpaces.getState().list.find((s) => s.id === id)?.role; return !!role && canEdit(role) }

export const copiesIn = (n: number) => `${n} ${n === 1 ? 'file' : 'files'} changed in two places`

/** What the mark of a row means. Empty when it has none. */
export function wordsFor(s: Space, web: boolean): string {
  if (s.gone) return 'Its folder is missing'
  const states = { busy: 'Syncing', offline: 'Offline. Changes are sent later', look: copiesIn(s.copies ?? 1), error: 'Sync needs attention' }
  const kind = web || s.kind === 'local' ? '' : s.moving ? (s.moving.what === 'up' ? 'Uploading' : 'Downloading') : s.away ? 'In the cloud, not on this computer' : s.out ? 'Not synced while you are signed out of its account' : s.state ? states[s.state] : 'In the cloud, up to date'
  return [kind, s.role === 'viewer' ? 'View only' : ''].filter(Boolean).join('. ')
}
