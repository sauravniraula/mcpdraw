import type { McpAccess, Role } from '../../src/shared/cloud'
import { sha256 } from './store'

/** What oauth.ts, mcp.ts and hub.ts share. See docs/cloud/MCP.md. */

export const APP = 'Whitepaper'
/** Room for documents and pictures. A WebSocket of Cloudflare takes 32 MiB at once. */
export const MAX_MESSAGE = 16 * 1024 * 1024

/** What mcp.ts found out about a request, in a header that only it sets. Nothing else of the request reaches the hub but its body. */
export type Facts =
  | { type: 'tab'; session: string }
  | { type: 'app'; grant: string; access: McpAccess; /** In each of its workspaces. */ roles: Role[]; app: string; headers: McpHeaders }
export interface McpHeaders { version: string | null; method: string | null; name: string | null }
export const FACTS = 'x-openpleat-hub'

/** Of a grant `g` and a membership `m` of its person: whether the app may use that workspace. */
export const REACH = 'm.userId = g.user AND (g.everything = 1 OR EXISTS (SELECT 1 FROM mcp_reach w WHERE w.grant_id = g.id AND w.workspace = m.organizationId))'

/** 256 random bits. */
export const secret = () => Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url')
export const SECRET = /^[\w-]{43}$/
export const hashOf = (text: string) => sha256(new TextEncoder().encode(text))

/** The whole body, or null when it is larger than allowed. What is announced can be wrong, so it is counted. */
export async function readUpTo(body: ReadableStream<Uint8Array> | null, most: number): Promise<Uint8Array | null> {
  const parts: Uint8Array[] = []
  let size = 0
  if (body) for (const reader = body.getReader(); ;) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.byteLength
    if (size > most) { await reader.cancel().catch(() => {}); return null }
    parts.push(value)
  }
  if (parts.length === 1) return parts[0]
  const all = new Uint8Array(size)
  let at = 0
  for (const part of parts) { all.set(part, at); at += part.byteLength }
  return all
}
/** Throws when it is not UTF-8. */
export const textOf = (data: Uint8Array) => new TextDecoder('utf-8', { fatal: true }).decode(data)
export const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
