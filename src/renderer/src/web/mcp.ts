import type { FromTab, McpApp, ToTab } from '../../../shared/cloud'
import { waitFor } from '../lib/live'
import { holdSpace, upToDate } from './api'
import { readApps, working } from './apps'
import { CloudFailure } from './http'
import { onApps } from './session'

/**
 * AI apps work in the tab where the person has the workspace open: this connects the tab to the hubs of the server, one for each
 * workspace, which pass the calls of the apps on. Only for people who have connected one, so for everyone else it is a single request.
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

/** One connection to the hub of a workspace. */
interface Line { ws: WebSocket | null; heardAt: number; running: number; checking?: ReturnType<typeof setTimeout>; /** Nothing needs it any more, but a tool still runs for it. */ ending?: boolean }

/**
 * Connects this tab to the hub of each workspace that is in use on the page and has an app. `inUse` says which those are now.
 * Returns what to call when that has changed, and what stops all of it.
 */
export function startMcp(inUse: () => string[]): { changed: () => void; stop: () => void } {
  const id = crypto.randomUUID(), lines = new Map<string, Line>()
  let run: typeof import('../lib/commands').runCommand | null = null, granted: Set<string> | null = null
  let over = false, tries = 0, turn = 0, timer: ReturnType<typeof setTimeout> | undefined

  const later = () => { clearTimeout(timer); timer = setTimeout(() => void look(), waitFor(tries++)) }
  const send = (s: WebSocket | null, message: FromTab) => { if (s?.readyState === WebSocket.OPEN) s.send(JSON.stringify(message)) }

  /** Asks which workspaces have an app, and connects or disconnects this tab. */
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
    granted = new Set(apps.map((a) => a.workspace))
    changed()
  }

  /** Brings the connections in line with what is known, without asking anyone. */
  function changed() {
    if (over || !granted) return
    const wanted = new Set(inUse().filter((w) => granted!.has(w)))
    for (const [w, line] of lines) if (!wanted.has(w)) leave(w, line)
    for (const w of wanted) void connect(w)
  }

  async function connect(w: string) {
    const known = lines.get(w)
    if (known) known.ending = false
    // One that broke off waits for its turn.
    if (known?.ws || (known && timer) || over) return
    const line: Line = known ?? { ws: null, heardAt: 0, running: 0 }
    lines.set(w, line)
    const mine = turn
    try {
      // The first call finds the tools and the files there.
      const [{ runCommand }] = await Promise.all([import('../lib/commands'), upToDate(w)])
      run = runCommand
    } catch { if (mine === turn && !over) later(); return }
    if (line.ws || over || lines.get(w) !== line) return
    const s = line.ws = new WebSocket(`${location.origin.replace(/^http/, 'ws')}/api/v1/w/${w}/mcp`)
    let openedAt = 0
    s.onopen = () => { openedAt = line.heardAt = Date.now(); send(s, { type: 'hello', id, front: document.hasFocus() }) }
    s.onmessage = ({ data }) => { line.heardAt = Date.now(); void answer(w, line, s, data) }
    s.onclose = () => {
      if (line.ws !== s) return
      line.ws = null
      // One that breaks off right after it began is not asked for as if it were the first time.
      if (openedAt && Date.now() - openedAt > 10_000) tries = 0
      // Whatever the reason was, the next try begins with the question. Nothing comes back for someone who was signed out or removed.
      later()
    }
  }
  /** Gives up a connection that does not answer. A tool can keep the page so busy that the answer is not heard in time, so not while one runs. */
  function check(line: Line) {
    const s = line.ws, since = Date.now()
    if (line.checking || s?.readyState !== WebSocket.OPEN) return
    s.send('ping')
    line.checking = setTimeout(() => { line.checking = undefined; if (line.ws === s && line.heardAt < since && !line.running) { line.ws = null; s.close(); back() } }, PATIENCE)
  }
  /** Ends a connection, but not before the calls that came through it are answered. */
  function leave(w: string, line: Line) {
    if (line.running && !over && granted?.has(w)) { line.ending = true; return }
    lines.delete(w)
    clearTimeout(line.checking)
    const s = line.ws
    line.ws = null
    s?.close(1000)
  }

  /** Several calls can run at the same time, as in the desktop app. Each answer names the call it is for. */
  async function answer(w: string, line: Line, s: WebSocket, data: unknown) {
    let c: ToTab
    try { c = JSON.parse(String(data)) } catch { return }
    if (c?.type !== 'call') return
    let reply: string
    line.running++
    // The workspace of the hub goes along with the call: whatever the page shows by then, the app sees and changes only this one.
    const done = [holdSpace(w), working(w, c.app)]
    // Others may have made the file that is asked for while nobody looked at this page.
    try { await upToDate(w); reply = packed(c.id, await run!(c.name, c.args, w)) } catch (e) { reply = JSON.stringify({ type: 'reply', id: c.id, error: reason(e) } satisfies FromTab) } finally { line.running--; done.forEach((f) => f()) }
    // After an interruption nobody waits for it any more.
    if (s.readyState === WebSocket.OPEN) s.send(reply)
    if (line.ending && !line.running) changed()
  }

  const open = () => [...lines.values()].filter((l) => l.ws)
  const front = () => {
    if (document.visibilityState !== 'visible') return
    for (const line of open()) { send(line.ws, { type: 'front' }); check(line) }
    if (timer) back()
  }
  const back = () => { tries = 0; void look() }
  const online = () => { open().forEach(check); if (timer) back() }
  const beat = setInterval(() => open().forEach(check), BEAT)
  const off = onApps(back)
  const listeners: [EventTarget, string, () => void][] = [[window, 'focus', front], [document, 'visibilitychange', front], [window, 'online', online], [window, 'openpleat:signed-in', back]]
  for (const [on, name, fn] of listeners) on.addEventListener(name, fn)
  void look()
  return {
    changed,
    stop() {
      over = true
      off()
      clearInterval(beat)
      clearTimeout(timer)
      for (const [on, name, fn] of listeners) on.removeEventListener(name, fn)
      for (const [w, line] of [...lines]) leave(w, line)
    }
  }
}
