import { frontOf, spaceOf, useDocs, type Doc } from '../docs'
import { useWorkspace } from '../workspace'
import type { Workspace } from '../../../../shared/api'
import { PATH, type Schema } from './schema'

/**
 * What a call may see and change. In the desktop app that is everything. On the web an AI app was let into one workspace, while the
 * page can have documents of several open, so `runCommand` gives each call the scope of the workspace it came through. Calls run
 * side by side: a scope is always handed on and never kept anywhere.
 */
export interface Scope {
  /** The workspace, or null in the desktop app. */
  space: string | null
  /** The open documents. Whatever lists or counts documents takes them from here. */
  docs(): Doc[]
  /** The document that is meant when none is named: the active one, or the one of this workspace that was active last. */
  front(): Doc | undefined
  /** Whether the person has it in front of them right now. */
  onScreen(d?: Doc): boolean
  library(): Workspace | null
}

const active = () => { const { docs, active } = useDocs.getState(); return docs.find((d) => d.id === active) }
const everything: Scope = { space: null, docs: () => useDocs.getState().docs, front: active, onScreen: (d) => !!d && d === active(), library: () => useWorkspace.getState().root }

export function scopeOf(space: string | null): Scope {
  if (space === null) return everything
  const docs = () => useDocs.getState().docs.filter((d) => spaceOf(d) === space)
  return {
    space, docs, front: () => frontOf(docs()), onScreen: (d) => !!d && d === active() && spaceOf(d) === space,
    library: () => { const at = window.api.web?.at(space); return at ? { path: at.root, name: at.workspace.name, isDefault: true } : null }
  }
}

/** Fields that name an open document. A unit test checks that no tool has one with another name. */
const DOCUMENT = /(^|_)document$/

const nothingOpen = () => new Error('No document is open. Use create_document or open_document first.')
/** One of the documents of a scope. What is not in it is not there, whatever else the page has open. */
export function docIn(scope: Scope, id?: string, field = 'document'): Doc {
  const docs = scope.docs(), d = id === undefined ? scope.front() : docs.find((x) => x.id === id)
  if (d) return d
  if (!docs.length) throw nothingOpen()
  throw new Error(`${field}: no open document has the id "${id}". Open documents: ${docs.map((x) => `${x.id} (${x.name})`).join(', ')}.`)
}

/** For each document that calls work on, the workspaces those calls came through. */
const pins = new Map<string, string[]>()
/**
 * Holds the documents of a call to its workspace while it runs. The person can save one to another workspace while the call waits for
 * something, and what follows would then change it there. Returns what lets go of them.
 */
export function pin({ space }: Scope, args: object): () => void {
  if (space === null) return () => {}
  const ids = Object.entries(args).flatMap(([k, v]) => (DOCUMENT.test(k) && typeof v === 'string' ? [v] : []))
  for (const id of ids) pins.set(id, [...(pins.get(id) ?? []), space])
  return () => {
    for (const id of ids) {
      const left = pins.get(id)!
      left.splice(left.indexOf(space), 1)
      if (!left.length) pins.delete(id)
    }
  }
}
/** Refuses a document that left the workspace of a call that works on it. */
export function stays(d: Doc): Doc {
  if (pins.get(d.id)?.some((space) => space !== spaceOf(d))) throw new Error('The document was moved out of this workspace in the meantime.')
  return d
}

/**
 * The arguments of a call, after everything in them that names something was looked up in its scope: documents by their id and files
 * by their path, however deep they are. The document that is meant by leaving it out is filled in, so that no command has to guess.
 */
export function within<A extends object>(scope: Scope, schema: Schema, args: A): A {
  if (scope.space === null) return args
  const root = scope.library()?.path
  const visit = (v: unknown, s: Schema, name: string) => {
    if (typeof v === 'string') {
      if (s.pattern === PATH && v !== root && !v.startsWith(`${root}/`)) throw new Error(`“${v}” is not in this workspace, where every path starts with “${root}”.`)
      if (DOCUMENT.test(name)) docIn(scope, v, name)
    } else if (Array.isArray(v)) { if (s.items) v.forEach((x) => visit(x, s.items!, name)) } else if (v && typeof v === 'object') {
      for (const [k, x] of Object.entries(v)) if (s.properties && Object.hasOwn(s.properties, k)) visit(x, s.properties[k], k)
    }
  }
  visit(args, schema, '')
  return schema.properties?.document && (args as { document?: unknown }).document === undefined ? { ...args, document: docIn(scope).id } : args
}
