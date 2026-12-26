import { Cloud, CloudOff, Copy, FolderSync, Globe, Lock } from 'lucide-react'
import { useRef, useState, type FormEvent } from 'react'
import { reason } from '../lib/workspace'
import { Dialog } from './Dialog'

/** What a workspace becomes in the desktop app: a cloud one, or a local one. Only what happens to the files, and one button. */

function Foot({ button, busy, act, onClose }: { button: string; busy: boolean; act: () => void; onClose: () => void }) {
  return <><button type="button" className="button" onClick={onClose}>Cancel</button><button type="button" className="primary" aria-disabled={busy} onClick={() => { if (!busy) act() }}>{busy ? 'One moment…' : button}</button></>
}
function useOnce(run: () => Promise<unknown>, onClose: () => void) {
  const [busy, setBusy] = useState(false), [failure, setFailure] = useState<string | null>(null)
  const act = async () => { setBusy(true); setFailure(null); try { await run(); onClose() } catch (e) { setFailure(reason(e)); setBusy(false) } }
  return { busy, act: () => void act(), notice: failure && <div className="notice"><div role="alert"><p className="selectable">{failure}</p></div></div> }
}

const size = (bytes: number) => (bytes < 1024 * 1024 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : `${Math.round(bytes / 1024 / 1024)} MB`)

/** `large` and `documents` are files the cloud does not take because of their size. They stay in the folder. `mine` is the library itself, whose files get a folder of their own. `place` is a folder outside the library, where synced ones can't be. */
export function MakeCloud({ name, email, files, bytes, large = 0, documents = 0, mine, place, run, onClose }: { name: string; email: string; files: number; bytes: number; large?: number; documents?: number; mine?: boolean; place?: string | null; run: () => Promise<unknown>; onClose: () => void }) {
  const { busy, act, notice } = useOnce(run, onClose)
  return (
    <Dialog title={`Make “${name}” a cloud workspace`} className="short" onClose={onClose} foot={<Foot button="Upload" {...{ busy, act, onClose }} />}>
      {notice}
      <div className="part">
        <p>{files === 0 ? 'What you put into it is' : files === 1 ? `Its one file (${size(bytes)}) is` : `All ${files} files (${size(bytes)}) are`} uploaded and stored privately in the cloud, in the account of <strong><bdi>{email}</bdi></strong>.</p>
        <ul className="points">
          <li><Lock /><span>Nobody else can open it, except people you invite.</span></li>
          <li><FolderSync /><span>{mine ? `Your files move into a new folder in your library, which is this cloud workspace from then on, and “${name}” stays here, empty.` : place ? `Everything in ${place} moves into a new folder in your library, where synced workspaces are.` : 'The folder stays on this computer.'} Changes go both ways.</span></li>
          <li><Globe /><span>You can also work on it in a browser.</span></li>
        </ul>
        {large > 0 && <p className="after">{large === 1 ? '1 file is larger than 95 MB and stays' : `${large} files are larger than 95 MB and stay`} only on this computer.</p>}
        {documents > 0 && <p className="after">{documents === 1 ? '1 document is larger than 25 MB and stays' : `${documents} documents are larger than 25 MB and stay`} only on this computer.</p>}
      </div>
    </Dialog>
  )
}

/** `unsent` are changes that have not reached the cloud. */
export function KeepLocal({ name, unsent = 0, run, onClose }: { name: string; unsent?: number; run: () => Promise<unknown>; onClose: () => void }) {
  const { busy, act, notice } = useOnce(run, onClose)
  return (
    <Dialog title={`Keep “${name}” only on this computer`} className="short" onClose={onClose} foot={<Foot button="Stop syncing" {...{ busy, act, onClose }} />}>
      {notice}
      <div className="part">
        <p>The folder stays here with everything in it, and syncing stops.</p>
        <ul className="points">
          <li><CloudOff /><span>What you change here is no longer sent, and what others change no longer arrives.</span></li>
          <li><Cloud /><span>{name} stays in the cloud, for everyone in it. Nothing is deleted there.</span></li>
          <li><Copy /><span>You will see both in the list: this local one, and the one in the cloud, which you can download again.</span></li>
        </ul>
        {unsent > 0 && <p className="after">{unsent === 1 ? '1 change has' : `${unsent} changes have`} not been sent yet and will stay only in this folder.</p>}
      </div>
    </Dialog>
  )
}

/** The desktop app asks for the name here. The web has a form of its own that says the same. */
export function NewCloud({ email, run, onClose }: { email: string; run: (name: string) => Promise<unknown>; onClose: () => void }) {
  const [name, setName] = useState(''), field = useRef<HTMLInputElement>(null)
  const { busy, act, notice } = useOnce(() => run(name.trim()), onClose)
  const submit = () => (name.trim() ? act() : field.current?.focus())
  return (
    <Dialog title="New cloud workspace" className="short" onClose={onClose} foot={<Foot button="Create workspace" act={submit} {...{ busy, onClose }} />}>
      {notice}
      <form className="part space-name" onSubmit={(e: FormEvent) => { e.preventDefault(); submit() }}>
        <p>For a team, a project or yourself. Only the people you invite can see what is in it. You are signed in as <strong><bdi>{email}</bdi></strong>.</p>
        <label htmlFor="space-name">Name</label>
        <input ref={field} id="space-name" data-first="" type="text" autoComplete="off" spellCheck={false} maxLength={80} value={name} onChange={(e) => setName(e.target.value)} />
      </form>
    </Dialog>
  )
}
