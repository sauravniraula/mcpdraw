import { canEdit, type McpToolInfo } from '../../../../shared/cloud'
import { useDocs } from '../docs'
import { useLive } from '../live'
import { boardCommands } from './board'
import { documentCommands } from './documents'
import { fileCommands } from './files'
import { fontCommands } from './fonts'
import { guideCommands } from './guide'
import { pageCommands } from './pages'
import { schemaOf, type Command } from './schema'
import { pin, scopeOf, stays, within, type Scope } from './scope'
import { shapeCommands } from './shapes'
import { spaceCommands } from './spaces'
import { syncCommands } from './sync'

export type { Command } from './schema'

/** Everything a person can do in the app, for callers that cannot see the screen. */
export const commands: Command[] = [...guideCommands, ...documentCommands, ...boardCommands, ...pageCommands, ...shapeCommands, ...fontCommands, ...fileCommands, ...spaceCommands, ...syncCommands]

const byName = new Map(commands.map((c) => [c.name, c]))
const message = (e: unknown) => (e instanceof Error ? e.message : String(e))

/** The tools of the web version. The server lists them also while no page is open, from cloud/src/tools.json, which `npm run tools` writes. */
export const webTools = (): McpToolInfo[] => commands.flatMap(({ name, description, inputSchema, readOnly, look, web }) => (web === false ? [] : [{ name, description, inputSchema, ...web, readOnly: !!readOnly, look: !!look }]))

/** Refuses what the person cannot do either. A board that is only viewed leaves changes out without a word, and the caller would take them as made. */
function checkAccess(c: Command, { space }: Scope, args: { document?: string; to_document?: string }) {
  if (c.look || space === null) return
  const { workspace } = window.api.web!.at(space)!
  if (!canEdit(workspace.role)) throw new Error(`The person can only view "${workspace.name}", so ${c.name} does not work here. Commands that only read or show something do.`)
  const id = args.to_document ?? args.document, live = id === undefined || c.keeps ? undefined : useLive.getState()[id]
  if (live && !live.canEdit) throw new Error(`"${useDocs.getState().docs.find((d) => d.id === id)?.name}" cannot be changed now, because the person ${live.state === 'signed-out' ? 'has been signed out. They can sign in again in the browser tab' : 'can only view it'}.`)
}

/**
 * Runs a tool. On the web `space` is the workspace that the calling app was let into, and nothing outside of it exists for the call,
 * whatever else is open or chosen on the page. This is the only place where that is decided. See docs/cloud/MCP.md.
 */
export async function runCommand(name: string, args: unknown, space: string | null = null): Promise<unknown> {
  const { web } = window.api, c = byName.get(name), given = args && typeof args === 'object' ? args : {}
  if (!c || (web && c.web === false)) throw new Error(`There is no command named "${name}".`)
  if (web && (space === null || !web.at(space))) throw new Error('The person is not in this workspace any more.')
  const scope = scopeOf(web ? space : null)
  // Who may change nothing hears that first.
  if (!c.look) checkAccess(c, scope, {})
  const own = within(scope, schemaOf(c), given)
  checkAccess(c, scope, own)
  const release = pin(scope, own)
  try {
    const result = await c.run(own as never, scope)
    // What was read of a document that has left meanwhile is not for this app either.
    useDocs.getState().docs.forEach((d) => Object.values(own).includes(d.id) && stays(d))
    return result
  } finally { release() }
}

/** Offers the commands to the MCP server and answers its calls. Returns a function that stops answering. */
export function startMcpBridge(): () => void {
  const { api } = window
  const off = api.onMcpCall(async ({ id, name, args }) => {
    let reply: { id: number; result?: unknown; error?: string }
    try { reply = { id, result: await runCommand(name, args) } } catch (e) { reply = { id, error: message(e) } }
    // A reply that cannot be delivered would leave the caller waiting, so it hears why instead.
    try { await api.mcpReply(reply) } catch (e) { await api.mcpReply({ id, error: `The result could not be sent: ${message(e)}` }).catch(() => {}) }
  })
  // Listening starts first, so no call can arrive unheard.
  void Promise.resolve(api.mcpRegister(commands.map(({ name, description, inputSchema, readOnly }) => ({ name, description, inputSchema, readOnly: !!readOnly }))))
    .catch((e: unknown) => console.error('Could not offer commands to the MCP server', e))
  return off
}
