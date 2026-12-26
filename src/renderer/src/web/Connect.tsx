import { AppWindow, Clock, Eye, ShieldAlert, SquarePen } from 'lucide-react'
import { useEffect, useId, useState } from 'react'
import { APP_NAME } from '../../../shared/api'
import { canEdit, type McpAccess, type McpDecision, type McpRequest, type Me } from '../../../shared/cloud'
import { useAction, useLoad } from './forms'
import { call, CloudFailure, json } from './http'
import { NotFound, Page, SignedInAs, Unreachable, useGuard, type PageProps } from './pages'
import { appsChanged, go, LAST, ROLES, START, withNext } from './session'
import './apps.css'

/** An address that an app gave runs nothing here. The server has checked it already. */
const opens = (to: string) => { try { return !/^(javascript|data|vbscript|file|blob|about):$/.test(new URL(to).protocol) } catch { return false } }

interface Answer { /** Null when nothing was allowed. */ allowed: { id: string; name: string; access: McpAccess } | null; to: string }

/** Lets an AI app work in one workspace. It comes here from the app, over OAuth, and the answer goes back to it. */
export function Connect({ me }: PageProps & { me: Me }) {
  const { search } = location, here = location.pathname + search
  const { data, problem, again } = useLoad(() => call<McpRequest>(`/mcp/request${search}`))
  const [answer, setAnswer] = useState<Answer | null>(null), [late, setLate] = useState<CloudFailure | null>(null)
  // An app on this computer can take the answer without showing a page of its own, and then this one stays.
  useEffect(() => { if (answer) location.assign(answer.to) }, [answer])

  const failed = late ?? problem, code = failed instanceof CloudFailure ? failed.code : ''
  if (code === 'signed-out') return <Page title="You are signed out" lead="Sign in again to go on."><a className="button-link primary" href={withNext('/sign-in', here)}>Sign in</a></Page>
  // The address in such a request may be anyone's, so nothing here leads to it.
  if (/^(bad-request|not-found|conflict|forbidden)$/.test(code)) return (
    <Page title="This request does not work" lead={code === 'bad-request' ? `It is not complete, or it asks for something that ${APP_NAME} does not know. Nothing was allowed. Try again from the app, or look there for an update.` : `${(failed as CloudFailure).message} Nothing was allowed.`}>
      <a className="button-link button" href={START}>Go to your workspace</a>
    </Page>
  )
  if (problem) return <Unreachable problem={problem} again={again} />
  if (answer && !answer.allowed) return <Page title="Nothing was allowed" lead="The app was not connected. This page can be closed." />
  if (answer?.allowed) return (
    <Page title="The app is connected" lead={<>It can {answer.allowed.access === 'edit' ? 'read and change' : 'read'} <strong><bdi>{answer.allowed.name}</bdi></strong> while you have it open in your browser.</>}>
      <a className="button-link primary" href={`/w/${answer.allowed.id}`}><span>Open <bdi>{answer.allowed.name}</bdi></span></a>
      <p className="gate-foot">You can go on in the app and close this page. If the app still waits, <a href={answer.to}>go back to it</a>.</p>
    </Page>
  )
  if (!data) return <Page title={`Allow this app to use ${APP_NAME}?`} lead="Loading…" />
  if (!me.workspaces.length) return <NotFound me={me} workspace next={here} />
  return <Ask me={me} request={data} onAnswer={setAnswer} onLate={setLate} />
}

function Ask({ me, request, onAnswer, onLate }: { me: Me; request: McpRequest; onAnswer: (a: Answer) => void; onLate: (e: CloudFailure) => void }) {
  const { search } = location, id = useId(), { ready, refuse } = useGuard(true), action = useAction()
  const [at, setAt] = useState(() => localStorage.getItem(LAST)), [wanted, setWanted] = useState<McpAccess>('edit')
  const workspace = me.workspaces.find((w) => w.id === at) ?? me.workspaces[0], may = canEdit(workspace.role), access = may ? wanted : 'read', off = !ready || action.busy
  // The server has compared this address with those of the app. One with a scheme of its own opens an app here.
  const near = request.local || !/^https?:/i.test(new URLSearchParams(search).get('redirect_uri') ?? 'https:')
  const reply = (allow: boolean) => void action.run(async () => {
    let to: string
    try { ({ to } = await call<{ to: string }>('/mcp/decide', json('POST', { query: search.slice(1), allow, ...(allow ? { workspace: workspace.id, access } : {}) } satisfies McpDecision))) } catch (e) {
      if (e instanceof CloudFailure && /^(bad-request|not-found)$/.test(e.code)) return onLate(e)
      throw e
    }
    if (allow) appsChanged()
    if (!opens(to)) throw new Error('The app gave an address that can’t be opened.')
    if (!near) await go(to)
    onAnswer({ allowed: allow && new URL(to).searchParams.has('code') ? { id: workspace.id, name: workspace.name, access } : null, to })
  })
  return (
    <Page title={`Allow this app to use ${APP_NAME}?`}>
      {/* What the app says about itself only appears here, as a fact. The question is always in our words. */}
      <dl className="facts selectable">
        <dt>App</dt><dd><strong><bdi>{request.name}</bdi></strong><small>The app gave this name. It can’t be checked.</small></dd>
        <dt>Returns to</dt><dd><strong className="address"><bdi>{request.host}</bdi></strong><small>{near ? 'An app on this computer' : 'A website, not this computer'}</small></dd>
      </dl>
      <div className="field">
        <label htmlFor={`${id}w`}>Workspace</label>
        <select id={`${id}w`} className="select" value={workspace.id} onChange={(e) => setAt(e.target.value)}>{me.workspaces.map((w) => <option key={w.id} value={w.id}>{w.name}</option>)}</select>
      </div>
      <div className="field access">
        <span id={`${id}a`}>Access</span>
        <div className="segmented" role="radiogroup" aria-labelledby={`${id}a`} aria-describedby={may ? undefined : `${id}h`}>
          {(['edit', 'read'] as const).map((a) => (
            <button key={a} type="button" role="radio" aria-checked={access === a} aria-pressed={access === a} tabIndex={access === a ? 0 : -1} disabled={!may && a === 'edit'} onClick={() => setWanted(a)} onKeyDown={(e) => {
              if (!may || !e.key.startsWith('Arrow')) return
              e.preventDefault()
              const next = a === 'edit' ? 'read' : 'edit'
              setWanted(next)
              ;(e.currentTarget.parentElement!.children[next === 'edit' ? 0 : 1] as HTMLElement).focus()
            }}>{a === 'edit' ? 'Read and change' : 'Only read'}</button>
          ))}
        </div>
        {!may && <small id={`${id}h`}>You are a {ROLES[workspace.role].name.toLowerCase()} in <bdi>{workspace.name}</bdi>, so the app can only read there.</small>}
      </div>
      <div className="allows">
        <h2>If you allow it, it can</h2>
        <ul className="points" aria-live="polite">
          {access === 'edit'
            ? <li><SquarePen /><span>Read, change and export everything in <bdi>{workspace.name}</bdi>, make new files, and put files in the trash</span></li>
            : <li><Eye /><span>Read and export everything in <bdi>{workspace.name}</bdi></span></li>}
          <li><AppWindow /><span>Work only while <bdi>{workspace.name}</bdi> is open in your browser</span></li>
          <li><Clock /><span>Come back until you disconnect it in your account</span></li>
        </ul>
        <p>It can’t open your other workspaces, invite people or change your account.</p>
      </div>
      <p className="caution"><ShieldAlert /><span>Only allow it if you started this a moment ago{near ? '' : <> and trust <bdi>{request.host}</bdi></>}.</span></p>
      {action.problem && <p className="form-error" role="alert">{action.problem.text}</p>}
      <div className="approval-actions">
        <button ref={refuse} type="button" className="button" disabled={off} onClick={() => reply(false)}>Don’t allow</button>
        <button type="button" className="button" disabled={off} onClick={() => reply(true)}>Allow</button>
      </div>
      <SignedInAs me={me} next={location.pathname + location.search} />
    </Page>
  )
}
