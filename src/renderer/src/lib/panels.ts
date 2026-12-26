import { create } from 'zustand'

/** The panels beside a board: how wide they are, whether they show and which sections are folded, for all boards at once. */

/** `layers` is the whole panel on the left, with the pages above the layers. */
export type Panel = 'layers' | 'properties'
export type Section = 'pages' | 'layers' | 'workspaces' | 'files'
/** Sections above a line that can be dragged. */
export type Sized = 'workspaces' | 'pages'
/** The title and one row above the line, the title and three rows below it. The same numbers are in app.css. */
export const SECTION = { min: 74, below: 120 }
export interface Limits { min: number; max: number; start: number }
export const LIMITS: Record<Panel, Limits> = { layers: { min: 150, max: 420, start: 232 }, properties: { min: 232, max: 420, start: 248 } }

interface State {
  layers: boolean
  properties: boolean
  width: Record<Panel, number>
  /** Sections of the left panel that only show their title. */
  folded: Record<Section, boolean>
  /** Chosen heights of the sections above a line. Null is as high as the rows need, up to a limit in app.css. */
  height: Record<Sized, number | null>
  /** Width of the document area. A small one has room for one panel. */
  area: number
}

const KEY = 'panels'
const saved = (): Partial<State> => { try { return JSON.parse(localStorage.getItem(KEY) ?? '{}') } catch { return {} } }
const fit = (panel: Panel, width: unknown) => {
  const { min, max, start } = LIMITS[panel]
  return typeof width === 'number' && Number.isFinite(width) ? Math.round(Math.max(min, Math.min(max, width))) : start
}

const tall = (height: unknown) => (typeof height === 'number' && Number.isFinite(height) ? Math.max(SECTION.min, Math.round(height)) : null)

export const usePanels = create<State>(() => {
  const s = saved()
  return { layers: s.layers !== false, properties: s.properties !== false, width: { layers: fit('layers', s.width?.layers), properties: fit('properties', s.width?.properties) }, folded: { pages: s.folded?.pages === true, layers: s.folded?.layers === true, workspaces: s.folded?.workspaces === true, files: s.folded?.files === true }, height: { workspaces: tall(s.height?.workspaces), pages: tall(s.height?.pages) }, area: Infinity }
})
const { getState: get, setState: set } = usePanels

const small = (s: State) => s.area <= 700
/** What is on screen. Properties win where only one panel fits. */
export const visible = (s: State): Record<Panel, boolean> => ({ layers: s.layers && !(small(s) && s.properties), properties: s.properties })

/** Styles read the panels from the root element, so resizing never renders a board. */
function apply(s: State) {
  const { dataset, style } = document.documentElement, shown = visible(s)
  dataset.layers = shown.layers ? 'on' : 'off'
  dataset.properties = shown.properties ? 'on' : 'off'
  dataset.compactProperties = String(s.width.properties < LIMITS.properties.start || s.area < 760)
  style.setProperty('--layers-width', `${s.width.layers}px`)
  style.setProperty('--properties-width', `${s.width.properties}px`)
  for (const [name, height] of Object.entries(s.height)) if (height === null) style.removeProperty(`--${name}-height`); else style.setProperty(`--${name}-height`, `${height}px`)
}
apply(get())
usePanels.subscribe((s, before) => {
  apply(s)
  if (s.area === before.area) localStorage.setItem(KEY, JSON.stringify({ layers: s.layers, properties: s.properties, width: s.width, folded: s.folded, height: s.height }))
})

export function togglePanel(panel: Panel) {
  const s = get(), on = !visible(s)[panel]
  if (!small(s)) set({ [panel]: on })
  // Hiding one must not bring up the other in its place.
  else set({ layers: on && panel === 'layers', properties: on && panel === 'properties' })
}
export const showPanel = (panel: Panel, on: boolean) => { if (visible(get())[panel] !== on) togglePanel(panel) }
export const resizePanel = (panel: Panel, width: number) => set((s) => ({ width: { ...s.width, [panel]: fit(panel, width) } }))
export const foldSection = (section: Section, folded: boolean) => set((s) => ({ folded: { ...s.folded, [section]: folded } }))
export const resizeSection = (section: Sized, height: number | null) => set((s) => ({ height: { ...s.height, [section]: height } }))
