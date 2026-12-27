import { AppWindow, Clock, Eye, Folders, ShieldAlert, SquarePen } from 'lucide-react'
import { useEffect, useId, useState } from 'react'
import { APP_NAME } from '../../../shared/api'
import { canEdit, reaches, type McpAccess, type McpDecision, type McpReach, type McpRequest, type Me } from '../../../shared/cloud'
import { useAction, useLoad } from './forms'
import { call, CloudFailure, json } from './http'
import { NotFound, Page, SignedInAs, Unreachable, useGuard, type PageProps } from './pages'
import { ReachPicker, reachWords } from './ReachPicker'
import { appsChanged, go, START, withNext } from './session'
import './apps.css'

/** An address that an app gave runs nothing here. The server has checked it already. */
const opens = (to: string) => { try { return !/^(javascript|data|vbscript|file|blob|about):$/.test(new URL(to).protocol) } catch { return false } }

interface Answer { /** Null when nothing was allowed. */ allowed: { reach: McpReach; access: McpAccess } | null; to: string }

/** Lets an AI app work in the workspaces that the person ticks. It comes here from the app, over OAuth, and the answer goes back to it. */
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
    <Page title="The app is connected" lead={<>It can {answer.allowed.access === 'edit' ? 'read and change' : 'read'} <strong><bdi>{reachWords(answer.allowed.reach, me.workspaces)}</bdi></strong> while you have {APP_NAME} open in your browser.</>}>
      <a className="button-link primary" href={answer.allowed.reach.length === 1 ? `/w/${answer.allowed.reach[0]}` : START}>Open {APP_NAME}</a>
      <p className="gate-foot">You can go on in the app and close this page. If the app still waits, <a href={answer.to}>go back to it</a>.</p>
    </Page>
  )
  if (!data) return <Page title={`Allow this app to use ${APP_NAME}?`} lead="Loading…" />
  if (!me.workspaces.length) return <NotFound me={me} workspace next={here} />
  return <Ask me={me} request={data} onAnswer={setAnswer} onLate={setLate} />
}

function Ask({ me, request, onAnswer, onLate }: { me: Me; request: McpRequest; onAnswer: (a: Answer) => void; onLate: (e: CloudFailure) => void }) {
  const { search } = location, id = useId(), { ready, refuse } = useGuard(true), action = useAction()
  const [reach, setReach] = useState<McpReach>('all'), [wanted, setWanted] = useState<McpAccess>('edit')
  const chosen = me.workspaces.filter((w) => reaches(reach, w.id)), viewed = chosen.filter((w) => !canEdit(w.role)), may = !chosen.length || viewed.length < chosen.length
  const access = may ? wanted : 'read', off = !ready || action.busy, names = <bdi>{reachWords(reach, me.workspaces)}</bdi>
  // The server has compared this address with those of the app. One with a scheme of its own opens an app here.
  const near = request.local || !/^https?:/i.test(new URLSearchParams(search).get('redirect_uri') ?? 'https:')
  const reply = (allow: boolean) => void action.run(async () => {
    let to: string
    try { ({ to } = await call<{ to: string }>('/mcp/decide', json('POST', { query: search.slice(1), allow, ...(allow ? { workspaces: reach, access } : {}) } satisfies McpDecision))) } catch (e) {
      if (e instanceof CloudFailure && /^(bad-request|not-found)$/.test(e.code)) return onLate(e)
      throw e
    }
    if (allow) appsChanged()
    if (!opens(to)) throw new Error('The app gave an address that can’t be opened.')
    if (!near) await go(to)
    onAnswer({ allowed: allow && new URL(to).searchParams.has('code') ? { reach, access } : null, to })
  })
  return (
    <Page title={`Allow this app to use ${APP_NAME}?`}>
      {/* What the app says about itself only appears here, as a fact. The question is always in our words. */}
      <dl className="facts selectable">
        <dt>App</dt><dd><strong><bdi>{request.name}</bdi></strong><small>The app gave this name. It can’t be checked.</small></dd>
        <dt>Returns to</dt><dd><strong className="address"><bdi>{request.host}</bdi></strong><small>{near ? 'An app on this computer' : 'A website, not this computer'}</small></dd>
      </dl>
      <ReachPicker list={me.workspaces} value={reach} onChange={setReach} />
      <div className="field access">
        <span id={`${id}a`}>Access</span>
        <div className="segmented" role="radiogroup" aria-labelledby={`${id}a`} aria-describedby={viewed.length ? `${id}h` : undefined}>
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
        {!!viewed.length && <small id={`${id}h`}>You can only view <bdi>{reachWords(viewed.map((w) => w.id), me.workspaces)}</bdi>, so the app can only read there.</small>}
      </div>
      <div className="allows">
        <h2>If you allow it, it can</h2>
        <ul className="points" aria-live="polite">
          {access === 'edit'
            ? <li><SquarePen /><span>Read, change and export everything in {names}, make new files, and put files in the trash</span></li>
            : <li><Eye /><span>Read and export everything in {names}</span></li>}
          {access === 'edit' && <li><Folders /><span>Make workspaces, and rename or delete those you own</span></li>}
          <li><AppWindow /><span>Work only while {APP_NAME} is open in your browser</span></li>
          <li><Clock /><span>Come back until you disconnect it in your account</span></li>
        </ul>
        <p>It can’t {reach === 'all' ? '' : 'open your other workspaces, '}invite people or change your account.</p>
      </div>
      <p className="caution"><ShieldAlert /><span>Only allow it if you started this a moment ago{near ? '' : <> and trust <bdi>{request.host}</bdi></>}.</span></p>
      {action.problem && <p className="form-error" role="alert">{action.problem.text}</p>}
      <div className="approval-actions">
        <button ref={refuse} type="button" className="button" disabled={off} onClick={() => reply(false)}>Don’t allow</button>
        <button type="button" className="button" disabled={off || !chosen.length} onClick={() => reply(true)}>Allow</button>
      </div>
      <SignedInAs me={me} next={location.pathname + location.search} />
    </Page>
  )
}
