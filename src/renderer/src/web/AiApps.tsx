import { Plus } from 'lucide-react'
import { useEffect, useState } from 'react'
import { create } from 'zustand'
import { Dialog, when } from '../components/Dialog'
import { Block, Setup } from '../components/McpSettings'
import { useAction } from './forms'
import { call } from './http'
import './apps.css'

/** AI apps that may work in one's workspaces: the sign in the top bar, the list in the account, and how to connect one. */

/** `GET /api/v1/apps` gives a list of these, and `DELETE /api/v1/apps/:id` ends one. */
export interface AiApp {
  id: string
  /** What the app calls itself. Nobody has checked it. */
  name: string
  workspace: { id: string; name: string }
  access: 'write' | 'read'
  /** Milliseconds since 1970, or null when it has done nothing yet. */
  used: number | null
  /** A tool is running, or ran within the last 30 seconds. */
  working: boolean
}
export const useApps = create<{ list: AiApp[] | null; problem: string | null }>(() => ({ list: null, problem: null }))
export async function loadApps() {
  try { useApps.setState({ list: await call<AiApp[]>('/apps'), problem: null }) } catch (e) { useApps.setState({ problem: e instanceof Error ? e.message : String(e) }) }
}

export const address = () => `${location.origin}/mcp`
const MAY = { write: 'reads and changes', read: 'only reads' }
const last = (a: AiApp) => (a.working ? 'Working now' : a.used === null ? 'Not used yet' : `Used ${when(a.used)}`)

/** Address first, because every app needs it, then what to do in the two most used ones. */
export function ConnectSteps() {
  return (
    <div className="connect-steps">
      <p>Apps such as Claude or Cursor can write, draw and edit with you. Give the app this address:</p>
      <Block text={address()} />
      <Setup url={address()} apps={['Claude Code', 'Cursor']} end={<>Your browser opens. Choose a workspace there, then <strong>Allow</strong>.</>} />
    </div>
  )
}

function Rows({ apps, here }: { apps: AiApp[]; /** In the open workspace, whose name is known. */ here?: boolean }) {
  const { busy, problem, run } = useAction()
  return <>
    <ul className="app-list">{apps.map((a) => (
      <li key={a.id}>
        <strong title={a.name}><bdi>{a.name}</bdi></strong>
        <span>{here ? `${last(a)}, ${MAY[a.access]}` : <><bdi>{a.workspace.name}</bdi>, {MAY[a.access]}. {last(a)}</>}</span>
        <button type="button" className="quiet" aria-label={`Disconnect ${a.name} from ${a.workspace.name}`} aria-disabled={busy} onClick={() => void run(async () => { await call(`/apps/${a.id}`, { method: 'DELETE' }); await loadApps() })}>Disconnect</button>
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
      {list && (list.length ? <><Rows apps={list} /><p>An app works through a browser tab in which you have the workspace open.</p></> : <ConnectSteps />)}
    </section>
  )
}

/** Always shows whether an AI app is at work in the open workspace, as the MCP button of the desktop app shows its server. Filled is at work, a ring is not. */
export function AppsButton({ workspace, onAccount }: { workspace: { id: string; name: string }; onAccount: () => void }) {
  const [right, setRight] = useState<number | null>(null)
  const apps = useApps((s) => s.list)?.filter((a) => a.workspace.id === workspace.id) ?? [], at = apps.filter((a) => a.working)
  const words = at.length ? `${at.map((a) => a.name).join(' and ')} ${at.length > 1 ? 'are' : 'is'} working in ${workspace.name}` : `No AI app is working in ${workspace.name}`
  useEffect(() => { void loadApps() }, [workspace.id])
  const state = at.length ? 'on' : 'off'
  return <>
    <button type="button" className="mcp-button" data-state={state} aria-label={`AI apps: ${words}`} title={words} aria-haspopup="dialog" onMouseDown={(e) => e.preventDefault()} onClick={(e) => setRight(innerWidth - e.currentTarget.getBoundingClientRect().right)}>
      <span className="status-mark" data-state={state} aria-hidden="true" />MCP
    </button>
    {right !== null && (
      <Dialog title="AI apps" className="popover apps-popover" style={{ marginRight: right }} onClose={() => setRight(null)}>
        <div className="part">
          {apps.length
            ? <><Rows apps={apps} here /><p>They work through this tab. Keep it open, and you see every change as it is made.</p></>
            : <p>Let an app such as Claude or Cursor write, draw and edit with you in <bdi>{workspace.name}</bdi>. You choose what it may do.</p>}
          <button type="button" className={apps.length ? 'button' : 'primary'} onClick={() => { setRight(null); onAccount() }}>{apps.length ? 'All connected apps…' : 'Connect an app…'}</button>
        </div>
      </Dialog>
    )}
  </>
}
