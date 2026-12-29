import type { FromTab, McpApp, ToTab } from '../../../shared/cloud'
import { waitFor } from '../lib/live'
import { holdSpace, upToDate } from './api'
import { readApps, working } from './apps'
import { CloudFailure } from './http'
import { onApps } from './session'

/**
 * AI apps work in a tab where the person has the web version open: this connects the tab to the hub of the server, which passes the
 * calls of the apps on. Only for people who have connected one, so for everyone else it is a single request.
 * See docs/cloud/MCP.md.
 */

/** A connection can be dead without anyone noticing, and calls would be lost in it. The hub answers `ping` without waking up. */
const BEAT = 30_000, PATIENCE = 5000
/** What the hub takes: MAX_MESSAGE in cloud/src/mcp-common.ts. */
const LONGEST = 16 * 1024 * 1024
const reason = (e: unknown) => (e instanceof Error ? e.message : String(e))

/** The reply as it is sent. A result that cannot be sent would leave the app waiting, so it hears why instead. */
export function packed(id: string, result: unknown): string {
  const failed = (error: string) => JSON.stringify({ type: 'reply', id, error } satisfies FromTab)
  try {
    const text = JSON.stringify({ type: 'reply', id, result: result ?? null } satisfies FromTab)
    return new Blob([text]).size <= LONGEST ? text : failed('The result is too large to be sent. Ask for less of it, such as a picture with a smaller max_size or a text in parts.')
  } catch (e) { return failed(`The result could not be sent: ${reason(e)}`) }
}

/**
 * Connects this tab to the hub of the person while they have an app. Any tab serves all workspaces, because a page can have documents
 * of several open. Returns what stops it.
 */
export function startMcp(): () => void {
  const id = crypto.randomUUID()
  let commands: typeof import('../lib/commands') | null = null, wanted = false, over = false, tries = 0, turn = 0, running = 0, heardAt = 0
  let ws: WebSocket | null = null, timer: ReturnType<typeof setTimeout> | undefined, checking: ReturnType<typeof setTimeout> | undefined

  const later = () => { clearTimeout(timer); timer = setTimeout(() => void look(), waitFor(tries++)) }
  const send = (s: WebSocket | null, message: FromTab) => { if (s?.readyState === WebSocket.OPEN) s.send(JSON.stringify(message)) }

  /** Asks whether there is an app, and connects or disconnects this tab. */
  async function look() {
    const mine = ++turn
    clearTimeout(timer)
    timer = undefined
    let apps: McpApp[]
    try { apps = await readApps() } catch (e) {
      if (mine !== turn || over) return
      // Signed out: it goes on once the person is back. Everything but a server that has no such thing is asked again.
      const code = e instanceof CloudFailure ? e.code : 'unavailable'
      if (code === 'unavailable' || code === 'too-many') later()
      return
    }
    if (mine !== turn || over) return
    wanted = !!apps.length
    if (wanted) void connect(); else leave()
  }

  async function connect() {
    if (ws) return
    const mine = turn
    // The first call finds the tools there.
    try { commands = await import('../lib/commands') } catch { if (mine === turn && !over) later(); return }
    if (ws || over || !wanted) return
    const s = ws = new WebSocket(`${location.origin.replace(/^http/, 'ws')}/api/v1/hub`)
    let openedAt = 0
    s.onopen = () => { openedAt = heardAt = Date.now(); send(s, { type: 'hello', id, front: document.hasFocus() }) }
    s.onmessage = ({ data }) => { heardAt = Date.now(); void answer(s, data) }
    s.onclose = () => {
      if (ws !== s) return
      ws = null
      // One that breaks off right after it began is not asked for as if it were the first time.
      if (openedAt && Date.now() - openedAt > 10_000) tries = 0
      // Whatever the reason was, the next try begins with the question. Nothing comes back for someone who was signed out.
      later()
    }
  }
  /** Gives up a connection that does not answer. A tool can keep the page so busy that the answer is not heard in time, so not while one runs. */
  function check() {
    const s = ws, since = Date.now()
    if (checking || s?.readyState !== WebSocket.OPEN) return
    s.send('ping')
    checking = setTimeout(() => { checking = undefined; if (ws === s && heardAt < since && !running) { ws = null; s.close(); back() } }, PATIENCE)
  }
  function leave() {
    clearTimeout(checking)
    checking = undefined
    const s = ws
    ws = null
    s?.close(1000)
  }

  /** Several calls can run at the same time, as in the desktop app. Each answer names the call it is for. */
  async function answer(s: WebSocket, data: unknown) {
    let c: ToTab
    try { c = JSON.parse(String(data)) } catch { return }
    if (c?.type !== 'call') return
    const { runCommand, aboutOf } = commands!
    let reply: string, done: (() => void)[] = []
    running++
    try {
      // What the app may use goes along with the call: whatever the page shows by then, it sees and changes only that.
      const about = aboutOf(c.name, c.args, c.spaces)
      done = [...about.map((w) => holdSpace(w)), working(about[0], c.app)]
      // Others may have made the file that is asked for while nobody looked at this page.
      await Promise.all(about.map((w) => upToDate(w)))
      reply = packed(c.id, await runCommand(c.name, c.args, c.spaces))
    } catch (e) { reply = JSON.stringify({ type: 'reply', id: c.id, error: reason(e) } satisfies FromTab) } finally { running--; done.forEach((f) => f()) }
    // After an interruption nobody waits for it any more.
    if (s.readyState === WebSocket.OPEN) s.send(reply)
  }

  const front = () => {
    if (document.visibilityState !== 'visible') return
    send(ws, { type: 'front' })
    check()
    if (timer) back()
  }
  const back = () => { tries = 0; void look() }
  const online = () => { check(); if (timer) back() }
  const beat = setInterval(check, BEAT)
  const off = onApps(back)
  const listeners: [EventTarget, string, () => void][] = [[window, 'focus', front], [document, 'visibilitychange', front], [window, 'online', online], [window, 'whitepaper:signed-in', back]]
  for (const [on, name, fn] of listeners) on.addEventListener(name, fn)
  void look()
  return () => {
    over = true
    off()
    clearInterval(beat)
    clearTimeout(timer)
    for (const [on, name, fn] of listeners) on.removeEventListener(name, fn)
    leave()
  }
}
