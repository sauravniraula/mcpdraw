import { createCloud, keepLocal, makeCloud, useQuestion } from '../lib/spaces-host'
import { KeepLocal, MakeCloud, NewCloud } from './SpaceDialogs'

/** The question about a workspace that is open in the desktop app, if there is one. */
export function SpaceQuestions() {
  const { question: q } = useQuestion(), onClose = () => useQuestion.setState({ question: null })
  if (!q) return null
  if (q.what === 'new') return <NewCloud email={q.email} run={createCloud} onClose={onClose} />
  if (q.what === 'local') return <KeepLocal name={q.name} unsent={q.unsent} run={() => keepLocal(q.id)} onClose={onClose} />
  return <MakeCloud {...q} run={() => makeCloud(q.id)} onClose={onClose} />
}
