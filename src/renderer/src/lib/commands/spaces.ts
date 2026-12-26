import type { SpaceInfo } from '../../../../shared/api'
import { choose, createLocal, openSpace, refreshSpaces, rename, spaces } from '../spaces-host'
import { choice, command, object, text, type Command } from './schema'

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

const NEEDS: Record<string, ('workspace' | 'name')[]> = { open: ['workspace'], create: ['name'], rename: ['workspace', 'name'], download: ['workspace'], stop_sync: ['workspace'] }

/** Not in the browser, where an AI app gets one workspace. What brings files into the cloud or removes something stays with the person. */
export const spaceCommands: Command[] = [
  command<{ action: string; workspace?: string; name?: string }>('change_workspaces', 'Works with the workspaces in the sidebar of the desktop app, which get_status lists. open shows the files of one; new documents without a path are saved there from then on, and open tabs stay. create makes a local one, a new folder in the library that is only on this computer, without opening it. rename gives a local one another name, and its folder too unless the person chose that folder; open tabs follow. download keeps one of the cloud in a new folder of the library: everyone in it gets what is put into that folder, so do it only when the person asked. stop_sync ends that: the folder stays as a local workspace, and the cloud keeps its own copy. Only the person can make a cloud workspace, rename one, choose another folder for a workspace, or remove any.',
    object({ action: choice('What to do.', Object.keys(NEEDS)), workspace: text('Id of the workspace from get_status, or its exact name. For all but create.', { minLength: 1 }), name: text('Name for create and rename, at most 80 characters.', { minLength: 1 }) }, ['action']),
    async (a) => {
      const api = window.api.spaces
      if (!api) throw new Error('The workspaces are not available here.')
      for (const k of ['workspace', 'name'] as const) if ((a[k] !== undefined) !== NEEDS[a.action].includes(k)) throw new Error(a[k] === undefined ? `${k} is required for action ${a.action}.` : `${k} does not apply to action ${a.action}.`)
      await refreshSpaces()
      if (a.action === 'create') return report(await createLocal(a.name))
      const s = find(a.workspace!)
      let { id } = s
      if (a.action === 'open') {
        if (s.away) throw new Error(`"${s.name}" is not on this computer. The action download gets it, if the person wants that.`)
        if (!s.folder) throw new Error(`The folder of "${s.name}" is missing.`)
        await choose(id)
      } else if (a.action === 'rename') {
        if (s.kind === 'cloud') throw new Error(`"${s.name}" is in the cloud, where everyone in it sees the name. Only the person can rename it.`)
        await rename(id, a.name!)
      } else {
        if (s.kind === 'local') throw new Error(`"${s.name}" is a local workspace. Only the person can make it one of the cloud.`)
        if (s.out) throw new Error(`The account of "${s.name}" is signed out, so it is not synced. Only the person can sign in.`)
        if (a.action === 'download') { if (s.away) id = await api.download(id) } else if (s.away) throw new Error(`"${s.name}" is not on this computer, so it is not synced.`)
        else await api.keepLocal(id)
        await refreshSpaces()
      }
      return report(spaces().find((x) => x.id === id) ?? s)
    }, { web: false })
]
