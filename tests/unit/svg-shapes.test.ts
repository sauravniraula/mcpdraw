import { describe, expect, it } from 'vitest'
import { createBoard } from '../../src/renderer/src/canvas/board'
import { combine, ringArea } from '../../src/renderer/src/canvas/boolean'
import { combineSelected } from '../../src/renderer/src/canvas/combine'
import { flatten, pathSegs } from '../../src/renderer/src/canvas/curves'
import { bounds, boxFromPoints, fitPath, inkReach, lineWith, strokeReach } from '../../src/renderer/src/canvas/geometry'
import { parseBoard, serializeBoard, type El, type LineEl, type PathEl, type PathPt, type ShapeEl } from '../../src/renderer/src/canvas/model'
import { elementSvg } from '../../src/renderer/src/canvas/svg'
import { convertSvg, readPath, readTransform, svgSize, type ReadColor, type Tag } from '../../src/renderer/src/canvas/svg-shapes'

const base = { id: 'p', x: 0, y: 0, w: 0, h: 0, rotation: 0, opacity: 1, stroke: '#000000', strokeWidth: 10, dash: 'solid' as const }
const path = (points: PathPt[], closed = false, more: object = {}): PathEl => fitPath({ ...base, type: 'path', points: [], closed, fill: '#ff0000', ...more } as PathEl, points)
const line = (more: object = {}): LineEl => lineWith({ ...base, type: 'line', a: { x: 0, y: 0 }, b: { x: 0, y: 0 }, startArrow: false, endArrow: false, ...more } as LineEl, { x: 0, y: 0 }, { x: 100, y: 0 })
const file = (...elements: object[]) => JSON.stringify({ type: 'canvas-board', version: 1, background: '#ffffff', elements })
const attr = (svg: string, name: string) => [...svg.matchAll(new RegExp(` ${name}="([^"]*)"`, 'g'))].map((m) => m[1])
const V: PathPt[] = [{ x: 0, y: 0 }, { x: 50, y: 80 }, { x: 100, y: 0 }]

describe('line ends and corners', () => {
  it('change nothing while they are not set', () => {
    expect(elementSvg(line())).toBe('<line x1="0" y1="0" x2="100" y2="0" stroke="#000000" stroke-width="10" stroke-linecap="round"/>')
    expect(elementSvg(path(V))).toBe('<path d="M0 0L50 80L100 0" fill="none" stroke="#000000" stroke-width="10" stroke-linejoin="round" stroke-linecap="round"/>')
    expect(elementSvg(path(V, false, { dash: 'dashed' }))).toMatch(/stroke-linejoin="round" stroke-linecap="butt" stroke-dasharray="[\d.]+ [\d.]+"\/>$/)
    expect(elementSvg(path(V, false, { dash: 'dotted' }))).toMatch(/stroke-linejoin="round" stroke-dasharray="0\.0\d* [\d.]+" stroke-linecap="round"\/>$/)
    expect(elementSvg(path(V, true, { strokeAlign: 'inside' }))).toMatch(/stroke-width="20" stroke-linejoin="round"\/><\/g>$/)
  })
  it('are drawn on lines, arrows, paths, dashes and strokes to one side, each once', () => {
    for (const e of [line({ endArrow: true }), line({ dash: 'dashed' }), path(V), path(V, true), path(V, true, { strokeAlign: 'outside', dash: 'dashed' }), path(V, false, { dash: 'dotted' })]) {
      const svg = elementSvg({ ...e, cap: 'square', join: 'miter' } as El)
      expect(new Set(attr(svg, 'stroke-linecap')), svg).toEqual(new Set(['square']))
      expect(attr(svg, 'stroke-linejoin').every((v) => v === 'miter'), svg).toBe(true)
      for (const [tag] of svg.matchAll(/<\w+ [^>]*>/g)) for (const name of ['stroke-linecap', 'stroke-linejoin']) expect(tag.split(` ${name}=`).length, tag).toBeLessThanOrEqual(2)
    }
    // Dots with flat ends would have no length at all.
    const [on, off] = attr(elementSvg(line({ dash: 'dotted', cap: 'butt' })), 'stroke-dasharray')[0].split(' ').map(Number)
    expect(on).toBeGreaterThan(8); expect(off).toBeGreaterThan(8)
  })
  it('are read from files, where damaged ones are left out', () => {
    const read = (more: object) => parseBoard(file({ ...path(V), ...more }, { ...line(), id: 'l', ...more })).elements as PathEl[]
    for (const e of read({ cap: 'square', join: 'bevel' })) expect(e).toMatchObject({ cap: 'square', join: 'bevel' })
    for (const e of read({ cap: '"><script>', join: 7 })) expect([e.cap, e.join]).toEqual([undefined, undefined])
    expect(serializeBoard(read({}), '#ffffff')).not.toMatch(/"cap"|"join"/)
    const shape = parseBoard(file({ ...base, type: 'shape', shape: 'rect', w: 9, h: 9, cap: 'butt' })).elements[0]
    expect(shape).not.toHaveProperty('cap')
  })
  it('make room in exports only as far as they reach', () => {
    const right: PathPt[] = [{ x: 0, y: 0 }, { x: 100, y: 0 }, { x: 100, y: 100 }], sharp: PathPt[] = [{ x: 0, y: 0 }, { x: 100, y: 5 }, { x: 0, y: 10 }]
    expect(inkReach(path(right))).toBe(5)
    expect(inkReach(path(right, false, { join: 'miter' }))).toBeCloseTo(5 * Math.SQRT2)
    expect(inkReach(path(right, false, { cap: 'square' }))).toBeCloseTo(5 * Math.SQRT2)
    // Too sharp for a point, so it is cut off.
    expect(inkReach(path(sharp, false, { join: 'miter' }))).toBe(5)
    expect(inkReach(path(right, true, { join: 'miter', strokeAlign: 'inside' }))).toBe(0)
    expect(inkReach(line({ cap: 'butt' }))).toBe(strokeReach(line()))
  })
  it('of a component reach its instances, unless one has its own', () => {
    const els = [{ ...path(V), id: 'm', groupId: 'main' }, { ...path(V), id: 'i', x: 300, groupId: 'copy', source: 'm' }]
    const board = createBoard(JSON.stringify({ type: 'canvas-board', version: 1, background: '#ffffff', elements: els, groups: [{ id: 'main', name: 'A', component: true }, { id: 'copy', name: 'A', instance: 'main' }] }))
    const caps = () => board.get().elements.map((e) => [e.id, (e as PathEl).cap])
    board.patch(['m'], (e) => ({ ...e, cap: 'butt' }) as El)
    expect(caps()).toEqual([['m', 'butt'], ['i', 'butt']])
    board.patch(['i'], (e) => ({ ...e, cap: 'square' }) as El)
    board.patch(['m'], (e) => ({ ...e, cap: 'round' }) as El)
    expect(caps()).toEqual([['m', 'round'], ['i', 'square']])
  })
})

describe('elements put in the place of another', () => {
  const box = (id: string, x: number, more: object = {}) => ({ ...base, id, type: 'shape', shape: 'rect', x, y: 0, w: 40, h: 40, fill: '#ffffff', radius: 0, text: '', ...more })
  const board = (elements: object[], groups: object[] = []) => createBoard(JSON.stringify({ type: 'canvas-board', version: 1, background: '#ffffff', elements, groups }))
  const parts = (more: object, group: object = {}) => ({ elements: [box('n1', 100, { groupId: 'new', w: 10, ...more }), box('n2', 120, { groupId: 'new', w: 20, ...more })] as El[], groups: [{ id: 'new', name: 'New', ...group }] })
  it('keep its place in the stack and in its folder, in one undo step', () => {
    const b = board([box('a', 0), box('i', 100, { groupId: 'f' }), box('z', 200, { groupId: 'f' })], [{ id: 'f', name: 'F' }]), was = b.get().elements
    expect(b.insert([{ ...parts({}, { parentId: 'f' }), instead: 'i' }])).toBe(true)
    expect(b.get().elements.map((e) => e.id)).toEqual(['a', 'n1', 'n2', 'z'])
    expect(b.get().groups.find((g) => g.id === 'new')).toMatchObject({ parentId: 'f' })
    expect(b.get().selection).toEqual(['n1', 'n2'])
    b.undo()
    expect(b.get().elements).toEqual(was)
    expect(b.get().canUndo).toBe(false)
  })
  it('are one item of an auto layout frame', () => {
    const frame = { ...base, id: 'f', type: 'frame', fill: '#ffffff', x: 0, y: 0, w: 300, h: 60, layout: { direction: 'horizontal', gap: 10, padding: 10, align: 'start', distribute: 'start', width: 'hug', height: 'hug' } }
    const b = board([frame, box('a', 10, { y: 10, frameId: 'f' }), box('i', 60, { y: 10, frameId: 'f' }), box('z', 110, { y: 10, frameId: 'f' })])
    b.insert([{ ...parts({ y: 10, frameId: 'f' }), instead: 'i' }])
    // The gap inside the drawing stays 10, and what follows moves up to it.
    expect(b.get().elements.map((e) => [e.id, e.x])).toEqual([['f', 0], ['a', 10], ['n1', 60], ['n2', 80], ['z', 110]])
  })
  it('change every instance of the component they are in', () => {
    const b = board([box('i', 0, { groupId: 'm' }), box('c', 300, { groupId: 'copy', source: 'i' })], [{ id: 'm', name: 'M', component: true }, { id: 'copy', name: 'M', instance: 'm' }])
    b.insert([{ ...parts({}, { parentId: 'm' }), instead: 'i' }])
    expect(b.get().elements.map((e) => [e.source, e.x])).toEqual([[undefined, 100], [undefined, 120], ['n1', 400], ['n2', 420]])
    b.undo()
    expect(b.get().elements.map((e) => e.id)).toEqual(['i', 'c'])
    expect(b.get()).toMatchObject({ canUndo: false, groups: { length: 2 } })
    b.redo()
    expect(b.get().elements).toHaveLength(4)
  })
  it('leave connectors where they are, but loose', () => {
    const wire = { ...line(), id: 'w', a: { x: 0, y: 0 }, b: { x: 100, y: 20 }, bBind: { id: 'i', nx: 0, ny: 0.5 } }, b = board([box('i', 100), wire])
    b.insert([{ ...parts({ y: 90 }), instead: 'i' }])
    const w = b.get().elements.find((e) => e.id === 'w') as LineEl
    expect([w.b, w.bBind]).toEqual([{ x: 100, y: 20 }, undefined])
  })
})

/** Enough XML for these tests. The app reads it with the parser of the web view. */
function parse(xml: string): Tag {
  const root: Tag = { name: '', attrs: new Map(), children: [], text: '' }
  let at = root
  for (const [, close, name, attrs, end, text] of xml.matchAll(/<(\/?)([\w]+)((?:\s+[\w:-]+="[^"]*")*)\s*(\/?)>|([^<]+)/g)) {
    if (text !== undefined) at.text += text
    else if (close) at = at.parent!
    else {
      const tag: Tag = { name, attrs: new Map([...attrs.matchAll(/([\w:-]+)="([^"]*)"/g)].map((m) => [m[1], m[2]])), children: [], parent: at, text: '' }
      at.children.push(tag)
      if (!end) at = tag
    }
  }
  return root.children[0]
}
const NAMES: Record<string, string> = { red: '#ff0000', blue: '#0000ff', black: '#000000', white: '#ffffff' }
const color: ReadColor = (v) => { const hex = NAMES[v] ?? v; return /^#[0-9a-f]{6}$/.test(hex) ? { hex, alpha: 1 } : null }
const convert = (body: string, attrs = 'width="100" height="100"') => convertSvg(parse(`<svg ${attrs}>${body}</svg>`), color)
const only = <E extends El>(body: string, attrs?: string) => { const { elements, missing } = convert(body, attrs); expect(missing).toEqual([]); expect(elements).toHaveLength(1); return elements[0] as E }
const ends = (d: string) => readPath(d).rings.map((r) => r.pts.map((p) => [p.x, p.y].map((v) => Math.round(v * 100) / 100)))

describe('path data', () => {
  it('goes from absolute and relative commands to the same points', () => {
    expect(ends('M10 10L20 10H30V20Z')).toEqual([[[10, 10], [20, 10], [30, 10], [30, 20]]])
    expect(ends('m10,10 10,0h10v10z')).toEqual(ends('M10 10L20 10H30V20Z'))
    expect(ends('M10-5.5.5L1e1-2')).toEqual([])
    expect(ends('M10-5.5 .5.25L1e1-2')).toEqual([[[10, -5.5], [0.5, 0.25], [10, -2]]])
    // A new outline after closing starts where the last one did.
    expect(ends('M10 10h10v10zl-5-5')).toEqual([[[10, 10], [20, 10], [20, 20]], [[10, 10], [5, 5]]])
  })
  it('keeps curves, and mirrors handles for the short forms', () => {
    const [{ pts }] = readPath('M0 0C0 10 10 10 10 0S20-10 20 0').rings
    expect(pts).toEqual([{ x: 0, y: 0, out: { x: 0, y: 10 } }, { x: 10, y: 0, in: { x: 10, y: 10 }, out: { x: 10, y: -10 } }, { x: 20, y: 0, in: { x: 20, y: -10 } }])
    const [{ pts: q }] = readPath('M0 0Q15 30 30 0T60 0').rings
    expect(q[0].out).toEqual({ x: 10, y: 20 }); expect(q[1].in).toEqual({ x: 20, y: 20 }); expect(q[1].out).toEqual({ x: 40, y: -20 })
  })
  it('draws arcs through the right side, grows radii that are too small, and reads flags without spaces', () => {
    const box = (d: string) => { const { rings: [r] } = readPath(d); return boxFromPoints(flatten(pathSegs(r.pts, false))) }
    for (const [d, y, h] of [['M0 0A50 50 0 0 1 100 0', -50, 50], ['M0 0A50 50 0 0 0 100 0', 0, 50], ['M0 0A1 1 0 0 1 100 0', -50, 50], ['M0 0a50 50 0 01100 0', -50, 50], ['M0 0A50 20 0 1 1 100 0', -20, 20]] as const) {
      const b = box(d)
      expect(b.x, d).toBeCloseTo(0, 1); expect(b.w, d).toBeCloseTo(100, 1); expect(b.y, d).toBeCloseTo(y, 1); expect(b.h, d).toBeCloseTo(h, 1)
    }
    const big = box('M0 0A50 50 0 1 1 50 50')
    expect([big.w, big.h].map(Math.round)).toEqual([100, 100])
    expect(ends('M0 0A0 9 0 0 1 9 9')).toEqual([[[0, 0], [9, 9]]])
  })
  it('stops at a mistake and keeps what came before it', () => {
    expect(readPath('M0 0L10 10L20')).toMatchObject({ broken: true, rings: [{ pts: { length: 2 } }] })
    for (const d of ['L1 1', 'M', 'M0 0A1 1 0 2 0 5 5', 'M0 0 x', 'M1e999 0L1 1']) expect(readPath(d).broken, d).toBe(true)
    expect(readPath('')).toEqual({ rings: [], broken: false })
    expect(readPath(' M0 0 , L 1 1 ').broken).toBe(false)
  })
})

describe('transforms', () => {
  it('apply from right to left, in the forms of SVG and CSS', () => {
    const round = (v: string) => readTransform(v)?.map((n) => Math.round(n * 1000) / 1000)
    expect(round('translate(10 20) scale(2)')).toEqual([2, 0, 0, 2, 10, 20])
    expect(round('scale(2),translate(10,20)')).toEqual([2, 0, 0, 2, 20, 40])
    expect(round('rotate(90 10 0)')).toEqual([0, 1, -1, 0, 10, -10])
    expect(round('translate(1in, 10px) rotate(0.25turn)')).toEqual([0, 1, -1, 0, 96, 10])
    expect(round('skewX(45)')).toEqual([1, 0, 1, 1, 0, 0])
    for (const v of ['spin(3)', 'matrix(1 2 3)', 'translate(a)', 'constructor(1)', 'rotate(90']) expect(readTransform(v), v).toBeNull()
  })
})

describe('radial gradients with a place', () => {
  const oval = { x: 0.2, y: 0.9, rx: 0.5, ry: 0.25, angle: 30 }, stops = [{ at: 0, color: '#ffffff' }, { at: 1, color: '#000000' }]
  const box = (more: object) => ({ ...base, strokeWidth: 0, type: 'shape', shape: 'triangle', w: 40, h: 40, fill: '#ffffff', radius: 0, text: '', gradient: { type: 'radial', angle: 180, stops, oval }, ...more })
  it('are read from files, where damaged ones fill the box', () => {
    const read = (gradient: object) => (parseBoard(file(box({ gradient }))).elements[0] as ShapeEl).gradient
    expect(read({ type: 'radial', angle: 180, stops, oval })!.oval).toEqual(oval)
    expect(read({ type: 'radial', angle: 180, stops, oval: { ...oval, rx: -5, x: 1e9 } })!.oval).toMatchObject({ rx: 1e-6, x: 1e4 })
    for (const bad of [{ oval: { ...oval, y: '0"' } }, { oval: 7 }, { type: 'linear', oval }]) expect(read({ type: 'radial', angle: 180, stops, ...bad })).not.toHaveProperty('oval')
  })
  it('are mirrored with a shape that becomes a path', () => {
    const b = createBoard(file(box({ id: 'a', flipX: true }), box({ id: 'b', x: 100, gradient: undefined })))
    b.select(['a', 'b'])
    combineSelected(b, 'union')
    expect((b.get().elements[0] as PathEl).gradient!.oval).toEqual({ ...oval, x: 0.8, angle: -30 })
  })
})

describe('converted shapes', () => {
  it('stay rectangles and ellipses where a board draws them the same', () => {
    expect(only<ShapeEl>('<rect x="10" y="20" width="30" height="40" rx="5" fill="red"/>')).toMatchObject({ type: 'shape', shape: 'rect', x: 10, y: 20, w: 30, h: 40, radius: 5, fill: '#ff0000', strokeWidth: 0 })
    expect(only<ShapeEl>('<g transform="rotate(90)"><rect x="10" y="-40" width="30" height="20"/></g>')).toMatchObject({ x: 20, y: 10, w: 20, h: 30, rotation: 0 })
    const turned = only<ShapeEl>('<rect x="40" y="40" width="20" height="10" transform="rotate(30 50 45) scale(1)"/>')
    expect(turned.rotation).toBeCloseTo(30); expect(turned.w).toBeCloseTo(20); expect(bounds(turned).x + bounds(turned).w / 2).toBeCloseTo(50)
    expect(only('<circle cx="50" cy="50" r="10" stroke="red" transform="translate(0 0)"/>')).toMatchObject({ shape: 'ellipse', w: 20, strokeWidth: 1 })
    // The corners of a board's rectangle are round where the stroke goes around them.
    expect(only('<rect width="30" height="40" stroke="red"/>')).toMatchObject({ type: 'path', closed: true, join: 'miter' })
    expect(only('<rect width="30" height="40" stroke="red" stroke-linejoin="round"/>')).toMatchObject({ type: 'shape' })
    expect(only('<rect width="30" height="40" transform="skewX(20)"/>')).toMatchObject({ type: 'path' })
    expect(only('<line x2="10" y2="20" stroke="red" stroke-linecap="round" stroke-width="3"/>')).toMatchObject({ type: 'line', b: { x: 10, y: 20 }, cap: 'round', strokeWidth: 3, startArrow: false })
  })
  it('fade as a whole with one paint, and in their colors with two', () => {
    expect(only('<circle cx="50" cy="50" r="9" fill="red" fill-opacity=".5" opacity=".5"/>')).toMatchObject({ fill: '#ff0000', opacity: 0.25 })
    expect(only('<circle cx="50" cy="50" r="9" fill="red" stroke="blue" fill-opacity=".5"/>')).toMatchObject({ fill: '#ff000080', stroke: '#0000ff', opacity: 1 })
  })
  it('turn holes of the even-odd rule the other way round', () => {
    const e = only<PathEl>('<path fill-rule="evenodd" d="M10 10h80v80h-80zM30 30h40v40h-40z"/>'), areas = [e.points, ...e.subpaths!].map((r) => ringArea(pathSegs(r, true)))
    expect(areas).toHaveLength(2)
    expect(Math.sign(areas[0])).toBe(-Math.sign(areas[1]))
    const same = only<PathEl>('<path d="M10 10h80v80h-80zM30 30h40v40h-40z"/>')
    expect(ringArea(pathSegs(same.subpaths![0], true))).toBeGreaterThan(0)
    // A star that crosses itself has an empty middle, which takes a union apart from this rule.
    const star = pathSegs([{ x: 50, y: 0 }, { x: 80, y: 95 }, { x: 0, y: 35 }, { x: 100, y: 35 }, { x: 20, y: 95 }], true), size = (op: 'union' | 'evenodd') => combine(op, [[star]]).reduce((s, r) => s + ringArea(r), 0)
    expect(size('evenodd')).toBeLessThan(size('union') * 0.8)
  })
  it('follow gradients through transforms and cut them at the edges of the element', () => {
    const g = (more: string, stops = '<stop offset="0" stop-color="red"/><stop offset="1" stop-color="blue"/>') => `<linearGradient id="g" ${more}>${stops}</linearGradient>`
    expect(only<ShapeEl>(`${g('')}<rect width="50" height="20" fill="url(#g)"/>`).gradient).toEqual({ type: 'linear', angle: 90, stops: [{ at: 0, color: '#ff0000' }, { at: 1, color: '#0000ff' }] })
    expect(only<ShapeEl>(`${g('x2="0" y2="1"')}<rect width="50" height="20" fill="url(#g)" transform="scale(1 -1) translate(0 -50)"/>`).gradient!.angle).toBe(0)
    // Twice as long as the element, so half of it shows.
    expect(only<ShapeEl>(`${g('gradientUnits="userSpaceOnUse" x2="100"')}<rect width="50" height="20" fill="url(#g)"/>`).gradient!.stops).toEqual([{ at: 0, color: '#ff0000' }, { at: 1, color: '#800080' }])
    expect(only<ShapeEl>(`${g('gradientUnits="userSpaceOnUse" x2="100"')}<rect x="0" width="50" height="20" fill="url(#g)" transform="translate(100)"/>`, 'width="200" height="100"').gradient!.stops[0].color).toBe('#ff0000')
    // Entirely before the gradient starts.
    const flat = only<ShapeEl>(`${g('gradientUnits="userSpaceOnUse" x1="60" x2="100"')}<rect width="50" height="20" fill="url(#g)"/>`)
    expect(flat).toMatchObject({ fill: '#ff0000' }); expect(flat).not.toHaveProperty('gradient')
    const many = Array.from({ length: 40 }, (_, i) => `<stop offset="${i / 39}" stop-color="${i % 2 ? 'red' : 'blue'}"/>`).join(''), cut = convert(`${g('', many)}<rect width="50" height="20" fill="url(#g)"/>`)
    expect((cut.elements[0] as ShapeEl).gradient!.stops).toHaveLength(16)
    expect(cut.missing).toEqual(['gradients with more than 16 colors'])
    const radial = (more: string, on = '<rect width="50" height="20" fill="url(#g)"/>') => convert(`<radialGradient id="g" ${more}><stop offset="0"/><stop offset="1" stop-color="red"/></radialGradient>${on}`), oval = (more: string, on?: string) => { const { elements: [e], missing } = radial(more, on); expect(missing).toEqual([]); return (e as ShapeEl).gradient!.oval }
    expect(oval('')).toBeUndefined()
    expect(oval('cx="0"')).toEqual({ x: 0, y: 0.5, rx: 0.5, ry: 0.5, angle: 0 })
    expect(oval('gradientUnits="userSpaceOnUse" cx="0" cy="0" r="1" gradientTransform="translate(50 20) scale(25 10)"')).toEqual({ x: 1, y: 1, rx: 0.5, ry: 0.5, angle: 0 })
    expect(oval('gradientUnits="userSpaceOnUse" cx="0" cy="0" r="1" gradientTransform="translate(10 10) rotate(30) scale(20 5)"', '<rect width="40" height="40" fill="url(#g)"/>')).toEqual({ x: 0.25, y: 0.25, rx: 0.5, ry: 0.125, angle: 30 })
    expect(radial('fx=".9"').missing).toEqual(['radial gradients with a focus'])
  })
  it('ignore a clip that cuts nothing, leave out what is outside, and get a mask for a real cut', () => {
    const clip = '<clipPath id="c"><rect width="24" height="24" fill="white"/></clipPath>'
    expect(convert(`${clip}<g clip-path="url(#c)"><path d="M2 2h20v20z"/></g>`).missing).toEqual([])
    expect(convert(`${clip}<g clip-path="url(#c)"><path d="M2 2h20v20z"/><path d="M40 40h20v20z"/></g>`)).toMatchObject({ elements: { length: 1 }, missing: [] })
    const cut = convert(`${clip}<g clip-path="url(#c)"><path d="M2 2h50v50z"/><path d="M40 40h20v20z"/></g>`)
    expect(cut).toMatchObject({ elements: [{ mask: true, w: 24, h: 24, groupId: cut.groups[0].id }, { w: 50, groupId: cut.groups[0].id }], groups: [{ name: 'Mask group' }], missing: [] })
    expect(convert('<path d="M2 2h500v50z"/>')).toMatchObject({ elements: [{ mask: true, w: 100, h: 100 }, { w: 500 }], missing: [] })
    // Nothing is left, so there is no lonely mask either.
    expect(convert('<clipPath id="a"/><clipPath id="b"><circle r="5"/></clipPath><g clip-path="url(#b)"><g clip-path="url(#a)"><rect width="9" height="9"/></g><rect x="50" width="9" height="9"/></g>')).toEqual({ elements: [], groups: [], missing: [] })
  })
  it('get a mask for masks of one brightness, and name softer ones', () => {
    const mask = (inside: string, more = '') => convert(`<mask id="m" ${more}>${inside}</mask><g mask="url(#m)"><rect width="100" height="100" fill="red"/></g>`), W = '<rect width="60" height="60" fill="white"/>'
    expect(mask(W)).toMatchObject({ elements: [{ mask: true, w: 60 }, { w: 100, opacity: 1 }], missing: [] })
    // Black hides again, and grey fades. By opacity alone, any color shows everything.
    expect((mask(`${W}<circle cx="30" cy="30" r="10" fill="black"/>`).elements[0] as PathEl).subpaths).toHaveLength(1)
    expect(mask('<rect width="60" height="60" fill="#808080"/>').elements[1].opacity).toBeCloseTo(0.5, 1)
    expect(mask('<rect width="60" height="60" fill="#808080"/>', 'style="mask-type:alpha"').elements[1].opacity).toBe(1)
    expect(mask('<linearGradient id="g"><stop stop-color="white"/><stop offset="1"/></linearGradient><rect width="60" height="60" fill="url(#g)"/>')).toMatchObject({ elements: { length: 2 }, missing: ['soft masks'] })
    expect(mask('<text>a</text>')).toMatchObject({ elements: { length: 1 }, missing: ['masks'] })
    // One mask inside another, and a clip around both that has nothing left to do.
    const deep = convert(`<clipPath id="c"><rect width="100" height="100"/></clipPath><mask id="a">${W}</mask><mask id="b"><circle cx="30" cy="30" r="20" fill="white"/></mask><g clip-path="url(#c)"><g mask="url(#a)"><rect x="-50" width="300" height="100"/><g mask="url(#b)"><rect x="-50" width="300" height="100"/></g></g></g>`)
    expect(deep.missing).toEqual([])
    expect(deep.elements.map((e) => !!e.mask)).toEqual([true, false, true, false])
    expect(deep.groups).toHaveLength(2)
    expect(deep.groups.find((g) => g.id === deep.elements[3].groupId)!.parentId).toBe(deep.elements[0].groupId)
  })
  it('get the blurs and shadows of filters, however those are written', () => {
    const effects = (steps: string, more = '') => { const got = convert(`<filter id="f" color-interpolation-filters="sRGB">${steps}</filter><rect x="20" y="20" width="40" height="40" fill="red" filter="url(#f)" ${more}/>`); return got.missing.length ? got.missing : got.elements.at(-1)!.effects }
    const shadow = { type: 'drop-shadow', x: 2, y: 4, blur: 6, spread: 0, color: '#0000ff', opacity: 0.5 }
    expect(effects('<feFlood flood-opacity="0" result="back"/><feBlend in="SourceGraphic" in2="back" result="shape"/><feGaussianBlur stdDeviation="3"/>')).toEqual([{ type: 'layer-blur', blur: 6 }])
    expect(effects('<feDropShadow dx="2" dy="4" stdDeviation="3" flood-color="blue" flood-opacity=".5"/>')).toEqual([shadow])
    expect(effects('<feGaussianBlur in="SourceAlpha" stdDeviation="3"/><feOffset dx="2" dy="4" result="o"/><feFlood flood-color="blue" flood-opacity=".5"/><feComposite in2="o" operator="in"/><feMerge><feMergeNode/><feMergeNode in="SourceGraphic"/></feMerge>')).toEqual([shadow])
    const hard = '<feColorMatrix in="SourceAlpha" values="0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 127 0" result="hard"/>', blue = '<feColorMatrix values="0 0 0 0 0 0 0 0 0 0 0 0 0 0 1 0 0 0 0.5 0"/>'
    const drop = `<feFlood flood-opacity="0" result="back"/>${hard}<feOffset dx="2" dy="4"/><feGaussianBlur stdDeviation="3"/><feComposite in2="hard" operator="out"/>${blue}<feBlend in2="back" result="d"/><feBlend in="SourceGraphic" in2="d" result="shape"/>`
    expect(effects(drop)).toEqual([shadow])
    expect(effects(`${drop}${hard}<feMorphology radius="5" operator="erode" in="SourceAlpha"/><feOffset dy="-4"/><feGaussianBlur stdDeviation="2"/><feComposite in2="hard" operator="arithmetic" k2="-1" k3="1"/>${blue}<feBlend in2="shape"/>`)).toEqual([shadow, { ...shadow, type: 'inner-shadow', x: 0, y: -4, blur: 4, spread: 5 }])
    // A glow in the color of the drawing.
    expect(effects('<feGaussianBlur stdDeviation="4" result="b"/><feMerge><feMergeNode in="b"/><feMergeNode in="SourceGraphic"/></feMerge>')).toEqual([{ type: 'drop-shadow', x: 0, y: 0, blur: 8, spread: 0, color: '#ff0000', opacity: 1 }])
    // Lengths and directions follow the drawing.
    expect(effects('<feDropShadow dx="2" dy="0" stdDeviation="3" flood-color="blue" flood-opacity=".5"/>', 'transform="rotate(90) scale(2) translate(-20 -60)"')).toEqual([{ ...shadow, x: 0, y: 4, blur: 12 }])
    for (const odd of ['<feTurbulence/>', '<feColorMatrix type="hueRotate" values="90"/>', '<feOffset dx="5"/>', '<feGaussianBlur in="SourceAlpha" stdDeviation="3"/>', '<feBlend mode="multiply" in="SourceGraphic"/>']) expect(effects(odd), odd).toEqual(['filters'])
    const css = (filter: string) => { const got = convert(`<rect width="40" height="40" style="filter:${filter}"/>`); return got.missing.length ? got.missing : got.elements.at(-1)!.effects }
    expect(css('blur(3px)')).toEqual([{ type: 'layer-blur', blur: 6 }])
    expect(css('drop-shadow(2px 4px 3px #0000ff)')).toEqual([{ ...shadow, opacity: 1 }])
    expect(css('drop-shadow(red 1px 1px)')).toMatchObject([{ color: '#ff0000', x: 1, blur: 0 }])
    expect(css('sepia(1)')).toEqual(['filters'])
  })
  it('keep the names and the groups that someone gave them', () => {
    const { elements, groups } = convert('<g id="Layer_1"><g id="Icon_tile"><rect id="Tile" width="40" height="40"/><g id="g12"><circle id="path7" cx="50" cy="50" r="5"/><path d="M1 1h9v9z"><title>Tick</title></path></g></g><g id="Dot"><circle cx="50" cy="50" r="4"/></g></g>')
    expect(groups).toEqual([{ id: elements[0].groupId, name: 'Icon tile' }])
    expect(elements.map((e) => [e.name, e.groupId === groups[0].id])).toEqual([['Tile', true], [undefined, true], ['Tick', true], ['Dot', false]])
  })
  it('stay within what a board can hold', () => {
    const zigzag = (n: number) => Array.from({ length: n }, (_, i) => `${i % 100} ${i % 7}`).join('L')
    expect(convert(`<path d="M${zigzag(6000)}" fill="none" stroke="red"/>`)).toEqual({ elements: [], groups: [], missing: ['paths with too many points'] })
    expect(convert(`<path d="${'M1 1h1v1z'.repeat(2500)}"/>`)).toEqual({ elements: [], groups: [], missing: ['paths with too many points'] })
    expect(convert('<rect x="1e300" width="1e300" height="5"/><path d="M1e20 0h5v5z"/>', 'viewBox="0 0 1e301 9"').elements).toEqual([])
    const { elements } = convert('<g stroke="red"><path d="M5 5z" stroke-linecap="round"/><path d="M0 0h50v50"/><polygon points="1 1 9 9 1 9"/><ellipse rx="30%" ry="4" cx="50" cy="50"/></g>')
    expect(elements.length).toBeGreaterThan(4)
    // What a file with these elements gives back is the same, so nothing in them was out of range.
    const plain = JSON.parse(JSON.stringify(elements)) as El[], read = JSON.parse(JSON.stringify(parseBoard(file(...plain)).elements)) as El[]
    expect(read).toEqual(plain)
  })
  it('have the size that the picture asks for', () => {
    const size = (attrs: string) => svgSize(parse(`<svg ${attrs}/>`))
    expect(size('width="1in" height="48"')).toEqual({ w: 96, h: 48, known: true })
    expect(size('width="100%" height="100%" viewBox="0 0 40 20"')).toEqual({ w: 40, h: 20, known: true })
    expect(size('height="1em" viewBox="0 0 40 20"')).toEqual({ w: 32, h: 16, known: true })
    expect(size('width="-5" height="0"')).toEqual({ w: 300, h: 150, known: false })
  })
})
