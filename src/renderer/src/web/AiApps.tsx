import { Plus } from 'lucide-react'
import { useEffect, useState } from 'react'
import { reaches, type McpApp, type McpReach } from '../../../shared/cloud'
import { Dialog, when } from '../components/Dialog'
import { Block, Setup } from '../components/McpSettings'
import { useSpaces } from '../lib/spaces'
import { loadApps, useApps, useWork } from './apps'
import { useAction } from './forms'
import { call, json } from './http'
import { ReachPicker, reachWords } from './ReachPicker'
import { appsChanged } from './session'
import './apps.css'

/** AI apps that may work in one's workspaces: the sign in the top bar, the list in the account, and how to connect one. */

export const address = () => `${location.origin}/mcp`
const MAY = { edit: 'reads and changes', read: 'only reads' }
const last = (a: McpApp, working: boolean) => (working ? 'Working now' : a.used === null ? 'Not used yet' : `Used ${when(a.used)}`)

/** Address first, because every app needs it, then what to do in the two most used ones. */
export function ConnectSteps() {
  return (
    <div className="connect-steps">
      <p>Apps such as Claude or Cursor can write, draw and edit with you. Give the app this address:</p>
      <Block text={address()} />
      <Setup url={address()} apps={['Claude Code', 'Cursor']} end={<>Your browser opens. Choose the workspaces there, then <strong>Allow</strong>.</>} />
    </div>
  )
}

function Rows({ apps, here }: { apps: McpApp[]; /** In the open workspace, whose name is known. */ here?: boolean }) {
  const { busy, problem, run } = useAction(), { at } = useWork(), spaces = useSpaces((s) => s.list), open = useSpaces((s) => s.open)
  const [editing, setEditing] = useState<{ id: string; reach: McpReach } | null>(null)
  const nameOf = (a: McpApp) => reachWords(a.workspaces, spaces), works = (a: McpApp) => at.some((w) => w.app === a.name && (here ? w.workspace === open : reaches(a.workspaces, w.workspace)))
  const save = () => run(async () => {
    try { await call(`/mcp/apps/${encodeURIComponent(editing!.id)}`, json('PUT', { workspaces: editing!.reach })); setEditing(null); appsChanged() } finally { await loadApps() }
  })
  const disconnect = (a: McpApp) => run(async () => {
    // Also when it failed: it may have been disconnected elsewhere.
    try { await call(`/mcp/apps/${encodeURIComponent(a.id)}`, { method: 'DELETE' }); appsChanged() } finally { await loadApps() }
  })
  return <>
    <ul className="app-list">{apps.map((a) => (
      <li key={a.id}>
        <strong title={a.name}><bdi>{a.name}</bdi></strong>
        <span>{here ? `${last(a, works(a))}, ${MAY[a.access]}` : <><bdi>{a.workspaces === 'all' ? 'All workspaces' : nameOf(a)}</bdi>, {MAY[a.access]}. {last(a, works(a))}</>}</span>
        <div className="app-actions">
          {!here && <button type="button" className="quiet" aria-label={`Workspaces of ${a.name}`} aria-expanded={editing?.id === a.id} onClick={() => setEditing(editing?.id === a.id ? null : { id: a.id, reach: a.workspaces === 'all' ? 'all' : a.workspaces.filter((id) => spaces.some((s) => s.id === id)) })}>Workspaces…</button>}
          <button type="button" className="quiet" aria-label={`Disconnect ${a.name} from ${nameOf(a)}`} aria-disabled={busy} onClick={() => { if (!busy) void disconnect(a) }}>Disconnect</button>
        </div>
        {editing?.id === a.id && <div className="app-reach">
          <ReachPicker list={spaces} value={editing.reach} onChange={(reach) => setEditing({ id: a.id, reach })} />
          <button type="button" className="button" disabled={busy || !editing.reach.length} onClick={() => void save()}>Save</button>
        </div>}
      </li>
    ))}</ul>
    {problem && <p className="form-error" role="alert">{problem.text}</p>}
  </>
}

/** In the account. `onConnect` shows the steps in the place of the dialog. */
export function AppsPart({ onConnect }: { onConnect: () => void }) {
  const { list, problem } = useApps()
  useEffect(() => { void loadApps() }, [])
  return (
    <section className="part" id="ai-apps" aria-labelledby="apps-title">
      <div className="part-head small"><h3 id="apps-title">Connected AI apps</h3>{!!list?.length && <button type="button" className="button" onClick={onConnect}><Plus size={14} />Connect an app</button>}</div>
      {problem && !list && <p className="form-error" role="alert">{problem}</p>}
      {!list && !problem && <p>Loading…</p>}
      {list && (list.length ? <><Rows apps={list} /><p>An app works through a browser tab in which you have Whitepaper open.</p></> : <ConnectSteps />)}
    </section>
  )
}

/** Always shows whether an AI app is at work in the open workspace, as the MCP button of the desktop app shows its server. Filled is at work, a ring is not. */
export function AppsButton({ onAccount }: { onAccount: () => void }) {
  const [right, setRight] = useState<number | null>(null), space = useSpaces((s) => s.list.find((x) => x.id === s.open))
  const { list, problem } = useApps(), work = useWork()
  if (!space) return null
  const { id, name } = space, apps = list?.filter((a) => reaches(a.workspaces, id)) ?? [], at = work.at.filter((w) => w.workspace === id && apps.some((a) => a.name === w.app))
  const words = at.length ? `${new Intl.ListFormat('en').format(at.map((w) => w.app))} ${at.length > 1 ? 'are' : 'is'} working in ${name}` : `No AI app is working in ${name}`
  const state = at.length ? 'on' : 'off'
  return <>
    <button type="button" className="mcp-button" data-state={state} aria-label={`AI apps: ${words}`} title={words} aria-haspopup="dialog" onMouseDown={(e) => e.preventDefault()} onClick={(e) => { void loadApps(); setRight(innerWidth - e.currentTarget.getBoundingClientRect().right) }}>
      <span className="status-mark" data-state={state} aria-hidden="true" />MCP
    </button>
    {right !== null && (
      <Dialog title="AI apps" className="popover apps-popover" style={{ marginRight: right }} onClose={() => setRight(null)}>
        <div className="part">
          {!list && problem && <p className="form-error" role="alert">{problem}</p>}
          {apps.length
            ? <><Rows apps={apps} here /><p>They work through this tab. Keep it open, and you see every change as it is made.</p></>
            : <p>Let an app such as Claude or Cursor write, draw and edit with you in <bdi>{name}</bdi>. You choose what it may do.</p>}
          <button type="button" className={apps.length ? 'button' : 'primary'} onClick={() => { setRight(null); onAccount() }}>{apps.length ? 'All connected apps…' : 'Connect an app…'}</button>
        </div>
      </Dialog>
    )}
  </>
}
