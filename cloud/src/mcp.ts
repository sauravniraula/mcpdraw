import { Hono } from 'hono'
import type { McpAccess, Role } from '../../src/shared/cloud'
import { homeOf, sameOrigin } from './access'
import { credentials } from './auth'
import type { App } from './env'
import { fail } from './http'
import { FACTS, hashOf, MAX_MESSAGE, REACH, SECRET, type Facts } from './mcp-common'
import { failure } from './mcp-protocol'
import { anyOrigin, challengeOf } from './oauth'

/**
 * The address of AI apps. Here is only found out who asks and what they may do. A request to a Worker has 10 ms of CPU time on
 * the free plan and messages can be large, so they go on as they came to the hub, which has far more.
 */
export const mcp = new Hono<App>()

const MINUTE = 60 * 1000
interface Row { id: string; user: string; access: McpAccess; name: string; used: number | null; roles: string }

mcp.use('/mcp', anyOrigin)
mcp.onError((e) => {
  console.error(e)
  return failure(null, -32603, 'Something went wrong on the server. Try again in a moment.', 503)
})

mcp.post('/mcp', async (c) => {
  const { env } = c, given = c.req.header('authorization'), now = Date.now()
  // Only the header counts: not the address, which ends up in logs, and not the cookie, which any page could make a browser send.
  const token = /^bearer +(\S+) *$/i.exec(given ?? '')?.[1]
  // The roles are asked for every time, so whoever was removed is out at once.
  const row = token && SECRET.test(token) ? await env.DB.prepare(`SELECT g.id, g.user, g.access, g.name, g.used, (SELECT json_group_array(m.role) FROM member m WHERE ${REACH}) AS roles
    FROM mcp_grant g WHERE g.token = ? AND g.token_expires > ?`).bind(await hashOf(token), now).first<Row>() : null
  const roles = row ? JSON.parse(row.roles) as Role[] : []
  if (!row || !roles.length) return failure(null, -32001, 'Sign in first.', 401, { 'www-authenticate': challengeOf(homeOf(c), given !== undefined) })
  if (Number(c.req.header('content-length')) > MAX_MESSAGE) return failure(null, -32600, 'The message is too large.', 413)
  if (c.req.header('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') return failure(null, -32600, 'Content-Type must be application/json.', 415)
  // Apps call many tools in a row, so this is written at most once a minute.
  if ((row.used ?? 0) < now - MINUTE) c.executionCtx.waitUntil(env.DB.prepare('UPDATE mcp_grant SET used = ?1 WHERE id = ?2 AND (used IS NULL OR used < ?3)').bind(now, row.id, now - MINUTE).run())
  const header = (name: string) => c.req.header(name) ?? null
  const facts: Facts = { type: 'app', access: row.access, roles, grant: row.id, app: row.name, headers: { version: header('mcp-protocol-version'), method: header('mcp-method'), name: header('mcp-name') } }
  const res = await env.HUB.get(env.HUB.idFromName(row.user)).fetch('https://hub/', { method: 'POST', headers: { [FACTS]: encodeURIComponent(JSON.stringify(facts)) }, body: c.req.raw.body })
  return new Response(res.body, res)
})
// There are no sessions to end and no messages that nobody asked for.
mcp.all('/mcp', () => failure(null, -32600, 'Only POST is possible here.', 405, { allow: 'POST, OPTIONS' }))

/** Tabs of the person, below /api/v1. */
export const tabs = new Hono<App>()
tabs.get('/hub', async (c) => {
  if (c.req.header('upgrade')?.toLowerCase() !== 'websocket') throw fail('bad-request', 'This is only for tabs that work for AI apps.')
  // A page of someone else can open a WebSocket with the cookie of a visitor, and would get what the apps send.
  if (credentials(c.req.raw).bearer || !sameOrigin(c)) throw fail('forbidden', 'This request did not come from MCPDraw.')
  const { user, id: session } = c.var.session
  // Only what is made here goes on. Whatever else the browser sent, the cookie among it, stays behind.
  const facts: Facts = { type: 'tab', session }
  return c.env.HUB.get(c.env.HUB.idFromName(user.id)).fetch('https://hub/', { headers: { upgrade: 'websocket', [FACTS]: encodeURIComponent(JSON.stringify(facts)) } })
})
