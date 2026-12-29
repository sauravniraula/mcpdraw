// Starts the real app (a debug build with the page embedded) and scripts it. macOS only for now.
// Build first: npx tauri build --debug --no-bundle
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, realpathSync } from 'node:fs'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'

export const BINARY = fileURLToPath(new URL('../../src-tauri/target/debug/whitepaper', import.meta.url))
/** A running server, see cloud/README.md. Tests that need one are skipped without it. */
export const SERVER = process.env.WHITEPAPER_CLOUD_URL?.replace(/\/$/, '')
export const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms))
export const scratch = () => realpathSync(mkdtempSync(join(tmpdir(), 'canvas-native-')))

export async function until(what, check, ms = 30_000) {
  const end = Date.now() + ms
  for (;;) {
    let value
    try { value = await check() } catch (e) { value = undefined; if (Date.now() > end) throw e }
    if (value) return value
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`)
    await sleep(150)
  }
}

export class App {
  /** `home` replaces the user's home folder, so nothing is registered or stored in the real one. */
  static async start({ args = [], data = scratch(), home = data, cwd, env = {}, command = BINARY } = {}) {
    const app = new App()
    app.port = 20000 + Math.floor(Math.random() * 20000)
    app.data = data
    app.env = { ...process.env, HOME: home, WHITEPAPER_HIDDEN: '1', WHITEPAPER_DATA_DIR: data, WHITEPAPER_DEBUG_PORT: String(app.port), ...env }
    app.child = spawn(command, args, { env: app.env, cwd, stdio: ['ignore', 'inherit', 'inherit'] })
    app.exit = new Promise((ok) => app.child.on('exit', (code, signal) => { app.exited = { code, signal }; ok(app.exited) }))
    // A copy left running would keep the whole test run from ending.
    try { await app.attach() } catch (e) { await app.stop(); throw e }
    return app
  }

  async attach() {
    if (this.exited) throw new Error('the app exited')
    this.socket = await until('the app to start', () => new Promise((ok, no) => {
      if (this.exited) return ok({ exited: true })
      const s = connect(this.port, '127.0.0.1', () => ok(s))
      s.on('error', no)
    }), 60_000)
    if (this.socket.exited) throw new Error('the app exited')
    this.waiting = []
    createInterface({ input: this.socket }).on('line', (line) => this.waiting.shift()?.(JSON.parse(line)))
    this.socket.on('close', () => this.waiting.splice(0).forEach((f) => f({ closed: true })))
    await until('the page', async () => (await this.send('ready')).ready, 60_000)
    // What the page remembers is shared by all runs, so one that stopped halfway may have left the sidebar hidden.
    await until('the sidebar', () => this.eval(`!!document.querySelector('.workspace-tree') || (document.querySelector('[aria-label="Show sidebar"]')?.click(), false)`))
    await until('the library', () => this.eval(`!!document.querySelector('.workspace-tree')`))
    // A user's click does this; without it keys go to the menu only.
    await this.send('focus')
    // The tests decide themselves what is saved and when.
    if (await this.eval(`localStorage.getItem('auto-save') !== 'off'`)) await this.menu('Auto Save')
    return this
  }

  send(op, extra = {}) {
    return new Promise((ok) => { this.waiting.push(ok); this.socket.write(JSON.stringify({ op, ...extra }) + '\n') })
  }
  /** Evaluates a synchronous expression in the page. */
  async eval(js) { return (await this.send('eval', { js })).value }
  /** Runs an async function body in the page and waits for its result. */
  async run(body) {
    const key = `__r${Math.random().toString(36).slice(2)}`
    await this.eval(`void (async () => { ${body} })().then((v) => { window.${key} = { v } }, (e) => { window.${key} = { e: String(e) } })`)
    const r = await until('the page to answer', () => this.eval(`window.${key}`))
    if (r.e) throw new Error(r.e)
    return r.v
  }
  info() { return this.send('info') }
  key(chars, code, mods = {}) { return this.send('key', { chars, code, ...mods }) }
  menu(title, check = false) { return this.send('menu', { title, check }) }
  /** Waits for a dialog and returns what it shows. */
  sheet() { return until('a dialog', async () => (await this.info()).sheet) }
  async answer(button) { await this.sheet(); const r = await this.send('sheet', { button }); if (r.error) throw new Error(r.error); await sleep(400) }
  /** Answers a file dialog. Hidden runs only ever use these paths, never the folder the dialog shows. */
  async choose(...paths) { await this.sheet(); const r = await this.send('sheet', { paths }); if (r.error) throw new Error(r.error); await sleep(400) }
  tabs() { return this.eval('[...document.querySelectorAll("[role=tab]")].map((t) => t.querySelector("span").textContent + (t.querySelector("[aria-label=\'Unsaved changes\']") ? "*" : ""))') }
  /** Types at the cursor of the focused code editor, as the web view itself would. */
  type(text) { return this.eval(`document.querySelector('section:not([hidden]) .cm-content').focus(), document.execCommand('insertText', false, ${JSON.stringify(text)})`) }
  text() { return this.eval(`document.querySelector('section:not([hidden]) .cm-content').cmTile?.view?.state.doc.toString() ?? document.querySelector('section:not([hidden]) .cm-content').innerText`) }
  async stop() {
    if (!this.exited) this.child.kill('SIGKILL')
    await this.exit
  }
}

/** Somebody in the browser, with a new account. */
export async function person(name) {
  const headers = { origin: SERVER, 'content-type': 'application/json' }
  const signUp = await fetch(`${SERVER}/api/auth/sign-up/email`, { method: 'POST', headers, body: JSON.stringify({ name, email: `${name.toLowerCase()}-${Date.now()}-${Math.random().toString(36).slice(2)}@example.com`, password: 'a long test password' }) })
  assert.equal(signUp.status, 200, await signUp.clone().text())
  headers.cookie = signUp.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ')
  const ask = async (method, path, body, more = {}) => {
    const r = await fetch(SERVER + path, { method, headers: { ...headers, ...more }, body })
    if (!r.ok) throw new Error(`${method} ${path}: ${r.status} ${await r.text()}`)
    return r
  }
  const [team] = (await (await ask('GET', '/api/v1/me')).json()).workspaces, at = `/api/v1/w/${team.id}`
  const files = async () => (await (await ask('GET', `${at}/changes?since=0`)).json()).files
  const find = async (name) => (await files()).find((f) => f.name === name)
  return {
    team, files, find, ask,
    allow: async (code) => { await ask('GET', `/api/auth/device?user_code=${code}`); await ask('POST', '/api/auth/device/approve', JSON.stringify({ userCode: code })) },
    add: async (name, text) => (await ask('POST', `${at}/files?name=${encodeURIComponent(name)}`, text)).json(),
    write: async (name, text) => { const f = await find(name); await ask('PUT', `${at}/files/${f.id}/content`, text, { 'if-match': `"${f.version}"` }) },
    remove: async (name) => ask('DELETE', `${at}/files/${(await find(name)).id}`),
    read: async (name) => { const f = await find(name); return f && (await ask('GET', `${at}/files/${f.id}/content`)).text() }
  }
}
