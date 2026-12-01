// Text on a path: the letters of a TEXT layer follow a curve (GNode.textPath) instead of standing in lines.
// One layout is shared by the canvas, the SVG / PDF export and the conversion to outlines, so all three agree.
import type { GNode, TextPath } from '@shared/types'
import { parsePath, segsToD, transformSegs } from './svgpath'
import { keyBetween } from './util'
import { applyCase, cssFont, DEFAULT_TEXT_STYLE, letterSpacingOf } from './text'
import { shapeD } from './boolean'
import type { Editor } from './editor'

export interface PathGlyph {
  ch: string
  /** the point of the path under the middle of the letter, in the coordinates of the layer (0,0 = its top left corner) */
  x: number
  y: number
  /** direction of the path there, radians, as the canvas rotates (clockwise positive) */
  angle: number
  /** advance of the letter: it is drawn from -w / 2 on its own baseline */
  w: number
}
export interface TextPathLayout {
  glyphs: PathGlyph[]
  /** the path at the size of the layer, in its coordinates */
  d: string
  /** length of the path */
  length: number
  closed: boolean
  /** true when some letters did not fit on an open path and are not drawn */
  clipped: boolean
}

interface Curve {
  /** x, y pairs of the flattened path */
  pts: number[]
  /** distance from the start to each point */
  at: number[]
  length: number
  closed: boolean
}

const STEPS = 24
/** the first subpath of `d`, flattened into short straight pieces */
function flatten(d: string, sx: number, sy: number, reverse: boolean): Curve {
  const pts: number[] = []
  let closed = false
  let started = false
  let x = 0
  let y = 0
  for (const s of transformSegs(parsePath(d), [sx, 0, 0, sy, 0, 0])) {
    if (s.c === 'M') {
      // a text follows one line: the first one
      if (started) break
      started = true
      x = s.p[0]
      y = s.p[1]
      pts.push(x, y)
    } else if (s.c === 'L') {
      x = s.p[0]
      y = s.p[1]
      pts.push(x, y)
    } else if (s.c === 'C') {
      const [x1, y1, x2, y2, x3, y3] = s.p
      for (let i = 1; i <= STEPS; i++) {
        const t = i / STEPS
        const u = 1 - t
        pts.push(u * u * u * x + 3 * u * u * t * x1 + 3 * u * t * t * x2 + t * t * t * x3, u * u * u * y + 3 * u * u * t * y1 + 3 * u * t * t * y2 + t * t * t * y3)
      }
      x = x3
      y = y3
    } else if (s.c === 'Z') {
      if (pts.length >= 2 && (Math.abs(pts[0] - x) > 1e-6 || Math.abs(pts[1] - y) > 1e-6)) pts.push(pts[0], pts[1])
      closed = true
      break
    }
  }
  if (!closed && pts.length >= 6 && Math.hypot(pts[0] - pts[pts.length - 2], pts[1] - pts[pts.length - 1]) < 1e-6) closed = true
  if (reverse) {
    const r: number[] = []
    for (let i = pts.length - 2; i >= 0; i -= 2) r.push(pts[i], pts[i + 1])
    pts.length = 0
    pts.push(...r)
  }
  const at: number[] = [0]
  for (let i = 2; i < pts.length; i += 2) at.push(at[at.length - 1] + Math.hypot(pts[i] - pts[i - 2], pts[i + 1] - pts[i - 1]))
  return { pts, at, length: at[at.length - 1] ?? 0, closed }
}

/** the point of the curve at distance s from its start, and the direction of the curve there */
function pointAt(c: Curve, s: number): { x: number; y: number; angle: number } {
  const n = c.at.length
  let lo = 0
  let hi = n - 1
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1
    if (c.at[mid] <= s) lo = mid
    else hi = mid
  }
  const seg = c.at[hi] - c.at[lo]
  const t = seg > 0 ? Math.min(1, Math.max(0, (s - c.at[lo]) / seg)) : 0
  const x0 = c.pts[lo * 2]
  const y0 = c.pts[lo * 2 + 1]
  const x1 = c.pts[hi * 2]
  const y1 = c.pts[hi * 2 + 1]
  return { x: x0 + (x1 - x0) * t, y: y0 + (y1 - y0) * t, angle: Math.atan2(y1 - y0, x1 - x0) }
}

let measureCtx: CanvasRenderingContext2D | null = null
const segmenter = typeof Intl !== 'undefined' && 'Segmenter' in Intl ? new Intl.Segmenter(undefined, { granularity: 'grapheme' }) : null
const graphemes = (text: string): string[] => (segmenter ? [...segmenter.segment(text)].map((s) => s.segment) : [...text])

const cache = new Map<string, TextPathLayout>()

/** the text a layer on a path shows: one line, in the case of its style */
export const pathTextOf = (n: GNode): string => applyCase((n.characters ?? '').replace(/\s*\n\s*/g, ' '), (n.textStyle ?? DEFAULT_TEXT_STYLE).textCase)

/** Where every letter of a text on a path stands. Letters that do not fit on an open path are left out. */
export function layoutTextPath(n: GNode): TextPathLayout {
  const tp = n.textPath!
  const s = n.textStyle ?? DEFAULT_TEXT_STYLE
  const text = pathTextOf(n)
  const key = JSON.stringify([s.fontFamily, s.fontSize, s.fontWeight, s.italic, s.letterSpacing, s.letterSpacingPercent, s.align, text, tp, n.width, n.height])
  const hit = cache.get(key)
  if (hit) return hit
  const sx = n.width / (tp.box.w || n.width || 1)
  const sy = n.height / (tp.box.h || n.height || 1)
  const curve = flatten(tp.d, sx, sy, !!tp.flip)
  const out: TextPathLayout = { glyphs: [], d: segsToD(transformSegs(parsePath(tp.d), [sx, 0, 0, sy, 0, 0])), length: curve.length, closed: curve.closed, clipped: false }
  if (curve.length > 0 && text) {
    measureCtx ??= document.createElement('canvas').getContext('2d')!
    measureCtx.font = cssFont(s)
    measureCtx.letterSpacing = `${letterSpacingOf(s)}px`
    // every letter stands where the canvas would put it in a straight line: the width of the text before it (kerning included)
    const parts = graphemes(text)
    const edges: number[] = [0]
    let done = ''
    for (const g of parts) {
      done += g
      edges.push(measureCtx.measureText(done).width)
    }
    const total = edges[edges.length - 1]
    const L = curve.length
    const start = Math.min(1, Math.max(0, tp.start ?? 0)) * L
    // an open path offers what is left after the start
    const room = L - start
    const align = s.align ?? 'LEFT'
    // on a closed path the text is placed around its starting point: centred on it, or ending at it
    const from = curve.closed ? start - (align === 'CENTER' ? total / 2 : align === 'RIGHT' ? total : 0) : start + (align === 'CENTER' ? (room - total) / 2 : align === 'RIGHT' ? room - total : 0)
    parts.forEach((ch, i) => {
      const w = edges[i + 1] - edges[i]
      let at = from + edges[i] + w / 2
      if (curve.closed) at = ((at % L) + L) % L
      else if (at < 0 || at > L) {
        if (ch.trim()) out.clipped = true
        return
      }
      const p = pointAt(curve, at)
      out.glyphs.push({ ch, x: p.x, y: p.y, angle: p.angle, w })
    })
  }
  if (cache.size > 2000) cache.clear()
  cache.set(key, out)
  return out
}

/** the outline of a layer as a path for a text to follow, in the layer's own box (null = the layer has no line to follow) */
export function pathForText(n: GNode): TextPath | null {
  if (n.type !== 'VECTOR' && n.type !== 'ELLIPSE' && n.type !== 'RECTANGLE') return null
  let d = shapeD(n)
  if (!d) return null
  if (n.type === 'ELLIPSE') {
    // a text on a circle starts at the top and runs clockwise over it, as in Figma
    const w = n.width
    const h = n.height
    const r = (v: number) => String(Math.round(v * 1000) / 1000)
    d = `M${r(w / 2)} 0A${r(w / 2)} ${r(h / 2)} 0 1 1 ${r(w / 2)} ${r(h)}A${r(w / 2)} ${r(h / 2)} 0 1 1 ${r(w / 2)} 0Z`
  }
  // arcs and shorthands become plain curves, so the path reads the same everywhere
  return { d: segsToD(parsePath(d)), box: { w: n.width, h: n.height } }
}

/**
 * Put a text on the outline of a shape. The shape becomes the path of the text and is gone as a layer (Release brings
 * it back); the text takes its place, size and rotation. Without `textId` a new text is made.
 * Returns the id of the text, or null when the shape has no line to follow.
 */
export function putTextOnPath(ed: Editor, shapeId: string, textId?: string | null, characters = 'Text on a path'): string | null {
  const shape = ed.nodes.get(shapeId)
  const text = textId ? ed.nodes.get(textId) : undefined
  const tp = shape ? pathForText(shape) : null
  // layers of an instance belong to its main component
  if (!shape || !tp || shape.sourceId || shape.componentId || (textId && (text?.type !== 'TEXT' || text.sourceId))) return null
  const place = { x: shape.x, y: shape.y, width: shape.width, height: shape.height, rotation: shape.rotation, flipX: shape.flipX, flipY: shape.flipY }
  return ed.act(() => {
    let id: string
    if (text) {
      id = text.id
      if (text.parentId !== shape.parentId || text.pageId !== shape.pageId) ed.updateNode(id, { parentId: shape.parentId, pageId: shape.pageId, order: shape.order + 'V' })
      ed.updateNode(id, { ...place, textPath: tp, textAutoResize: 'NONE' })
    } else
      id = ed.addNode({
        type: 'TEXT',
        name: characters.slice(0, 40),
        parentId: shape.parentId,
        pageId: shape.pageId,
        order: shape.order,
        characters,
        fills: [{ type: 'SOLID', color: { r: 0, g: 0, b: 0, a: 1 } }],
        ...place,
        textPath: tp,
        textAutoResize: 'NONE'
      }).id
    ed.deleteNode(shape.id)
    // addNode fitted the new text as a plain line before it knew its path: give it the box of the path
    ed.updateNode(id, { width: place.width, height: place.height })
    ed.selection = [id]
    return id
  })
}

/** Take a text off its path: the path comes back as a vector layer under it, the text is a plain line again. */
export function releaseTextPath(ed: Editor, textId: string): string | null {
  const n = ed.nodes.get(textId)
  if (!n?.textPath || n.sourceId) return null
  const tp = n.textPath
  return ed.act(() => {
    const kids = ed.children(n.parentId, n.pageId)
    const i = kids.indexOf(n.id)
    const below = i > 0 ? ed.nodes.get(kids[i - 1])!.order : null
    const v = ed.addNode({
      type: 'VECTOR',
      name: 'Path',
      parentId: n.parentId,
      pageId: n.pageId,
      order: keyBetween(below, n.order),
      x: n.x,
      y: n.y,
      width: n.width,
      height: n.height,
      rotation: n.rotation,
      flipX: n.flipX,
      flipY: n.flipY,
      path: tp.d,
      pathBox: { ...tp.box },
      fills: [],
      strokes: [{ color: { r: 0, g: 0, b: 0, a: 1 }, weight: 1, align: 'CENTER' }]
    })
    ed.updateNode(n.id, { textPath: undefined, textAutoResize: 'WIDTH_AND_HEIGHT', rotation: undefined, flipX: undefined, flipY: undefined })
    ed.selection = [n.id, v.id]
    return v.id
  })
}
