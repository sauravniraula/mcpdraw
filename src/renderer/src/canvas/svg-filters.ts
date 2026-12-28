import type { ReadColor, Tag } from './svg-shapes'

/**
 * What a filter of an SVG file does, as far as a board has the same: a blur, and shadows beneath and inside. A filter is a
 * chain of steps, and tools write the same shadow in many ways, so the steps are followed and what they lead to is looked at.
 */

/** Lengths are in the units of the file. `spread` and `std` too, the latter being the standard deviation of a blur. */
export interface CastShadow { inner: boolean; x: number; y: number; std: number; spread: number; /** Null has the colors of the drawing itself, as a glow does. */ hex: string | null; alpha: number }
export interface Look { std: number; /** From the bottom up. */ shadows: CastShadow[]; /** False when some of it was left out. */ exact: boolean }

/**
 * One layer of a picture between two steps. `own` is the drawing in its colors and `shape` its silhouette in one color;
 * `around` is everything outside of that, `inner` the part of `around` that falls into the drawing, and `flood` fills all.
 */
interface Layer { kind: 'own' | 'shape' | 'around' | 'inner' | 'flood'; x: number; y: number; std: number; spread: number; hex: string | null; alpha: number }

const layer = (kind: Layer['kind'], hex: string | null, alpha = 1): Layer => ({ kind, x: 0, y: 0, std: 0, spread: 0, hex, alpha })
const sharp = (l: Layer) => !l.x && !l.y && !l.std && !l.spread
const bright = (v: number) => (v <= 0.0031308 ? v * 12.92 : 1.055 * v ** (1 / 2.4) - 0.055)
const hexOf = (rgb: number[]) => `#${rgb.map((v) => Math.round(Math.max(0, Math.min(1, v)) * 255).toString(16).padStart(2, '0')).join('')}`
const numbersIn = (v = '') => v.trim().split(/[\s,]+/).filter(Boolean).map(Number)
const MAX_STEPS = 100, MAX_LAYERS = 40

/** A property of a step, which can be an attribute or in its style. */
function prop(tag: Tag, name: string): string | undefined {
  const style = tag.attrs.get('style')?.split(';').map((s) => s.split(':')).find(([k]) => k.trim().toLowerCase() === name)
  return (style?.slice(1).join(':') ?? tag.attrs.get(name))?.trim()
}

/** A matrix of colors that paints everything in one color, or only fades. Null for any other. */
function recolor(layers: Layer[], values: number[], linear: boolean): Layer[] | null {
  if (values.length !== 20 || !values.every(Number.isFinite)) return null
  const rows = [0, 1, 2, 3].map((r) => values.slice(r * 5, r * 5 + 5)), [toRed, toGreen, toBlue, a] = rows
  if (a[0] || a[1] || a[2] || a[4] || a[3] < 0) return null
  const alpha = (l: Layer) => Math.min(1, l.alpha * a[3])
  if ([toRed, toGreen, toBlue].every((row, i) => row.every((v, k) => v === (i === k ? 1 : 0)))) return layers.map((l) => ({ ...l, alpha: alpha(l) }))
  // A constant can also come from the opacity, which is that of the layer everywhere inside it.
  if (![toRed, toGreen, toBlue].every((row) => !row[0] && !row[1] && !row[2] && !row[3])) return null
  const hex = hexOf([toRed[4], toGreen[4], toBlue[4]].map((v) => (linear ? bright(Math.max(0, v)) : v)))
  return layers.map((l) => ({ ...l, kind: l.kind === 'own' ? 'shape' : l.kind, hex, alpha: alpha(l) }))
}

/** `in` and `out` of two pictures. */
function overlay(op: string, a: Layer[], b: Layer[]): Layer[] | null {
  const [p, q] = [a[0], b[0]]
  if (a.length !== 1 || b.length !== 1 || (q.kind !== 'own' && q.kind !== 'shape')) return null
  if (op === 'in') {
    if (p.kind === 'flood') return [{ ...q, kind: 'shape', hex: p.hex, alpha: p.alpha * q.alpha }]
    if (p.kind === 'around' && sharp(q)) return [{ ...p, kind: 'inner', alpha: p.alpha * q.alpha }]
    return null
  }
  if (p.kind === 'flood') return [{ ...q, kind: 'around', hex: p.hex, alpha: p.alpha }]
  // A shadow with the drawing cut out of it. A board does that by itself for whatever can be seen through.
  return (p.kind === 'shape' || p.kind === 'own') && sharp(q) ? [p] : null
}

function lookOf(layers: Layer[] | null, exact: boolean): Look | null {
  // The drawing itself is the sharpest of its copies. The others are what it glows with.
  const main = layers?.reduce((best, l, i) => (l.kind === 'own' && !l.x && !l.y && !l.spread && l.alpha > 0.99 && (best < 0 || l.std <= layers[best].std) ? i : best), -1) ?? -1
  if (!layers || main < 0) return null
  const { std } = layers[main], shadows: CastShadow[] = []
  for (const [i, l] of layers.entries()) {
    if (i === main || !l.alpha) continue
    const under = i < main && (l.kind === 'shape' || l.kind === 'own')
    if (!under && !(i > main && l.kind === 'inner')) return null
    // The blur of the whole comes after the shadows, and adds to theirs.
    shadows.push({ inner: !under, x: l.x, y: l.y, std: Math.sqrt(Math.max(0, l.std ** 2 - std ** 2)), spread: l.spread, hex: l.hex, alpha: l.alpha })
  }
  return { std, shadows, exact }
}

/** What a `filter` element leads to, or null when that is nothing a board can show. */
export function readFilter(filter: Tag, readColor: ReadColor): Look | null {
  if (filter.attrs.get('primitiveUnits') === 'objectBoundingBox' || filter.children.length > MAX_STEPS) return null
  const named = new Map<string, Layer[]>(), own = [layer('own', null)]
  let last = own, exact = true
  for (const step of filter.children) {
    if (!step.name.startsWith('fe')) continue
    const input = (name: string | undefined): Layer[] | null => {
      if (!name) return last
      if (name === 'SourceGraphic') return own
      if (name === 'SourceAlpha') return [layer('shape', '#000000')]
      return named.get(name) ?? (/^(Background|Fill|Stroke)/.test(name) ? null : last)
    }
    const num = (k: string, or: number) => { const v = Number(numbersIn(step.attrs.get(k))[0] ?? or); return Number.isFinite(v) ? v : or }
    const a = input(step.attrs.get('in')), linear = (prop(step, 'color-interpolation-filters') ?? prop(filter, 'color-interpolation-filters')) !== 'sRGB'
    const flood = (): { hex: string; alpha: number } => {
      const c = readColor(prop(step, 'flood-color') ?? '#000000') ?? { hex: '#000000', alpha: 1 }, o = prop(step, 'flood-opacity') ?? '1', by = parseFloat(o) / (o.endsWith('%') ? 100 : 1)
      return { hex: c.hex, alpha: c.alpha * (Number.isFinite(by) ? Math.max(0, Math.min(1, by)) : 1) }
    }
    const blurOf = () => { const [x = 0, y = x] = numbersIn(step.attrs.get('stdDeviation')); if (Math.abs(x - y) > 0.01 * Math.max(x, y)) exact = false; const s = Math.sqrt(Math.max(0, x) * Math.max(0, y)); return Number.isFinite(s) ? s : 0 }
    const stack = (below: Layer[] | null, above: Layer[] | null) => below && above && [...below, ...above].filter((l) => l.alpha > 0)
    let made: Layer[] | null = null
    switch (step.name) {
      case 'feFlood': { const { hex, alpha } = flood(); made = [layer('flood', hex, alpha)]; break }
      case 'feGaussianBlur': { const by = blurOf(); made = a && a.map((l) => (l.kind === 'flood' ? l : { ...l, std: Math.hypot(l.std, by) })); break }
      case 'feOffset': made = a && a.map((l) => (l.kind === 'flood' ? l : { ...l, x: l.x + num('dx', 0), y: l.y + num('dy', 0) })); break
      case 'feMorphology': {
        const by = num('radius', 0) * (step.attrs.get('operator') === 'dilate' ? 1 : -1)
        // Growing what is around the drawing shrinks the hole in it, which is how an inner shadow spreads.
        made = a && a.every((l) => !l.std && l.kind !== 'inner') ? a.map((l) => (l.kind === 'flood' ? l : { ...l, spread: l.spread + by })) : null
        break
      }
      case 'feColorMatrix': made = a && ((step.attrs.get('type') ?? 'matrix') === 'matrix' ? (step.attrs.has('values') ? recolor(a, numbersIn(step.attrs.get('values')), linear) : a) : null); break
      case 'feComponentTransfer': {
        const [f, more] = step.children, slope = f && Number(f.attrs.get('slope') ?? 1)
        made = a && !more && f?.name === 'feFuncA' && f.attrs.get('type') === 'linear' && !Number(f.attrs.get('intercept') ?? 0) && slope >= 0 ? a.map((l) => ({ ...l, alpha: Math.min(1, l.alpha * slope) })) : null
        break
      }
      case 'feComposite': {
        const b = input(step.attrs.get('in2')), op = step.attrs.get('operator') ?? 'over', [k1, k2, k3, k4] = ['k1', 'k2', 'k3', 'k4'].map((k) => num(k, 0))
        if (!a || !b) break
        if (op === 'over') made = stack(b, a)
        else if (op === 'in' || op === 'out') made = overlay(op, a, b)
        // The drawing without its own blurred and moved copy: what is left is its inner shadow.
        else if (op === 'arithmetic' && !k1 && !k4 && k2 === -1 && k3 === 1 && a.length === 1 && b.length === 1 && a[0].kind === 'shape' && b[0].kind === 'shape' && sharp(b[0])) made = [{ ...a[0], kind: 'inner', spread: -a[0].spread, hex: b[0].hex }]
        else if (op === 'atop' && a.every((l) => l.kind === 'inner')) made = stack(b, a)
        break
      }
      case 'feBlend': { if (!/^(normal)?$/.test(step.attrs.get('mode') ?? '')) exact = false; made = stack(input(step.attrs.get('in2')), a); break }
      case 'feMerge': made = step.children.filter((c) => c.name === 'feMergeNode').reduce<Layer[] | null>((all, c) => stack(all, input(c.attrs.get('in'))), []); break
      case 'feDropShadow': {
        const by = blurOf(), { hex, alpha } = flood()
        made = a?.length === 1 ? stack([{ ...a[0], kind: 'shape', x: a[0].x + num('dx', 2), y: a[0].y + num('dy', 2), std: Math.hypot(a[0].std, by), hex, alpha: a[0].alpha * alpha }], a) : null
      }
    }
    if (!made || made.length > MAX_LAYERS) return null
    last = made
    const name = step.attrs.get('result')
    if (name) named.set(name, made)
  }
  return lookOf(last, exact)
}

/** `blur()` and `drop-shadow()` as in CSS, or null when there is anything else. `length` reads a length in pixels. */
export function readFilterFunctions(value: string, readColor: ReadColor, length: (v: string) => number): Look | null {
  const look: Look = { std: 0, shadows: [], exact: true }
  let rest = value.trim()
  while (rest) {
    const f = /^(blur|drop-shadow)\(((?:[^()]|\([^()]*\))*)\)\s*/i.exec(rest)
    if (!f) return null
    rest = rest.slice(f[0].length)
    if (f[1].toLowerCase() === 'blur') {
      const by = f[2].trim() ? length(f[2]) : 0
      if (!(by >= 0)) return null
      look.std = Math.hypot(look.std, by)
      continue
    }
    // A shadow after a blur is that of something blurred, and a second one also falls from the first.
    if (look.std || look.shadows.length) look.exact = false
    const sizes = f[2].match(/(?<![#\w(,.])[+-]?(?:\d+\.?\d*|\.\d+)(?:px|em|rem|pt)?(?=\s|$)/gi) ?? [], [x, y, std = 0] = sizes.map(length)
    const name = sizes.reduce((s, v) => s.replace(v, ''), f[2]).trim(), c = name ? readColor(name) : { hex: '#000000', alpha: 1 }
    if (!c || sizes.length < 2 || ![x, y, std].every(Number.isFinite)) return null
    look.shadows.unshift({ inner: false, x, y, std, spread: 0, hex: c.hex, alpha: c.alpha })
  }
  return look
}
