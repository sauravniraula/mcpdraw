import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SpaceInfo } from '../../src/shared/api'

// Cleaning HTML needs a real page, and nothing here cleans any.
vi.mock('dompurify', () => ({ default: { addHook() {}, sanitize: (s: string) => s } }))

const space = (more: Partial<SpaceInfo> & { id: string; name: string }): SpaceInfo => ({ kind: 'local', folder: null, cloud: null, role: null, away: false, out: false, gone: false, state: null, copies: 0, moving: null, place: null, outside: false, ...more })
const MINE = space({ id: 'mine', name: 'My workspace', folder: '/lib' }), GARDEN = space({ id: 'g', name: 'Garden', folder: '/lib/Garden' })

let list: SpaceInfo[], store: Map<string, string>, tell: (all: SpaceInfo[]) => void, listed: string[]
beforeEach(() => {
  vi.resetModules()
  list = [MINE, GARDEN]
  store = new Map()
  listed = []
  const element = { dataset: {}, style: { setProperty() {}, removeProperty() {} } }
  vi.stubGlobal('localStorage', { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => store.set(k, v) })
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {} }))
  vi.stubGlobal('document', Object.assign(new EventTarget(), { documentElement: element, createElement: () => element }))
  vi.stubGlobal('window', Object.assign(new EventTarget(), { api: {
    setDirty() {}, library: async () => ({ path: '/lib', name: 'lib', isDefault: true }), listDir: async (path: string) => { listed.push(path); return [] }, onWorkspaceChange: () => () => {},
    spaces: { list: async () => list, onList: (cb: typeof tell) => { tell = cb; return () => {} } }
  } }))
})
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers() })

async function start() {
  const host = await import('../../src/renderer/src/lib/spaces-host'), { useSpaces } = await import('../../src/renderer/src/lib/spaces'), work = await import('../../src/renderer/src/lib/workspace')
  host.startSpaces()
  await work.openLibrary()
  return { ...host, shown: useSpaces.getState, folder: () => work.useWorkspace.getState().root?.path, error: () => work.useWorkspace.getState().error }
}

describe('the workspaces of the desktop app', () => {
  it('open the one from last time at once, without a look at the library', async () => {
    store.set('workspace', 'g')
    const h = await start()
    expect([h.shown().open, h.folder(), listed]).toEqual(['g', '/lib/Garden', ['/lib/Garden']])
  })

  it('open the library when that one is not there any more', async () => {
    store.set('workspace', 'gone for good')
    const h = await start()
    expect([h.shown().open, h.folder()]).toEqual(['mine', '/lib'])
    await h.choose('g')
    expect(store.get('workspace')).toBe('g')
    tell([MINE])
    await vi.waitFor(() => expect([h.shown().open, h.folder()]).toEqual(['mine', '/lib']))
  })

  it('follow a folder that got another name or place', async () => {
    store.set('workspace', 'g')
    const h = await start()
    tell([MINE, { ...GARDEN, folder: '/lib/Work/Beds' }])
    expect(h.folder()).toBe('/lib/Work/Beds')
    tell([MINE, { ...GARDEN, folder: null, gone: true }])
    await new Promise((ok) => setTimeout(ok, 20))
    expect(h.error()).toContain('choose it where it is now')
  })

  it('make new files in the folder with its new name, however soon after the name was typed', async () => {
    store.set('workspace', 'g')
    const h = await start(), work = await import('../../src/renderer/src/lib/workspace'), made: string[] = []
    let finish = () => {}
    const entry = (parent: string, name: string) => { made.push(`${parent}/${name}`); return { path: `${parent}/${name}`, name, kind: 'folder' } }
    Object.assign(window.api, { createEntry: async (parent: string, name: string) => entry(parent, name), createDocument: async (parent: string, name: string) => { entry(parent, name); throw new Error('enough') } })
    Object.assign(window.api.spaces!, { rename: () => new Promise<void>((ok) => { finish = () => { list = [MINE, { ...GARDEN, name: 'Beds', folder: '/lib/Beds' }]; ok() } }) })
    const named = h.rename('g', 'Beds'), doc = work.createDoc('markdown').catch(() => {}), folder = work.createEntry('/lib/Garden/docs', 'New', true)
    await new Promise((ok) => setTimeout(ok, 20))
    finish()
    await Promise.all([named, doc, folder])
    expect(made.map((p) => p.slice(0, 10)).sort()).toEqual(['/lib/Beds/', '/lib/Beds/'])
    expect(made).toContain('/lib/Beds/docs/New')
    // One that failed holds up nothing.
    Object.assign(window.api.spaces!, { rename: () => Promise.reject(new Error('no')) })
    await expect(h.rename('g', 'Plots')).rejects.toThrow('no')
    await work.createEntry('/lib/Beds', 'Later', true)
    expect(made.at(-1)).toBe('/lib/Beds/Later')
  })

  it('leave the tabs of files that stay alone when a folder changes, whoever tells first', async () => {
    const plans = { ...GARDEN, folder: '/else/Plans', place: '/else/Plans', outside: true }
    let answer: (v: { moved: boolean } | null) => void = () => {}
    ;(window.api.spaces as unknown as { changeFolder: () => Promise<unknown> }).changeFolder = () => new Promise((ok) => { answer = ok })
    for (const moved of [false, true]) {
      list = [MINE, GARDEN]
      const h = await start(), docs = await import('../../src/renderer/src/lib/docs')
      const { useSpaces } = await import('../../src/renderer/src/lib/spaces')
      docs.useDocs.setState({ docs: [{ id: 'd', path: '/lib/Garden/a.md', name: 'a.md', kind: 'markdown', text: '', dirty: true } as never], active: 'd' })
      await h.choose('g')
      useSpaces.getState().on!.changeFolder!('g')
      tell(list = [MINE, plans])
      expect(h.folder(), 'nobody knows yet').toBe('/lib/Garden')
      answer({ moved })
      await vi.waitFor(() => expect(h.folder()).toBe('/else/Plans'))
      expect(docs.useDocs.getState().docs[0].path).toBe(moved ? '/else/Plans/a.md' : '/lib/Garden/a.md')
      tell([MINE, GARDEN])
      vi.resetModules()
    }
  })

  it('know the workspace of a file, the inner one first', async () => {
    list = [MINE, GARDEN, space({ id: 'n', name: 'Nested', folder: '/lib/Garden/Nested' })]
    const { of } = (await start()).shown()
    expect(['/lib/a.md', '/lib/Garden/a.md', '/lib/Garden/Nested/a.md', '/lib/Garden 2/a.md', '/else/a.md'].map(of)).toEqual(['mine', 'g', 'n', 'mine', null])
  })
})

describe('the mark of something at work', () => {
  it('comes after a second and stays for one', async () => {
    vi.useFakeTimers()
    const { calm } = await import('../../src/renderer/src/lib/spaces-host'), again = vi.fn(), busy = calm(again)
    expect(busy('a', true)).toBe(false)
    vi.advanceTimersByTime(600)
    // Over before it was worth a word.
    expect([busy('a', false), busy('a', true)]).toEqual([false, false])
    vi.advanceTimersByTime(999)
    expect(busy('a', true)).toBe(false)
    again.mockClear()
    vi.advanceTimersByTime(1)
    expect(again).toHaveBeenCalled()
    expect([busy('a', true), busy('b', false)]).toEqual([true, false])
    vi.advanceTimersByTime(200)
    again.mockClear()
    expect(busy('a', false)).toBe(true)
    vi.advanceTimersByTime(799)
    expect([busy('a', false), again.mock.calls.length]).toEqual([true, 0])
    vi.advanceTimersByTime(1)
    expect([again.mock.calls.length, busy('a', false)]).toEqual([1, false])
  })
})
