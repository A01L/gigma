// Decoder for Figma's native clipboard format (Figma -> Gigma, plain Ctrl+C in Figma).
// Figma puts HTML on the clipboard with a base64 "fig-kiwi" archive:
//   "fig-kiwi" | u32 version | [u32 len | chunk]...   chunk0 = schema, chunk1 = message
// Chunks are raw-deflate (older) or zstd (newer). The schema is embedded, so we decode
// with kiwi-schema and map Figma nodeChanges to Gigma nodes.
import { compileSchema, decodeBinarySchema, ByteBuffer } from 'kiwi-schema'
import { decompress as zstd } from 'fzstd'
import type { BlendMode, ColorStyle, ComponentProp, Effect, GNode, Paint, Reaction, Stroke, RGBA, TextStyle, TextStyleDef } from '@shared/types'
import { BLEND_MODES } from '@shared/types'
import { DEFAULT_TEXT_STYLE } from './text'
import { base64ToBytes, keyBetween, uid } from './util'
import { segsBounds, segsToD, transformSegs, type Seg } from './svgpath'
import { angleOf, type Handles } from './gradient'

async function inflateRaw(data: Uint8Array): Promise<Uint8Array> {
  const ds = new DecompressionStream('deflate-raw')
  const stream = new Blob([data as BlobPart]).stream().pipeThrough(ds)
  return new Uint8Array(await new Response(stream).arrayBuffer())
}

async function unpack(chunk: Uint8Array): Promise<Uint8Array> {
  if (chunk[0] === 0x28 && chunk[1] === 0xb5 && chunk[2] === 0x2f && chunk[3] === 0xfd) return zstd(chunk)
  return inflateRaw(chunk)
}

/* eslint-disable @typescript-eslint/no-explicit-any */
type FigNode = any

const gkey = (g: { sessionID: number; localID: number } | undefined) => (g ? `${g.sessionID}:${g.localID}` : '')

function color(c: any, opacity = 1): RGBA {
  return { r: c?.r ?? 0, g: c?.g ?? 0, b: c?.b ?? 0, a: (c?.a ?? 1) * opacity }
}

const toHex = (b: Uint8Array | number[] | undefined) => (b ? [...b].map((x) => x.toString(16).padStart(2, '0')).join('') : '')

/** Figma file key of the copied data (from the figmeta block), used to fetch images later. */
let currentFileKey: string | undefined

/** Figma's 2x3 paint matrix as numbers, identity when absent */
function matrixOf(t: any): { a: number; b: number; c: number; d: number; e: number; f: number } {
  return { a: t?.m00 ?? 1, c: t?.m01 ?? 0, e: t?.m02 ?? 0, b: t?.m10 ?? 0, d: t?.m11 ?? 1, f: t?.m12 ?? 0 }
}

function paints(list: any[] | undefined, w = 1, h = 1): Paint[] {
  const out: Paint[] = []
  for (const p of list ?? []) {
    if (p.visible === false) continue
    if (p.type === 'SOLID') out.push({ type: 'SOLID', color: color(p.color, p.opacity ?? 1) })
    else if (p.type?.startsWith('GRADIENT') && p.stops?.length) {
      // Figma's paint transform takes the node's unit square into gradient space, where the gradient runs along +x
      // from (0, 0.5) to (1, 0.5). Its inverse gives the three handles in the units of the box.
      const m = matrixOf(p.transform)
      const det = m.a * m.d - m.b * m.c
      const type = p.type === 'GRADIENT_RADIAL' || p.type === 'GRADIENT_ANGULAR' || p.type === 'GRADIENT_DIAMOND' ? p.type : 'GRADIENT_LINEAR'
      const stops = p.stops.map((s: any) => ({ position: s.position ?? 0, color: color(s.color) }))
      const opacity = (p.opacity ?? 1) < 1 ? p.opacity : undefined
      if (Math.abs(det) < 1e-9) {
        out.push({ type, angle: 180, stops, opacity })
        continue
      }
      const inv = (gx: number, gy: number) => ({ x: (m.d * (gx - m.e) - m.c * (gy - m.f)) / det, y: (-m.b * (gx - m.e) + m.a * (gy - m.f)) / det })
      // a linear gradient starts at the left of gradient space; the others are centred in it
      const handles: Handles = type === 'GRADIENT_LINEAR' ? [inv(0, 0.5), inv(1, 0.5), inv(0, 1)] : [inv(0.5, 0.5), inv(1, 0.5), inv(0.5, 1)]
      out.push({ type, handles, angle: angleOf(handles, w, h), stops, opacity })
    }
    else if (p.type === 'IMAGE') {
      // Figma's clipboard carries only the image *reference* (SHA-1 hash), not the bytes.
      // We keep the hash: Figma's hash == SHA-1 of the image bytes == Gigma's blob hash, so once the
      // bytes are fetched (Figma API) or the user drops the same image, it resolves automatically.
      const hash = toHex(p.image?.hash)
      const mode = p.imageScaleMode === 'FIT' ? 'FIT' : p.imageScaleMode === 'STRETCH' ? 'STRETCH' : 'FILL'
      if (!hash) continue
      const paint: Extract<Paint, { type: 'IMAGE' }> = { type: 'IMAGE', imageHash: hash, scaleMode: mode, figmaFileKey: currentFileKey }
      // "Crop" in Figma is a stretched image with a matrix that says which part of the picture the box shows
      if (mode === 'STRETCH' && p.transform) {
        const m = matrixOf(p.transform)
        const identity = Math.abs(m.a - 1) < 1e-6 && Math.abs(m.d - 1) < 1e-6 && Math.abs(m.b) < 1e-6 && Math.abs(m.c) < 1e-6 && Math.abs(m.e) < 1e-6 && Math.abs(m.f) < 1e-6
        if (!identity) paint.transform = [m.a, m.b, m.c, m.d, m.e, m.f]
      }
      out.push(paint)
    }
  }
  return out
}

function effectsOf(list: any[] | undefined): Effect[] {
  const out: Effect[] = []
  for (const e of list ?? []) {
    const visible = e.visible !== false
    if (e.type === 'DROP_SHADOW' || e.type === 'INNER_SHADOW')
      out.push({
        type: e.type,
        color: color(e.color),
        offset: { x: e.offset?.x ?? 0, y: e.offset?.y ?? 0 },
        radius: e.radius ?? 0,
        spread: e.spread ?? 0,
        visible
      })
    else if (e.type === 'FOREGROUND_BLUR' || e.type === 'LAYER_BLUR') out.push({ type: 'LAYER_BLUR', radius: e.radius ?? 0, visible })
    else if (e.type === 'BACKGROUND_BLUR') out.push({ type: 'BACKGROUND_BLUR', radius: e.radius ?? 0, visible })
  }
  return out
}

const WEIGHTS: Record<string, number> = { thin: 100, extralight: 200, light: 300, regular: 400, medium: 500, semibold: 600, bold: 700, extrabold: 800, black: 900 }

function geometryToSegs(blob: Uint8Array): Seg[] {
  const dv = new DataView(blob.buffer, blob.byteOffset, blob.byteLength)
  const segs: Seg[] = []
  let i = 0
  const f = () => {
    const v = dv.getFloat32(i, true)
    i += 4
    return v
  }
  let cx = 0, cy = 0
  while (i < blob.length) {
    const cmd = dv.getUint8(i++)
    if (cmd === 0) segs.push({ c: 'Z', p: [] })
    else if (cmd === 1) segs.push({ c: 'M', p: [(cx = f()), (cy = f())] })
    else if (cmd === 2) segs.push({ c: 'L', p: [(cx = f()), (cy = f())] })
    else if (cmd === 3) {
      const qx = f(), qy = f(), ex = f(), ey = f()
      segs.push({ c: 'C', p: [cx + (2 / 3) * (qx - cx), cy + (2 / 3) * (qy - cy), ex + (2 / 3) * (qx - ex), ey + (2 / 3) * (qy - ey), ex, ey] })
      cx = ex
      cy = ey
    } else if (cmd === 4) {
      const p = [f(), f(), f(), f(), f(), f()]
      segs.push({ c: 'C', p })
      cx = p[4]
      cy = p[5]
    } else break
  }
  return segs
}

/**
 * Figma "vector network" blob (what the pen tool edits):
 *   u32 vertexCount, u32 segmentCount, u32 regionCount
 *   vertices: { u32 style, f32 x, f32 y }
 *   segments: { u32 style, u32 start, f32 t0x, f32 t0y, u32 end, f32 t1x, f32 t1y }  (tangents are relative)
 *   regions:  { u32 style|winding, u32 loopCount, loops: { u32 n, u32 segIndex[n] } }
 * Regions define fillable loops; without regions we stroke every segment as an open path.
 */
export function vectorNetworkToSegs(blob: Uint8Array): { segs: Seg[]; evenOdd: boolean; closed: boolean } | null {
  try {
    const dv = new DataView(blob.buffer, blob.byteOffset, blob.byteLength)
    let o = 0
    const u32 = () => {
      const v = dv.getUint32(o, true)
      o += 4
      return v
    }
    const f32 = () => {
      const v = dv.getFloat32(o, true)
      o += 4
      return v
    }
    const vc = u32()
    const sc = u32()
    const rc = u32()
    if (vc > 1e6 || sc > 1e6 || rc > 1e5) return null
    const V: { x: number; y: number }[] = []
    for (let i = 0; i < vc; i++) {
      u32()
      V.push({ x: f32(), y: f32() })
    }
    const S: { a: number; t0x: number; t0y: number; b: number; t1x: number; t1y: number }[] = []
    for (let i = 0; i < sc; i++) {
      u32()
      const a = u32()
      const t0x = f32()
      const t0y = f32()
      const b = u32()
      const t1x = f32()
      const t1y = f32()
      S.push({ a, t0x, t0y, b, t1x, t1y })
    }
    const segTo = (s: (typeof S)[number], reverse: boolean): Seg => {
      const [p, q, tp, tq] = reverse
        ? [V[s.b], V[s.a], { x: s.t1x, y: s.t1y }, { x: s.t0x, y: s.t0y }]
        : [V[s.a], V[s.b], { x: s.t0x, y: s.t0y }, { x: s.t1x, y: s.t1y }]
      if (!tp.x && !tp.y && !tq.x && !tq.y) return { c: 'L', p: [q.x, q.y] }
      return { c: 'C', p: [p.x + tp.x, p.y + tp.y, q.x + tq.x, q.y + tq.y, q.x, q.y] }
    }
    const out: Seg[] = []
    let evenOdd = false
    if (rc > 0) {
      for (let r = 0; r < rc; r++) {
        const style = u32()
        if (!(style & 1)) evenOdd = true // low bit: 1 = nonzero, 0 = evenodd
        const loops = u32()
        for (let l = 0; l < loops; l++) {
          const n = u32()
          const idx: number[] = []
          for (let k = 0; k < n; k++) idx.push(u32())
          // walk the loop, orienting each segment so it continues from the previous end vertex
          let cur = -1
          idx.forEach((si, k) => {
            const s = S[si]
            if (!s) return
            let reverse = false
            if (k === 0) {
              const next = S[idx[1]]
              reverse = !!next && (s.a === next.a || s.a === next.b) && !(s.b === next.a || s.b === next.b)
              const start = reverse ? V[s.b] : V[s.a]
              out.push({ c: 'M', p: [start.x, start.y] })
              cur = reverse ? s.b : s.a
            } else reverse = s.b === cur && s.a !== cur
            out.push(segTo(s, reverse))
            cur = reverse ? s.a : s.b
          })
          out.push({ c: 'Z', p: [] })
        }
      }
      return { segs: out, evenOdd, closed: true }
    }
    // no regions: chain segments into open polylines
    let last = -1
    for (const s of S) {
      if (s.a !== last) out.push({ c: 'M', p: [V[s.a].x, V[s.a].y] })
      out.push(segTo(s, false))
      last = s.b
    }
    return { segs: out, evenOdd: false, closed: false }
  } catch {
    return null
  }
}

function textStyleOf(f: FigNode): TextStyle {
  const style = String(f.fontName?.style ?? 'Regular').toLowerCase().replace(/[\s-]/g, '')
  const lh = f.lineHeight
  return {
    ...DEFAULT_TEXT_STYLE,
    fontFamily: f.fontName?.family ?? 'Inter',
    fontSize: f.fontSize ?? 16,
    fontWeight: WEIGHTS[style.replace('italic', '')] ?? 400,
    italic: style.includes('italic') || undefined,
    align: f.textAlignHorizontal === 'CENTER' ? 'CENTER' : f.textAlignHorizontal === 'RIGHT' ? 'RIGHT' : f.textAlignHorizontal === 'JUSTIFIED' ? 'JUSTIFIED' : 'LEFT',
    verticalAlign: f.textAlignVertical === 'CENTER' ? 'CENTER' : f.textAlignVertical === 'BOTTOM' ? 'BOTTOM' : undefined,
    // Figma "Auto" line height arrives as 100% RAW/PERCENT; keep Auto in that case
    lineHeight: lh?.units === 'PIXELS' ? lh.value : undefined,
    lineHeightPercent: lh?.units === 'PERCENT' && lh.value !== 100 ? lh.value : lh?.units === 'RAW' && lh.value !== 1 ? lh.value * 100 : undefined,
    letterSpacing: f.letterSpacing?.units === 'PIXELS' ? f.letterSpacing.value : undefined,
    letterSpacingPercent: f.letterSpacing?.units === 'PERCENT' && f.letterSpacing.value ? f.letterSpacing.value : undefined,
    decoration: f.textDecoration === 'UNDERLINE' ? 'UNDERLINE' : f.textDecoration === 'STRIKETHROUGH' ? 'STRIKETHROUGH' : undefined,
    textCase: f.textCase === 'UPPER' ? 'UPPER' : f.textCase === 'LOWER' ? 'LOWER' : f.textCase === 'TITLE' ? 'TITLE' : undefined,
    paragraphSpacing: f.paragraphSpacing || undefined,
    truncate: f.textTruncation === 'ENDING' || undefined,
    verticalTrim: f.leadingTrim === 'CAP_HEIGHT' ? 'CAP_HEIGHT' : undefined,
    wrapStyle: f.textWrapStyle === 'BALANCE' || f.textWrapStyle === 'BALANCED' ? 'BALANCED' : undefined
  }
}

/** a prototype interaction of Figma -> a reaction (null for what Gigma has no counterpart of: overlays, scrolling, variables…) */
function reactionOf(it: any, idOf: Map<string, string>): Reaction | null {
  const ev = String(it?.event?.interactionType ?? '')
  const act = (it?.actions ?? [])[0]
  if (!act) return null
  const trigger: Reaction['trigger'] | null = ev === 'ON_CLICK' ? 'ON_CLICK' : ev === 'ON_HOVER' || ev === 'MOUSE_ENTER' ? 'ON_HOVER' : ev === 'ON_PRESS' || ev === 'MOUSE_DOWN' ? 'ON_PRESS' : ev === 'AFTER_TIMEOUT' ? 'AFTER_DELAY' : null
  if (!trigger) return null
  const conn = String(act.connectionType ?? '')
  const out: Reaction = { id: uid(), trigger, action: 'NAVIGATE' }
  if (trigger === 'AFTER_DELAY') out.delay = Math.round((it.event.transitionTimeout ?? 0.8) * 1000)
  if (conn === 'BACK') out.action = 'BACK'
  else if (conn === 'URL') {
    out.action = 'URL'
    out.url = String(act.connectionURL ?? '')
    return out.url ? out : null
  } else {
    const nav = String(act.navigationType ?? 'NAVIGATE')
    const dest = idOf.get(gkey(act.transitionNodeID))
    if (conn !== 'INTERNAL_NODE' || nav !== 'NAVIGATE' || !dest) return null
    out.destinationId = dest
  }
  // "MOVE_FROM_RIGHT" = the new frame comes in from the right, so it travels to the left
  const tr = String(act.transitionType ?? 'INSTANT_TRANSITION')
  const kind: Reaction['transition'] = tr === 'DISSOLVE' ? 'DISSOLVE' : tr.startsWith('MOVE_OUT') ? 'MOVE_OUT' : tr.startsWith('SLIDE_OUT') ? 'SLIDE_OUT' : tr.startsWith('MOVE') ? 'MOVE_IN' : tr.startsWith('PUSH') ? 'PUSH' : tr.startsWith('SLIDE') ? 'SLIDE_IN' : tr === 'SMART_ANIMATE' ? 'DISSOLVE' : undefined
  if (kind) {
    out.transition = kind
    const m = /_(FROM|TO)_(LEFT|RIGHT|TOP|BOTTOM)$/.exec(tr)
    if (m) {
      const opposite = { LEFT: 'RIGHT', RIGHT: 'LEFT', TOP: 'BOTTOM', BOTTOM: 'TOP' } as const
      const dir = m[1] === 'FROM' ? opposite[m[2] as keyof typeof opposite] : (m[2] as Reaction['direction'])
      if (dir !== 'LEFT') out.direction = dir
    }
    const ms = Math.round((act.transitionDuration ?? 0.3) * 1000)
    if (ms !== 300) out.duration = ms
    const ease = String(act.easingType ?? '')
    const easing: Reaction['easing'] = ease === 'LINEAR' ? 'LINEAR' : ease.startsWith('INOUT') || ease === 'IN_AND_OUT_CUBIC' ? 'EASE_IN_OUT' : ease.startsWith('IN_') || ease === 'IN_CUBIC' ? 'EASE_IN' : undefined
    if (easing) out.easing = easing
  }
  return out
}

/** an override Figma keeps on an instance: which layer of the component (a path through nested instances) and what it changes */
export interface FigmaOverride {
  /** the instance, by its id in `nodes` / `library` */
  instance: string
  /** ids of layers of main components: the layer inside the component of the instance, then inside the nested one… */
  path: string[]
  patch: Partial<Pick<GNode, 'characters' | 'fills' | 'visible' | 'opacity'>>
}
/** everything a Figma clipboard holds */
export interface FigmaPaste {
  /** the copied layers */
  nodes: GNode[]
  /** main components the copied instances need and that were not copied themselves (Figma sends them along, out of sight) */
  library: GNode[]
  colorStyles: ColorStyle[]
  textStyles: TextStyleDef[]
  overrides: FigmaOverride[]
}

export async function decodeFigmaClipboard(html: string): Promise<GNode[] | null> {
  const r = await decodeFigma(html)
  // callers that only want the layers: instances without their components are plain frames
  return r ? r.nodes.map((n) => (n.componentId && !r.nodes.some((m) => m.id === n.componentId) ? { ...n, componentId: undefined, propValues: undefined } : n)) : null
}

export async function decodeFigma(html: string): Promise<FigmaPaste | null> {
  const m = /\(figma\)([A-Za-z0-9+/=\s]+)\(\/figma\)/.exec(html)
  if (!m) return null
  currentFileKey = undefined
  const meta = /\(figmeta\)([A-Za-z0-9+/=\s]+)\(\/figmeta\)/.exec(html)
  if (meta) {
    try {
      currentFileKey = JSON.parse(new TextDecoder().decode(base64ToBytes(meta[1].replace(/\s/g, '')))).fileKey
    } catch {
      /* ignore */
    }
  }
  const bytes = base64ToBytes(m[1].replace(/\s/g, ''))
  const header = new TextDecoder().decode(bytes.subarray(0, 8))
  if (header !== 'fig-kiwi') return null
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  let off = 12
  const chunks: Uint8Array[] = []
  while (off + 4 <= bytes.length) {
    const len = dv.getUint32(off, true)
    off += 4
    chunks.push(bytes.subarray(off, off + len))
    off += len
  }
  if (chunks.length < 2) return null
  const schema = compileSchema(decodeBinarySchema(new ByteBuffer(await unpack(chunks[0])))) as any
  const msg = schema.decodeMessage(new ByteBuffer(await unpack(chunks[1])))
  const blobs: Uint8Array[] = (msg.blobs ?? []).map((b: any) => b.bytes)
  const changes: FigNode[] = msg.nodeChanges ?? []

  const byKey = new Map<string, FigNode>()
  for (const n of changes) byKey.set(gkey(n.guid), n)
  const SKIP = new Set(['DOCUMENT', 'CANVAS'])
  // shared styles travel as nodes of their own (a rectangle that carries the fill, a text that carries the font):
  // they become styles of the document, never layers
  const isStyle = (n: FigNode) => typeof n.styleType === 'string' && n.styleType !== 'NONE'
  const fileKey = currentFileKey ?? 'local'
  const styleId = (n: FigNode) => 'figma:' + (typeof n.key === 'string' && n.key ? n.key : fileKey + ':' + gkey(n.guid))
  const colorStyles: ColorStyle[] = []
  const textStyles: TextStyleDef[] = []
  const styleByGuid = new Map<string, FigNode>()
  const styleByAsset = new Map<string, FigNode>()
  for (const n of changes) {
    if (!isStyle(n)) continue
    styleByGuid.set(gkey(n.guid), n)
    if (typeof n.key === 'string' && n.key) styleByAsset.set(n.key, n)
    if (n.styleType === 'FILL') {
      const solid = paints(n.fillPaints).find((x) => x.type === 'SOLID')
      if (solid && solid.type === 'SOLID') colorStyles.push({ id: styleId(n), name: n.name ?? 'Style', color: solid.color })
    } else if (n.styleType === 'TEXT') textStyles.push({ id: styleId(n), name: n.name ?? 'Style', style: textStyleOf(n) })
  }
  /** the style node a layer points at with one of its style fields (newer files: styleIdFor…, older: inherit…StyleID) */
  const styleRef = (ref: any, legacy: any): FigNode | undefined => {
    const byGuid = styleByGuid.get(gkey(ref?.guid)) ?? styleByGuid.get(gkey(legacy))
    return byGuid ?? (ref?.assetRef?.key ? styleByAsset.get(ref.assetRef.key) : undefined)
  }
  const sameColor = (a: RGBA, b: RGBA) => Math.abs(a.r - b.r) + Math.abs(a.g - b.g) + Math.abs(a.b - b.b) + Math.abs(a.a - b.a) < 0.004
  const idOf = new Map<string, string>()
  for (const n of changes) if (!SKIP.has(n.type) && !isStyle(n)) idOf.set(gkey(n.guid), uid())
  // Figma's hidden page: the main components of copied instances that were not copied themselves
  const hidden = new Set<string>()
  for (const n of changes) if (n.type === 'CANVAS' && n.internalOnly) hidden.add(gkey(n.guid))
  const inLibrary = (n: FigNode): boolean => {
    for (let p = n, guard = 0; p && guard < 64; p = byKey.get(gkey(p.parentIndex?.guid)), guard++) if (hidden.has(gkey(p.parentIndex?.guid))) return true
    return false
  }
  // layers inside a component are named in overrides by their override key when they have one
  const byOverrideKey = new Map<string, string>()
  for (const n of changes) if (n.overrideKey) byOverrideKey.set(gkey(n.overrideKey), gkey(n.guid))
  const layerId = (g: any): string | undefined => idOf.get(byOverrideKey.get(gkey(g)) ?? gkey(g))
  const isSymbol = (n: FigNode | undefined) => n?.type === 'SYMBOL' || n?.type === 'COMPONENT'
  const inSymbol = (n: FigNode): boolean => {
    for (let p = n, guard = 0; p && guard < 64; p = byKey.get(gkey(p.parentIndex?.guid)), guard++) if (isSymbol(p) || p.isStateGroup) return true
    return false
  }
  const propIds = new Map<string, string>()
  const propId = (g: any): string => {
    const k = gkey(g)
    let v = propIds.get(k)
    if (!v) propIds.set(k, (v = uid()))
    return v
  }
  const overrides: FigmaOverride[] = []
  const library: GNode[] = []

  // order siblings by Figma's fractional position
  const sorted = changes
    .filter((n) => !SKIP.has(n.type) && !isStyle(n))
    .sort((a, b) => ((a.parentIndex?.position ?? '') < (b.parentIndex?.position ?? '') ? -1 : 1))

  const out: GNode[] = []
  const lastOrder = new Map<string, string | null>()
  for (const f of sorted) {
    const k = gkey(f.guid)
    const pk = gkey(f.parentIndex?.guid)
    const parentId = idOf.get(pk) ?? null
    const prev = lastOrder.get(parentId ?? '') ?? null
    const order = keyBetween(prev, null)
    lastOrder.set(parentId ?? '', order)
    const t = f.transform ?? { m02: 0, m12: 0 }
    const w = f.size?.x ?? 1
    const h = f.size?.y ?? 1
    let type: GNode['type']
    switch (f.type) {
      case 'SECTION':
        type = 'SECTION'
        break
      case 'FRAME':
      case 'INSTANCE':
      case 'SYMBOL':
      case 'COMPONENT':
      case 'COMPONENT_SET':
        type = f.resizeToFit ? 'GROUP' : 'FRAME'
        break
      case 'GROUP':
      case 'BOOLEAN_OPERATION':
        type = 'GROUP'
        break
      case 'RECTANGLE':
      case 'ROUNDED_RECTANGLE':
        type = 'RECTANGLE'
        break
      case 'ELLIPSE':
        type = 'ELLIPSE'
        break
      case 'TEXT':
        type = 'TEXT'
        break
      default:
        type = 'VECTOR'
    }
    const strokes: Stroke[] = paints(f.strokePaints, w, h)
      .filter((p): p is Extract<Paint, { type: 'SOLID' }> => p.type === 'SOLID')
      .map((p) => ({ color: p.color, weight: f.strokeWeight ?? 1, align: f.strokeAlign ?? 'INSIDE' }))
    const n: GNode = {
      id: idOf.get(k)!,
      type,
      name: f.name ?? type,
      parentId,
      pageId: '',
      order,
      x: t.m02 ?? 0,
      y: t.m12 ?? 0,
      width: w,
      height: h,
      opacity: f.opacity ?? 1,
      visible: f.visible !== false,
      locked: !!f.locked,
      fills: paints(f.fillPaints, w, h),
      strokes,
      cornerRadius: f.cornerRadius || undefined,
      clipsContent: type === 'FRAME' ? !f.frameMaskDisabled : undefined
    }
    // independent corner radii
    const cr = [f.rectangleTopLeftCornerRadius, f.rectangleTopRightCornerRadius, f.rectangleBottomRightCornerRadius, f.rectangleBottomLeftCornerRadius]
    if (f.rectangleCornerRadiiIndependent && cr.some((v) => v)) {
      n.cornerRadii = cr.map((v) => v ?? 0) as [number, number, number, number]
      n.cornerRadius = undefined
    }
    // rotation: Figma stores a 2x3 matrix whose origin is the rotated top-left corner.
    // Gigma rotates around the center, so recover the unrotated box from the transformed center.
    const m00 = t.m00 ?? 1
    const m01 = t.m01 ?? 0
    const m10 = t.m10 ?? 0
    const m11 = t.m11 ?? 1
    if (Math.abs(m10) > 1e-6 || Math.abs(m01) > 1e-6 || m00 < 0 || m11 < 0) {
      const cx = (t.m02 ?? 0) + (m00 * w) / 2 + (m01 * h) / 2
      const cy = (t.m12 ?? 0) + (m10 * w) / 2 + (m11 * h) / 2
      n.x = cx - w / 2
      n.y = cy - h / 2
      const det = m00 * m11 - m01 * m10
      if (det < 0) n.flipY = true // mirrored: treat as vertical flip + rotation
      const ang = (Math.atan2(m10, m00) * 180) / Math.PI // clockwise on screen
      const rot = Math.round(-ang * 100) / 100
      if (rot) n.rotation = rot
    }
    if (type === 'TEXT') {
      n.characters = f.textData?.characters ?? ''
      n.textStyle = textStyleOf(f)
      n.textAutoResize = f.textAutoResize === 'WIDTH_AND_HEIGHT' ? 'WIDTH_AND_HEIGHT' : f.textAutoResize === 'HEIGHT' ? 'HEIGHT' : 'NONE'
    }
    // Union / Subtract / Intersect / Exclude: a boolean group, drawn as one shape made of its children (which stay editable)
    if (f.type === 'BOOLEAN_OPERATION') {
      const op = String(f.booleanOperation ?? 'UNION')
      n.booleanOperation = op === 'SUBTRACT' ? 'SUBTRACT' : op === 'INTERSECT' ? 'INTERSECT' : op === 'XOR' || op === 'EXCLUDE' ? 'EXCLUDE' : 'UNION'
    }
    if (f.mask || f.isMask) n.isMask = true
    // blend mode (PASS_THROUGH / NORMAL = default)
    if (typeof f.blendMode === 'string' && (BLEND_MODES as readonly string[]).includes(f.blendMode) && f.blendMode !== 'NORMAL') n.blendMode = f.blendMode as BlendMode
    // auto layout (Figma calls it "stack" internally)
    if (type === 'FRAME' && (f.stackMode === 'HORIZONTAL' || f.stackMode === 'VERTICAL')) {
      n.layoutMode = f.stackMode
      n.itemSpacing = f.stackSpacing ?? 0
      n.paddingLeft = f.stackHorizontalPadding ?? f.stackPadding ?? 0
      n.paddingTop = f.stackVerticalPadding ?? f.stackPadding ?? 0
      n.paddingRight = f.stackPaddingRight ?? n.paddingLeft
      n.paddingBottom = f.stackPaddingBottom ?? n.paddingTop
      const al = (v: unknown) => (v === 'CENTER' ? 'CENTER' : v === 'MAX' ? 'MAX' : 'MIN')
      n.primaryAxisAlignItems = String(f.stackPrimaryAlignItems ?? f.stackJustify ?? '').startsWith('SPACE') ? 'SPACE_BETWEEN' : al(f.stackPrimaryAlignItems ?? f.stackJustify)
      n.counterAxisAlignItems = al(f.stackCounterAlignItems ?? f.stackCounterAlign)
      const hug = (v: unknown) => (typeof v === 'string' && v.startsWith('RESIZE_TO_FIT') ? 'AUTO' : 'FIXED')
      // older files have no explicit sizing: hugging was the default
      n.primaryAxisSizingMode = f.stackPrimarySizing === undefined ? 'AUTO' : hug(f.stackPrimarySizing)
      n.counterAxisSizingMode = hug(f.stackCounterSizing)
    }
    if (n.layoutMode && f.stackWrap === 'WRAP') {
      n.layoutWrap = 'WRAP'
      n.counterAxisSpacing = f.stackCounterSpacing ?? 0
    }
    // constraints (MIN / MIN is the default and is not stored)
    const cons = (v: unknown) => (v === 'CENTER' || v === 'MAX' || v === 'STRETCH' || v === 'SCALE' ? v : 'MIN')
    const ch = cons(f.horizontalConstraint)
    const cv = cons(f.verticalConstraint)
    if (ch !== 'MIN' || cv !== 'MIN') n.constraints = { horizontal: ch, vertical: cv }
    if (f.stackChildPrimaryGrow) n.layoutGrow = 1
    if (f.stackChildAlignSelf === 'STRETCH') n.layoutAlign = 'STRETCH'
    if (f.stackPositioning === 'ABSOLUTE') n.layoutPositioning = 'ABSOLUTE'
    const fx = effectsOf(f.effects)
    if (fx.length) n.effects = fx
    // minimum and maximum sizes of auto layout
    const limit = (v: any, k: 'x' | 'y'): number | undefined => {
      const x = v?.value?.[k] ?? v?.[k]
      return typeof x === 'number' && Number.isFinite(x) && x > 0 ? x : undefined
    }
    for (const [key, src, k] of [['minWidth', f.minSize, 'x'], ['minHeight', f.minSize, 'y'], ['maxWidth', f.maxSize, 'x'], ['maxHeight', f.maxSize, 'y']] as const) {
      const v = limit(src, k)
      if (v !== undefined) n[key] = v
    }
    // shared styles: the layer is linked when it still looks like its style
    const fillStyle = styleRef(f.styleIdForFill, f.inheritFillStyleID)
    const topSolid = [...n.fills].reverse().find((x) => x.type === 'SOLID')
    const fillDef = fillStyle ? colorStyles.find((s) => s.id === styleId(fillStyle)) : undefined
    if (fillDef && topSolid?.type === 'SOLID' && sameColor(topSolid.color, fillDef.color)) n.fillStyleId = fillDef.id
    const strokeStyle = styleRef(f.styleIdForStrokeFill, f.inheritFillStyleIDForStroke)
    const strokeDef = strokeStyle ? colorStyles.find((s) => s.id === styleId(strokeStyle)) : undefined
    if (strokeDef && n.strokes[0] && sameColor(n.strokes[0].color, strokeDef.color)) n.strokeStyleId = strokeDef.id
    if (type === 'TEXT') {
      const textStyle = styleRef(f.styleIdForText, f.inheritTextStyleID)
      const textDef = textStyle ? textStyles.find((s) => s.id === styleId(textStyle)) : undefined
      // alignment belongs to the layer in Figma, not to the style
      if (textDef) {
        const own = { ...n.textStyle!, align: textDef.style.align, verticalAlign: textDef.style.verticalAlign }
        if (JSON.stringify(own) === JSON.stringify(textDef.style)) n.textStyleId = textDef.id
      }
    }
    // components: a main component, a set of variants, an instance with the values of its properties
    const symbol = isSymbol(f)
    if ((symbol || f.isStateGroup) && type === 'FRAME') {
      if (symbol) n.isComponent = true
      else n.isComponentSet = true
      const defs: ComponentProp[] = []
      for (const d of f.componentPropDefs ?? []) {
        const t = String(d.type ?? '')
        const kind: ComponentProp['type'] | null = t === 'BOOL' || t === 'BOOLEAN' ? 'BOOLEAN' : t === 'TEXT' ? 'TEXT' : t === 'INSTANCE_SWAP' ? 'INSTANCE_SWAP' : null
        if (kind && d.id) defs.push({ id: propId(d.id), name: String(d.name ?? kind).replace(/#\d+:\d+$/, ''), type: kind })
      }
      if (defs.length) n.componentProps = defs
    }
    if (inSymbol(f) || symbol || f.isStateGroup) n.figmaKey = (symbol && typeof f.key === 'string' && f.key ? f.key : fileKey + ':' + k)
    if (!symbol && Array.isArray(f.componentPropRefs) && inSymbol(f)) {
      const refs: NonNullable<GNode['propRefs']> = {}
      for (const r of f.componentPropRefs) {
        const field = String(r.componentPropNodeField ?? '')
        if (!r.defID) continue
        if (field === 'VISIBLE') refs.visible = propId(r.defID)
        else if (field === 'TEXT_DATA' && type === 'TEXT') refs.characters = propId(r.defID)
        else if (field === 'OVERRIDDEN_SYMBOL_ID' && f.type === 'INSTANCE') refs.swap = propId(r.defID)
      }
      if (Object.keys(refs).length) n.propRefs = refs
    }
    if (f.type === 'INSTANCE' && type === 'FRAME') {
      const main = idOf.get(gkey(f.overriddenSymbolID ?? f.symbolData?.symbolID))
      if (main && isSymbol(byKey.get(gkey(f.overriddenSymbolID ?? f.symbolData?.symbolID)))) {
        n.componentId = main
        const values: Record<string, boolean | string> = {}
        for (const a of f.componentPropAssignments ?? []) {
          if (!a.defID) continue
          const v = a.value ?? {}
          if (typeof v.boolValue === 'boolean') values[propId(a.defID)] = v.boolValue
          else if (typeof v.textValue?.characters === 'string') values[propId(a.defID)] = v.textValue.characters
          else if (v.guidValue && idOf.get(gkey(v.guidValue))) values[propId(a.defID)] = idOf.get(gkey(v.guidValue))!
        }
        if (Object.keys(values).length) n.propValues = values
        for (const o of f.symbolData?.symbolOverrides ?? []) {
          const path = (o.guidPath?.guids ?? []).map((g: any) => layerId(g))
          if (!path.length || path.some((x: string | undefined) => !x)) continue
          const patch: FigmaOverride['patch'] = {}
          if (typeof o.textData?.characters === 'string') patch.characters = o.textData.characters
          if (Array.isArray(o.fillPaints)) patch.fills = paints(o.fillPaints, o.size?.x ?? 1, o.size?.y ?? 1)
          if (typeof o.visible === 'boolean') patch.visible = o.visible
          if (typeof o.opacity === 'number') patch.opacity = o.opacity
          if (Object.keys(patch).length) overrides.push({ instance: n.id, path, patch })
        }
      }
    }
    // prototype interactions (resolved below, when every frame has its id)
    if (Array.isArray(f.prototypeInteractions) && f.prototypeInteractions.length) {
      const list = f.prototypeInteractions.map((it: any) => reactionOf(it, idOf)).filter(Boolean) as Reaction[]
      if (list.length) n.reactions = list
    }
    if (type === 'VECTOR') {
      // 1) precomputed fill outline (node-local coordinates)
      const segs: Seg[] = []
      for (const g of f.fillGeometry ?? []) if (blobs[g.commandsBlob]) segs.push(...geometryToSegs(blobs[g.commandsBlob]))
      let fillRule: 'nonzero' | 'evenodd' = f.fillGeometry?.[0]?.windingRule === 'ODD' ? 'evenodd' : 'nonzero'
      // 2) pen-tool shapes often only carry the editable vector network
      if (!segs.length && f.vectorData?.vectorNetworkBlob !== undefined && blobs[f.vectorData.vectorNetworkBlob]) {
        const net = vectorNetworkToSegs(blobs[f.vectorData.vectorNetworkBlob])
        if (net) {
          const ns = f.vectorData.normalizedSize ?? { x: w, y: h }
          const sx = ns.x ? w / ns.x : 1
          const sy = ns.y ? h / ns.y : 1
          segs.push(...transformSegs(net.segs, [sx, 0, 0, sy, 0, 0]))
          if (net.evenOdd) fillRule = 'evenodd'
          if (!net.closed && !n.strokes.length && n.fills.length) {
            // open path with only a fill: Figma still fills it; keep as is
          }
        }
      }
      // 3) last resort: stroke outline geometry, drawn as a filled shape in the stroke colour
      if (!segs.length) {
        for (const g of f.strokeGeometry ?? []) if (blobs[g.commandsBlob]) segs.push(...geometryToSegs(blobs[g.commandsBlob]))
        if (segs.length) {
          n.fills = strokes.map((s) => ({ type: 'SOLID' as const, color: s.color }))
          n.strokes = []
        }
      }
      if (segs.length) {
        n.path = segsToD(segs)
        n.pathBox = { w: w || segsBounds(segs).w || 1, h: h || segsBounds(segs).h || 1 }
        n.fillRule = fillRule
      } else {
        n.type = 'RECTANGLE'
      }
    }
    ;(inLibrary(f) ? library : out).push(n)
  }
  const all = [...out, ...library]
  const known = new Map(all.map((n) => [n.id, n]))
  // the properties of a variant belong to its set
  for (const n of all) {
    const set = n.isComponent && n.parentId ? known.get(n.parentId) : undefined
    if (set?.isComponentSet && n.componentProps) {
      set.componentProps = [...(set.componentProps ?? []), ...n.componentProps.filter((d) => !(set.componentProps ?? []).some((x) => x.id === d.id))]
      n.componentProps = undefined
    }
  }
  // what an instance itself shows differently from its main component (its own paint, its own interactions) is an
  // override: without the mark the first sync with the component would take it away
  for (const n of all) {
    const main = n.componentId ? known.get(n.componentId) : undefined
    if (!main) continue
    const own = (['fills', 'strokes', 'effects', 'opacity', 'visible', 'blendMode', 'reactions'] as const).filter((k) => JSON.stringify(n[k]) !== JSON.stringify(main[k]))
    if (own.length) n.overrides = own
  }
  // an instance gets its layers from its main component: whatever came as its children would be there twice
  const underInstance = (n: GNode): boolean => {
    for (let p = n.parentId ? known.get(n.parentId) : undefined; p; p = p.parentId ? known.get(p.parentId) : undefined) if (p.componentId) return true
    return false
  }
  for (const list of [out, library]) for (let i = list.length - 1; i >= 0; i--) if (underInstance(list[i])) list.splice(i, 1)
  // the starting value of an interaction's destination that was not copied is gone
  for (const n of all) if (n.reactions) n.reactions = n.reactions.filter((r) => r.action !== 'NAVIGATE' || (r.destinationId && known.has(r.destinationId)))
  // in Figma a shape counts in a boolean operation whatever it is painted with; here a shape with no fill has no area,
  // so the unpainted operands get the paint of their operation (operands are never drawn themselves)
  for (const n of all) {
    const parent = n.parentId ? known.get(n.parentId) : undefined
    if (!parent?.booleanOperation || n.type === 'GROUP' || n.type === 'TEXT') continue
    if (!n.fills.some((p) => p.visible !== false)) n.fills = parent.fills.length ? structuredClone(parent.fills) : [{ type: 'SOLID', color: { r: 0.85, g: 0.85, b: 0.85, a: 1 } }]
  }
  if (!out.length) {
    // only components were copied and Figma filed them all on its hidden page: they are the paste
    if (!library.length) return null
    out.push(...library.splice(0))
  }
  return { nodes: out, library, colorStyles, textStyles, overrides }
}
