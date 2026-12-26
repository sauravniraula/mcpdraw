import type { SpaceInfo } from '../../../../shared/api'
import { canEdit, type CloudWorkspace } from '../../../../shared/cloud'
import { useSpaces } from '../spaces'
import { choose, createLocal, openSpace, refreshSpaces, rename, spaces, trash } from '../spaces-host'
import { choice, command, flag, object, text, type Command } from './schema'
import type { Scope } from './scope'

const report = (s: SpaceInfo) => ({
  id: s.id, name: s.name, kind: s.kind, folder: s.folder, open: s.id === openSpace()?.id, ...(s.role && { role: s.role }), ...(s.away && { on_this_computer: false }),
  ...(s.gone && { missing: true }), ...(s.out && { signed_out: true }), ...(s.state && { sync: s.state }), ...(s.moving && { moving: s.moving })
})

/** The workspaces for `get_status`. Folders can be renamed or deleted with other programs, so the list is read again. */
export async function workspaces() {
  await refreshSpaces()
  return spaces().map(report)
}

function find(workspace: string): SpaceInfo {
  // get_sync_status has the ids of the cloud.
  const all = spaces(), byId = all.filter((s) => s.id === workspace || s.cloud === workspace), found = byId.length ? byId : all.filter((s) => s.name === workspace)
  if (!found.length) throw new Error(`There is no workspace "${workspace}". get_status lists them.`)
  if (found.length > 1) throw new Error(`Several workspaces are named "${workspace}". Give the id of one.`)
  return found[0]
}

/** What each action takes besides itself, and what it can take. */
const NEEDS: Record<string, string[]> = { open: ['workspace'], create: ['name', 'in_cloud?'], rename: ['workspace', 'name'], delete: ['workspace'], download: ['workspace'], stop_sync: ['workspace'], remove_from_computer: ['workspace'] }
const WEB_NEEDS: Record<string, string[]> = { open: ['workspace'], create: ['name'], rename: ['workspace', 'name'], delete: ['workspace', 'confirm'] }
interface Args { action: string; workspace?: string; name?: string; in_cloud?: boolean; confirm?: string }
const WHICH = text('Id of the workspace from get_status, or its exact name. For all but create.', { minLength: 1 }), NAME = text('Name for create and rename, at most 80 characters.', { minLength: 1 })

function check(a: Args, needs: string[]) {
  for (const k of ['workspace', 'name', 'in_cloud', 'confirm'] as const) {
    if (a[k] === undefined && needs.includes(k)) throw new Error(`${k} is required for action ${a.action}.`)
    if (a[k] !== undefined && !needs.includes(k) && !needs.includes(`${k}?`)) throw new Error(`${k} does not apply to action ${a.action}.`)
  }
}

const onWeb = ({ id, name, role }: CloudWorkspace, open: boolean) => ({ id, name, path: window.api.web!.at(id)!.root, role, read_only: !canEdit(role), open })
/** For `get_status` in the browser: only those that the calling app may use. */
export function spacesIn({ spaces }: Scope) {
  const { open } = useSpaces.getState()
  return spaces.map((w) => onWeb(window.api.web!.at(w)!.workspace, w === open))
}

async function changeOnWeb(a: Args, { spaces }: Scope) {
  check(a, WEB_NEEDS[a.action])
  const { on, list } = useSpaces.getState(), name = a.name?.trim(), told = (w: CloudWorkspace) => onWeb(w, w.id === useSpaces.getState().open)
  if (!on?.make || !on.erase) throw new Error('The workspaces are not available here.')
  if (a.action === 'create') return told({ id: await on.make(name!), name: name!, role: 'owner' })
  const mine = spaces.map((w) => window.api.web!.at(w)!.workspace), byId = mine.filter((w) => w.id === a.workspace), hits = byId.length ? byId : mine.filter((w) => w.name === a.workspace), [w] = hits
  // Of those it may not use it does not hear, not even that they are there.
  if (!w) throw new Error(`There is no workspace "${a.workspace}". get_status lists them.`)
  if (hits.length > 1) throw new Error(`Several workspaces are named "${a.workspace}". Give the id of one.`)
  if (a.action === 'open') { on.open(w.id); return told(w) }
  if (w.role !== 'owner') throw new Error(`The person is not an owner of "${w.name}", so they can’t ${a.action} it.`)
  if (a.action === 'rename') { await on.rename(w.id, name!); return told({ ...w, name: name! }) }
  if (a.confirm !== w.name) throw new Error(`confirm must be the exact name of the workspace, "${w.name}". Nothing was deleted.`)
  if (list.length < 2) throw new Error(`"${w.name}" is the only workspace of the person, and an account needs one.`)
  await on.erase(w.id)
  return { deleted: w.id, name: w.name }
}

async function changeHere(a: Args) {
  check(a, NEEDS[a.action])
  const api = window.api.spaces
  if (!api) throw new Error('The workspaces are not available here.')
  await refreshSpaces()
  if (a.action === 'create') {
    if (!a.in_cloud) return report(await createLocal(a.name))
    if (!window.api.sync || !(await window.api.sync.status()).user) throw new Error('Nobody is signed in, so it can’t be made in the cloud. Only the person can sign in.')
    const made = await api.createCloud(a.name!)
    await refreshSpaces()
    return report(find(made))
  }
  const s = find(a.workspace!)
  let { id } = s
  if (a.action === 'open') {
    if (s.away) throw new Error(`"${s.name}" is not on this computer. The action download gets it, if the person wants that.`)
    if (!s.folder) throw new Error(`The folder of "${s.name}" is missing.`)
    await choose(id)
  } else if (a.action === 'rename') await rename(id, a.name!)
  else if (a.action === 'delete') {
    if (s.kind === 'cloud') throw new Error(`"${s.name}" is in the cloud, where deleting takes it from everyone for good. That only works in the web version. remove_from_computer takes it off this computer.`)
    await trash(id)
    return { deleted: id, name: s.name, in_trash: !!s.folder }
  } else {
    if (s.kind === 'local') throw new Error(`"${s.name}" is a local workspace, so ${a.action} does not apply to it.`)
    if (a.action === 'remove_from_computer') {
      if (s.away) throw new Error(`"${s.name}" is not on this computer.`)
      await trash(id)
      return { removed: id, name: s.name, still_in_cloud: true }
    }
    if (s.out) throw new Error(`The account of "${s.name}" is signed out, so it is not synced. Only the person can sign in.`)
    if (a.action === 'download') { if (s.away) id = await api.download(id) } else if (s.away) throw new Error(`"${s.name}" is not on this computer, so it is not synced.`)
    else await api.keepLocal(id)
    await refreshSpaces()
  }
  return report(spaces().find((x) => x.id === id) ?? s)
}

/** What the person does in the sidebar. Who else is in a workspace and which folder one has stay with the person. */
export const spaceCommands: Command[] = [
  command<Args>('change_workspaces', 'Works with the workspaces in the sidebar of the desktop app, which get_status lists. open shows the files of one; new documents without a path are saved there from then on, and open tabs stay. create makes a new one without opening it: a folder on this computer, or with in_cloud one in the account of the person. rename gives one another name; a cloud workspace is renamed for everyone in it. delete moves a local one with all its files to the system trash. download gets a cloud workspace that is not on this computer. stop_sync keeps one only here, and remove_from_computer moves its folder to the trash; both leave it in the cloud. Delete or remove one only when the person asked for exactly that.',
    object({ action: choice('What to do.', Object.keys(NEEDS)), workspace: WHICH, name: NAME, in_cloud: flag('For create: in the cloud instead of only on this computer. The person has to be signed in.') }, ['action']),
    (a, scope) => (window.api.web ? changeOnWeb(a, scope) : changeHere(a)), { roles: true, web: {
      description: 'Works with the workspaces of the person that you may use, which get_status lists. open shows the files of one in the sidebar; you do not need it to work in one. create makes a new one that only the person is in, and you can use it at once with the path in the answer. rename gives one another name for everyone in it; its path stays the same while the page is open. delete deletes one with everything in it, for everyone, at once and for good. Only an owner can rename or delete. Delete one only when the person asked for exactly that.',
      inputSchema: object({ action: choice('What to do.', Object.keys(WEB_NEEDS)), workspace: WHICH, name: NAME, confirm: text('For delete: the exact name of the workspace, to be sure that it is the right one.') }, ['action'])
    } })
]
