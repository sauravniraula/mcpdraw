import { reaches, type McpReach } from '../../../shared/cloud'

/** Which workspaces an AI app may use: all of the person, also later ones, or those that are ticked. */
export function ReachPicker({ list, value, onChange }: { list: { id: string; name: string }[]; value: McpReach; onChange: (reach: McpReach) => void }) {
  const ids = list.map((w) => w.id)
  // Taking one away from all leaves the others.
  const toggle = (id: string) => onChange(reaches(value, id) ? ids.filter((x) => x !== id && reaches(value, x)) : [...(value as string[]), id])
  return (
    <fieldset className="reach">
      <legend>Workspaces</legend>
      <label className="check"><input type="checkbox" checked={value === 'all'} onChange={(e) => onChange(e.target.checked ? 'all' : [])} /><span>All my workspaces<small>Also those you make or join later</small></span></label>
      <ul>{list.map((w) => <li key={w.id}><label className="check"><input type="checkbox" checked={reaches(value, w.id)} onChange={() => toggle(w.id)} /><bdi>{w.name}</bdi></label></li>)}</ul>
    </fieldset>
  )
}

const lists = new Intl.ListFormat('en')
/** The workspaces in words, such as “Studio and Client work”. */
export function reachWords(value: McpReach, list: { id: string; name: string }[]): string {
  if (value === 'all') return 'all your workspaces'
  const names = value.flatMap((id) => list.find((w) => w.id === id)?.name ?? [])
  return !names.length ? 'a workspace you are no longer in' : names.length > 3 ? `${names.length} workspaces` : lists.format(names)
}
