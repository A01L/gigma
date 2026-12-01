// Built-in MCP server. Listens ONLY on 127.0.0.1 (Streamable HTTP, stateless).
// Every tool is a thin wrapper over the editor command bus (src/shared/commands.ts),
// so AI edits are regular undoable operations and show up live on the canvas.
//
// Clients:
//  - Streamable-HTTP capable clients: http://127.0.0.1:<port>/mcp
//  - stdio-only clients (Claude Desktop): bin/gigma-mcp.cjs proxies stdio <-> HTTP
import http from 'node:http'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { z } from 'zod'
import type { CommandName } from '../shared/commands'
import type { McpLevel } from '../shared/api'

/** client = name of the AI client that sent the call (shown next to its cursor on the canvas) */
export type RunCommand = (name: CommandName, args: Record<string, unknown>, client?: string) => Promise<unknown>

/** "claude-code" / "codex-mcp-client" / … as a short nickname */
function nickname(raw: string): string {
  const known: [RegExp, string][] = [[/claude/i, 'Claude'], [/codex/i, 'Codex'], [/chatgpt|openai/i, 'ChatGPT'], [/cursor/i, 'Cursor'], [/gemini/i, 'Gemini'], [/copilot|vscode|visual studio/i, 'Copilot'], [/windsurf/i, 'Windsurf'], [/cline/i, 'Cline'], [/zed/i, 'Zed'], [/opencode/i, 'opencode']]
  const hit = known.find(([re]) => re.test(raw))
  if (hit) return hit[1]
  const s = raw.replace(/[-_/]?(mcp|client|node|undici|python|httpx)\b.*$/i, '').replace(/\/.*$/, '').trim().slice(0, 24)
  return s ? s[0].toUpperCase() + s.slice(1) : 'AI'
}
/** the client introduces itself once (initialize); later requests are separate, so remember who spoke last */
let lastClient = ''

const color = z.string().describe('Hex color, e.g. "#FF5733" or "#FF573380" (with alpha)')
const parent = z.string().optional().describe('Parent frame/group id. Omit to place on the page root.')
/** Figma-style typography options shared by create_text and update_node */
const typographyShape = {
  italic: z.boolean().optional(),
  verticalAlign: z.enum(['TOP', 'CENTER', 'BOTTOM']).optional().describe('Vertical alignment inside a fixed-size text box'),
  decoration: z.enum(['NONE', 'UNDERLINE', 'STRIKETHROUGH']).optional(),
  textCase: z.enum(['ORIGINAL', 'UPPER', 'LOWER', 'TITLE']).optional(),
  lineHeightPercent: z.number().min(0).optional().describe('Line height in % of font size (overrides lineHeight)'),
  letterSpacingPercent: z.number().optional().describe('Letter spacing in % of font size, e.g. -2'),
  paragraphSpacing: z.number().min(0).optional(),
  listStyle: z.enum(['NONE', 'BULLET', 'NUMBER']).optional(),
  truncate: z.boolean().optional().describe('Fixed-size text ends with "…" when it overflows'),
  verticalTrim: z.enum(['STANDARD', 'CAP_HEIGHT']).optional().describe('CAP_HEIGHT = tight box from cap height to baseline'),
  wrapStyle: z.enum(['AUTO', 'BALANCED']).optional().describe('BALANCED = even line lengths (good for headings)')
}

const box = {
  x: z.number().default(0),
  y: z.number().default(0),
  width: z.number().positive(),
  height: z.number().positive()
}

// ---- MCP levels: how much of Gigma the AI client sees (Settings → AI (MCP)) ----
// Every tool definition is sent to the model with every message, so fewer tools, shorter
// descriptions, smaller pictures and compact JSON mean a much smaller token bill.
//  ultra    — everything, full descriptions (the original behaviour)
//  balanced — the everyday tools; rare ones (guideline editing, styles, variants, PDF, brushes…) hidden
//  economy  — a small core set, one-line descriptions, small pictures
//  local    — no editing at all: the AI designs on its side and only places the result as SVG;
//             every read tool stays so it still knows the canvas, the specs and the guidelines

/** reading and moving around: available on every level */
const READ_TOOLS = [
  'list_projects', 'create_project', 'open_project', 'list_tabs', 'switch_tab', 'show_tab',
  'get_document', 'list_pages', 'set_current_page', 'get_selection', 'set_selection', 'get_node', 'find_nodes',
  'list_styles', 'list_specs', 'list_guidelines', 'get_guideline', 'get_guideline_image', 'list_annotations',
  'export_png', 'get_screenshot', 'export_svg', 'zoom_to'
]
const ECONOMY_TOOLS = new Set<string>([
  ...READ_TOOLS,
  'create_page', 'create_frame', 'create_rectangle', 'create_ellipse', 'create_text', 'create_svg', 'create_image', 'create_code',
  'update_node', 'delete_nodes', 'group_nodes', 'duplicate_nodes', 'reorder_nodes', 'update_spec', 'resolve_annotation'
])
const LOCAL_TOOLS = new Set<string>([...READ_TOOLS, 'create_svg'])
const BALANCED_HIDDEN = new Set<string>([
  'create_guideline', 'update_guideline', 'place_guideline', 'place_guideline_image', 'link_guideline',
  'create_spec', 'link_spec', 'add_variant', 'set_variant', 'get_prototype', 'present', 'text_on_path', 'add_component_property', 'set_instance_properties', 'create_style', 'update_style', 'delete_style',
  'detach_instance', 'remove_background', 'export_pdf', 'flatten_nodes', 'outline_stroke', 'update_page',
  'delete_page', 'create_annotation'
])
/** update_node on the lighter levels: the exotic stroke / brush / style fields are dropped from its schema */
const UPDATE_BALANCED_DROP = new Set<string>([
  'strokeStartCap', 'strokeEndCap', 'strokeJoin', 'strokeMiterAngle', 'dashPattern', 'dashCap', 'strokeDynamic', 'strokeBrush',
  'strokeProfile', 'strokeProfileFlip', 'arrowEnd', 'pathStart', 'pathFlip', 'reactions', 'fillStyleId', 'strokeStyleId', 'textStyleId', 'verticalTrim', 'wrapStyle',
  'truncate', 'listStyle', 'paragraphSpacing', 'constrainProportions', 'flipX', 'flipY'
])
const UPDATE_ECONOMY_KEEP = new Set<string>([
  'id', 'name', 'x', 'y', 'width', 'height', 'fill', 'stroke', 'strokeWeight', 'cornerRadius', 'opacity', 'visible', 'text',
  'fontSize', 'fontWeight', 'fontFamily', 'align', 'parentId', 'fills', 'effects', 'rotation', 'lineHeight', 'letterSpacing',
  'textAutoResize', 'clipsContent', 'layoutMode', 'itemSpacing', 'padding', 'primaryAxisAlignItems', 'counterAxisAlignItems',
  'html', 'css'
])
const TEXT_ECONOMY_DROP = new Set<string>([...Object.keys(typographyShape).filter((k) => k !== 'italic'), 'path', 'pathStart', 'pathFlip'])
/** default picture sizes and tree depth per level (the model pays for every pixel it looks at) */
const LEVEL_DEFAULTS: Record<McpLevel, { png: number; screen: number; depth: number }> = {
  ultra: { png: 1600, screen: 1400, depth: 4 },
  balanced: { png: 1024, screen: 1024, depth: 3 },
  economy: { png: 768, screen: 768, depth: 2 },
  local: { png: 1024, screen: 1024, depth: 3 }
}

function toolVisible(level: McpLevel, name: string): boolean {
  if (level === 'ultra') return true
  if (level === 'balanced') return !BALANCED_HIDDEN.has(name)
  if (level === 'economy') return ECONOMY_TOOLS.has(name)
  return LOCAL_TOOLS.has(name)
}

/** the schema a level shows for a tool: fewer fields, smaller default pictures */
function levelShape(level: McpLevel, name: string, shape: z.ZodRawShape): z.ZodRawShape {
  if (level === 'ultra') return shape
  const d = LEVEL_DEFAULTS[level]
  let out: Record<string, z.core.$ZodType> = { ...shape }
  const drop = (test: (k: string) => boolean): void => {
    out = Object.fromEntries(Object.entries(out).filter(([k]) => !test(k)))
  }
  if (name === 'update_node') drop(level === 'economy' ? (k) => !UPDATE_ECONOMY_KEEP.has(k) : (k) => UPDATE_BALANCED_DROP.has(k))
  if (level === 'economy' && name === 'create_text') drop((k) => TEXT_ECONOMY_DROP.has(k))
  if (name === 'export_png') out.maxSize = z.number().min(64).max(4096).default(d.png).describe('Longest side limit in px')
  if (name === 'get_screenshot') out.maxSize = z.number().min(64).max(4096).default(d.screen)
  if (name === 'get_document') out.depth = z.number().int().min(1).max(20).default(d.depth)
  return out
}

/** economy keeps only the first sentence of a description; local explains its only editing tool */
function levelDescription(level: McpLevel, name: string, description: string): string {
  if (level === 'local' && name === 'create_svg')
    return 'Place a finished design into Gigma: SVG markup becomes editable vector layers (paths, shapes, text) inside a new group. This is the only way to change the canvas at this level: build the whole design on your side as one SVG, then place it.'
  if (level !== 'economy') return description
  const m = /^.*?[.!?](?=\s|$)/.exec(description)
  return m ? m[0] : description
}

/** drop "description" from a JSON schema and its nested schemas (not from argument names) */
function stripDescriptions(s: unknown): void {
  if (!s || typeof s !== 'object') return
  const n = s as Record<string, unknown>
  delete n.description
  if (n.properties && typeof n.properties === 'object') for (const p of Object.values(n.properties)) stripDescriptions(p)
  for (const k of ['items', 'additionalProperties']) stripDescriptions(n[k])
  for (const k of ['anyOf', 'oneOf', 'allOf']) if (Array.isArray(n[k])) (n[k] as unknown[]).forEach(stripDescriptions)
}

/** compact result JSON on the lighter levels: no nulls, no empty lists or objects, numbers rounded to 0.01 */
function compact(v: unknown): unknown {
  if (typeof v === 'number') return Number.isInteger(v) ? v : Math.round(v * 100) / 100
  if (Array.isArray(v)) return v.map(compact)
  if (v && typeof v === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, x] of Object.entries(v)) {
      if (x === null || x === undefined || (Array.isArray(x) && !x.length)) continue
      if (typeof x === 'object' && !Array.isArray(x) && !Object.keys(x as object).length) continue
      out[k] = compact(x)
    }
    return out
  }
  return v
}

const INSTRUCTIONS_SHORT =
  'Gigma is a local Figma-like design tool. Pixels; x/y of a child are relative to its parent. You work in a background tab of your own (create_project / open_project), the screen of the user does not change. ' +
  'Flow: create_frame -> add layers with parentId = frame id -> export_png to check. get_document / get_selection / get_node inspect; get_screenshot shows what the user sees. ' +
  'Check list_specs (TASK = do it, then update_spec DONE; RULES = follow them) and list_annotations. A frame that lists specs or guidelines must follow them (get_guideline). ' +
  'Keep pictures small (export_png maxSize) and read only what you need.'
const INSTRUCTIONS_LOCAL =
  'Gigma is a local Figma-like design tool, in "build locally" mode: you cannot edit layers. Design on your side and place the result with create_svg ' +
  '(one complete <svg> per screen or block, with a viewBox, real text as <text>, fonts by family name). Pixels; x/y of a child are relative to its parent. ' +
  'Read what you need first: get_document / get_selection / get_node for the canvas, list_specs and list_annotations for tasks, ' +
  'list_guidelines / get_guideline / get_guideline_image for the design system (use exactly its colours and fonts), get_screenshot or export_png to look. ' +
  'Place inside a frame with parentId and check the result with export_png. You work in a background tab of your own (create_project / open_project).'

/** Every command with its argument schema: shared by MCP and by plugins (same names, same arguments). */
const TOOLS = new Map<CommandName, { description: string; shape: z.ZodRawShape; map: (a: Record<string, unknown>) => Record<string, unknown> }>()
function tools(): typeof TOOLS {
  if (!TOOLS.size) buildServer(async () => null)
  return TOOLS
}

/** commands that act on the application, not on a document: MCP only */
const APP_COMMANDS = new Set<string>(['list_projects', 'create_project', 'open_project', 'list_tabs', 'switch_tab'])

/** Check the arguments of a command sent by a plugin and fill in the defaults, exactly as for MCP calls. */
export function prepareCommand(name: string, args: unknown): { name: CommandName; args: Record<string, unknown> } {
  const def = tools().get(name as CommandName)
  if (!def || APP_COMMANDS.has(name)) throw new Error(`Unknown command "${name}"`)
  const parsed = z.object(def.shape).safeParse(args ?? {})
  if (!parsed.success) throw new Error(`${name}: ` + parsed.error.issues.map((i) => `${i.path.join('.') || 'arguments'}: ${i.message}`).join('; '))
  return { name: name as CommandName, args: def.map(parsed.data as Record<string, unknown>) }
}

/** Markdown reference of the document commands (for the plugin documentation). */
export function commandReference(): string {
  let out = ''
  for (const [name, def] of tools()) {
    if (APP_COMMANDS.has(name)) continue
    out += `### \`${name}\`\n\n${def.description}\n\n`
    const schema = z.toJSONSchema(z.object(def.shape), { io: 'input' }) as { properties?: Record<string, Record<string, unknown>>; required?: string[] }
    const props = Object.entries(schema.properties ?? {})
    if (!props.length) {
      out += '_No arguments._\n\n'
      continue
    }
    const typeOf = (p: Record<string, unknown>): string => {
      if (Array.isArray(p.enum)) return p.enum.map((v) => JSON.stringify(v)).join(' \\| ')
      if (Array.isArray(p.anyOf)) return (p.anyOf as Record<string, unknown>[]).map(typeOf).join(' \\| ')
      if (p.type === 'array') return `array of ${p.items ? typeOf(p.items as Record<string, unknown>) : 'any'}`
      if (p.type === 'object') return 'object {' + Object.keys((p.properties as object) ?? {}).join(', ') + '}'
      return String(p.type ?? 'any')
    }
    out += '| Argument | Type | Required | Description |\n|---|---|---|---|\n'
    for (const [k, p] of props) {
      const req = schema.required?.includes(k) ? 'yes' : p.default !== undefined ? `default ${JSON.stringify(p.default)}` : ''
      out += `| \`${k}\` | ${typeOf(p)} | ${req} | ${String(p.description ?? '').replace(/\|/g, '\\|')} |\n`
    }
    out += '\n'
  }
  return out
}

function buildServer(run: RunCommand, client = 'AI', level: McpLevel = 'ultra'): McpServer {
  const server = new McpServer(
    { name: 'gigma', version: '0.1.0' },
    {
      instructions: level === 'local' ? INSTRUCTIONS_LOCAL : level !== 'ultra' ? INSTRUCTIONS_SHORT :
        'Gigma is a local Figma-like design tool. Coordinates are in pixels; x/y of a child are relative to its parent frame. ' +
        'Projects open in tabs. You work in a tab of your own, in the background: create_project and open_project open the project there without changing what the user looks at, ' +
        'and your document tools keep acting on that tab even when the user switches to another project (list_tabs shows it as aiTabId; switch_tab moves you to another tab). ' +
        'Never bring a tab in front of the user unless they ask to see it (show_tab). ' +
        'Typical flow: create_frame (e.g. 1080x1080 for an Instagram post) -> add shapes/text/svg/images with parentId = frame id -> export_png to check the result. ' +
        'Use get_document / get_selection to inspect what the user is working on, get_screenshot to see exactly what is on their screen, ' +
        'and export_png to look at a node or the whole page after your changes. update_node exposes every inspector property ' +
        '(fills incl. images, strokes with alignment, corner radius, opacity, effects, masks, clip content, full typography); ' +
        'align_nodes / reorder_nodes / duplicate_nodes / group_nodes / ungroup_nodes mirror the inspector and layer actions. ' +
        'The user may leave tasks as Spec cards (list_specs) and notes as annotations (list_annotations): check them, do the work, then update_spec / resolve_annotation. ' +
        'A Spec card can be wired to frames or sections: such a frame lists its "specs" in get_document / get_node, and a spec lists its "linkedFrames" (where to work) and "sourceFrames" (materials). ' +
        'A spec is either a TASK (do it, then mark DONE) or RULES (standing rules for its frames, follow them in every change). ' +
        'Before changing a frame, read the specs wired to it; when handed a spec, take the materials from its sourceFrames and do the work in its linkedFrames. ' +
        'Guidelines are design systems kept in a library shared by every project (list_guidelines / get_guideline): colours with roles, fonts, rules. ' +
        'A frame that lists "guidelines" must be designed with them; a spec may also carry a guideline among its sourceFrames (type GUIDE, guidelineId). ' +
        'For complex layouts you can use create_code (HTML + CSS rendered as a design block) instead of placing every element by coordinates. ' +
        'Frames on the page are the screens of a prototype: update_node with "reactions" on a layer says what a click on it does (navigate to a frame, go back), get_prototype reads the flows. ' +
        'Main components can have properties (add_component_property): set them on an instance with set_instance_properties instead of editing its layers.'
    }
  )

  const tool = (
    name: CommandName,
    description: string,
    shape: z.ZodRawShape,
    map: (a: Record<string, unknown>) => Record<string, unknown> = (a) => a
  ) => {
    TOOLS.set(name, { description, shape, map })
    if (!toolVisible(level, name)) return
    server.registerTool(name, { description: levelDescription(level, name, description), inputSchema: levelShape(level, name, shape) }, async (args: Record<string, unknown>) => {
      try {
        const result = await run(name, map(args), client)
        if (result && typeof result === 'object' && 'pngBase64' in (result as object)) {
          const r = result as { pngBase64: string; width: number; height: number }
          return {
            content: [
              { type: 'image' as const, data: r.pngBase64, mimeType: 'image/png' },
              { type: 'text' as const, text: `PNG ${r.width}x${r.height}` }
            ]
          }
        }
        return { content: [{ type: 'text' as const, text: JSON.stringify((level === 'ultra' ? result : compact(result)) ?? { ok: true }) }] }
      } catch (e) {
        return { isError: true, content: [{ type: 'text' as const, text: String((e as Error).message ?? e) }] }
      }
    })
  }

  tool('list_projects', 'List design projects in the local Gigma library.', {})
  tool('create_project', 'Create a new project in the library and open it in a background tab. Your document tools act on it from now on; the screen of the user does not change.', { name: z.string().default('Untitled') })
  tool('open_project', 'Open a project from list_projects in a background tab (or take its tab if already open). Your document tools act on it from now on; the screen of the user does not change.', { path: z.string() })
  tool('list_tabs', 'List open project tabs: activeId is the tab the user looks at, aiTabId is the tab your document tools act on.', {})
  tool('switch_tab', 'Choose the tab your document tools act on, by id. The screen of the user does not change.', { tabId: z.string().nullable() })
  tool('show_tab', 'Bring a tab in front of the user (default: the tab you work in; null = Home). Use only when the user asks to see it.', { tabId: z.string().nullable().optional() })
  tool('get_document','Get pages and a compact tree of nodes on the current page (or a given page).', {
    pageId: z.string().optional(),
    depth: z.number().int().min(1).max(20).default(4)
  })
  tool('list_pages', 'List pages of the open document.', {})
  tool('create_page', 'Create a new page and switch to it.', { name: z.string() })
  tool('set_current_page', 'Switch the visible page.', { pageId: z.string() })
  tool('get_selection', 'Get the nodes the user currently has selected.', {})
  tool('set_selection', 'Select nodes by id (empty array clears selection).', { ids: z.array(z.string()) })
  tool('get_node', 'Get full properties of a node.', { id: z.string() })
  tool('find_nodes', 'Find nodes on the current page by name substring and/or type.', {
    name: z.string().optional(),
    type: z.enum(['FRAME', 'GROUP', 'RECTANGLE', 'ELLIPSE', 'TEXT', 'VECTOR', 'IMAGE']).optional()
  })
  // auto layout, same fields as the Figma plugin API
  const layoutShape = {
    layoutMode: z.enum(['NONE', 'HORIZONTAL', 'VERTICAL']).optional().describe('Auto layout: stack children in a row or a column (NONE turns it off)'),
    itemSpacing: z.number().optional().describe('Auto layout: gap between children'),
    padding: z
      .union([z.number().min(0), z.array(z.number().min(0)).length(4)])
      .optional()
      .describe('Auto layout padding: one number or [top, right, bottom, left]'),
    primaryAxisAlignItems: z.enum(['MIN', 'CENTER', 'MAX', 'SPACE_BETWEEN']).optional().describe('Auto layout: alignment along the layout direction'),
    counterAxisAlignItems: z.enum(['MIN', 'CENTER', 'MAX']).optional().describe('Auto layout: alignment across the layout direction'),
    layoutWrap: z.enum(['NO_WRAP', 'WRAP']).optional().describe('Auto layout: WRAP = items that do not fit continue on the next line (needs a FIXED size along the layout direction)'),
    counterAxisSpacing: z.number().optional().describe('Auto layout with WRAP: gap between the lines'),
    primaryAxisSizingMode: z.enum(['FIXED', 'AUTO']).optional().describe('Auto layout: AUTO = hug contents along the layout direction'),
    counterAxisSizingMode: z.enum(['FIXED', 'AUTO']).optional().describe('Auto layout: AUTO = hug contents across the layout direction'),
    minWidth: z.number().min(0).nullable().optional().describe('Auto layout frame or a child of one: never narrower than this, even when it hugs or fills (null removes the limit)'),
    maxWidth: z.number().min(0).nullable().optional().describe('Never wider than this; a text with auto width wraps at its maximum width (null removes the limit)'),
    minHeight: z.number().min(0).nullable().optional().describe('Never lower than this (null removes the limit)'),
    maxHeight: z.number().min(0).nullable().optional().describe('Never taller than this (null removes the limit)')
  }
  tool('create_frame', 'Create a frame (artboard). Use for screens, posts, cards. Frames clip their content. Pass layoutMode to make it an auto layout frame: children are then arranged automatically and their x / y are ignored.', {
    name: z.string().default('Frame'),
    ...box,
    fill: color.default('#FFFFFF'),
    cornerRadius: z.number().min(0).optional(),
    ...layoutShape,
    parentId: parent
  })
  tool('create_rectangle', 'Create a rectangle.', {
    name: z.string().optional(),
    ...box,
    fill: color.optional(),
    stroke: color.optional(),
    strokeWeight: z.number().min(0).optional(),
    cornerRadius: z.number().min(0).optional(),
    opacity: z.number().min(0).max(1).optional(),
    parentId: parent
  })
  tool('create_ellipse', 'Create an ellipse.', {
    name: z.string().optional(),
    ...box,
    fill: color.optional(),
    stroke: color.optional(),
    strokeWeight: z.number().min(0).optional(),
    opacity: z.number().min(0).max(1).optional(),
    parentId: parent
  })
  tool('create_text', 'Create a text layer. Width is optional (auto width when omitted).', {
    text: z.string(),
    x: z.number().default(0),
    y: z.number().default(0),
    width: z.number().positive().optional(),
    fontSize: z.number().positive().default(16),
    fontWeight: z.number().int().min(100).max(900).default(400),
    fontFamily: z.string().default('Inter'),
    color: color.default('#000000'),
    align: z.enum(['LEFT', 'CENTER', 'RIGHT', 'JUSTIFIED']).default('LEFT'),
    ...typographyShape,
    lineHeight: z.number().positive().optional(),
    path: z.string().optional().describe('Text on a path: SVG path data the letters follow, in the same coordinates as x / y (e.g. "M0 80 C60 0 180 0 240 80"). The layer takes the box of the path; align places the text along it'),
    pathStart: z.number().min(0).max(1).optional().describe('Text on a path: where the text starts, 0..1 of the length of the path'),
    pathFlip: z.boolean().optional().describe('Text on a path: stand on the other side of the line, running the other way'),
    name: z.string().optional(),
    parentId: parent
  })
  tool(
    'text_on_path',
    'Put a text on the outline of a shape, as in Figma: the letters follow the line. The shape (a vector path, a line, an ellipse or a rectangle) becomes the path of the text and is no longer a layer. Pass textId to use an existing text, or text for a new one. With release: true and textId the text comes off its path: the path returns as a vector layer.',
    {
      shapeId: z.string().optional(),
      textId: z.string().optional(),
      text: z.string().optional(),
      release: z.boolean().optional()
    }
  )
  tool(
    'create_svg',
    'Import SVG markup as editable vector layers (paths, shapes, text) inside a new group. Ideal for icons, illustrations, logos.',
    {
      svg: z.string().describe('Full <svg>...</svg> markup'),
      x: z.number().default(0),
      y: z.number().default(0),
      width: z.number().positive().optional().describe('Scale to this width (keeps aspect ratio)'),
      name: z.string().optional(),
      parentId: parent
    }
  )
  tool('create_image', 'Insert a raster image from base64 data, a data: URL or a local file path.', {
    source: z.string().optional().describe('base64 string, data:image/...;base64,..., or absolute local file path'),
    imageHash: z.string().optional().describe('Instead of source: an image already in the project (plugins get one from gigma.createImage)'),
    x: z.number().default(0),
    y: z.number().default(0),
    width: z.number().positive().optional(),
    height: z.number().positive().optional(),
    scaleMode: z.enum(['FILL', 'FIT', 'STRETCH']).default('FILL'),
    name: z.string().optional(),
    parentId: parent
  })
  tool('update_node', 'Change properties of a node. Only provided fields are changed.', {
    id: z.string(),
    name: z.string().optional(),
    x: z.number().optional(),
    y: z.number().optional(),
    width: z.number().positive().optional(),
    height: z.number().positive().optional(),
    fill: color.optional(),
    stroke: color.optional(),
    strokeWeight: z.number().min(0).optional(),
    cornerRadius: z.number().min(0).optional(),
    opacity: z.number().min(0).max(1).optional(),
    visible: z.boolean().optional(),
    locked: z.boolean().optional(),
    text: z.string().optional(),
    fontSize: z.number().positive().optional(),
    fontWeight: z.number().int().optional(),
    fontFamily: z.string().optional(),
    align: z.enum(['LEFT', 'CENTER', 'RIGHT', 'JUSTIFIED']).optional(),
    ...typographyShape,
    parentId: z.string().nullable().optional().describe('Move into another parent (null = page root)'),
    strokeAlign: z.enum(['INSIDE', 'CENTER', 'OUTSIDE']).optional(),
    isMask: z.boolean().optional().describe('Use this layer as a mask for the siblings above it'),
    effects: z
      .array(
        z.object({
          type: z.enum(['DROP_SHADOW', 'INNER_SHADOW', 'LAYER_BLUR', 'BACKGROUND_BLUR']),
          color: color.optional().describe('Shadow color with alpha, e.g. "#00000040"'),
          x: z.number().optional(),
          y: z.number().optional(),
          radius: z.number().min(0).default(4).describe('Blur radius'),
          spread: z.number().optional(),
          visible: z.boolean().optional()
        })
      )
      .optional()
      .describe('Replaces the layer effects (Figma-style). Empty array removes all effects.'),
    fills: z
      .array(
        z.object({
          type: z.enum(['SOLID', 'IMAGE', 'GRADIENT_LINEAR', 'GRADIENT_RADIAL', 'GRADIENT_ANGULAR', 'GRADIENT_DIAMOND']),
          stops: z
            .array(z.object({ position: z.number().min(0).max(1), color }))
            .min(2)
            .optional()
            .describe('Gradients: colour stops'),
          angle: z.number().optional().describe('Linear gradient angle, CSS convention (180 = top to bottom, 90 = left to right)'),
          handles: z
            .array(z.object({ x: z.number(), y: z.number() }))
            .length(3)
            .optional()
            .describe('Gradients: start (the centre of a radial, angular or diamond one), end and width handle, in the units of the box (0,0 = top left, 1,1 = bottom right). Overrides angle'),
          opacity: z.number().min(0).max(1).optional().describe('Gradients: opacity of the whole fill'),
          color: color.optional().describe('SOLID: hex color, alpha allowed'),
          source: z.string().optional().describe('IMAGE: base64, data: URL or absolute file path'),
          imageHash: z.string().optional().describe('IMAGE: reuse an image already in the project'),
          scaleMode: z.enum(['FILL', 'FIT', 'STRETCH']).optional(),
          visible: z.boolean().optional()
        })
      )
      .optional()
      .describe('Replaces all fills (bottom to top), like the Fill section in the inspector'),
    strokes: z
      .array(z.object({ color, weight: z.number().min(0).default(1), align: z.enum(['INSIDE', 'CENTER', 'OUTSIDE']).optional(), visible: z.boolean().optional() }))
      .optional()
      .describe('Replaces all strokes'),
    clipsContent: z.boolean().optional().describe('Frames: clip children to the frame'),
    textAutoResize: z.enum(['WIDTH_AND_HEIGHT', 'HEIGHT', 'NONE']).optional().describe('Text: auto width / auto height / fixed size'),
    lineHeight: z.number().min(0).optional().describe('Text line height in px'),
    letterSpacing: z.number().optional().describe('Text letter spacing in px'),
    cornerRadii: z.array(z.number().min(0)).length(4).optional().describe('Independent corners [topLeft, topRight, bottomRight, bottomLeft]'),
    rotation: z.number().optional().describe('Degrees around the center, counter-clockwise positive (as in Figma)'),
    flipX: z.boolean().optional(),
    flipY: z.boolean().optional(),
    constrainProportions: z.boolean().optional(),
    html: z.string().optional().describe('Code blocks: new HTML'),
    css: z.string().optional().describe('Code blocks: new CSS'),
    arrowEnd: z.boolean().optional().describe('Lines/paths: arrowhead at the end'),
    strokeStartCap: z.enum(['NONE', 'ROUND', 'SQUARE', 'LINE_ARROW', 'TRIANGLE_ARROW', 'REVERSED_TRIANGLE', 'CIRCLE_ARROW', 'DIAMOND_ARROW']).optional().describe('Open paths: the start point of the stroke'),
    strokeEndCap: z.enum(['NONE', 'ROUND', 'SQUARE', 'LINE_ARROW', 'TRIANGLE_ARROW', 'REVERSED_TRIANGLE', 'CIRCLE_ARROW', 'DIAMOND_ARROW']).optional().describe('Open paths: the end point of the stroke'),
    strokeJoin: z.enum(['MITER', 'BEVEL', 'ROUND']).optional().describe('How the corners of the stroke are joined'),
    strokeMiterAngle: z.number().min(1).max(180).optional().describe('Degrees: corners sharper than this are bevelled instead of mitered (default 28.96)'),
    dashPattern: z.array(z.number().min(0)).length(2).optional().describe('[dash, gap] in pixels; [0, 0] makes the stroke solid again'),
    dashCap: z.enum(['NONE', 'SQUARE', 'ROUND']).optional().describe('The ends of every dash'),
    strokeDynamic: z
      .object({ frequency: z.number().min(0).max(100), wiggle: z.number().min(0).max(100), smoothen: z.number().min(0).max(100) })
      .nullable()
      .optional()
      .describe('Vector paths: a dynamic stroke, the line shakes around the path (all values 0..100). null makes the stroke plain again'),
    strokeBrush: z
      .object({
        name: z.enum(['INK', 'MARKER', 'CALLIGRAPHY', 'CHARCOAL', 'DRY', 'DOTS', 'SPLATTER', 'HATCH']),
        flip: z.boolean().optional(),
        gap: z.number().optional().describe('Scatter brushes (DOTS, SPLATTER, HATCH): distance between stamps, percent'),
        wiggle: z.number().optional().describe('Scatter brushes: how far stamps stray from the path, percent'),
        sizeJitter: z.number().optional().describe('Scatter brushes: how much stamps differ in size, percent'),
        rotation: z.number().optional().describe('HATCH: degrees')
      })
      .nullable()
      .optional()
      .describe('Vector paths: a brush stroke. null makes the stroke plain again'),
    strokeProfile: z.enum(['UNIFORM', 'TAPER', 'WEDGE', 'LENS', 'BLADE', 'DROP', 'PINCH']).optional().describe('Vector paths: how the width of the stroke changes along the path'),
    strokeProfileFlip: z.boolean().optional().describe('The width profile runs from the end of the path to its start'),
    ...layoutShape,
    pathStart: z.number().min(0).max(1).optional().describe('Text on a path: where the text starts, 0..1 of the length of the path'),
    pathFlip: z.boolean().optional().describe('Text on a path: stand on the other side of the line'),
    layoutGrow: z.number().min(0).max(1).optional().describe('Child of an auto layout frame: 1 = fill the frame along the layout direction'),
    layoutAlign: z.enum(['INHERIT', 'STRETCH']).optional().describe('Child of an auto layout frame: STRETCH = fill the frame across the layout direction'),
    layoutPositioning: z.enum(['AUTO', 'ABSOLUTE']).optional().describe('Child of an auto layout frame: ABSOLUTE = keep own x / y'),
    constraints: z
      .object({ horizontal: z.enum(['MIN', 'MAX', 'CENTER', 'STRETCH', 'SCALE']).optional(), vertical: z.enum(['MIN', 'MAX', 'CENTER', 'STRETCH', 'SCALE']).optional() })
      .optional()
      .describe('What the layer does when its parent frame is resized: MIN = stay at the left / top, MAX = right / bottom, CENTER, STRETCH = both sides (resizes), SCALE = proportional'),
    fillStyleId: z.string().nullable().optional().describe('Link the fill to a colour style from list_styles (null = detach). The layer follows the style until its fill is edited.'),
    strokeStyleId: z.string().nullable().optional().describe('Link the stroke colour to a colour style (null = detach)'),
    textStyleId: z.string().nullable().optional().describe('Link a text layer to a text style from list_styles (null = detach)'),
    reactions: z
      .array(
        z.object({
          trigger: z.enum(['ON_CLICK', 'ON_HOVER', 'ON_PRESS', 'AFTER_DELAY']).default('ON_CLICK'),
          delay: z.number().min(0).optional().describe('AFTER_DELAY: milliseconds'),
          action: z.enum(['NAVIGATE', 'BACK', 'URL']).default('NAVIGATE'),
          destinationId: z.string().optional().describe('NAVIGATE: the frame to show; it must be a frame placed on the page (a screen)'),
          url: z.string().optional().describe('URL: the link to open'),
          transition: z.enum(['INSTANT', 'DISSOLVE', 'MOVE_IN', 'MOVE_OUT', 'PUSH', 'SLIDE_IN', 'SLIDE_OUT']).optional(),
          direction: z.enum(['LEFT', 'RIGHT', 'TOP', 'BOTTOM']).optional().describe('Where moving frames travel; default LEFT'),
          duration: z.number().min(0).max(10000).optional().describe('Milliseconds, default 300'),
          easing: z.enum(['LINEAR', 'EASE_IN', 'EASE_OUT', 'EASE_IN_OUT']).optional()
        })
      )
      .optional()
      .describe('Prototype interactions of the layer (replaces the list; [] removes them): what a click, a hover or a delay does in the presentation'),
    blendMode: z
      .enum(['NORMAL', 'DARKEN', 'MULTIPLY', 'COLOR_BURN', 'LIGHTEN', 'SCREEN', 'COLOR_DODGE', 'OVERLAY', 'SOFT_LIGHT', 'HARD_LIGHT', 'DIFFERENCE', 'EXCLUSION', 'HUE', 'SATURATION', 'COLOR', 'LUMINOSITY'])
      .optional()
      .describe('How the layer mixes with the layers below it')
  })
  tool('delete_nodes', 'Delete nodes (and their children).', { ids: z.array(z.string()).min(1) })
  tool('group_nodes', 'Group sibling nodes.', { ids: z.array(z.string()).min(1), name: z.string().optional() })
  tool('ungroup_nodes', 'Ungroup groups (or frames): children move to the parent.', { ids: z.array(z.string()).min(1) })
  tool(
    'boolean_operation',
    'Combine shapes into one, like Figma: UNION adds them, SUBTRACT cuts the upper layers out of the bottom one, INTERSECT keeps the overlap, EXCLUDE keeps everything but the overlap. The layers stay editable inside the resulting boolean group, which takes the fill of the bottom layer. Pass the id of an existing boolean group alone to change its operation.',
    { ids: z.array(z.string()).min(1), operation: z.enum(['UNION', 'SUBTRACT', 'INTERSECT', 'EXCLUDE']), name: z.string().optional() }
  )
  tool(
    'create_component',
    'Make a main component from layers (a single frame is converted, several layers are wrapped in a frame). Instances made with create_instance follow every later change of the main component, keeping their own overrides (text, fills, strokes, effects, opacity, visibility).',
    { ids: z.array(z.string()).min(1), name: z.string().optional() }
  )
  tool('create_instance', 'Place an instance of a main component. Returns the instance and its layers, which can be overridden with update_node (e.g. text of a button label).', {
    componentId: z.string(),
    x: z.number(),
    y: z.number(),
    parentId: parent
  })
  tool('add_variant', 'Add a variant to a main component. The first call turns the component into a component set; variants are named "Property=Value, Property 2=Value". Returns the new variant (a main component you can edit and rename).', {
    componentId: z.string(),
    name: z.string().optional().describe('Name of the new variant, e.g. "State=Hover" or "Size=Large, State=Default"')
  })
  tool('set_variant', 'Switch an instance to another variant of its component set by property values, e.g. {"State": "Hover"}. Overrides of the instance are kept.', {
    instanceId: z.string(),
    properties: z.record(z.string(), z.string())
  })
  tool(
    'add_component_property',
    'Add a component property to a main component (shared by all variants of a set), as in Figma: BOOLEAN shows or hides layers, TEXT sets the text of text layers, INSTANCE_SWAP picks which component a nested instance shows. layerIds are the layers inside the main component that the property drives. The default is what the main component itself shows.',
    {
      componentId: z.string().describe('A main component or a component set'),
      type: z.enum(['BOOLEAN', 'TEXT', 'INSTANCE_SWAP']),
      name: z.string().optional(),
      layerIds: z.array(z.string()).optional().describe('Layers inside the main component driven by the property')
    }
  )
  tool('set_instance_properties', 'Set component properties on an instance by name, e.g. {"Show icon": false, "Label": "Buy", "Icon": "<main component id>"}. null makes a property follow the main component again. get_node on the instance lists its properties.', {
    instanceId: z.string(),
    properties: z.record(z.string(), z.union([z.boolean(), z.string(), z.null()]))
  })
  tool('list_styles', 'List the saved colour and text styles of the document.', {})
  tool('create_style', 'Save a colour style or a text style. Link layers to it with update_node (fillStyleId / strokeStyleId / textStyleId).', {
    kind: z.enum(['color', 'text']),
    name: z.string(),
    color: color.optional().describe('Colour styles: the colour'),
    fontFamily: z.string().optional(),
    fontSize: z.number().positive().optional(),
    fontWeight: z.number().int().optional(),
    lineHeight: z.number().min(0).optional().describe('px'),
    letterSpacing: z.number().optional().describe('px'),
    ...typographyShape
  })
  tool('update_style', 'Change a style: every layer linked to it changes too.', {
    id: z.string(),
    name: z.string().optional(),
    color: color.optional(),
    fontFamily: z.string().optional(),
    fontSize: z.number().positive().optional(),
    fontWeight: z.number().int().optional(),
    lineHeight: z.number().min(0).optional(),
    letterSpacing: z.number().optional(),
    ...typographyShape
  })
  tool('delete_style', 'Delete a style. Layers that used it keep their look.', { id: z.string() })
  tool('detach_instance', 'Turn instances into plain frames (no longer linked to the main component).', { ids: z.array(z.string()).min(1) })
  tool('outline_stroke', 'Convert the strokes of layers into filled vector shapes, and text layers into vector outlines of their glyphs (Figma "Outline stroke").', { ids: z.array(z.string()).min(1) })
  tool(
    'remove_background',
    'Remove the background of the picture of one or several layers (layers with an image fill). Runs offline in the app (BiRefNet); the picture itself is kept, only a mask is added, so restore: true brings the background back. The first call loads the model and takes longer.',
    { ids: z.array(z.string()).min(1), restore: z.boolean().optional().describe('true = bring the background back') }
  )
  tool('flatten_nodes', 'Replace layers (shapes, groups, boolean groups) with a single vector path: their merged outline.', { ids: z.array(z.string()).min(1) })
  tool('duplicate_nodes', 'Duplicate nodes (with children). Returns the new ids.', {
    ids: z.array(z.string()).min(1),
    offsetX: z.number().default(0),
    offsetY: z.number().default(0)
  })
  tool('reorder_nodes', 'Change layer order (z-index) among siblings.', {
    ids: z.array(z.string()).min(1),
    to: z.enum(['front', 'back', 'forward', 'backward'])
  })
  tool('align_nodes', 'Align or distribute layers like the inspector alignment buttons. One layer aligns to its parent frame.', {
    ids: z.array(z.string()).min(1),
    align: z.enum(['left', 'center', 'right', 'top', 'middle', 'bottom', 'distribute-horizontal', 'distribute-vertical'])
  })
  tool('update_page', 'Rename a page, change its canvas background or choose the frame its prototype starts from.', {
    pageId: z.string().optional().describe('Defaults to the current page'),
    name: z.string().optional(),
    background: color.optional(),
    prototypeStartId: z.string().nullable().optional().describe('The frame a presentation of the page starts from (null = the first frame)')
  })
  tool('get_prototype', 'Read the prototype of the current page: its screens (frames on the page) in order, where the presentation starts, and every interaction with the layer it sits on.', {})
  tool('present', 'Open the presentation of the prototype in the tab of the document (from frameId, or from the starting point), or close it with stop: true. The user sees it only when that tab is in front (show_tab).', {
    frameId: z.string().optional(),
    stop: z.boolean().optional()
  })
  tool('delete_page', 'Delete a page (not the last one).', { pageId: z.string() })
  tool(
    'export_png',
    'Render a node, the current selection or the whole page to PNG and return the image so you can SEE the design. Use after changes to check your work.',
    {
      id: z.string().optional().describe('Node to render; omit for the selection, or the whole page when nothing is selected'),
      scale: z.number().min(0.05).max(4).default(1),
      maxSize: z.number().min(64).max(4096).default(1600).describe('Longest side limit in px (keeps images small)')
    }
  )
  tool(
    'get_screenshot',
    'Snapshot of exactly what the user currently sees on the canvas (viewport, zoom, selection highlight). Use to understand what the user is looking at.',
    { maxSize: z.number().min(64).max(4096).default(1400) }
  )
  tool('create_shape', 'Create a shape from the toolbar: line, arrow, polygon, star, section (container for frames) or slice (export area).', {
    kind: z.enum(['line', 'arrow', 'polygon', 'star', 'section', 'slice']),
    ...box,
    sides: z.number().int().min(3).max(60).optional().describe('polygon sides (default 3) / star points (default 5)'),
    innerRatio: z.number().min(0.05).max(1).optional().describe('star inner radius ratio (default 0.382)'),
    fill: color.optional(),
    stroke: color.optional(),
    strokeWeight: z.number().min(0).optional(),
    name: z.string().optional(),
    parentId: parent
  })
  tool(
    'list_specs',
    'List Spec cards the user left on the canvas for AI. kind TASK = a task with a status: do the work, then call update_spec with status DONE and a short result. ' +
      'kind RULES = standing rules (style guide, constraints) for the linked frames: follow them in every change there, they are never "done". ' +
      'linkedFrames = the frames / sections where the work happens (none = the page in general). ' +
      'sourceFrames = materials wired into the spec (frames with components, references, an old design): inspect them with get_node / export_png and build from them in the linked frames; do not edit the sources unless the spec says so.',
    { status: z.enum(['TODO', 'IN_PROGRESS', 'DONE']).optional(), kind: z.enum(['TASK', 'RULES']).optional(), allPages: z.boolean().default(true) }
  )
  tool('update_spec', 'Update a Spec card (status, result notes, title, description, kind, links).', {
    id: z.string(),
    status: z.enum(['TODO', 'IN_PROGRESS', 'DONE']).optional(),
    result: z.string().optional().describe('What you did, shown on the card for the user'),
    title: z.string().optional(),
    body: z.string().optional(),
    kind: z.enum(['TASK', 'RULES']).optional(),
    frameIds: z.array(z.string()).optional().describe('Replace the frames / sections this spec is wired to ([] removes every link)'),
    sourceIds: z.array(z.string()).optional().describe('Replace the frames wired in as materials')
  })
  tool(
    'link_spec',
    'Wire a Spec card to frames or sections (drawn as wires on the canvas), the same as dragging a port of the card onto a frame. role "target" (right port) = where the work happens; role "source" (left port) = materials to build from. A target frame reports its specs in get_document / get_node, and results of create_* / update_node inside it carry a reminder.',
    {
      specId: z.string(),
      frameIds: z.array(z.string()).min(1),
      role: z.enum(['target', 'source']).default('target'),
      mode: z.enum(['add', 'remove', 'set']).default('add')
    }
  )
  tool('create_spec', 'Create a Spec card on the canvas: a task or a set of rules, optionally wired to the frames it is about and to source frames with materials.', {
    title: z.string(),
    body: z.string().default(''),
    kind: z.enum(['TASK', 'RULES']).default('TASK'),
    frameIds: z.array(z.string()).optional().describe('Frames / sections the spec is about'),
    sourceIds: z.array(z.string()).optional().describe('Frames wired in as materials'),
    x: z.number().default(0),
    y: z.number().default(0),
    width: z.number().positive().default(320),
    height: z.number().positive().default(220),
    parentId: parent
  })
  // ---- guidelines: design systems shared by every project ----
  const gColor = z.object({ name: z.string(), role: z.string().optional().describe('What the colour is for: "Primary buttons", "Page background"…'), hex: z.string().regex(/^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/) })
  const gFont = z.object({ role: z.string().describe('"Heading", "Body", "Caption"…'), family: z.string(), weight: z.number().int().min(100).max(900).default(400), size: z.number().positive(), lineHeightPercent: z.number().positive().optional() })
  const gSection = z.object({ title: z.string(), text: z.string().default('') })
  tool(
    'list_guidelines',
    'List the guidelines (design systems) of the shared library: every project on this computer can use them. onCanvas says where a guideline sits in this document and which frames it is wired to.',
    {}
  )
  tool(
    'get_guideline',
    'Read a guideline: its colours with their roles, fonts, rules and extra sections. When a guideline is wired to a frame (the frame lists it under "guidelines"), read it before designing there and use exactly these values. A colour or font can be applied as a linked style: pass its styleId as fillStyleId / strokeStyleId / textStyleId in update_node.',
    { id: z.string() }
  )
  tool(
    'create_guideline',
    'Create a guideline (design system) in the shared library and put its dot on the canvas. Use it to record a brand: colours with roles, fonts, rules. Optionally wire it to the frames it applies to.',
    {
      name: z.string(),
      description: z.string().optional(),
      accent: z.string().optional().describe('Hex; the dot on the canvas glows with it'),
      colors: z.array(gColor).optional(),
      fonts: z.array(gFont).optional(),
      rules: z.string().optional().describe('Free text: tone, spacing, do and do not'),
      sections: z.array(gSection).optional(),
      x: z.number().default(0),
      y: z.number().default(0),
      frameIds: z.array(z.string()).optional().describe('Frames / sections the guideline applies to')
    }
  )
  tool('update_guideline', 'Change a guideline. It is shared: the edit applies in every project that uses it, and layers linked to its colours and fonts follow. Lists (colors, fonts, sections) are replaced as a whole.', {
    id: z.string(),
    name: z.string().optional(),
    description: z.string().optional(),
    accent: z.string().optional(),
    colors: z.array(gColor).optional(),
    fonts: z.array(gFont).optional(),
    rules: z.string().optional(),
    sections: z.array(gSection).optional()
  })
  tool('place_guideline', 'Put the dot of a library guideline on the canvas of this document, optionally wired to frames / sections. Its colours and fonts become styles of the document.', {
    id: z.string(),
    x: z.number().default(0),
    y: z.number().default(0),
    open: z.boolean().default(false).describe('Show it as an open card instead of a dot'),
    frameIds: z.array(z.string()).optional()
  })
  const gPic = {
    id: z.string().describe('Guideline id'),
    kind: z.enum(['logo', 'pattern']).optional().describe('Which list to look in (default: every picture of the guideline)'),
    name: z.string().optional().describe('Name of the picture as listed by get_guideline, or its number from 1 (default: the first)')
  }
  tool('get_guideline_image', 'Look at a picture of a guideline (a logo, a pattern): returns it as PNG with its transparency. The backdrop the user chose for viewing it ("shownOn") is not part of the picture.', gPic)
  tool('place_guideline_image', 'Put a picture of a guideline (usually the logo) on the canvas as an image layer with its transparent background kept. Give width or height to size it; the proportions are kept.', {
    ...gPic,
    x: z.number().default(0),
    y: z.number().default(0),
    width: z.number().positive().optional(),
    height: z.number().positive().optional(),
    parentId: parent
  })
  tool('link_guideline', 'Wire a guideline on the canvas (nodeId from place_guideline / list_guidelines) to frames or sections: the design system applies there. To hand it to a spec as a material use link_spec with role "source" and the nodeId.', {
    nodeId: z.string(),
    frameIds: z.array(z.string()).min(1),
    mode: z.enum(['add', 'remove', 'set']).default('add')
  })
  tool(
    'create_code',
    'Create a Code block: HTML + CSS rendered as design on the canvas (no coordinates needed inside). Use for complex layouts (cards, landing sections, UI) or to place a developer component. No scripts, no remote resources; images must be data: URLs.',
    {
      html: z.string(),
      css: z.string().default(''),
      x: z.number().default(0),
      y: z.number().default(0),
      width: z.number().positive().default(400),
      height: z.number().positive().default(300),
      name: z.string().optional(),
      parentId: parent
    }
  )
  tool('list_annotations', 'List annotations (notes the user pinned on the canvas). Each includes the layer under the pin.', {
    includeResolved: z.boolean().default(false),
    allPages: z.boolean().default(true)
  })
  tool('create_annotation', 'Pin a note on the canvas for the user (e.g. a question or an explanation of a change).', {
    text: z.string(),
    x: z.number(),
    y: z.number()
  })
  tool('resolve_annotation', 'Mark an annotation as resolved after acting on it.', { id: z.string() })
  tool('export_svg', 'Export a node as SVG markup.', { id: z.string() })
  tool(
    'export_pdf',
    'Export layers to a PDF file like Figma: one page per layer, each page as large as its layer (1 px = 1 pt), vector shapes and selectable text. Without ids every top-level frame of the current page is exported, ordered by rows from the top left. Returns the path of the saved file.',
    {
      ids: z.array(z.string()).optional().describe('Layers to export, one page each, in this order. Default: all top-level frames of the page'),
      path: z.string().optional().describe('Absolute path of the PDF to write. Default: the Downloads folder, named after the project'),
      name: z.string().optional().describe('File name (without extension) when no path is given')
    }
  )
  tool('zoom_to', 'Scroll and zoom the user viewport to fit given nodes.', { ids: z.array(z.string()).min(1) })

  // economy: argument descriptions go too (names and types are usually enough), about a third of the list
  if (level === 'economy') {
    type Handler = (req: unknown, extra: unknown) => Promise<{ tools: { inputSchema?: unknown }[] }>
    const handlers = (server.server as unknown as { _requestHandlers?: Map<string, Handler> })._requestHandlers
    const list = handlers?.get('tools/list')
    if (handlers && list)
      handlers.set('tools/list', async (req, extra) => {
        const r = await list(req, extra)
        for (const t of r.tools) stripDescriptions(t.inputSchema)
        return r
      })
  }
  return server
}

export interface McpHandle {
  port: number
  close: () => void
}

export function startMcpServer(run: RunCommand, port: number, level: () => McpLevel, devScreenshot?: (part: string) => Promise<Buffer>): Promise<McpHandle> {
  const httpServer = http.createServer(async (req, res) => {
    // DNS-rebinding protection: only accept requests addressed to localhost.
    const host = (req.headers.host ?? '').split(':')[0]
    if (host !== '127.0.0.1' && host !== 'localhost') {
      res.writeHead(403).end()
      return
    }
    if (req.headers.origin && !/^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(req.headers.origin)) {
      res.writeHead(403).end()
      return
    }
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    if (url.pathname === '/health') {
      // the stdio bridge polls this and tells its client that the tool list changed when the level does
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ app: 'gigma', ok: true, level: level() }))
      return
    }
    if (url.pathname === '/debug/screenshot' && devScreenshot) {
      res.writeHead(200, { 'content-type': 'image/png' }).end(await devScreenshot(url.searchParams.get('part') ?? 'tab'))
      return
    }
    if (url.pathname !== '/mcp') {
      res.writeHead(404).end()
      return
    }
    if (req.method !== 'POST') {
      res.writeHead(405, { allow: 'POST' }).end()
      return
    }
    try {
      const chunks: Buffer[] = []
      let size = 0
      for await (const c of req) {
        size += (c as Buffer).length
        if (size > 64 * 1024 * 1024) throw new Error('payload too large')
        chunks.push(c as Buffer)
      }
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      const hello = (Array.isArray(body) ? body : [body]).find((m) => m?.method === 'initialize')?.params?.clientInfo?.name
      if (typeof hello === 'string' && hello) lastClient = hello
      const named = req.headers['x-gigma-client']
      const agent = String(req.headers['user-agent'] ?? '')
      const who = (typeof named === 'string' && named) || lastClient || (/node|undici|^$/i.test(agent) ? '' : agent)
      const server = buildServer(run, who ? nickname(who) : 'AI', level())
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true })
      res.on('close', () => {
        transport.close()
        server.close()
      })
      await server.connect(transport)
      await transport.handleRequest(req, res, body)
    } catch (e) {
      if (!res.headersSent) {
        res.writeHead(400, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32700, message: String((e as Error).message) }, id: null }))
      }
    }
  })
  return new Promise((resolve, reject) => {
    httpServer.once('error', reject)
    httpServer.listen(port, '127.0.0.1', () =>
      resolve({
        port,
        // AI clients keep connections open (keep-alive): drop them, so the port is free at once for the next launch
        close: () => {
          httpServer.close()
          httpServer.closeAllConnections()
        }
      })
    )
  })
}
