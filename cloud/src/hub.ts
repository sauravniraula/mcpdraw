import { DurableObject } from 'cloudflare:workers'
import { canEdit, CLOSE, type McpAccess, type McpToolInfo, type Role, type ToTab } from '../../src/shared/cloud'
import type { Env } from './env'
import { fail } from './http'
import { APP, FACTS, isObject, MAX_MESSAGE, REACH, readUpTo, textOf, type Facts } from './mcp-common'
import { answer, failed, failure, resultOf, RpcError, short, type ToolResult } from './mcp-protocol'
import tools from './tools.json'

/**
 * Where the AI apps of one person meet the tabs in which that person has the web version open. The tools need a real page, so the
 * hub passes each call to a tab and the answer back to the app. It stores nothing: tabs stay connected while it sleeps, and
 * while a call runs, the request that waits for it keeps the hub awake.
 */

type Asking = Extract<Facts, { type: 'app' }>
/** Kept with a connection while the hub sleeps. `front` is when the tab was in front last, `ready` whether calls may go to it. */
interface Tab { key: string; session: string; since: number; front: number; ready: boolean; id?: string }
interface Running { key: string; done(result: ToolResult): void }

const MAX_TABS = 50, MAX_RUNNING = 50
const ENDED = failed('This app is not connected any more. The person can connect it again.')

export class Hub extends DurableObject<Env> {
  /** Both are changed by tests. */
  tools = tools as McpToolInfo[]
  limit = 120_000
  private running = new Map<string, Running>()

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env)
    // A tab can find out whether its connection still works without waking the hub.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'))
  }

  async fetch(request: Request): Promise<Response> {
    const facts = JSON.parse(decodeURIComponent(request.headers.get(FACTS) ?? 'null')) as Facts | null
    if (facts?.type === 'tab' && request.headers.get('upgrade')?.toLowerCase() === 'websocket') return this.join(facts.session)
    if (facts?.type !== 'app') return fail('bad-request', 'This is only for AI apps.').getResponse()
    const data = await readUpTo(request.body, MAX_MESSAGE)
    if (!data) return failure(null, -32600, 'The message is too large.', 413)
    let text: string
    try { text = textOf(data) } catch { return failure(null, -32700, 'The message is not a text in UTF-8.', 400) }
    return answer(text, facts.headers, {
      tools: () => this.tools.filter((t) => mayUse(t, facts.access, facts.roles)),
      call: (name, args) => this.call(facts, name, args)
    })
  }

  // ---- Tabs ----

  private join(session: string): Response {
    if (this.tabs().length >= MAX_TABS) return fail('too-many', `${APP} is open in too many tabs.`).getResponse()
    const { 0: client, 1: server } = new WebSocketPair()
    this.ctx.acceptWebSocket(server)
    keep(server, { key: crypto.randomUUID(), session, since: Date.now(), front: 0, ready: false })
    return new Response(null, { status: 101, webSocket: client })
  }

  async webSocketMessage(ws: WebSocket, data: string | ArrayBuffer): Promise<void> {
    let m: unknown
    try { m = JSON.parse(typeof data === 'string' ? data : textOf(new Uint8Array(data))) } catch { /* Said below. */ }
    if (!isObject(m)) return this.drop(ws, 1007, 'This message could not be read')
    const tab = tabOf(ws)
    if (m.type === 'hello') {
      const id = typeof m.id === 'string' ? m.id.slice(0, 100) : undefined
      let front = m.front === true ? Date.now() : tab.front
      // The same tab after an interruption. Its old connection can look alive for a while, and calls would get lost there. The
      // newer one of two that were in front at the same time is preferred, so it only has to take over the time.
      if (id) for (const other of this.tabs()) if (tabOf(other).id === id) front = Math.max(front, tabOf(other).front)
      keep(ws, { ...tab, id, front, ready: true })
    } else if (m.type === 'front') keep(ws, { ...tab, front: Date.now(), ready: true })
    // All tabs here are of the same person, and nobody can guess the id of a call. One that nobody waits for is passed over.
    else if (m.type === 'reply' && typeof m.id === 'string') this.running.get(m.id)?.done(typeof m.error === 'string' ? failed(m.error) : resultOf(m.result))
  }
  async webSocketClose(ws: WebSocket): Promise<void> { this.drop(ws, 1000, '') }
  async webSocketError(ws: WebSocket): Promise<void> { this.drop(ws, 1011, '') }

  private tabs(): WebSocket[] { return this.ctx.getWebSockets().filter((ws) => ws.readyState === 1) }
  private drop(ws: WebSocket, code: number, reason: string): void {
    const { key } = tabOf(ws)
    try { ws.close(code, reason) } catch { /* Closed already. */ }
    for (const r of [...this.running.values()]) if (r.key === key) r.done(failed('The tab was closed or reloaded while this was running, so it may be only partly done. Check before trying again.'))
  }

  // ---- Calls ----

  /** Asked before and after every call, so that nothing goes on once the app, the person or the browser has lost its access. */
  private async access(app: Asking, sessions: string[]): Promise<{ access: McpAccess; spaces: { id: string; role: Role }[]; sessions: string[] } | null> {
    const row = await this.env.DB.prepare(`SELECT g.access, (SELECT json_group_array(json_object('id', m.organizationId, 'role', m.role)) FROM member m WHERE ${REACH}) AS spaces,
        (SELECT json_group_array(s.id) FROM session s WHERE s.id IN (SELECT value FROM json_each(?2)) AND s.userId = g.user AND s.expiresAt > ?3) AS sessions
      FROM mcp_grant g WHERE g.id = ?1`)
      .bind(app.grant, JSON.stringify(sessions), new Date().toISOString()).first<{ access: McpAccess; spaces: string; sessions: string }>()
    const spaces = row ? JSON.parse(row.spaces) as { id: string; role: Role }[] : []
    return row && spaces.length ? { access: row.access, spaces, sessions: JSON.parse(row.sessions) as string[] } : null
  }

  private async call(app: Asking, name: string, args: Record<string, unknown>): Promise<ToolResult> {
    const tool = this.tools.find((t) => t.name === name)
    if (!tool) throw new RpcError(-32602, `Unknown tool: ${short(name)}`)
    const sessions = [...new Set(this.tabs().map((ws) => tabOf(ws).session))], now = await this.access(app, sessions)
    if (!now) return ENDED
    const spaces = now.spaces.map((s) => s.id), these = spaces.length > 1 ? 'these workspaces' : 'this workspace'
    // Which of them a call is about, only the tab can tell. It looks at the role there, and so does the server when something is stored.
    if (!mayUse(tool, now.access, now.spaces.map((s) => s.role))) return failed(now.access === 'read'
      ? `This app may only look at ${these}, and “${name}” changes something. The person can connect it again and let it edit.`
      : `The person can only view ${these}, and “${name}” changes something. An owner or admin can change that.`)
    const ws = this.front(sessions, now.sessions)
    if (!ws) return failed(`${APP} is not open in a browser. Ask the person to open ${this.env.APP_URL}/app and try again.`)
    if (this.running.size >= MAX_RUNNING) return failed('Too many commands are running at once. Wait until some are done.')
    const since = new Date().toISOString(), result = await this.ask(ws, { type: 'call', id: crypto.randomUUID(), name, args, app: app.app, spaces })
    // It is about the workspaces themselves, and one that is deleted takes the access to it along.
    if (name === 'change_workspaces') {
      if (args.action === 'create' && !result.isError) await this.include(app, result, since)
      return result
    }
    const after = await this.access(app, [])
    if (!after) return ENDED
    // The answer can be about any of them, so it is only passed on while all are still open to the app.
    return spaces.every((id) => after.spaces.some((s) => s.id === id)) ? result : failed('The person changed which workspaces this app may use while this was running, so the answer is left out. The command may be done; check before trying again.')
  }

  /** An app that made a workspace for the person may use it. Only one of the person, made during the call, so a tab can't let the app into another. */
  private async include(app: Asking, result: ToolResult, since: string): Promise<void> {
    const [c] = result.content
    let made: unknown
    try { made = JSON.parse(c.type === 'text' ? c.text : '') } catch { return }
    if (!isObject(made) || typeof made.id !== 'string') return
    await this.env.DB.prepare(`INSERT OR IGNORE INTO mcp_reach (grant_id, workspace) SELECT g.id, m.organizationId FROM mcp_grant g
      JOIN member m ON m.userId = g.user AND m.role = 'owner' JOIN organization o ON o.id = m.organizationId WHERE g.id = ?1 AND g.everything = 0 AND o.id = ?2 AND o.createdAt >= ?3`)
      .bind(app.grant, made.id, since).run()
  }

  /** The tab that was in front last, of those that are still signed in. `asked` are the sessions that were looked up, `valid` those that go on. */
  private front(asked: string[], valid: string[]): WebSocket | null {
    let best: WebSocket | null = null
    for (const ws of this.tabs()) {
      const tab = tabOf(ws)
      if (!valid.includes(tab.session)) {
        // One that connected in the meantime was not asked about, and has to wait for the next call.
        if (asked.includes(tab.session)) this.drop(ws, CLOSE.signedOut, 'Signed out')
        continue
      }
      if (!tab.ready) continue
      const other = best && tabOf(best)
      if (!other || tab.front > other.front || (tab.front === other.front && tab.since >= other.since)) best = ws
    }
    return best
  }

  private ask(ws: WebSocket, call: ToTab): Promise<ToolResult> {
    return new Promise((resolve) => {
      const done = (result: ToolResult) => { clearTimeout(timer); this.running.delete(call.id); resolve(result) }
      const timer = setTimeout(() => done(failed(`${APP} did not answer within ${this.limit / 1000} seconds. The command may still finish, so check before trying again.`)), this.limit)
      this.running.set(call.id, { key: tabOf(ws).key, done })
      try { ws.send(JSON.stringify(call)) } catch { done(failed('The tab was closed just now. Try again.')) }
    })
  }
}

const tabOf = (ws: WebSocket) => ws.deserializeAttachment() as Tab
const keep = (ws: WebSocket, tab: Tab) => ws.serializeAttachment(tab)
/** What an app may do is the smaller of its access and the role of the person, here in any of its workspaces. */
const mayUse = (tool: McpToolInfo, access: McpAccess, roles: Role[]) => (access === 'edit' && roles.some(canEdit)) || tool.readOnly || tool.look
