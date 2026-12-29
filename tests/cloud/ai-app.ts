import type { Page } from '@playwright/test'
import { createHash, randomBytes } from 'node:crypto'
import { expect, type Person } from './server'

/** An AI app that knows nothing but the address of the server, and a person who lets it in. */
const BACK = 'http://127.0.0.1:47123/callback'
interface Tool { name: string; annotations?: { readOnlyHint?: boolean } }
export interface Content { type: string; text?: string; data?: string; mimeType?: string }

export class AiApp {
  private token = ''
  private refresh = ''
  private ids = 0
  private constructor(readonly url: string, readonly client: string, private readonly at: Record<string, string>) {}

  static async arrive(url: string): Promise<AiApp> {
    const first = await fetch(`${url}/mcp`, { method: 'POST', body: '{}' })
    expect(first.status).toBe(401)
    const resource = /resource_metadata="([^"]+)"/.exec(first.headers.get('www-authenticate')!)![1]
    const { authorization_servers: [issuer] } = await (await fetch(resource)).json() as { authorization_servers: string[] }
    const at = await (await fetch(`${issuer}/.well-known/oauth-authorization-server`)).json() as Record<string, string>
    const { client_id } = await (await fetch(at.registration_endpoint, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ client_name: 'Claude Code', redirect_uris: [BACK], token_endpoint_auth_method: 'none' }) })).json() as { client_id: string }
    return new AiApp(url, client_id, at)
  }

  /** Opens the browser of the person, who decides there. */
  async signIn(who: Person, choose: (page: Page) => Promise<void>): Promise<string> {
    const verifier = randomBytes(32).toString('base64url'), page = await who.context.newPage()
    const query = new URLSearchParams({ response_type: 'code', client_id: this.client, redirect_uri: BACK, state: 'st&1', resource: `${this.url}/mcp`, code_challenge_method: 'S256', code_challenge: createHash('sha256').update(verifier).digest('base64url') })
    // The app listens here while it waits.
    const answer = new Promise<URL>((got) => void page.context().route(`${BACK}?**`, (r) => { got(new URL(r.request().url())); return r.fulfill({ status: 200, contentType: 'text/html', body: 'You can go back.' }) }))
    const opened = await page.goto(`${this.at.authorization_endpoint}?${query}`)
    expect(opened!.headers()['content-security-policy']).toMatch(/script-src 'self'.*frame-ancestors 'none'/)
    expect(opened!.headers()['x-frame-options']).toBe('DENY')
    await expect(page.getByRole('heading', { name: 'Allow this app to use Whitepaper?' })).toBeVisible()
    await choose(page)
    const back = await answer
    await page.close()
    await who.context.unroute(`${BACK}?**`)
    expect([back.searchParams.get('state'), back.searchParams.get('iss')]).toEqual(['st&1', this.url])
    if (back.searchParams.has('error')) return back.searchParams.get('error')!
    await this.tokens({ grant_type: 'authorization_code', code: back.searchParams.get('code')!, redirect_uri: BACK, code_verifier: verifier })
    return 'allowed'
  }
  private async tokens(fields: Record<string, string>) {
    const r = await fetch(this.at.token_endpoint, { method: 'POST', body: new URLSearchParams({ client_id: this.client, resource: `${this.url}/mcp`, ...fields }) }), t = await r.json() as Record<string, string>
    expect([r.status, t.error]).toEqual([200, undefined])
    this.token = t.access_token; this.refresh = t.refresh_token
  }
  renew = () => this.tokens({ grant_type: 'refresh_token', refresh_token: this.refresh })

  async status(): Promise<number> { return (await this.post('ping')).status }
  private post(method: string, params?: unknown) {
    return fetch(`${this.url}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${this.token}` }, body: JSON.stringify({ jsonrpc: '2.0', id: ++this.ids, method, params }) })
  }
  async ask<T>(method: string, params?: unknown): Promise<T> {
    const r = await this.post(method, params), { result, error } = await r.json() as { result: T; error?: { message: string } }
    if (error) throw new Error(error.message)
    return result
  }
  tools = async () => (await this.ask<{ tools: Tool[] }>('tools/list')).tools.map((t) => t.name)
  /** What a tool answers. What it refuses is thrown. */
  async use<T = Record<string, unknown>>(name: string, args: object = {}): Promise<T> {
    const { content: [c], isError } = await this.ask<{ content: Content[]; isError?: boolean }>('tools/call', { name, arguments: args })
    if (isError) throw new Error(c.text)
    return (c.type === 'image' ? c : /^[{[]/.test(c.text!) ? JSON.parse(c.text!) : c.text) as T
  }
}

/** Presses a button once the page takes an answer. */
export const press = (name: string) => async (page: Page) => { await expect(page.getByRole('button', { name, exact: true })).toBeEnabled(); await page.getByRole('button', { name, exact: true }).click() }
