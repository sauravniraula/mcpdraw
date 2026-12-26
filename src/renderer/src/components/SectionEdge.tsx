import { useLayoutEffect, useRef, useState } from 'react'
import { resizeSection, SECTION, usePanels, type Sized } from '../lib/panels'

const ROW = 28

/**
 * The line between two sections of a sidebar. It changes the height of the one above, and a double-click gives that its own height
 * back. The styles keep both usable in a low window, so a chosen height comes back as soon as there is room for it again.
 */
export function SectionEdge({ section, label }: { section: Sized; label: string }) {
  const ref = useRef<HTMLDivElement>(null)
  const chosen = usePanels((s) => s.height[section]), fixed = usePanels((s) => (section === 'pages' ? s.folded.pages || s.folded.layers : s.folded.workspaces || s.folded.files))
  const [at, setAt] = useState({ now: 0, max: 0 })
  const above = () => ref.current!.previousElementSibling as HTMLElement
  const measure = () => ({ now: above().offsetHeight, max: Math.max(SECTION.min, ref.current!.parentElement!.clientHeight - SECTION.below) })
  useLayoutEffect(() => {
    const look = () => setAt(measure()), ro = new ResizeObserver(look)
    look()
    ro.observe(above())
    ro.observe(ref.current!.parentElement!)
    return () => ro.disconnect()
  }, [])
  const set = (height: number) => resizeSection(section, Math.max(SECTION.min, Math.min(measure().max, height)))
  return (
    <div
      ref={ref} className="section-edge" data-ui role="separator" aria-orientation="horizontal" aria-label={label} aria-disabled={fixed || undefined} tabIndex={fixed ? -1 : 0} title={fixed ? undefined : 'Drag to resize'}
      aria-valuenow={at.now} aria-valuemin={SECTION.min} aria-valuemax={at.max} aria-valuetext={chosen === null ? 'Automatic' : `${at.now} pixels`}
      onPointerDown={(e) => {
        if (e.button !== 0) return
        const { clientY: y, pointerId, currentTarget: edge } = e, start = measure().now, { dataset } = document.documentElement
        let moved = false
        const move = (ev: PointerEvent) => {
          if (ev.pointerId !== pointerId) return
          moved ||= Math.abs(ev.clientY - y) > 3
          if (moved) set(start + ev.clientY - y)
        }
        const end = (ev: Event) => {
          if (ev instanceof PointerEvent && ev.pointerId !== pointerId) return
          window.removeEventListener('pointermove', move)
          for (const n of ['pointerup', 'pointercancel', 'blur']) window.removeEventListener(n, end)
          delete dataset.resizing
          delete edge.dataset.held
        }
        // The pointer leaves the line where it can't go further, and the line still shows that it is held.
        dataset.resizing = 'rows'
        edge.dataset.held = ''
        window.addEventListener('pointermove', move)
        for (const n of ['pointerup', 'pointercancel', 'blur']) window.addEventListener(n, end)
      }}
      onDoubleClick={() => resizeSection(section, null)}
      onKeyDown={(e) => {
        const { now, max } = measure(), to = { ArrowUp: now - ROW, ArrowDown: now + ROW, Home: SECTION.min, End: max }[e.key]
        if (to === undefined && e.key !== 'Enter') return
        e.preventDefault()
        e.stopPropagation()
        if (to === undefined) resizeSection(section, null)
        else set(to)
      }}
    />
  )
}
