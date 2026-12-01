// Prototyping, the model side: which frames are screens, where a presentation starts, and the interactions of a layer.
// A screen is a frame placed on the page itself or directly inside a section, as in Figma.
import type { GNode, Reaction } from '@shared/types'
import { REACTION_EASINGS, REACTION_TRANSITIONS, REACTION_TRIGGERS } from '@shared/types'
import type { Editor } from './editor'
import { uid } from './util'

const isScreen = (ed: Editor, n: GNode | undefined): boolean => {
  // main components and their sets are the library of the document, not screens of it
  if (!n || n.type !== 'FRAME' || n.isComponentSet || n.isComponent) return false
  for (let p = n.parentId ? ed.nodes.get(n.parentId) : undefined; p; p = p.parentId ? ed.nodes.get(p.parentId) : undefined) if (p.type !== 'SECTION') return false
  return true
}

/** the screens of a page in reading order: rows from the top, each row from the left */
export function screensOf(ed: Editor, pageId = ed.currentPageId): string[] {
  const out: string[] = []
  const walk = (parent: string | null) => {
    for (const id of ed.children(parent, pageId)) {
      const n = ed.nodes.get(id)!
      if (!n.visible) continue
      if (n.type === 'SECTION') walk(id)
      else if (isScreen(ed, n)) out.push(id)
    }
  }
  walk(null)
  if (pageId !== ed.currentPageId) return out
  const rects = new Map(out.map((id) => [id, ed.world(id)]))
  const byY = [...out].sort((a, b) => rects.get(a)!.y - rects.get(b)!.y)
  const rows: string[][] = []
  let bottom = -Infinity
  for (const id of byY) {
    const r = rects.get(id)!
    if (!rows.length || r.y >= bottom) {
      rows.push([id])
      bottom = r.y + r.h
    } else {
      rows[rows.length - 1].push(id)
      bottom = Math.max(bottom, r.y + r.h)
    }
  }
  return rows.flatMap((row) => row.sort((a, b) => rects.get(a)!.x - rects.get(b)!.x))
}

/** the screen a layer belongs to (the layer itself when it is one) */
export function screenOf(ed: Editor, id: string | null | undefined): string | null {
  for (let n = id ? ed.nodes.get(id) : undefined; n; n = n.parentId ? ed.nodes.get(n.parentId) : undefined) if (isScreen(ed, n)) return n.id
  return null
}

/** where a presentation of the current page starts: the frame chosen for it, else the first screen */
export function startScreen(ed: Editor): string | null {
  const list = screensOf(ed)
  const chosen = ed.page.prototypeStartId
  return chosen && list.includes(chosen) ? chosen : (list[0] ?? null)
}

export const reactionsOf = (n: GNode | undefined): Reaction[] => n?.reactions ?? []

/** does this transition move frames (and so has a direction) */
export const isDirectional = (t: Reaction['transition']): boolean => !!t && t !== 'INSTANT' && t !== 'DISSOLVE'

/** a reaction as it is stored: only known values, no defaults, nothing an action does not use */
export function cleanReaction(r: Partial<Reaction>): Reaction {
  const trigger = (REACTION_TRIGGERS as readonly string[]).includes(r.trigger ?? '') ? r.trigger! : 'ON_CLICK'
  const action = r.action === 'BACK' || r.action === 'URL' ? r.action : 'NAVIGATE'
  const transition = (REACTION_TRANSITIONS as readonly string[]).includes(r.transition ?? '') && r.transition !== 'INSTANT' ? r.transition : undefined
  const out: Reaction = { id: r.id || uid(), trigger, action }
  if (trigger === 'AFTER_DELAY') out.delay = Math.max(0, Math.round(Number(r.delay) || 800))
  if (action === 'NAVIGATE' && r.destinationId) out.destinationId = r.destinationId
  if (action === 'URL' && r.url) out.url = String(r.url)
  if (action !== 'URL' && transition) {
    out.transition = transition
    if (isDirectional(transition) && r.direction && r.direction !== 'LEFT') out.direction = r.direction
    const duration = Math.round(Number(r.duration))
    if (duration >= 0 && duration !== 300 && Number.isFinite(duration)) out.duration = Math.min(10000, duration)
    if ((REACTION_EASINGS as readonly string[]).includes(r.easing ?? '') && r.easing !== 'EASE_OUT') out.easing = r.easing
  }
  return out
}

export function setReactions(ed: Editor, id: string, list: Partial<Reaction>[]): void {
  const next = list.map(cleanReaction)
  ed.act(() => ed.updateNode(id, { reactions: next.length ? next : undefined }))
}

/**
 * Connect a layer to a screen: a click on it goes there. A layer that already navigates on click is pointed at the
 * new screen instead of getting a second interaction.
 */
export function connect(ed: Editor, fromId: string, screenId: string): void {
  const n = ed.nodes.get(fromId)
  if (!n) return
  const list = reactionsOf(n)
  const i = list.findIndex((r) => r.trigger === 'ON_CLICK' && r.action === 'NAVIGATE')
  setReactions(ed, fromId, i >= 0 ? list.map((r, k) => (k === i ? { ...r, destinationId: screenId } : r)) : [...list, { trigger: 'ON_CLICK', action: 'NAVIGATE', destinationId: screenId }])
}

/** the layers of the current page that navigate somewhere, with the screens they go to (for the arrows on the canvas) */
export function connections(ed: Editor): { from: string; to: string; reaction: Reaction }[] {
  const out: { from: string; to: string; reaction: Reaction }[] = []
  for (const n of ed.nodes.values()) {
    if (!n.reactions || n.pageId !== ed.currentPageId) continue
    for (const r of n.reactions) {
      const to = r.action === 'NAVIGATE' && r.destinationId ? ed.nodes.get(r.destinationId) : undefined
      if (to && to.pageId === n.pageId && to.id !== n.id) out.push({ from: n.id, to: to.id, reaction: r })
    }
  }
  return out
}

/**
 * The layer of a screen that answers a pointer at a point of the canvas: the topmost one under the point that has an
 * interaction with this trigger. Layers without one do not block the layers below, as in Figma.
 */
export function hotspotAt(ed: Editor, screenId: string, x: number, y: number, trigger: Reaction['trigger']): { id: string; reaction: Reaction } | null {
  const cands = ed
    .query({ x: x - 0.5, y: y - 0.5, w: 1, h: 1 })
    .map((id) => ed.nodes.get(id)!)
    .filter((n) => n.reactions?.some((r) => r.trigger === trigger) && (n.id === screenId || ed.isAncestor(screenId, n.id)) && n.visible && !ed.ancestors(n.id).some((a) => !a.visible) && ed.containsPoint(n.id, x, y) && ed.isVisibleThroughClips(n.id, x, y))
  if (!cands.length) return null
  cands.sort((a, b) => (ed.paintOrderKey(a.id) < ed.paintOrderKey(b.id) ? 1 : -1))
  return { id: cands[0].id, reaction: cands[0].reactions!.find((r) => r.trigger === trigger)! }
}

/** every layer of a screen that reacts to the pointer (shown for a moment when a click lands on nothing) */
export function hotspotsOf(ed: Editor, screenId: string): string[] {
  return [screenId, ...ed.descendants(screenId)].filter((id) => {
    const n = ed.nodes.get(id)!
    return n.visible && n.reactions?.some((r) => r.trigger !== 'AFTER_DELAY') && !ed.ancestors(id).some((a) => !a.visible)
  })
}
