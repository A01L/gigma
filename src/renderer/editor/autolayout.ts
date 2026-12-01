// Auto layout, same model as Figma: a frame stacks its children in a row or a column
// with a gap and padding, can hug its contents, and children can fill the frame.
// Minimum and maximum sizes limit a frame and its children however they are sized.
import type { GNode } from '@shared/types'

export const isAutoLayout = (n: GNode | undefined): n is GNode => !!n && n.type === 'FRAME' && (n.layoutMode === 'HORIZONTAL' || n.layoutMode === 'VERTICAL')

/** children that take part in the flow */
export const inFlow = (n: GNode) => n.visible && n.layoutPositioning !== 'ABSOLUTE' && !n.isMask

type Limits = Pick<GNode, 'minWidth' | 'maxWidth' | 'minHeight' | 'maxHeight'>
/** a size held between the minimum and the maximum of the layer (the minimum wins when the two disagree, as in CSS) */
export function clampSize(n: Limits, axis: 'w' | 'h', v: number): number {
  const lo = axis === 'w' ? n.minWidth : n.minHeight
  const hi = axis === 'w' ? n.maxWidth : n.maxHeight
  if (hi !== undefined && hi >= 0 && v > hi) v = hi
  if (lo !== undefined && lo >= 0 && v < lo) v = lo
  return v
}
export const hasLimits = (n: Limits): boolean => n.minWidth !== undefined || n.maxWidth !== undefined || n.minHeight !== undefined || n.maxHeight !== undefined

/**
 * Share `space` between the children that fill the frame. A child stopped by its minimum or maximum keeps that size
 * and the others share what is left, as flex items do.
 */
function distribute(growers: GNode[], space: number, axis: 'w' | 'h'): Map<string, number> {
  const out = new Map<string, number>()
  let left = growers
  let rest = space
  for (let round = 0; round < 8 && left.length; round++) {
    const share = Math.max(1, rest / left.length)
    const stopped = left.filter((k) => clampSize(k, axis, share) !== share)
    if (!stopped.length) break
    for (const k of stopped) {
      const v = clampSize(k, axis, share)
      out.set(k.id, v)
      rest -= v
    }
    left = left.filter((k) => !stopped.includes(k))
  }
  for (const k of left) out.set(k.id, Math.max(1, rest / left.length))
  return out
}

export interface LayoutResult {
  frame: { width: number; height: number }
  children: Map<string, { x: number; y: number; width: number; height: number }>
}

/** kids must be in layout order (first item first) */
export function computeLayout(f: GNode, kids: GNode[]): LayoutResult {
  const horiz = f.layoutMode === 'HORIZONTAL'
  const pAxis = horiz ? 'w' : 'h'
  const cAxis = horiz ? 'h' : 'w'
  const flow = kids.filter(inFlow)
  const pl = f.paddingLeft ?? 0
  const pr = f.paddingRight ?? 0
  const pt = f.paddingTop ?? 0
  const pb = f.paddingBottom ?? 0
  const pStart = horiz ? pl : pt
  const pEnd = horiz ? pr : pb
  const cStart = horiz ? pt : pl
  const cEnd = horiz ? pb : pr
  const hugP = f.primaryAxisSizingMode === 'AUTO'
  const hugC = f.counterAxisSizingMode === 'AUTO'
  const between = f.primaryAxisAlignItems === 'SPACE_BETWEEN' && !hugP
  let gap = f.itemSpacing ?? 0

  const pOf = (k: GNode) => clampSize(k, pAxis, horiz ? k.width : k.height)
  const cOf = (k: GNode) => clampSize(k, cAxis, horiz ? k.height : k.width)
  // a child can only fill an axis the frame does not hug
  const grows = (k: GNode) => !hugP && (k.layoutGrow ?? 0) > 0
  const stretches = (k: GNode) => k.layoutAlign === 'STRETCH'
  const result = (frameP: number, frameC: number, children: LayoutResult['children']): LayoutResult => ({
    frame: horiz ? { width: Math.max(frameP, 1), height: Math.max(frameC, 1) } : { width: Math.max(frameC, 1), height: Math.max(frameP, 1) },
    children
  })

  // ---- wrapping layout: lines of items, like text ----
  if (f.layoutWrap === 'WRAP' && !hugP) {
    const frameP = clampSize(f, pAxis, horiz ? f.width : f.height)
    const inner = frameP - pStart - pEnd
    const lineGap = f.counterAxisSpacing ?? 0
    const lines: GNode[][] = []
    let used = 0
    for (const k of flow) {
      // a filling item needs at least its minimum on the line
      const size = grows(k) ? clampSize(k, pAxis, 1) : pOf(k)
      const line = lines[lines.length - 1]
      if (!line || used + gap + size > inner + 0.01) {
        lines.push([k])
        used = size
      } else {
        line.push(k)
        used += gap + size
      }
    }
    const children = new Map<string, { x: number; y: number; width: number; height: number }>()
    const cAlign = f.counterAxisAlignItems ?? 'MIN'
    const align = f.primaryAxisAlignItems ?? 'MIN'
    let cCursor = cStart
    for (const line of lines) {
      const growers = line.filter(grows)
      const fixed = line.reduce((s, k) => s + (grows(k) ? 0 : pOf(k)), 0)
      const gapsN = line.length - 1
      const shares = distribute(growers, inner - fixed - gapsN * gap, pAxis)
      const sizes = line.map((k) => shares.get(k.id) ?? pOf(k))
      const total = sizes.reduce((s, v) => s + v, 0)
      const g = align === 'SPACE_BETWEEN' && !growers.length && gapsN > 0 ? (inner - total) / gapsN : gap
      const free = inner - total - gapsN * g
      // growers stopped by a maximum leave room: the line is then aligned like any other
      const filled = growers.length > 0 && free < 0.01
      let cursor = pStart + (filled || align === 'SPACE_BETWEEN' ? 0 : align === 'CENTER' ? free / 2 : align === 'MAX' ? free : 0)
      const natural = line.filter((k) => !stretches(k))
      const lineC = (natural.length ? natural : line).reduce((m, k) => Math.max(m, cOf(k)), 0)
      line.forEach((k, i) => {
        const c = stretches(k) ? clampSize(k, cAxis, Math.max(1, lineC)) : cOf(k)
        const cPos = cCursor + (cAlign === 'CENTER' ? (lineC - c) / 2 : cAlign === 'MAX' ? lineC - c : 0)
        children.set(k.id, horiz ? { x: cursor, y: cPos, width: sizes[i], height: c } : { x: cPos, y: cursor, width: c, height: sizes[i] })
        cursor += sizes[i] + g
      })
      cCursor += lineC + lineGap
    }
    const contentC = cCursor - (lines.length ? lineGap : 0) + cEnd
    const frameC = clampSize(f, cAxis, hugC ? contentC : horiz ? f.height : f.width)
    return result(frameP, frameC, children)
  }

  // ---- primary axis ----
  const fixedSum = flow.reduce((s, k) => s + (grows(k) ? 0 : pOf(k)), 0)
  const gaps = Math.max(0, flow.length - 1)
  // a hugging frame is as long as its contents, unless its minimum or maximum says otherwise
  const frameP = clampSize(f, pAxis, hugP ? pStart + pEnd + fixedSum + gaps * gap : horiz ? f.width : f.height)
  const inner = frameP - pStart - pEnd
  const growers = flow.filter(grows)
  const shares = distribute(growers, inner - fixedSum - gaps * (between ? 0 : gap), pAxis)
  const sizeP = new Map<string, number>()
  for (const k of flow) sizeP.set(k.id, shares.get(k.id) ?? pOf(k))
  const used = flow.reduce((s, k) => s + sizeP.get(k.id)!, 0)
  if (between) gap = flow.length > 1 ? (inner - used) / (flow.length - 1) : 0
  const free = inner - used - gaps * gap
  const align = f.primaryAxisAlignItems ?? 'MIN'
  // children that fill leave no room; when their maximum stops them the rest is aligned as usual
  const filled = growers.length > 0 && free < 0.01
  let cursor = pStart + (between || filled ? 0 : align === 'CENTER' ? free / 2 : align === 'MAX' ? free : 0)

  // ---- counter axis ----
  let frameC = horiz ? f.height : f.width
  if (hugC) {
    const natural = flow.filter((k) => !stretches(k))
    const src = natural.length ? natural : flow
    frameC = cStart + cEnd + src.reduce((m, k) => Math.max(m, cOf(k)), 0)
  }
  frameC = clampSize(f, cAxis, frameC)
  const innerC = frameC - cStart - cEnd
  const cAlign = f.counterAxisAlignItems ?? 'MIN'

  const children = new Map<string, { x: number; y: number; width: number; height: number }>()
  for (const k of flow) {
    const p = sizeP.get(k.id)!
    const c = stretches(k) ? clampSize(k, cAxis, Math.max(1, innerC)) : cOf(k)
    const cPos = cStart + (cAlign === 'CENTER' ? (innerC - c) / 2 : cAlign === 'MAX' ? innerC - c : 0)
    children.set(k.id, horiz ? { x: cursor, y: cPos, width: p, height: c } : { x: cPos, y: cursor, width: c, height: p })
    cursor += p + gap
  }
  return result(frameP, frameC, children)
}
