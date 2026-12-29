import { env, exports } from 'cloudflare:workers'
import { expect, it } from 'vitest'
import type { Me } from '../../src/shared/cloud'
import { documentAddress } from '../src/oauth'
import { BACK, connect, decide, newClient, paramsOf, pkce, queryOf, type Tokens } from './mcp-client'
import { APP, person, post, someAddress } from './people'

/** Desktop apps up to 0.4.6 and AI apps that were connected at the old address go on asking it. */

const OLD = 'https://old.test'
const at = (home: string, path: string, init: RequestInit = {}) => {
  const headers = new Headers(init.headers)
  headers.set('cf-connecting-ip', someAddress())
  return exports.default.fetch(new Request(home + path, { redirect: 'manual', ...init, headers }))
}
const json = (body: unknown, headers: Record<string, string> = {}): RequestInit => ({ method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json', ...headers } })
const token = (home: string, fields: Record<string, string>) => at(home, '/oauth/token', { method: 'POST', body: new URLSearchParams(fields) })
const ping = (home: string, access: string | null) => at(home, '/mcp', json({ jsonrpc: '2.0', id: 1, method: 'ping' }, access ? { authorization: `Bearer ${access}` } : {}))

it('signs an older desktop app in, with a page at the address it asked', async () => {
  const ada = await person(), client_id = 'openpleat-desktop'
  const code = await (await at(OLD, '/api/auth/device/code', json({ client_id }))).json<{ device_code: string; user_code: string; verification_uri: string; verification_uri_complete: string }>()
  expect(code).toMatchObject({ verification_uri: `${OLD}/device`, verification_uri_complete: `${OLD}/device?user_code=${code.user_code}` })
  // The browser was led to the new address.
  await ada.fetch(`/api/auth/device?user_code=${code.user_code}`)
  expect((await post(ada, '/api/auth/device/approve', { userCode: code.user_code })).status).toBe(200)
  const { access_token } = await (await at(OLD, '/api/auth/device/token', json({ grant_type: 'urn:ietf:params:oauth:grant-type:device_code', device_code: code.device_code, client_id }))).json<{ access_token: string }>()
  // One session, at either address, so that an update does not sign anybody out.
  for (const home of [OLD, APP]) {
    const res = await at(home, '/api/v1/me', { headers: { authorization: `Bearer ${access_token}` } })
    expect([home, res.status, (await res.json<Me>()).user.id]).toEqual([home, 200, ada.user.id])
  }
})

it('tells AI apps about the address they asked', async () => {
  for (const home of [OLD, APP]) {
    expect((await ping(home, null)).headers.get('www-authenticate')).toContain(`resource_metadata="${home}/.well-known/oauth-protected-resource/mcp"`)
    expect(await (await at(home, '/.well-known/oauth-protected-resource/mcp')).json()).toMatchObject({ resource: `${home}/mcp`, authorization_servers: [home] })
    expect(await (await at(home, '/.well-known/oauth-authorization-server')).json()).toMatchObject({ issuer: home, authorization_endpoint: `${home}/connect`, token_endpoint: `${home}/oauth/token` })
  }
})

it('lets an AI app in that names the old address, and keeps it connected', async () => {
  const ada = await person(), client = await newClient(), { verifier, challenge } = await pkce(), resource = `${OLD}/mcp`
  const { code, iss } = paramsOf((await (await decide(ada, queryOf(client, challenge, { resource }))).json<{ to: string }>()).to)
  expect(iss).toBe(OLD)
  const first = await token(OLD, { grant_type: 'authorization_code', client_id: client, code, code_verifier: verifier, redirect_uri: BACK, resource })
  expect(first.status).toBe(200)
  const again = await token(OLD, { grant_type: 'refresh_token', client_id: client, refresh_token: (await first.json<Tokens>()).refresh_token, resource })
  expect(again.status).toBe(200)
  expect((await ping(OLD, (await again.json<Tokens>()).access_token)).status).toBe(200)
  const now = await connect(ada)
  expect((await token(APP, { grant_type: 'refresh_token', client_id: now.client, refresh_token: now.refresh_token, resource: 'https://other.test/mcp' })).status).toBe(400)
})

it('believes no page of the other address, and no documents at either', async () => {
  const ada = await person(), body = { name: 'x' }
  for (const [home, origin, status] of [[APP, OLD, 403], [OLD, APP, 403], [APP, 'https://other.test', 403], [OLD, 'https://other.test', 403]] as const) {
    const res = await at(home, `/api/v1/w/${ada.workspace.id}/files?name=a.md`, json(body, { cookie: ada.cookie, origin }))
    expect([home, origin, res.status]).toEqual([home, origin, status])
  }
  for (const id of [`${OLD}/shared/x`, `${APP}/shared/x`, 'https://a.old.test/x']) expect([id, documentAddress(id, env)]).toEqual([id, null])
})
