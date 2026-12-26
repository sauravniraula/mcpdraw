import { create } from 'zustand'
import type { McpApp } from '../../../shared/cloud'
import { call } from './http'

/** The AI apps that the person has connected, and which of them are working through this tab. See docs/cloud/MCP.md. */

/** `list` is null until it is known. */
export const useApps = create<{ list: McpApp[] | null; problem: string | null }>(() => ({ list: null, problem: null }))
let turn = 0
/** Asks the server. Rejects when it can't say, and keeps what was known. */
export async function readApps(): Promise<McpApp[]> {
  const mine = ++turn
  try {
    const list = await call<McpApp[]>('/mcp/apps')
    if (mine === turn) useApps.setState({ list, problem: null })
    return list
  } catch (e) {
    if (mine === turn) useApps.setState({ problem: e instanceof Error ? e.message : String(e) })
    throw e
  }
}
export const loadApps = () => readApps().then(() => {}, () => {})

/** An app counts as working for a while after its last call, because it thinks between two. */
export const STILL = 30_000
interface Work { workspace: string; app: string; running: number; timer?: ReturnType<typeof setTimeout> }
export const useWork = create<{ at: Work[] }>(() => ({ at: [] }))
export const worksIn = (at: Work[], workspace: string, app: string) => at.some((w) => w.workspace === workspace && w.app === app)

/** Notes that a tool of an app runs. The function it returns says that it is done. */
export function working(workspace: string, app: string): () => void {
  let mine = useWork.getState().at.find((w) => w.workspace === workspace && w.app === app)
  if (!mine) { mine = { workspace, app, running: 0 }; useWork.setState((s) => ({ at: [...s.at, mine!] })) }
  const w = mine
  clearTimeout(w.timer)
  w.running++
  return () => { if (!--w.running) w.timer = setTimeout(() => useWork.setState((s) => ({ at: s.at.filter((x) => x !== w) })), STILL) }
}
