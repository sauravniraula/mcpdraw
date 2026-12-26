import { AppWindow, Clock, Eye, ShieldAlert, SquarePen } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { APP_NAME } from '../../../shared/api'
import { canEdit, type Me } from '../../../shared/cloud'
import { target } from '../components/McpApproval'
import { useAction, useLoad } from './forms'
import { call, CloudFailure } from './http'
import { Page, SignedInAs, Unreachable, type PageProps } from './pages'
import { LAST, ROLES, START } from './session'
import './apps.css'

/** Lets an AI app work in one workspace. It comes here from the app, over OAuth, and the answer goes back to it. */

/** `GET /api/v1/connect/:request`. */
interface Request { /** What the app calls itself. */ name: string; /** The site that describes the app, if that was checked. */ site?: string; redirect: string; /** What the app asks for. */ access: 'write' | 'read' }
type Access = Request['access']

/** Time to notice what the page asks, so a click meant for something else can't allow an app. As in the permission dialog. */
const GUARD = 1000

export function Connect({ me, query }: PageProps & { me: Me }) {
  const request = query.get('request') ?? ''
  const { data, problem, again } = useLoad(() => call<Request>(`/connect/${encodeURIComponent(request)}`))
  const [answer, setAnswer] = useState<{ workspace: string; name: string; access: Access; to: string } | 'refused' | 'late' | null>(null)
  const home = <a className="button-link button" href={START}>Go to your workspace</a>
  if (answer === 'late' || (problem instanceof CloudFailure && problem.code === 'not-found')) return <Page title="This request has expired" lead="Nothing was allowed. To try again, start connecting from the app.">{home}</Page>
  if (problem instanceof CloudFailure && problem.code === 'bad-request') return <Page title="This request does not work" lead={`It is not complete, or it asks for something that ${APP_NAME} does not know. Nothing was allowed. Try again from the app, or look there for an update.`}>{home}</Page>
  if (problem) return <Unreachable problem={problem} again={again} />
  if (answer === 'refused') return <Page title="Nothing was allowed" lead="The app was not connected. This page can be closed." />
  if (answer) return (
    <Page title="The app is connected" lead={<>It can {answer.access === 'write' ? 'read and change' : 'read'} <strong><bdi>{answer.name}</bdi></strong> while you have it open in your browser.</>}>
      <a className="button-link primary" href={`/w/${answer.workspace}`}><span>Open <bdi>{answer.name}</bdi></span></a>
      <p className="gate-foot">You can go on in the app and close this page. If the app still waits, <a href={answer.to}>go back to it</a>.</p>
    </Page>
  )
  if (!data) return <Page title={`Allow this app to use ${APP_NAME}?`} lead="Loading…" />
  return <Ask key={request} id={request} me={me} request={data} onAnswer={setAnswer} />
}

function Ask({ id, me, request, onAnswer }: { id: string; me: Me; request: Request; onAnswer: (a: { workspace: string; name: string; access: Access; to: string } | 'refused' | 'late') => void }) {
  const [at, setAt] = useState(() => (me.workspaces.find((w) => w.id === localStorage.getItem(LAST)) ?? me.workspaces[0]).id)
  const [wanted, setWanted] = useState<Access>(request.access)
  const workspace = me.workspaces.find((w) => w.id === at)!, may = canEdit(workspace.role), access: Access = may ? wanted : 'read'
  const [ready, setReady] = useState(false), refuse = useRef<HTMLButtonElement>(null), action = useAction()
  const { host, local } = target(request.redirect)
  useEffect(() => {
    let timer = 0
    const arm = () => { clearTimeout(timer); setReady(false); timer = window.setTimeout(() => setReady(true), GUARD) }
    arm()
    window.addEventListener('focus', arm)
    return () => { clearTimeout(timer); window.removeEventListener('focus', arm) }
  }, [])
  // Not once a field is in use: the choice comes before the answer.
  useEffect(() => { if (ready && document.activeElement === document.body) refuse.current?.focus() }, [ready])
  const reply = (allow: boolean) => void action.run(async () => {
    try {
      const { redirect } = await call<{ redirect: string }>(`/connect/${encodeURIComponent(id)}`, { method: 'POST', ...(allow ? { body: JSON.stringify({ workspace: at, access }), headers: { 'content-type': 'application/json' } } : {}) })
      onAnswer(allow ? { workspace: at, name: workspace.name, access, to: redirect } : 'refused')
      // An app on this computer may only be brought forward, and then this page stays.
      location.assign(redirect)
    } catch (e) { if (e instanceof CloudFailure && e.code === 'not-found') onAnswer('late'); else throw e }
  })
  const off = !ready || action.busy
  return (
    <Page title={`Allow this app to use ${APP_NAME}?`}>
      {/* What the app says about itself only appears here, as a fact. The question is always in our words. */}
      <dl className="facts selectable">
        <dt>App</dt><dd><strong><bdi>{request.name}</bdi></strong><small>{request.site ? <>Described by <bdi>{request.site}</bdi></> : 'The app gave this name. It can’t be checked.'}</small></dd>
        <dt>Returns to</dt><dd><strong className="address"><bdi>{host}</bdi></strong><small>{local ? 'An app on this computer' : 'A website, not this computer'}</small></dd>
      </dl>
      <div className="field">
        <label htmlFor="connect-workspace">Workspace</label>
        <select id="connect-workspace" className="select" value={at} onChange={(e) => setAt(e.target.value)}>{me.workspaces.map((w) => <option key={w.id} value={w.id}>{w.name}</option>)}</select>
      </div>
      <div className="field access">
        <span id="connect-access">Access</span>
        <div className="segmented" role="radiogroup" aria-labelledby="connect-access" aria-describedby={may ? undefined : 'connect-role'}>
          {(['write', 'read'] as const).map((a) => (
            <button key={a} type="button" role="radio" aria-checked={access === a} aria-pressed={access === a} tabIndex={access === a ? 0 : -1} disabled={!may && a === 'write'} onClick={() => setWanted(a)} onKeyDown={(e) => {
              if (!may || !e.key.startsWith('Arrow')) return
              e.preventDefault()
              const next = a === 'write' ? 'read' : 'write'
              setWanted(next)
              ;(e.currentTarget.parentElement!.children[next === 'write' ? 0 : 1] as HTMLElement).focus()
            }}>{a === 'write' ? 'Read and change' : 'Only read'}</button>
          ))}
        </div>
        {!may && <small id="connect-role">You are a {ROLES[workspace.role].name.toLowerCase()} in {workspace.name}, so the app can only read there.</small>}
      </div>
      <div className="allows">
        <h2>If you allow it, it can</h2>
        <ul className="points" aria-live="polite">
          {access === 'write'
            ? <li><SquarePen /><span>Read, change and export everything in <bdi>{workspace.name}</bdi>, make new files, and put files in the trash</span></li>
            : <li><Eye /><span>Read and export everything in <bdi>{workspace.name}</bdi></span></li>}
          <li><AppWindow /><span>Work only while <bdi>{workspace.name}</bdi> is open in your browser</span></li>
          <li><Clock /><span>Come back until you disconnect it in your account</span></li>
        </ul>
        <p>It can’t open your other workspaces, invite people or change your account.</p>
      </div>
      <p className="caution"><ShieldAlert /><span>Only allow it if you started this a moment ago{local ? '' : <> and trust <bdi>{host}</bdi></>}.</span></p>
      {action.problem && <p className="form-error" role="alert">{action.problem.text}</p>}
      <div className="approval-actions">
        <button ref={refuse} type="button" className="button" disabled={off} onClick={() => reply(false)}>Don’t allow</button>
        <button type="button" className="button" disabled={off} onClick={() => reply(true)}>Allow</button>
      </div>
      <SignedInAs me={me} next={location.pathname + location.search} />
    </Page>
  )
}
