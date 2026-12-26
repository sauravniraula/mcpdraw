import { frontOf, spaceOf, useDocs, type Doc } from '../docs'
import { useSpaces } from '../spaces'
import { useWorkspace } from '../workspace'
import type { Workspace } from '../../../../shared/api'
import { PATH, type Schema } from './schema'

/**
 * What a call may see and change. In the desktop app that is everything. On the web an AI app was let into some workspaces, while the
 * page can have documents of others open, so `runCommand` gives each call the scope of those it may use. Calls run side by side: a
 * scope is always handed on and never kept anywhere.
 */
export interface Scope {
  /** The workspace that this call is about: that of the document or file it names, or else the one new things go to. Null in the desktop app. */
  space: string | null
  /** All that it may use. Empty in the desktop app. */
  spaces: string[]
  /** The open documents. Whatever lists or counts documents takes them from here. */
  docs(): Doc[]
  /** The document that is meant when none is named: the active one, or the one of these workspaces that was active last. */
  front(): Doc | undefined
  /** Whether the person has it in front of them right now. */
  onScreen(d?: Doc): boolean
  library(): Workspace | null
}

const active = () => { const { docs, active } = useDocs.getState(); return docs.find((d) => d.id === active) }
const everything: Scope = { space: null, spaces: [], docs: () => useDocs.getState().docs, front: active, onScreen: (d) => !!d && d === active(), library: () => useWorkspace.getState().root }

const isIn = (spaces: string[], d?: Doc) => { const at = d && spaceOf(d); return !!at && spaces.includes(at) }
const docsIn = (spaces: string[]) => useDocs.getState().docs.filter((d) => isIn(spaces, d))
/** Where something without a place of its own goes: the workspace that is open, if it is one of these, or that of the document that was in front last. */
function home(spaces: string[]): string {
  const { open } = useSpaces.getState(), front = frontOf(docsIn(spaces))
  return open && spaces.includes(open) ? open : front ? spaceOf(front)! : spaces[0]
}

export function scopeOf(spaces: string[] | null, space = spaces && home(spaces)): Scope {
  if (!spaces || !space) return everything
  const docs = () => docsIn(spaces)
  return {
    space, spaces, docs, front: () => frontOf(docs()), onScreen: (d) => !!d && d === active() && isIn(spaces, d),
    library: () => { const at = window.api.web?.at(space); return at ? { path: at.root, name: at.workspace.name, isDefault: true } : null }
  }
}

const rootOf = (space: string) => window.api.web?.at(space)?.root
/** The one of these workspaces that a path is in. */
export const spaceAt = (spaces: string[], path: string) => spaces.find((w) => { const root = rootOf(w); return !!root && (path === root || path.startsWith(`${root}/`)) })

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

/** For each document that calls work on, the workspaces that each of those calls may use. */
const pins = new Map<string, string[][]>()
/**
 * Holds the documents of a call to its workspaces while it runs. The person can save one somewhere else while the call waits for
 * something, and what follows would then change it there. Returns what lets go of them.
 */
export function pin(scope: Scope, args: object): () => void {
  if (scope.space === null) return () => {}
  const held = Object.entries(args).flatMap(([k, v]) => (DOCUMENT.test(k) && typeof v === 'string' ? [v] : []))
  for (const id of held) pins.set(id, [...(pins.get(id) ?? []), scope.spaces])
  return () => {
    for (const id of held) {
      const left = pins.get(id)!
      left.splice(left.indexOf(scope.spaces), 1)
      if (!left.length) pins.delete(id)
    }
  }
}
/** Refuses a document that left the workspaces of a call that works on it. */
export function stays(d: Doc): Doc {
  if (pins.get(d.id)?.some((spaces) => !isIn(spaces, d))) throw new Error('The document was moved out of this workspace in the meantime.')
  return d
}

/** Calls `at` for everything in the arguments that names a file or a document, however deep it is. */
function named(schema: Schema, args: object, at: { path(v: string): void; document(v: string, field: string): void }): void {
  const visit = (v: unknown, s: Schema, name: string) => {
    if (typeof v === 'string') {
      if (s.pattern === PATH) at.path(v)
      if (DOCUMENT.test(name)) at.document(v, name)
    } else if (Array.isArray(v)) { if (s.items) v.forEach((x) => visit(x, s.items!, name)) } else if (v && typeof v === 'object') {
      for (const [k, x] of Object.entries(v)) if (s.properties && Object.hasOwn(s.properties, k)) visit(x, s.properties[k], k)
    }
  }
  visit(args, schema, '')
}

/**
 * The arguments of a call, after everything in them that names something was looked up in its scope: documents by their id and files
 * by their path. The document that is meant by leaving it out is filled in, so that no command has to guess.
 */
export function within<A extends object>(scope: Scope, schema: Schema, args: A): A {
  if (scope.space === null) return args
  named(schema, args, {
    path(v) {
      if (spaceAt(scope.spaces, v)) return
      const roots = scope.spaces.map((w) => `“${rootOf(w)}”`)
      throw new Error(roots.length > 1 ? `“${v}” is in none of the workspaces that this app may use. Every path starts with the one it is in: ${roots.join(', ')}.` : `“${v}” is not in this workspace, where every path starts with ${roots[0]}.`)
    },
    document: (v, field) => void docIn(scope, v, field)
  })
  return schema.properties?.document && (args as { document?: unknown }).document === undefined ? { ...args, document: docIn(scope).id } : args
}

/** The workspaces that a call is about, after `within`. The first is the one it changes: that of the document, or else of the file. */
export function touched(scope: Scope, schema: Schema, args: object): string[] {
  if (scope.space === null) return []
  const { document, to_document } = args as { document?: string; to_document?: string }, target = to_document ?? document
  const docs: string[] = [], files: string[] = []
  named(schema, args, { path: (v) => void files.push(spaceAt(scope.spaces, v)!), document: (v) => void docs.push(spaceOf(docIn(scope, v))!) })
  const all = [...(target ? [spaceOf(docIn(scope, target))!] : []), ...docs, ...files]
  return all.length ? [...new Set(all)] : [scope.space]
}
