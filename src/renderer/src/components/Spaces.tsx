import { Cloud, CloudDownload, CloudUpload, ExternalLink, Eye, FolderInput, FolderMinus, FolderOpen, Laptop, Link, LogOut, PenLine, Plus, RotateCcw, Trash2, TriangleAlert, Users } from 'lucide-react'
import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react'
import { isMenuKey, MenuItems, PopupMenu, type MenuItem } from '../canvas/ContextMenu'
import { SectionTitle } from '../canvas/Layers'
import { byPointer } from '../canvas/Toolbar'
import { foldSection, usePanels } from '../lib/panels'
import { copiesIn, useSpaces, wordsFor, type Space, type SpaceActions } from '../lib/spaces'
import { attempt } from '../lib/workspace'
import { SectionEdge } from './SectionEdge'
import './spaces.css'

const mac = navigator.platform.startsWith('Mac')
const mayRename = (s: Space) => s.kind === 'local' || (s.role === 'owner' && !s.out)

/** What can be done with a workspace: in the menu of its row, and in the one beside the title of its files. */
export function spaceMenu(s: Space, on: SpaceActions, rename: () => void): MenuItem[][] {
  const item = (label: string, icon: typeof Cloud, run: ((id: string) => void) | undefined, more: Partial<MenuItem> = {}): MenuItem[] => (run ? [{ label, icon, run: () => run(s.id), ...more }] : [])
  const named: MenuItem[] = mayRename(s) ? [{ label: 'Rename', icon: PenLine, keys: 'F2', run: rename }] : []
  const finder = item(mac ? 'Reveal in Finder' : 'Show in file manager', FolderOpen, on.reveal)
  const web = [
    [...named, ...item('People…', Users, on.people), ...item('Copy link', Link, on.copyLink)],
    [...item('Leave…', LogOut, on.leave, s.last ? { disabled: true, note: 'Only owner' } : {}), ...(s.role === 'owner' ? item('Delete…', Trash2, on.delete, { danger: true }) : [])]
  ]
  const gone = [s.kind === 'local' ? [...named, ...item('Choose folder…', FolderInput, on.changeFolder)] : named, s.kind === 'local' ? item('Take off the list…', Trash2, on.trash, { danger: true }) : [...(s.out ? [] : item('See what is wrong', TriangleAlert, on.explain)), ...item('Remove from this computer', FolderMinus, on.remove)]]
  const local = [
    [...named, ...finder, ...item('Change folder…', FolderInput, on.changeFolder), ...(s.elsewhere ? item('Use default folder', RotateCcw, on.usualFolder) : [])],
    item('Make it a cloud workspace…', CloudUpload, on.makeCloud),
    item('Move to trash', Trash2, on.trash, s.home ? { disabled: true, note: 'Always here' } : { danger: true })
  ]
  const away = [[...item('Download to this computer', CloudDownload, on.open), ...named, ...item('Open in browser', ExternalLink, on.browse)]]
  // Without its account nothing can be asked or changed there.
  const out = [finder, item('Keep only on this computer…', Laptop, on.keepLocal)]
  const kept = [
    s.state === 'look' ? item(copiesIn(s.copies ?? 1), TriangleAlert, on.explain) : s.state === 'error' ? item('See what is wrong', TriangleAlert, on.explain) : [],
    [...named, ...finder, ...item('Open in browser', ExternalLink, on.browse)],
    [...item('Keep only on this computer…', Laptop, on.keepLocal), ...item('Remove from this computer', FolderMinus, on.remove)]
  ]
  return (window.api.web ? web : s.gone ? gone : s.kind === 'local' ? local : s.away ? away : s.out ? out : kept).filter((g) => g.length)
}

/** At most one mark for the kind and the sync, and the eye for who only reads. A local workspace has none, and on the web only the eye is left. */
function Marks({ s, web }: { s: Space; web: boolean }) {
  const state = s.gone ? 'error' : s.moving ? 'busy' : s.out ? 'offline' : s.state
  return (
    <span className="space-marks" aria-hidden="true">
      {!web && state === 'look' && <small>{s.copies ?? 1}</small>}
      {s.role === 'viewer' && <Eye size={14} />}
      {!web && (s.kind === 'cloud' || s.gone) && <i>{s.away && !s.moving ? <CloudDownload size={14} /> : state ? <span className="status-mark" data-state={state} /> : <Cloud size={14} />}</i>}
    </span>
  )
}

/** The workspaces, as a list like the pages of a board. Choosing one shows its files below. Nothing until `connectSpaces` was called. */
export function Spaces() {
  const { list, open, on } = useSpaces()
  const folded = usePanels((s) => s.folded.workspaces)
  const rows = useRef<HTMLUListElement>(null), plus = useRef<HTMLButtonElement>(null)
  const [renaming, setRenaming] = useState<string | null>(null)
  const [active, setActive] = useState<string | null>(null)
  const [menu, setMenu] = useState<{ id: string | null; x: number; y: number; byKey: boolean } | null>(null)
  const viaMenu = useRef(false), wantFocus = useRef<string | null>(null), byKeys = useRef(false)
  const web = !!window.api.web
  const current = (list.find((s) => s.id === active) ?? list.find((s) => s.id === open) ?? list[0])?.id
  const rowOf = (id: string) => rows.current?.querySelector<HTMLElement>(`[data-space="${CSS.escape(id)}"]`)
  const spaceAt = (t: EventTarget) => { const id = (t as Element).closest<HTMLElement>('[data-space]')?.dataset.space; return (t as Element).closest('input') ? undefined : list.find((s) => s.id === id) }
  const rename = (id: string, byKey: boolean) => { byKeys.current = byKey; foldSection('workspaces', false); setRenaming(id) }

  // The open one is in view, whoever opened it.
  useLayoutEffect(() => { if (open) rowOf(open)?.scrollIntoView({ block: 'nearest' }) }, [open, folded])
  useEffect(() => {
    const row = wantFocus.current && !renaming && rowOf(wantFocus.current)
    if (row) { wantFocus.current = null; row.focus() }
  })
  // From the menu beside the title of the files.
  useEffect(() => {
    const asked = (e: Event) => rename((e as CustomEvent<string>).detail, true)
    window.addEventListener('whitepaper:rename-workspace', asked)
    return () => window.removeEventListener('whitepaper:rename-workspace', asked)
  }, [])
  if (!on) return null

  const onRename = (s: Space, name: string | null) => {
    setRenaming(null)
    if (byKeys.current) wantFocus.current = s.id
    const next = name?.trim()
    if (next && next !== s.name) void attempt(on.rename(s.id, next))
  }
  const newLocal = async () => { const byKey = !byPointer(), id = await attempt(on.newLocal!()); if (id) rename(id, byKey) }
  const add = () => {
    if (!on.newLocal) return on.newCloud?.()
    const b = plus.current!.getBoundingClientRect()
    setMenu({ id: null, x: b.left, y: b.bottom + 4, byKey: !byPointer() })
  }
  const keys = (e: KeyboardEvent) => {
    const i = list.findIndex((s) => s.id === (e.target as HTMLElement).dataset.space), s = list[i]
    if (!s || e.metaKey || e.ctrlKey || e.altKey) return
    const go = (to: number) => rowOf(list[Math.max(0, Math.min(list.length - 1, to))].id)?.focus()
    if (isMenuKey(e)) { const r = rowOf(s.id)!.getBoundingClientRect(); setMenu({ id: s.id, x: r.left + 24, y: r.bottom, byKey: true }) }
    else if (e.key === 'ArrowUp') go(i - 1)
    else if (e.key === 'ArrowDown') go(i + 1)
    else if (e.key === 'Home') go(0)
    else if (e.key === 'End') go(list.length - 1)
    else if (e.key === 'Enter' || e.key === ' ') on.open(s.id)
    else if (e.key === 'F2') { if (mayRename(s)) rename(s.id, true) }
    // Both ask first, and the library itself stays.
    else if (e.key === 'Delete' || e.key === 'Backspace') { if (!s.home && !s.away && (!s.out || s.gone)) (s.kind === 'local' ? on.trash : on.remove)?.(s.id) }
    else return
    e.preventDefault()
    e.stopPropagation()
  }
  const chosen = menu?.id ? list.find((s) => s.id === menu.id) : undefined
  const groups: MenuItem[][] = !menu ? [] : chosen ? spaceMenu(chosen, on, () => rename(chosen.id, menu.byKey)) : [[
    { label: 'New local workspace', icon: Laptop, run: () => void newLocal() },
    ...(on.newCloud ? [{ label: 'New cloud workspace…', icon: Cloud, run: on.newCloud, note: on.signIn ? 'Sign in first' : undefined }] : [])
  ]]
  return <>
    <section className="page-section spaces" aria-label="Workspaces">
      <header>
        <SectionTitle name="Workspaces" folded={folded} onFold={(v) => foldSection('workspaces', v)} />
        <button ref={plus} aria-label="New workspace" title="New workspace" aria-haspopup={on.newLocal ? 'menu' : 'dialog'} aria-expanded={menu ? !menu.id : undefined} onClick={add}><Plus size={16} /></button>
      </header>
      {!folded && <div className="page-list">
        <ul
          ref={rows} role="listbox" aria-label="Workspaces" onKeyDown={keys}
          onPointerDown={() => { viaMenu.current = false }}
          // A Control-click on a Mac opens the menu, and its release still counts as a click.
          onClick={(e) => { const s = spaceAt(e.target); if (s && !(viaMenu.current && e.detail)) on.open(s.id) }}
          onDoubleClick={(e) => { const s = spaceAt(e.target); if (s && mayRename(s)) rename(s.id, false) }}
          onContextMenu={(e) => { const s = spaceAt(e.target); if (!s) return; e.preventDefault(); viaMenu.current = true; setMenu({ id: s.id, x: e.clientX, y: e.clientY, byKey: false }) }}
          onFocus={(e) => { const s = spaceAt(e.target); if (s) setActive(s.id) }}
        >
          {list.map((s) => {
            const words = wordsFor(s, web)
            return (
              <li
                key={s.id} data-space={s.id} className="page space" role="option" aria-selected={s.id === open} aria-label={words ? `${s.name}. ${words}` : s.name} title={words ? `${s.name}\n${words}` : s.name}
                tabIndex={s.id === current ? 0 : -1} data-menu={menu?.id === s.id || undefined} data-away={(s.away && !s.moving) || undefined}
              >
                {renaming === s.id
                  ? <input
                      autoFocus defaultValue={s.name} aria-label="Workspace name" maxLength={80} spellCheck={false} onFocus={(e) => e.target.select()} onBlur={(e) => onRename(s, e.target.value)}
                      onKeyDown={(e) => {
                        if (e.nativeEvent.isComposing) return
                        if (e.key === 'Enter') e.currentTarget.blur()
                        if (e.key === 'Escape') onRename(s, null)
                      }}
                    />
                  : <><span className="name">{s.name}</span><Marks s={s} web={web} /></>}
              </li>
            )
          })}
        </ul>
        {on.signIn && <button type="button" className="space-sign-in" onClick={on.signIn}>Sign in to the cloud…</button>}
      </div>}
    </section>
    <SectionEdge section="workspaces" label="Height of the workspaces" />
    {menu && <PopupMenu key={`${menu.id},${menu.x},${menu.y}`} x={menu.x} y={menu.y} byKey={menu.byKey} label={chosen ? 'Workspace actions' : 'New workspace'} onClose={() => setMenu(null)}>{(pick) => <MenuItems pick={pick} groups={groups} />}</PopupMenu>}
  </>
}

/** Above the files while a workspace is downloaded for the first time, or uploaded. */
export function Moving({ s }: { s: Space }) {
  if (!s.moving) return null
  const { what, done, of } = s.moving, words = what === 'down' ? 'Downloading' : 'Uploading'
  return (
    <div className="space-moving">
      <p>{words} {done} of {of} files</p>
      <div role="progressbar" aria-label={words} aria-valuemin={0} aria-valuemax={of} aria-valuenow={done} aria-valuetext={`${done} of ${of} files`}><i style={{ width: `${(done / Math.max(1, of)) * 100}%` }} /></div>
    </div>
  )
}
