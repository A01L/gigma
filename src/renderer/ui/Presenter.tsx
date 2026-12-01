// The presentation of a prototype: one screen at a time, clicks and hovers follow the interactions of its layers,
// screens change with the transition of the interaction. Runs inside the editor tab, over the canvas.
import { useEffect, useRef, useState } from 'react'
import type { Reaction } from '@shared/types'
import { editor as ed } from '../editor/editor'
import { renderToCanvas } from '../editor/render'
import { hotspotAt, hotspotsOf, reactionsOf, screensOf, startScreen } from '../editor/proto'
import { useEditor } from './hooks'
import { t, useT } from './i18n'

const TOP = 44
const PAD = 24

const EASE: Record<NonNullable<Reaction['easing']>, (t: number) => number> = {
  LINEAR: (x) => x,
  EASE_IN: (x) => x * x * x,
  EASE_OUT: (x) => 1 - Math.pow(1 - x, 3),
  EASE_IN_OUT: (x) => (x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2)
}
const OPPOSITE = { LEFT: 'RIGHT', RIGHT: 'LEFT', TOP: 'BOTTOM', BOTTOM: 'TOP' } as const
/** unit vector a frame travels along for a direction (LEFT = it moves to the left) */
const VEC = { LEFT: [-1, 0], RIGHT: [1, 0], TOP: [0, -1], BOTTOM: [0, 1] } as const

interface Shot {
  canvas: HTMLCanvasElement
  /** size of the screen in its own pixels */
  w: number
  h: number
}
interface Step {
  from: string
  to: string
  transition: NonNullable<Reaction['transition']> | 'INSTANT'
  direction: NonNullable<Reaction['direction']>
  duration: number
  easing: NonNullable<Reaction['easing']>
  start: number
}

/** the transition that undoes another one (going back plays it in reverse) */
function reversed(r: Reaction): Pick<Reaction, 'transition' | 'direction' | 'duration' | 'easing'> {
  const swap = { MOVE_IN: 'MOVE_OUT', MOVE_OUT: 'MOVE_IN', SLIDE_IN: 'SLIDE_OUT', SLIDE_OUT: 'SLIDE_IN' } as const
  const tr = r.transition && r.transition in swap ? swap[r.transition as keyof typeof swap] : r.transition
  return { transition: tr, direction: OPPOSITE[r.direction ?? 'LEFT'], duration: r.duration, easing: r.easing }
}

export function Presenter() {
  useT()
  const docVersion = useEditor('doc')
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const wrapRef = useRef<HTMLDivElement>(null)
  const [current, setCurrent] = useState<string>(ed.presenting!)
  const [size, setSize] = useState({ w: 0, h: 0 })
  // everything the animation loop and the pointer handlers read lives in refs: they must not wait for a render
  const cur = useRef(current)
  const history = useRef<{ id: string; via?: Reaction }[]>([])
  const shots = useRef(new Map<string, Shot>())
  const step = useRef<Step | null>(null)
  const flash = useRef(0)
  const hover = useRef<string | null>(null)
  const busy = useRef(false)
  const raf = useRef(0)
  const timers = useRef<number[]>([])
  const alive = useRef(true)

  const close = () => {
    ed.presenting = null
    ed.emit('ui')
  }
  const screens = screensOf(ed)
  const exists = (id: string | undefined | null): id is string => !!id && ed.nodes.has(id) && screens.includes(id)

  /** how much a screen is scaled to fit the window (never enlarged) and where it sits */
  const place = (id: string): { x: number; y: number; k: number; w: number; h: number } => {
    const n = ed.nodes.get(id)
    const w = n?.width ?? 1
    const h = n?.height ?? 1
    const k = Math.min(1, (size.w - PAD * 2) / w, (size.h - PAD * 2) / h)
    return { x: (size.w - w * k) / 2, y: (size.h - h * k) / 2, k: Math.max(0.01, k), w, h }
  }
  const placeRef = useRef(place)
  placeRef.current = place

  const shotOf = async (id: string): Promise<Shot | null> => {
    const hit = shots.current.get(id)
    if (hit) return hit
    const n = ed.nodes.get(id)
    if (!n) return null
    const dpr = window.devicePixelRatio || 1
    const k = Math.min(placeRef.current(id).k * dpr, 8192 / Math.max(n.width, n.height, 1))
    const canvas = await renderToCanvas(ed, [id], Math.max(0.05, k))
    const shot = { canvas, w: n.width, h: n.height }
    shots.current.set(id, shot)
    return shot
  }

  const paint = () => {
    raf.current = 0
    const c = canvasRef.current
    if (!c) return
    const dpr = window.devicePixelRatio || 1
    if (c.width !== Math.round(size.w * dpr) || c.height !== Math.round(size.h * dpr)) {
      c.width = Math.max(1, Math.round(size.w * dpr))
      c.height = Math.max(1, Math.round(size.h * dpr))
    }
    const ctx = c.getContext('2d')!
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    ctx.clearRect(0, 0, size.w, size.h)
    ctx.imageSmoothingQuality = 'high'
    const draw = (id: string, dx = 0, dy = 0, alpha = 1) => {
      const s = shots.current.get(id)
      if (!s || alpha <= 0) return
      const p = placeRef.current(id)
      ctx.globalAlpha = alpha
      ctx.drawImage(s.canvas, p.x + dx, p.y + dy, p.w * p.k, p.h * p.k)
      ctx.globalAlpha = 1
    }
    const st = step.current
    if (!st) {
      draw(cur.current)
    } else {
      const raw = st.duration > 0 ? Math.min(1, (performance.now() - st.start) / st.duration) : 1
      const e = EASE[st.easing](raw)
      const a = placeRef.current(st.from)
      const b = placeRef.current(st.to)
      const [vx, vy] = VEC[st.direction]
      // frames move by the size of the screen that is shown at the end; both are cut to its box, like a device
      ctx.save()
      ctx.beginPath()
      const bx = Math.min(a.x, b.x)
      const by = Math.min(a.y, b.y)
      ctx.rect(bx, by, Math.max(a.x + a.w * a.k, b.x + b.w * b.k) - bx, Math.max(a.y + a.h * a.k, b.y + b.h * b.k) - by)
      ctx.clip()
      const dist = (vx ? Math.max(a.w * a.k, b.w * b.k) : Math.max(a.h * a.k, b.h * b.k)) as number
      switch (st.transition) {
        case 'DISSOLVE':
          draw(st.from)
          draw(st.to, 0, 0, e)
          break
        case 'MOVE_IN':
          draw(st.from)
          draw(st.to, -vx * dist * (1 - e), -vy * dist * (1 - e))
          break
        case 'MOVE_OUT':
          draw(st.to)
          draw(st.from, vx * dist * e, vy * dist * e)
          break
        case 'PUSH':
          draw(st.from, vx * dist * e, vy * dist * e)
          draw(st.to, -vx * dist * (1 - e), -vy * dist * (1 - e))
          break
        case 'SLIDE_IN':
          draw(st.from, vx * dist * 0.3 * e, vy * dist * 0.3 * e, 1 - e * 0.4)
          draw(st.to, -vx * dist * (1 - e), -vy * dist * (1 - e))
          break
        case 'SLIDE_OUT':
          draw(st.to, -vx * dist * 0.3 * (1 - e), -vy * dist * 0.3 * (1 - e), 0.6 + e * 0.4)
          draw(st.from, vx * dist * e, vy * dist * e)
          break
        default:
          draw(st.to)
      }
      ctx.restore()
      if (raw >= 1) step.current = null
      else schedule()
    }
    // a click that landed on nothing shows for a moment what can be clicked
    const left = flash.current - performance.now()
    if (left > 0 && !step.current) {
      const p = placeRef.current(cur.current)
      const origin = ed.world(cur.current)
      ctx.fillStyle = `rgba(13,153,255,${0.28 * Math.min(1, left / 300)})`
      ctx.strokeStyle = `rgba(13,153,255,${0.9 * Math.min(1, left / 300)})`
      for (const id of hotspotsOf(ed, cur.current)) {
        if (id === cur.current) continue
        const r = ed.visualBounds(id)
        const x = p.x + (r.x - origin.x) * p.k
        const y = p.y + (r.y - origin.y) * p.k
        ctx.fillRect(x, y, r.w * p.k, r.h * p.k)
        ctx.strokeRect(x + 0.5, y + 0.5, r.w * p.k, r.h * p.k)
      }
      schedule()
    }
  }
  const paintRef = useRef(paint)
  paintRef.current = paint
  const schedule = () => {
    if (!raf.current) raf.current = requestAnimationFrame(() => paintRef.current())
  }

  /** timers of the screen that is shown: its "after delay" interactions */
  const arm = (id: string) => {
    timers.current.forEach((x) => clearTimeout(x))
    timers.current = []
    for (const nid of [id, ...ed.descendants(id)])
      for (const r of reactionsOf(ed.nodes.get(nid)))
        if (r.trigger === 'AFTER_DELAY')
          timers.current.push(
            window.setTimeout(() => {
              if (alive.current && cur.current === id && !step.current) run(r)
            }, r.delay ?? 800)
          )
  }

  const go = async (to: string, how: Pick<Reaction, 'transition' | 'direction' | 'duration' | 'easing'>, push: Reaction | null | 'back') => {
    const from = cur.current
    if (to === from || step.current || busy.current) return
    busy.current = true
    timers.current.forEach((x) => clearTimeout(x))
    timers.current = []
    await Promise.all([shotOf(from), shotOf(to)]).catch(() => null)
    busy.current = false
    if (!alive.current) return
    if (push !== 'back') history.current.push({ id: from, via: push ?? undefined })
    step.current = { from, to, transition: how.transition ?? 'INSTANT', direction: how.direction ?? 'LEFT', duration: how.transition && how.transition !== 'INSTANT' ? (how.duration ?? 300) : 0, easing: how.easing ?? 'EASE_OUT', start: performance.now() }
    cur.current = to
    // the pointer has to move before a hover counts on the new screen: two screens that send to each other on hover
    // would otherwise flip for ever under a resting pointer
    hover.current = null
    ed.presenting = to
    setCurrent(to)
    schedule()
    arm(to)
  }

  const run = (r: Reaction) => {
    if (r.action === 'URL') {
      if (r.url && /^https?:\/\//i.test(r.url)) window.open(r.url)
      return
    }
    if (r.action === 'BACK') {
      const last = history.current.pop()
      if (last && exists(last.id)) void go(last.id, last.via ? reversed(last.via) : r, 'back')
      return
    }
    if (exists(r.destinationId)) void go(r.destinationId, r, r)
  }

  const restart = () => {
    const first = startScreen(ed)
    history.current = []
    if (first && first !== cur.current) void go(first, {}, 'back')
  }
  const sibling = (dir: 1 | -1) => {
    const i = screens.indexOf(cur.current)
    const next = screens[i + dir]
    if (next) void go(next, {}, dir === 1 ? null : 'back')
  }

  const api = useRef({ sibling, restart })
  api.current = { sibling, restart }

  // the first screen, and every change of the document or of the window: pictures are made again
  useEffect(() => {
    if (!size.w || !size.h) return
    shots.current.clear()
    if (!exists(cur.current)) {
      const first = startScreen(ed)
      if (!first) return close()
      cur.current = first
      setCurrent(first)
    }
    let live = true
    void shotOf(cur.current).then(() => live && schedule())
    return () => {
      live = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [docVersion, size.w, size.h])

  useEffect(() => {
    alive.current = true
    arm(cur.current)
    const el = wrapRef.current!
    const ro = new ResizeObserver(() => setSize({ w: el.clientWidth, h: el.clientHeight }))
    ro.observe(el)
    setSize({ w: el.clientWidth, h: el.clientHeight })
    // the presentation takes the keyboard: nothing reaches the editor under it
    const key = (e: KeyboardEvent) => {
      e.stopImmediatePropagation()
      if (e.key === 'Escape') return close()
      if (e.key === 'ArrowRight' || e.key === ' ' || e.key === 'Enter') return e.preventDefault(), api.current.sibling(1)
      if (e.key === 'ArrowLeft') return e.preventDefault(), api.current.sibling(-1)
      if (e.code === 'KeyR' && !e.ctrlKey && !e.metaKey) return api.current.restart()
    }
    window.addEventListener('keydown', key, true)
    return () => {
      alive.current = false
      ro.disconnect()
      window.removeEventListener('keydown', key, true)
      timers.current.forEach((x) => clearTimeout(x))
      if (raf.current) cancelAnimationFrame(raf.current)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  /** pointer position -> the same point on the canvas of the editor (world coordinates), or null outside the screen */
  const worldAt = (e: React.PointerEvent): { x: number; y: number } | null => {
    const r = canvasRef.current!.getBoundingClientRect()
    const p = place(cur.current)
    const lx = (e.clientX - r.left - p.x) / p.k
    const ly = (e.clientY - r.top - p.y) / p.k
    if (lx < 0 || ly < 0 || lx > p.w || ly > p.h) return null
    const o = ed.world(cur.current)
    return { x: o.x + lx, y: o.y + ly }
  }
  const down = useRef<{ x: number; y: number } | null>(null)

  const n = ed.nodes.get(current)
  const index = screens.indexOf(current)
  return (
    <div className="presenter" onContextMenu={(e) => e.preventDefault()}>
      <div className="presenter-bar">
        <span className="presenter-name">{n?.name ?? ''}</span>
        <span className="presenter-count">{index >= 0 ? `${index + 1} / ${screens.length}` : ''}</span>
        <span style={{ flex: 1 }} />
        <button className="btn" title={t('Previous screen') + ' (←)'} disabled={index <= 0} onClick={() => sibling(-1)}>
          ‹
        </button>
        <button className="btn" title={t('Next screen') + ' (→)'} disabled={index < 0 || index >= screens.length - 1} onClick={() => sibling(1)}>
          ›
        </button>
        <button className="btn" title={t('Restart') + ' (R)'} onClick={restart}>
          {t('Restart')}
        </button>
        <button className="btn" title="Esc" onClick={close}>
          {t('Close')}
        </button>
      </div>
      <div className="presenter-stage" ref={wrapRef}>
        <canvas
          ref={canvasRef}
          style={{ width: size.w, height: size.h }}
          onPointerDown={(e) => {
            if (e.button !== 0 || step.current) return
            const w = worldAt(e)
            down.current = { x: e.clientX, y: e.clientY }
            const hit = w && hotspotAt(ed, cur.current, w.x, w.y, 'ON_PRESS')
            if (hit) {
              down.current = null
              run(hit.reaction)
            }
          }}
          onPointerUp={(e) => {
            const d = down.current
            down.current = null
            if (!d || step.current || Math.hypot(e.clientX - d.x, e.clientY - d.y) > 6) return
            const w = worldAt(e)
            const hit = w && hotspotAt(ed, cur.current, w.x, w.y, 'ON_CLICK')
            if (hit) return run(hit.reaction)
            flash.current = performance.now() + 500
            schedule()
          }}
          onPointerMove={(e) => {
            if (step.current) return
            const w = worldAt(e)
            const click = w && (hotspotAt(ed, cur.current, w.x, w.y, 'ON_CLICK') ?? hotspotAt(ed, cur.current, w.x, w.y, 'ON_PRESS'))
            const hov = w && hotspotAt(ed, cur.current, w.x, w.y, 'ON_HOVER')
            canvasRef.current!.style.cursor = click ? 'pointer' : 'default'
            const id = hov?.id ?? null
            if (id !== hover.current) {
              hover.current = id
              if (hov) run(hov.reaction)
            }
          }}
          onPointerLeave={() => (hover.current = null)}
        />
        {!screens.length && <div className="presenter-empty">{t('This page has no frames to present.')}</div>}
      </div>
    </div>
  )
}
