import type { Me } from '../../../shared/cloud'
import { Dialog } from '../components/Dialog'
import { toast } from '../lib/docs'
import { connectSpaces, useSpaces } from '../lib/spaces'
import { leave } from './CloudMenu'
import { Field, Form } from './forms'
import { ask, auth, createWorkspace, go, START } from './session'

/** The workspaces of the account in the sidebar, and the questions their menu asks. */

export type Asked = { what: 'new' } | { what: 'people' | 'leave' | 'delete'; id: string }

/** `at` is the workspace this page was loaded for. */
export function connectAccount(me: Me, at: string, asked: (a: Asked) => void) {
  useSpaces.setState({ list: me.workspaces.map(({ id, name, role }) => ({ id, name, role, kind: 'cloud' as const })), open: at })
  connectSpaces({
    // Until `window.api` can change its workspace, the page is loaded again. The design keeps the page and its tabs.
    open: (id) => { if (id !== useSpaces.getState().open) void leave(() => go(`/w/${id}`)) },
    rename: async (id, name) => {
      await ask(auth.organization.update({ data: { name }, organizationId: id }))
      useSpaces.setState((s) => ({ list: s.list.map((w) => (w.id === id ? { ...w, name } : w)) }))
    },
    newCloud: () => asked({ what: 'new' }),
    people: (id) => asked({ what: 'people', id }),
    leave: (id) => asked({ what: 'leave', id }),
    delete: (id) => asked({ what: 'delete', id }),
    copyLink: (id) => void navigator.clipboard.writeText(`${location.origin}/w/${id}`).then(
      () => toast(`Link copied. It opens for people in ${useSpaces.getState().list.find((w) => w.id === id)?.name}.`),
      () => toast('The link could not be copied.', true)
    )
  })
}

export function NewWorkspace({ onClose }: { onClose: () => void }) {
  return (
    <Dialog title="New workspace" className="short" onClose={onClose}>
      <div className="part">
        <p>For a team, a project or yourself. Only the people you invite can see what is in it.</p>
        <Form button="Create workspace" busy="Creating…" back={{ label: 'Cancel', run: onClose }} submit={async ({ name }) => { const id = await createWorkspace(name); onClose(); await leave(() => go(`/w/${id}`)) }}>
          <Field label="Name" name="name" maxLength={80} autoComplete="off" first />
        </Form>
      </div>
    </Dialog>
  )
}

export function LeaveWorkspace({ id, name, onClose }: { id: string; name: string; onClose: () => void }) {
  return (
    <Dialog title={`Leave “${name}”`} className="short" onClose={onClose}>
      <div className="part">
        <p>You lose access at once. What you made stays. To come back, you need a new invitation.</p>
        <Form kind="danger" button="Leave workspace" busy="Leaving…" back={{ label: 'Stay', run: onClose }} submit={() => leave(async () => { await ask(auth.organization.leave({ organizationId: id })); await go(START) })} />
      </div>
    </Dialog>
  )
}

export function DeleteWorkspace({ id, name, onClose }: { id: string; name: string; onClose: () => void }) {
  return (
    <Dialog title={`Delete “${name}”`} className="short" onClose={onClose}>
      <div className="part">
        <p>Everything in it is deleted for everyone, at once and for good. Copies on computers that sync it stay there.</p>
        <Form kind="danger" button="Delete for good" busy="Deleting…" back={{ label: 'Keep it', run: onClose }} submit={async ({ confirm }) => {
          if (confirm !== name) throw new Error('This is not the name of the workspace.')
          await ask(auth.organization.delete({ organizationId: id }))
          await go(START)
        }}>
          <Field label={`Type “${name}” to confirm`} name="confirm" autoComplete="off" spellCheck={false} first />
        </Form>
      </div>
    </Dialog>
  )
}
