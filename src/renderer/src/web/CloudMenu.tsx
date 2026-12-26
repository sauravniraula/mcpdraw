import { LogOut, User } from 'lucide-react'
import { useEffect, useState } from 'react'
import { create } from 'zustand'
import { APP_NAME } from '../../../shared/api'
import type { CloudConfig, Me } from '../../../shared/cloud'
import { Menu, type Item } from '../App'
import { Dialog } from '../components/Dialog'
import { saveDoc, spaceOf, toast, useDocs } from '../lib/docs'
import { useLive } from '../lib/live'
import { useSpaces } from '../lib/spaces'
import { inUse, startAccount } from './membership'
import { Account } from './Account'
import { showInAddress } from './api'
import { Face } from './Face'
import { Field, Form, GoogleButton } from './forms'
import { People } from './People'
import { ask, auth, go, signInWith, whoAmI, withNext } from './session'
import { connectAccount, DeleteWorkspace, LeaveWorkspace, NewWorkspace, type Asked } from './Workspaces'

/** What to do once the person agreed to lose what could not be saved. `space` is the workspace that ends, when the page goes on. */
const useLeaving = create<{ then: (() => Promise<unknown>) | null; space?: string }>(() => ({ then: null }))

/** Does something that ends this page, or access to `space`, but only after everything typed there has reached the server, or the person gave it up. */
export async function leave(then: () => Promise<unknown>, space?: string): Promise<void> {
  const docs = () => useDocs.getState().docs.filter((d) => !space || spaceOf(d) === space)
  const unsent = () => { const live = useLive.getState(); return docs().some((d) => live[d.id]?.unsent) }, open = () => unsent() || docs().some((d) => d.dirty)
  if (open()) {
    useDocs.setState({ busy: 'Saving…' })
    for (const d of docs()) if (d.dirty) await saveDoc(d.id).catch(() => false)
    for (let i = 0; i < 20 && unsent(); i++) await new Promise((done) => setTimeout(done, 250))
    useDocs.setState({ busy: null })
    if (open()) return useLeaving.setState({ then, space })
  }
  await then()
}

/** The session ended while documents are open. They stay as they are below this dialog. */
function SignedOut({ me, offer, onBack }: { me: Me; offer: CloudConfig; onBack: () => void }) {
  const [other, setOther] = useState(false)
  const look = async () => {
    const now = await whoAmI().catch(() => null)
    if (!now) return
    // What is open belongs to the first account, and saving it as another one would fail.
    if (now.user.id !== me.user.id) return setOther(true)
    // Whatever gave up when the session ended can go on.
    window.dispatchEvent(new Event('openpleat:signed-in'))
    onBack()
  }
  // Google and other ways to sign in need a page, so they get a tab of their own and this one notices the result.
  useEffect(() => { const check = () => void look(); window.addEventListener('focus', check); return () => window.removeEventListener('focus', check) }, [])
  return (
    <Dialog title="Sign in again" className="short" onClose={onBack}>
      <div className="part">
        <p>You have been signed out. Your open documents stay here. Saving goes on once you sign in as <strong><bdi>{me.user.email}</bdi></strong>.</p>
        {other && <div className="notice"><div role="alert"><strong>This is another account</strong><p>Sign in as {me.user.email} to keep what you have open here.</p></div></div>}
        {offer.password && <Form button="Sign in" busy="Signing in…" submit={async ({ password }) => { await signInWith(me.user.email, password); await look() }}>
          <Field label="Email" name="email" type="email" autoComplete="username" value={me.user.email} readOnly />
          <Field label="Password" name="password" type="password" autoComplete="current-password" first />
        </Form>}
        {offer.google && <>{offer.password && <p className="or"><span>or</span></p>}<GoogleButton onClick={() => window.open(withNext('/sign-in', '/signed-in'), '_blank', 'noopener')}>Continue with Google in a new tab</GoogleButton></>}
      </div>
    </Dialog>
  )
}

/** The person who is signed in, first in the top bar, with the account. The workspaces are in the sidebar below it. */
export function CloudMenu({ me, offer, account }: { me: Me; offer: CloudConfig; account: { error: string | null } | null }) {
  const [dialog, setDialog] = useState<Asked | { what: 'account' | 'apps' } | null>(account ? { what: 'account' } : null)
  const [signedOut, setSignedOut] = useState(false)
  const { then, space } = useLeaving(), spaces = useSpaces((s) => s.list)
  useEffect(() => connectAccount(setDialog), [])
  useEffect(() => {
    const ended = () => setSignedOut(true)
    const people = () => setDialog({ what: 'people', id: useSpaces.getState().open! }), apps = () => setDialog({ what: 'apps' })
    window.addEventListener('openpleat:signed-out', ended)
    window.addEventListener('openpleat:people', people)
    window.addEventListener('openpleat:apps', apps)
    return () => { window.removeEventListener('openpleat:signed-out', ended); window.removeEventListener('openpleat:people', people); window.removeEventListener('openpleat:apps', apps) }
  }, [])
  // The address names the document in front, so it can be bookmarked and sent to someone.
  const path = useDocs((s) => s.docs.find((d) => d.id === s.active)?.path ?? null)
  const [started, setStarted] = useState(false)
  useEffect(() => {
    // Until the document that the address asks for is open, the address has to stay.
    if (path) setStarted(true)
    if (path || started) showInAddress(path)
  }, [path])

  useEffect(() => {
    let mcp: { changed: () => void; stop: () => void } | null = null, gone = false
    const stop = startAccount(me.user, () => mcp?.changed())
    // Once the app is on screen, because most people have no AI app connected.
    void import('./mcp').then(({ startMcp }) => { if (!gone) mcp = startMcp(inUse) }, () => {})
    return () => { gone = true; stop(); mcp?.stop() }
  }, [])

  const signOut = () => leave(async () => { await ask(auth.signOut()); await go('/sign-in') }).catch((e: Error) => toast(e.message, true))
  const items = (): Item[] => [
    ['Account…', () => setDialog({ what: 'account' }), undefined, <User size={15} />, undefined, me.user.email],
    ['Sign out', () => void signOut(), undefined, <LogOut size={15} />]
  ]
  const close = () => setDialog(null)
  const about = dialog && 'id' in dialog ? spaces.find((w) => w.id === dialog.id) : undefined
  return (
    <>
      <Menu label={`Account: ${me.user.name}`} face={<Face name={me.user.name} image={me.user.image} />} items={items} />
      {dialog?.what === 'people' && about?.role && <People me={me} workspace={{ ...about, role: about.role }} offer={offer} onClose={close} />}
      {(dialog?.what === 'account' || dialog?.what === 'apps') && <Account me={me} offer={offer} connect={dialog.what === 'apps'} error={account?.error ?? null} onClose={close} />}
      {dialog?.what === 'new' && <NewWorkspace onClose={close} />}
      {dialog?.what === 'leave' && about && <LeaveWorkspace {...about} onClose={close} />}
      {dialog?.what === 'delete' && about && <DeleteWorkspace {...about} onClose={close} />}
      {then && (
        <Dialog title="Some edits are not saved" className="short" onClose={() => useLeaving.setState({ then: null })} foot={<>
          <button type="button" className="danger" onClick={() => {
            useLeaving.setState({ then: null })
            // Answered here already, so the browser must not ask the same again.
            if (!space) window.addEventListener('beforeunload', (e) => e.stopImmediatePropagation(), { capture: true, once: true })
            void then().catch((e: Error) => toast(e.message, true))
          }}>Leave without them</button>
          <button type="button" className="button" data-first onClick={() => useLeaving.setState({ then: null })}>Stay here</button>
        </>}>
          <div className="part"><p>They have not reached the server. {space ? 'If you go on, they are only in this browser tab.' : 'If you leave now, they are lost.'} Check your connection, and {APP_NAME} saves them by itself.</p></div>
        </Dialog>
      )}
      {signedOut && <SignedOut me={me} offer={offer} onBack={() => setSignedOut(false)} />}
    </>
  )
}
