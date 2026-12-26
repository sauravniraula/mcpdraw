import type { SyncStatus } from '../../../../shared/cloud'
import { command, object, READS, type Command } from './schema'

/** Shorter than the time an MCP call may take. */
const PATIENCE = 90_000

function sync() {
  const api = window.api.sync
  if (!api) throw new Error('There is no sync here. It is part of the desktop app; in the browser everything is in the cloud already.')
  return api
}

function report({ state, user, error, lastSynced, workspaces, conflicts }: SyncStatus) {
  return {
    state, account: user && { name: user.name, email: user.email }, ...(error ? { message: error } : {}),
    last_synced: lastSynced === null ? null : new Date(lastSynced).toISOString(),
    workspaces: workspaces.map(({ id, name, role, synced, folder }) => ({ id, name, role, synced, folder })),
    conflicts: conflicts.map((c) => ({ path: c.path, made: new Date(c.at).toISOString() }))
  }
}

async function signedIn() {
  const status = await sync().status()
  if (!status.user) throw new Error('Nobody is signed in, so nothing is synced. Only the person can sign in, with the Sync button in the app.')
  return status
}

/** Starts something and returns how sync stands once it has come to rest. */
async function settled(start: () => Promise<SyncStatus>) {
  let latest: SyncStatus | null = null, done = () => {}
  const off = sync().onStatus((s) => { latest = s; if (s.state !== 'syncing') done() })
  try {
    const first = await start()
    // What came while waiting for the answer is newer than the answer.
    const now = () => latest ?? first
    if (now().state === 'syncing') await new Promise<void>((ok) => { const timer = setTimeout(ok, PATIENCE); done = () => { clearTimeout(timer); ok() } })
    return now()
  } finally { off() }
}

/** None of them is in the browser, where everything is in the cloud already. */
export const syncCommands: Command[] = [
  command<Record<string, never>>('get_sync_status', 'How the sync of the desktop app with the cloud stands: state (signed-out, signing-in, idle, syncing, offline or error, which message explains), the account, the workspaces of the account with the folder of each one that is kept on this computer (change_workspaces downloads one or stops its sync), and conflicts: copies that were made because a file was changed here and in the cloud at once. Only the person can sign in or out.',
    object({}), async () => report(await sync().status()), { ...READS, web: false }),

  command<Record<string, never>>('sync_now', 'Sends and fetches changes of the synced workspaces now and waits until that is done, at most 90 seconds. Sync also runs by itself every few seconds, so this is only needed before telling others that something is there. Save documents first: only files are synced. Returns the same as get_sync_status; the state is still syncing when it takes longer.',
    object({}), async () => { await signedIn(); return report(await settled(() => sync().now())) }, { web: false })
]
