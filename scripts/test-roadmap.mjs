// The six roadmap features, end to end: min / max sizes in auto layout, component properties (boolean, text, instance
// swap), text on a path, prototyping (interactions and the presentation), components and styles pasted from Figma, and
// the plugin catalogue. Also: undo, saving and reopening, references that follow copies.
// Usage: npm run build && node scripts/test-roadmap.mjs [debugPort] [mcpPort]   (defaults 9355 / 7355)
// Runs its own Gigma with a throwaway profile, so the real library is never touched.
import { spawn, spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createRequire } from 'node:module'
import { deflateRawSync } from 'node:zlib'
import { compileSchema, parseSchema, encodeBinarySchema } from 'kiwi-schema'

const port = process.argv[2] ?? '9355'
const mcpPort = process.argv[3] ?? '7355'
const electron = createRequire(import.meta.url)('electron')
const profile = mkdtempSync(join(tmpdir(), 'gigma-roadmap-'))
const work = mkdtempSync(join(tmpdir(), 'gigma-roadmap-files-'))
const wait = (ms) => new Promise((r) => setTimeout(r, ms))
const results = []
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)
const check = (label, got, want) => results.push(`${same(got, want) ? 'PASS' : 'FAIL'}  ${label}: ${JSON.stringify(got)}${same(got, want) ? '' : '  want ' + JSON.stringify(want)}`)
const section = (name) => results.push('---- ' + name)

let mid = 0
async function mcp(name, args = {}) {
  const r = await fetch(`http://127.0.0.1:${mcpPort}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: ++mid, method: 'tools/call', params: { name, arguments: args } }) })
  const j = await r.json()
  if (j.error || j.result?.isError) throw new Error(name + ': ' + JSON.stringify(j.error ?? j.result.content))
  const c = j.result.content[0]
  return c.type === 'text' ? JSON.parse(c.text) : c
}
const fails = async (name, args) => {
  try {
    await mcp(name, args)
    return false
  } catch {
    return true
  }
}

// ---------------------------------------------------------------- a plugin and a catalogue that lists it
const plugDir = join(work, 'hello-catalog')
mkdirSync(plugDir, { recursive: true })
writeFileSync(join(plugDir, 'manifest.json'), JSON.stringify({ id: 'hello-catalog', name: 'Hello catalogue', version: '1.2.0', description: 'A test plugin', author: 'Test', main: 'index.html', permissions: [] }))
writeFileSync(join(plugDir, 'index.html'), '<!doctype html><title>hi</title><p>hello</p>')
const outDir = join(work, 'out')
const packed = spawnSync(process.execPath, ['scripts/pack-plugins.mjs', plugDir, outDir, '--catalog', pathToFileURL(outDir).href], { encoding: 'utf8' })
const entries = JSON.parse(packed.stdout.slice(packed.stdout.indexOf('[', packed.stdout.indexOf('Entries for'))))
const catalogFile = join(work, 'catalog.json')
const writeCatalog = (list) => writeFileSync(catalogFile, JSON.stringify({ version: 1, plugins: list }))
writeCatalog(entries)

function launch() {
  const p = spawn(electron, ['.', `--user-data-dir=${profile}`, `--remote-debugging-port=${port}`], { env: { ...process.env, GIGMA_MCP_PORT: mcpPort, GIGMA_PLUGIN_CATALOG: pathToFileURL(catalogFile).href }, stdio: 'ignore' })
  p.startedAt = Date.now()
  p.exited = new Promise((r) => p.once('exit', () => r(Date.now())))
  return p
}
async function ready() {
  for (let i = 0; i < 150; i++) {
    try {
      await mcp('list_tabs')
      return
    } catch {
      await wait(200)
    }
  }
  throw new Error('Gigma did not start')
}
async function page(match) {
  const targets = await (await fetch(`http://127.0.0.1:${port}/json`)).json()
  const t = targets.filter((p) => p.type === 'page' && match(p.url)).pop()
  if (!t) throw new Error('no such page: ' + targets.map((p) => p.url).join(' | '))
  const ws = new WebSocket(t.webSocketDebuggerUrl)
  await new Promise((r) => ws.addEventListener('open', r, { once: true }))
  let id = 0
  const pending = new Map()
  ws.addEventListener('message', (ev) => {
    const m = JSON.parse(ev.data)
    pending.get(m.id)?.(m.result)
  })
  const send = (method, params) => new Promise((res) => (pending.set(++id, res), ws.send(JSON.stringify({ id, method, params }))))
  return { ws, send, js: (expression) => send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }).then((r) => r?.result?.value ?? r?.exceptionDetails?.exception?.description ?? r?.exceptionDetails?.text ?? null) }
}
const closeWindow = async (app) => {
  // for its first seconds the app shows only the launch splash: the window itself is not there to be closed yet
  await wait(Math.max(0, app.startedAt + 7500 - Date.now()))
  spawnSync('powershell', ['-NoProfile', '-Command', `(Get-Process -Id ${app.pid}).CloseMainWindow() | Out-Null`])
}
const get = (id) => mcp('get_node', { id })
const r1 = (v) => Math.round(v * 10) / 10

// ---------------------------------------------------------------- a clipboard as Figma writes it
const schemaText = `
package fig;
enum NodeType { DOCUMENT = 0; CANVAS = 1; FRAME = 2; TEXT = 3; SYMBOL = 4; INSTANCE = 5; RECTANGLE = 6; }
enum StyleType { NONE = 0; FILL = 1; TEXT = 2; }
enum PropType { BOOL = 0; TEXT = 1; INSTANCE_SWAP = 2; }
enum PropField { VISIBLE = 0; TEXT_DATA = 1; OVERRIDDEN_SYMBOL_ID = 2; }
struct GUID { uint sessionID; uint localID; }
struct Vector { float x; float y; }
struct Color { float r; float g; float b; float a; }
struct Matrix { float m00; float m01; float m02; float m10; float m11; float m12; }
message ParentIndex { GUID guid = 1; string position = 2; }
message Paint { string type = 1; Color color = 2; float opacity = 3; bool visible = 4; }
message TextData { string characters = 1; }
message FontName { string family = 1; string style = 2; }
message AssetRef { string key = 1; }
message StyleId { GUID guid = 1; AssetRef assetRef = 2; }
message GUIDPath { GUID[] guids = 1; }
message OptionalVector { Vector value = 1; }
message PropValue { bool boolValue = 1; TextData textValue = 2; GUID guidValue = 3; }
message PropDef { GUID id = 1; string name = 2; PropType type = 3; }
message PropRef { GUID defID = 1; PropField componentPropNodeField = 2; }
message PropAssign { GUID defID = 1; PropValue value = 2; }
message SymbolData { GUID symbolID = 1; NodeChange[] symbolOverrides = 2; }
message Event { string interactionType = 1; }
message Action { GUID transitionNodeID = 1; string navigationType = 2; string connectionType = 3; string transitionType = 4; float transitionDuration = 5; string easingType = 6; }
message Interaction { Event event = 1; Action[] actions = 2; }
message NodeChange {
  GUID guid = 1; ParentIndex parentIndex = 2; NodeType type = 3; string name = 4; Vector size = 5; Matrix transform = 6; Paint[] fillPaints = 7;
  StyleType styleType = 8; bool internalOnly = 9; TextData textData = 10; FontName fontName = 11; float fontSize = 12;
  StyleId styleIdForFill = 13; StyleId styleIdForText = 14; SymbolData symbolData = 15; GUIDPath guidPath = 16;
  PropDef[] componentPropDefs = 17; PropRef[] componentPropRefs = 18; PropAssign[] componentPropAssignments = 19;
  OptionalVector minSize = 20; OptionalVector maxSize = 21; Interaction[] prototypeInteractions = 22; string key = 23; string textAutoResize = 24;
  string stackMode = 25;
}
message Message { NodeChange[] nodeChanges = 1; }
`
function figmaClipboard() {
  const parsed = parseSchema(schemaText)
  const schema = compileSchema(parsed)
  const g = (n) => ({ sessionID: 1, localID: n })
  const at = (x, y) => ({ m00: 1, m01: 0, m02: x, m10: 0, m11: 1, m12: y })
  const blue = [{ type: 'SOLID', color: { r: 0.1, g: 0.3, b: 0.9, a: 1 }, opacity: 1, visible: true }]
  const white = [{ type: 'SOLID', color: { r: 1, g: 1, b: 1, a: 1 }, opacity: 1, visible: true }]
  const pos = (i) => String.fromCharCode(33 + i)
  const message = {
    nodeChanges: [
      { guid: g(0), type: 'DOCUMENT', name: 'Document' },
      { guid: g(1), parentIndex: { guid: g(0), position: pos(0) }, type: 'CANVAS', name: 'Page' },
      // Figma's hidden page: the styles and the main component of the copied instance
      { guid: g(2), parentIndex: { guid: g(0), position: pos(1) }, type: 'CANVAS', name: 'Internal Only Canvas', internalOnly: true },
      { guid: g(10), parentIndex: { guid: g(2), position: pos(0) }, type: 'RECTANGLE', name: 'Brand/Primary', styleType: 'FILL', fillPaints: blue, key: 'stylekey-primary' },
      { guid: g(11), parentIndex: { guid: g(2), position: pos(1) }, type: 'TEXT', name: 'Heading', styleType: 'TEXT', fontName: { family: 'Arial', style: 'Bold' }, fontSize: 20, key: 'stylekey-heading' },
      {
        guid: g(20), parentIndex: { guid: g(2), position: pos(2) }, type: 'SYMBOL', name: 'Button', size: { x: 160, y: 44 }, transform: at(900, 900), fillPaints: blue, styleIdForFill: { guid: g(10) }, key: 'componentkey-button',
        componentPropDefs: [{ id: g(90), name: 'Show icon', type: 'BOOL' }, { id: g(91), name: 'Label', type: 'TEXT' }],
        minSize: { value: { x: 120, y: 0 } }
      },
      { guid: g(21), parentIndex: { guid: g(20), position: pos(0) }, type: 'RECTANGLE', name: 'icon', size: { x: 16, y: 16 }, transform: at(12, 14), fillPaints: white, componentPropRefs: [{ defID: g(90), componentPropNodeField: 'VISIBLE' }] },
      { guid: g(22), parentIndex: { guid: g(20), position: pos(1) }, type: 'TEXT', name: 'label', size: { x: 70, y: 24 }, transform: at(40, 10), fillPaints: white, textData: { characters: 'Button' }, fontName: { family: 'Arial', style: 'Bold' }, fontSize: 20, styleIdForText: { guid: g(11) }, textAutoResize: 'WIDTH_AND_HEIGHT', componentPropRefs: [{ defID: g(91), componentPropNodeField: 'TEXT_DATA' }] },
      // what was copied: two screens, the first with an instance that goes to the second
      { guid: g(30), parentIndex: { guid: g(1), position: pos(0) }, type: 'FRAME', name: 'Screen A', size: { x: 300, y: 200 }, transform: at(0, 0), fillPaints: white },
      {
        guid: g(31), parentIndex: { guid: g(30), position: pos(0) }, type: 'INSTANCE', name: 'Button', size: { x: 160, y: 44 }, transform: at(20, 20), fillPaints: blue,
        symbolData: { symbolID: g(20), symbolOverrides: [{ guidPath: { guids: [g(22)] }, textData: { characters: 'Buy' } }] },
        componentPropAssignments: [{ defID: g(90), value: { boolValue: false } }],
        prototypeInteractions: [{ event: { interactionType: 'ON_CLICK' }, actions: [{ transitionNodeID: g(40), navigationType: 'NAVIGATE', connectionType: 'INTERNAL_NODE', transitionType: 'SLIDE_FROM_RIGHT', transitionDuration: 0.5, easingType: 'OUT_CUBIC' }] }]
      },
      { guid: g(40), parentIndex: { guid: g(1), position: pos(1) }, type: 'FRAME', name: 'Screen B', size: { x: 300, y: 200 }, transform: at(400, 0), fillPaints: white }
    ]
  }
  const chunk = (bytes) => {
    const z = deflateRawSync(bytes)
    const len = Buffer.alloc(4)
    len.writeUInt32LE(z.length)
    return Buffer.concat([len, z])
  }
  const head = Buffer.alloc(12)
  head.write('fig-kiwi')
  head.writeUInt32LE(15, 8)
  const archive = Buffer.concat([head, chunk(encodeBinarySchema(parsed)), chunk(schema.encodeMessage(message))])
  const meta = Buffer.from(JSON.stringify({ fileKey: 'TESTFILEKEY' })).toString('base64')
  return `<meta charset="utf-8"><span data-metadata="<!--(figmeta)${meta}(/figmeta)-->"></span><span data-buffer="<!--(figma)${archive.toString('base64')}(/figma)-->"></span>`
}

let app
try {
  app = launch()
  await ready()
  const proj = await mcp('create_project', { name: 'Roadmap test' })
  await mcp('show_tab', {})
  await wait(1200)
  const tab = await page((u) => u.includes('#doc='))
  const js = tab.js

  // ================================================================ 1. minimum and maximum sizes
  section('min / max sizes')
  const row = await mcp('create_frame', { name: 'Row', x: 0, y: 0, width: 400, height: 100, layoutMode: 'HORIZONTAL', itemSpacing: 10, padding: 10 })
  const a = await mcp('create_rectangle', { name: 'a', x: 0, y: 0, width: 50, height: 40, parentId: row.id })
  const b = await mcp('create_rectangle', { name: 'b', x: 0, y: 0, width: 50, height: 40, parentId: row.id })
  await mcp('update_node', { id: a.id, layoutGrow: 1, maxWidth: 100 })
  await mcp('update_node', { id: b.id, layoutGrow: 1 })
  check('a filling child stops at its maximum, the other takes the rest', [(await get(a.id)).width, (await get(b.id)).width], [100, 270])
  await mcp('update_node', { id: a.id, maxWidth: null, minWidth: 250 })
  check('a filling child never gets under its minimum', [(await get(a.id)).width, (await get(b.id)).width], [250, 120])
  await mcp('update_node', { id: a.id, minWidth: null, layoutGrow: 0, width: 50 })
  await mcp('update_node', { id: b.id, layoutGrow: 0, width: 50 })
  await mcp('update_node', { id: row.id, primaryAxisSizingMode: 'AUTO', minWidth: 300, primaryAxisAlignItems: 'CENTER' })
  const rowHug = await get(row.id)
  check('a hugging frame is held up by its minimum width and centres its items in it', [rowHug.width, r1((await get(a.id)).x)], [300, 95])
  await mcp('update_node', { id: row.id, minWidth: null, maxWidth: 90 })
  check('…and held down by its maximum', (await get(row.id)).width, 90)
  await mcp('update_node', { id: row.id, maxWidth: null })
  check('without limits it hugs again', (await get(row.id)).width, 130)
  await mcp('update_node', { id: a.id, maxHeight: 30, height: 80 })
  check('a size set by hand is held by the maximum', (await get(a.id)).height, 30)
  await js('editor.undo(), true')
  check('undo brings the size back', (await get(a.id)).height, 40)
  await mcp('update_node', { id: a.id, maxHeight: 30 })
  const txt = await mcp('create_text', { text: 'A long line of text that would run far to the right', x: 0, y: 200, fontSize: 16 })
  const natural = txt.width
  await mcp('update_node', { id: txt.id, maxWidth: 120 })
  const wrapped = await get(txt.id)
  check('an auto-width text wraps at its maximum width', [natural > 200, wrapped.width, wrapped.height > 30, wrapped.textAutoResize ?? 'WIDTH_AND_HEIGHT'], [true, 120, true, 'WIDTH_AND_HEIGHT'])
  await mcp('update_node', { id: txt.id, maxWidth: null })
  check('and is one line again without it', (await get(txt.id)).width, natural)

  // ================================================================ 2. component properties
  section('component properties')
  const icoA = await mcp('create_frame', { name: 'Icon A', x: 0, y: 400, width: 20, height: 20, fill: '#FF0000' })
  const icoB = await mcp('create_frame', { name: 'Icon B', x: 60, y: 400, width: 24, height: 24, fill: '#00AA00' })
  await mcp('create_ellipse', { name: 'dot', x: 4, y: 4, width: 12, height: 12, fill: '#FFFFFF', parentId: icoB.id })
  await mcp('create_component', { ids: [icoA.id] })
  await mcp('create_component', { ids: [icoB.id] })
  const btn = await mcp('create_frame', { name: 'Button', x: 0, y: 500, width: 10, height: 10, fill: '#2563EB', layoutMode: 'HORIZONTAL', itemSpacing: 8, padding: 10, primaryAxisSizingMode: 'AUTO', counterAxisSizingMode: 'AUTO', counterAxisAlignItems: 'CENTER' })
  const slot = await mcp('create_instance', { componentId: icoA.id, x: 0, y: 0, parentId: btn.id })
  const label = await mcp('create_text', { text: 'Button', x: 0, y: 0, fontSize: 14, color: '#FFFFFF', parentId: btn.id })
  await mcp('create_component', { ids: [btn.id] })
  const pShow = await mcp('add_component_property', { componentId: btn.id, type: 'BOOLEAN', name: 'Show icon', layerIds: [slot.id] })
  await mcp('add_component_property', { componentId: btn.id, type: 'TEXT', name: 'Label', layerIds: [label.id] })
  const pSwap = await mcp('add_component_property', { componentId: btn.id, type: 'INSTANCE_SWAP', name: 'Icon', layerIds: [slot.id] })
  check('three properties with the defaults of the main component', pSwap.componentProperties.map((p) => [p.name, p.type, p.default]), [['Show icon', 'BOOLEAN', true], ['Label', 'TEXT', 'Button'], ['Icon', 'INSTANCE_SWAP', icoA.id]])
  check('a TEXT property refuses a layer that is not a text', await fails('add_component_property', { componentId: btn.id, type: 'TEXT', layerIds: [slot.id] }), true)
  const inst = await mcp('create_instance', { componentId: btn.id, x: 300, y: 500 })
  const layerOf = async (name) => (await mcp('get_node', { id: inst.id }), await js(`(() => { const n = editor.descendants('${inst.id}').map((d) => editor.nodes.get(d)).find((n) => n.name === '${name}'); return n ? { id: n.id, visible: n.visible, characters: n.characters ?? null, swapId: n.swapId ?? null, kids: editor.children(n.id).map((c) => editor.nodes.get(c).name), w: n.width, fill: n.fills[0]?.color } : null })()`))
  const mainW = (await get(btn.id)).width
  await mcp('set_instance_properties', { instanceId: inst.id, properties: { 'Show icon': false, Label: 'Buy now' } })
  check('boolean and text properties reach the layers of the instance', [(await layerOf('Icon A')).visible, (await layerOf('Button')).characters], [false, 'Buy now'])
  check('the instance re-flows: the hidden icon leaves the auto layout', (await get(inst.id)).width !== mainW, true)
  check('the main component is untouched', [(await get(slot.id)).visible, (await get(label.id)).characters], [true, 'Button'])
  await mcp('set_instance_properties', { instanceId: inst.id, properties: { 'Show icon': true, Icon: icoB.id } })
  const swapped = await layerOf('Icon A')
  check('instance swap: the nested instance shows the other component', [swapped.visible, swapped.swapId === icoB.id, swapped.kids, swapped.w], [true, true, ['dot'], 24])
  // the swapped-in component changes: the instance follows
  await mcp('update_node', { id: icoB.id, fill: '#AA00AA' })
  check('a change of the swapped-in component reaches the instance', r1((await layerOf('Icon A')).fill.b), 0.7)
  // the label is edited on the canvas of the instance: that sets the property instead of an override
  await mcp('update_node', { id: (await layerOf('Button')).id, text: 'Typed' })
  const afterType = await get(inst.id)
  check('typing into a bound text of an instance sets the property', [afterType.componentProperties.find((p) => p.name === 'Label').value, (await get((await layerOf('Button')).id)).overrides ?? null], ['Typed', null])
  // the main component changes its label: an instance with a value keeps it
  await mcp('update_node', { id: label.id, text: 'Main' })
  check('a set property survives a change of the main component', (await layerOf('Button')).characters, 'Typed')
  await mcp('set_instance_properties', { instanceId: inst.id, properties: { Label: null, Icon: null } })
  const back = await layerOf('Icon A')
  check('null makes a property follow the main component again', [(await layerOf('Button')).characters, back.swapId, back.kids, back.w], ['Main', null, [], 20])
  // variants: the properties move to the set and stay with the instance
  await mcp('set_instance_properties', { instanceId: inst.id, properties: { 'Show icon': false } })
  const variant = await mcp('add_variant', { componentId: btn.id })
  check('with variants the properties belong to the set', [(await get(variant.componentSetId)).componentProps.length, (await get(btn.id)).componentProps ?? null, (await get(variant.id)).componentProperties.length], [3, null, 3])
  await mcp('set_variant', { instanceId: inst.id, properties: { 'Property 1': 'Variant 2' } })
  check('switching the variant keeps the properties of the instance', (await layerOf('Icon A')).visible, false)
  await js(`editor.resetInstance('${inst.id}'), true`)
  check('Reset all changes clears the properties too', [(await get(inst.id)).propValues ?? null, (await layerOf('Icon A')).visible], [null, true])
  const undoSteps = await js('editor.undoStack.length')
  await js('editor.undo(), true')
  check('one undo brings them back', [(await get(inst.id)).propValues?.[pShow.id], (await layerOf('Icon A')).visible, (await js('editor.undoStack.length')) === undoSteps - 1], [false, false, true])

  // ================================================================ 3. text on a path
  section('text on a path')
  const arc = await mcp('create_text', { text: 'Hello curve', x: 600, y: 0, fontSize: 24, fontFamily: 'Arial', path: 'M0 100 C80 0 220 0 300 100', align: 'CENTER' })
  const arcN = await get(arc.id)
  check('a text made with a path takes the box of the path', [arcN.x, arcN.y, Math.round(arcN.width), Math.round(arcN.height), !!arcN.textPath], [600, 25, 300, 75, true])
  const svg = await mcp('export_svg', { id: arc.id })
  const letters = [...String(svg).matchAll(/<text transform="translate\(([-\d.]+) ([-\d.]+)\) rotate\(([-\d.]+)\)"[^>]*>([^<]*)<\/text>/g)]
  check('the SVG writes every letter turned along the curve', [letters.length, letters.map((m) => m[4]).join(''), +letters[0][3] < -10, +letters[letters.length - 1][3] > 10, Math.abs(+letters[5][3]) < 12], [10, 'Hellocurve', true, true, true])
  const mid0 = letters.map((m) => +m[1])
  check('centred on the path', Math.abs((mid0[0] + mid0[mid0.length - 1]) / 2 - 150) < 12, true)
  await mcp('update_node', { id: arc.id, pathStart: 0.8, align: 'LEFT' })
  const svg2 = await mcp('export_svg', { id: arc.id })
  const letters2 = [...String(svg2).matchAll(/<text transform="translate\(([-\d.]+) /g)]
  check('starting near the end, the letters that do not fit are left out', [letters2.length > 0 && letters2.length < 10, +letters2[0][1] > 200], [true, true])
  await mcp('update_node', { id: arc.id, pathStart: 0, pathFlip: true })
  const svg3 = await mcp('export_svg', { id: arc.id })
  const first3 = /<text transform="translate\(([-\d.]+) /.exec(String(svg3))
  check('flipped, the text runs from the other end', +first3[1] > 150, true)
  await mcp('update_node', { id: arc.id, pathFlip: false, align: 'CENTER' })
  const png = await mcp('export_png', { id: arc.id, maxSize: 300 })
  check('it is drawn (PNG export)', png.type, 'image')
  // on a shape: the shape becomes the path
  const ring = await mcp('create_ellipse', { name: 'ring', x: 600, y: 200, width: 200, height: 200, fill: '#EEEEEE' })
  const onRing = await mcp('text_on_path', { shapeId: ring.id, text: 'Round and round' })
  const ringN = await get(onRing.id)
  check('text_on_path: the text takes the place of the shape, the shape is gone', [ringN.type, ringN.x, ringN.y, ringN.width, ringN.height, await fails('get_node', { id: ring.id })], ['TEXT', 600, 200, 200, 200, true])
  await js('editor.undo(), true')
  check('undo: the shape is back, the text is gone', [(await get(ring.id)).type, await fails('get_node', { id: onRing.id })], ['ELLIPSE', true])
  await js('editor.redo(), true')
  const rel = await mcp('text_on_path', { textId: onRing.id, release: true })
  check('release: a plain text and its path as a vector', [(await get(onRing.id)).textPath ?? null, rel.path.type, rel.path.width, (await get(onRing.id)).textAutoResize], [null, 'VECTOR', 200, 'WIDTH_AND_HEIGHT'])
  // glyph outlines are read from the installed fonts, which the browser lists only once the window is on screen
  await js(`(async () => { for (let i = 0; i < 60; i++) { if (document.visibilityState === 'visible' && (await window.queryLocalFonts?.().catch(() => []))?.length) return true; await new Promise((r) => setTimeout(r, 250)) } return false })()`)
  const outlined = await mcp('outline_stroke', { ids: [arc.id] })
  const outN = await get(outlined[0].id)
  check('outline: a text on a path becomes vector letters', [outN.type === 'GROUP' || outN.type === 'VECTOR', Math.round(outN.width) > 80], [true, true])
  await js('editor.undo(), true')

  // ================================================================ 4. prototyping
  section('prototyping')
  const s1 = await mcp('create_frame', { name: 'Home', x: 0, y: 1000, width: 320, height: 480, fill: '#FFFFFF' })
  const s2 = await mcp('create_frame', { name: 'Details', x: 400, y: 1000, width: 320, height: 480, fill: '#FFE9C4' })
  const go = await mcp('create_rectangle', { name: 'Go', x: 40, y: 380, width: 240, height: 56, fill: '#2563EB', parentId: s1.id })
  const backBtn = await mcp('create_rectangle', { name: 'Back', x: 20, y: 20, width: 60, height: 40, fill: '#111111', parentId: s2.id })
  await mcp('update_node', { id: go.id, reactions: [{ trigger: 'ON_CLICK', action: 'NAVIGATE', destinationId: s2.id, transition: 'SLIDE_IN', direction: 'LEFT', duration: 120 }] })
  await mcp('update_node', { id: backBtn.id, reactions: [{ trigger: 'ON_CLICK', action: 'BACK' }] })
  check('a destination must be a screen', await fails('update_node', { id: go.id, reactions: [{ destinationId: backBtn.id }] }), true)
  await mcp('update_page', { prototypeStartId: s1.id })
  const proto = await mcp('get_prototype')
  check('frames and instances on the page are screens, main components are not', proto.screens.map((s) => s.name), ['Row', 'Button', 'Home', 'Details'])
  check('get_prototype lists the screens and their interactions', [proto.startId === s1.id, proto.screens.filter((s) => s.interactions.length).map((s) => [s.name, s.interactions.map((i) => [i.layer, i.trigger, i.action, i.destination ?? null, i.transition ?? null])])], [true, [['Home', [['Go', 'ON_CLICK', 'NAVIGATE', 'Details', 'SLIDE_IN']]], ['Details', [['Back', 'ON_CLICK', 'BACK', null, null]]]]])
  // copies of both screens stay connected to each other, not to the originals
  const dup = await mcp('duplicate_nodes', { ids: [s1.id, s2.id], offsetY: 600 })
  const dupGo = await js(`(() => { const n = editor.descendants('${dup[0].id}').map((d) => editor.nodes.get(d)).find((n) => n.name === 'Go'); return n.reactions[0].destinationId })()`)
  check('screens duplicated together point at each other', dupGo === dup[1].id, true)
  await mcp('delete_nodes', { ids: dup.map((d) => d.id) })
  // the presentation
  await mcp('present', {})
  await wait(600)
  check('the presentation opens on the starting screen', [await js('editor.presenting'), await js(`!!document.querySelector('.presenter canvas')`)], [s1.id, true])
  const clickAt = (lx, ly) =>
    js(`(async () => { const c = document.querySelector('.presenter canvas'); const r = c.getBoundingClientRect(); const n = editor.nodes.get(editor.presenting); const k = Math.min(1, (r.width - 48) / n.width, (r.height - 48) / n.height); const x = r.left + (r.width - n.width * k) / 2 + ${lx} * k; const y = r.top + (r.height - n.height * k) / 2 + ${ly} * k; const ev = (t) => c.dispatchEvent(new PointerEvent(t, { bubbles: true, clientX: x, clientY: y, button: 0, pointerId: 1 })); ev('pointermove'); ev('pointerdown'); ev('pointerup'); await new Promise((r) => setTimeout(r, 700)); return editor.presenting })()`)
  check('a click beside the button goes nowhere', (await clickAt(160, 100)) === s1.id, true)
  check('a click on the button goes to its screen', (await clickAt(160, 408)) === s2.id, true)
  check('Back returns', (await clickAt(50, 40)) === s1.id, true)
  await js(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })), true`)
  await wait(200)
  check('Esc closes the presentation', [await js('editor.presenting'), await js(`!!document.querySelector('.presenter')`)], [null, false])
  // the prototype tab draws the connections; the handle of a selected layer makes one
  await js(`(editor.panelTab = 'prototype', editor.setSelection(['${backBtn.id}']), editor.emit('ui'), true)`)
  await wait(300)
  check('the Prototype tab shows the interactions of the selected layer', await js(`[...document.querySelectorAll('.proto-card')].length`), 1)
  await js(`(editor.panelTab = 'design', editor.emit('ui'), true)`)

  // ================================================================ 5. components and styles pasted from Figma
  section('paste from Figma')
  await mcp('create_page', { name: 'Figma' })
  await wait(300)
  const html = figmaClipboard()
  const paste = () => js(`(async () => { const dt = new DataTransfer(); dt.setData('text/html', ${JSON.stringify(html)}); document.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true })); await new Promise((r) => setTimeout(r, 900)); return 1 })()`)
  const stepsBefore = await js('editor.undoStack.length')
  await paste()
  const fig = await js(`(() => {
    const all = [...editor.nodes.values()]
    const page = editor.currentPageId
    const libPage = [...editor.pages.values()].find((p) => p.name === 'Figma components')
    const inst = all.find((n) => n.pageId === page && n.name === 'Button')
    const main = inst?.componentId ? editor.nodes.get(inst.componentId) : null
    const kid = (name) => inst ? editor.descendants(inst.id).map((d) => editor.nodes.get(d)).find((n) => n.name === name) : null
    const b = all.find((n) => n.pageId === page && n.name === 'Screen B')
    return {
      screens: all.filter((n) => n.pageId === page && !n.parentId).map((n) => n.name).sort(),
      instance: !!inst?.componentId, mainIsComponent: !!main?.isComponent, mainOnLibraryPage: !!main && main.pageId === libPage?.id,
      mainMin: main?.minWidth ?? null, props: (main?.componentProps ?? []).map((p) => p.name + ':' + p.type),
      iconVisible: kid('icon')?.visible ?? null, label: kid('label')?.characters ?? null, labelOverride: kid('label')?.overrides ?? null,
      fillStyle: (editor.meta.colorStyles ?? []).find((s) => s.id === main?.fillStyleId)?.name ?? null,
      textStyle: (editor.meta.textStyles ?? []).find((s) => s.id === kid('label')?.textStyleId)?.name ?? null,
      reaction: inst?.reactions?.map((r) => [r.trigger, r.action, r.destinationId === b?.id, r.transition, r.direction ?? 'LEFT', r.duration]) ?? null,
      mains: all.filter((n) => n.isComponent && n.name === 'Button' && n.pageId === libPage?.id).length
    }
  })()`)
  check('the copied screens arrive, the hidden component does not land among them', fig.screens, ['Screen A', 'Screen B'])
  check('the instance is linked to its main component, kept on the page "Figma components"', [fig.instance, fig.mainIsComponent, fig.mainOnLibraryPage, fig.mains], [true, true, true, 1])
  check('component properties and the minimum width come along', [fig.props, fig.mainMin], [['Show icon:BOOLEAN', 'Label:TEXT'], 120])
  check('the instance has its values: the icon hidden by its property, the label overridden', [fig.iconVisible, fig.label, fig.labelOverride], [false, 'Buy', ['characters']])
  check('shared styles become styles of the document, linked to the layers', [fig.fillStyle, fig.textStyle], ['Brand/Primary', 'Heading'])
  check('the interaction points at the pasted screen', fig.reaction, [['ON_CLICK', 'NAVIGATE', true, 'SLIDE_IN', 'LEFT', 500]])
  check('one paste is one step of history', (await js('editor.undoStack.length')) - stepsBefore, 1)
  await paste()
  const again = await js(`(() => { const all = [...editor.nodes.values()]; const lib = [...editor.pages.values()].find((p) => p.name === 'Figma components'); const insts = all.filter((n) => n.componentId && n.name === 'Button' && n.pageId === editor.currentPageId); return { mains: all.filter((n) => n.isComponent && n.pageId === lib.id).length, sameMain: new Set(insts.map((n) => n.componentId)).size, instances: insts.length, styles: (editor.meta.colorStyles ?? []).length, labels: insts.map((i) => editor.descendants(i.id).map((d) => editor.nodes.get(d)).find((n) => n.name === 'label')?.characters) } })()`)
  check('pasting again uses the component and the styles that are already here', again, { mains: 1, sameMain: 1, instances: 2, styles: 1, labels: ['Buy', 'Buy'] })
  await js('editor.undo(), editor.undo(), true')
  const gone = await js(`({ nodes: [...editor.nodes.values()].filter((n) => n.name === 'Button' && (n.componentId || n.isComponent) && n.figmaKey || n.name === 'Screen A').length, styles: (editor.meta.colorStyles ?? []).length, page: [...editor.pages.values()].some((p) => p.name === 'Figma components') })`)
  check('undo takes back the layers, the styles and the page of components', gone, { nodes: 0, styles: 0, page: false })
  await js('editor.redo(), true')

  // ================================================================ 6. the plugin catalogue
  section('plugin catalogue')
  await mcp('show_tab', { tabId: null })
  await wait(500)
  const shell = await page((u) => !u.includes('#doc=') && !u.startsWith('devtools') && u.includes('index.html'))
  const before = await shell.js('window.gigma.plugins.catalog(false)')
  check('nothing is read until asked', [before.items.length, before.fetchedAt], [0, null])
  const loaded = await shell.js('window.gigma.plugins.catalog(true)')
  check('the catalogue lists the plugin', [loaded.items.map((e) => [e.id, e.version]), loaded.error ?? null], [[['hello-catalog', '1.2.0']], null])
  const installed = await shell.js(`window.gigma.plugins.installFromCatalog('hello-catalog').then((p) => [p.id, p.version], (e) => String(e.message))`)
  check('it installs', installed, ['hello-catalog', '1.2.0'])
  check('and is among the installed plugins', (await shell.js('window.gigma.plugins.list()')).map((p) => p.id), ['hello-catalog'])
  // a package that is not what the catalogue says
  writeCatalog([{ ...entries[0], version: '1.3.0', sha256: '0'.repeat(64) }])
  await shell.js('window.gigma.plugins.catalog(true)')
  const refused = await shell.js(`window.gigma.plugins.installFromCatalog('hello-catalog').then(() => 'installed', (e) => String(e.message))`)
  check('a package with another checksum is refused', /checksum/.test(refused), true)
  check('the installed version stays', (await shell.js('window.gigma.plugins.list()')).map((p) => p.version), ['1.2.0'])
  writeCatalog([{ ...entries[0], id: 'Bad Id' }, { nonsense: true }, entries[0]])
  check('broken entries are skipped', (await shell.js('window.gigma.plugins.catalog(true)')).items.map((e) => e.id), ['hello-catalog'])
  rmSync(catalogFile)
  const offline = await shell.js('window.gigma.plugins.catalog(true)')
  check('when the catalogue cannot be read the last list stays, with the reason', [offline.items.length, !!offline.error], [1, true])
  shell.ws.close()

  // ================================================================ 7. everything is in the file
  section('saving')
  tab.ws.close()
  await closeWindow(app)
  check('the app exits', (await Promise.race([app.exited, wait(20_000).then(() => 0)])) > 0, true)
  app = launch()
  await ready()
  await mcp('open_project', { path: proj.path })
  const tab2 = await page((u) => u.includes('#doc='))
  const kept = await tab2.js(`(() => { const all = [...editor.nodes.values()]; const by = (name) => all.find((n) => n.name === name); return { limits: by('a').maxHeight, props: (all.find((n) => n.isComponentSet)?.componentProps ?? []).length, values: Object.values(by('Button') && all.find((n) => n.componentId && n.propValues)?.propValues || {}), path: !!all.find((n) => n.textPath), reactions: by('Go').reactions.length, start: [...editor.pages.values()].some((p) => p.prototypeStartId === by('Home').id), figma: all.filter((n) => n.figmaKey).length > 0 } })()`)
  check('limits, properties, the text path, interactions and the starting screen are saved', kept, { limits: 30, props: 3, values: [false], path: true, reactions: 1, start: true, figma: true })
  tab2.ws.close()
  await closeWindow(app)
  await Promise.race([app.exited, wait(20_000)])
} catch (e) {
  results.push('FAIL  ' + (e.stack ?? e.message))
} finally {
  console.log(results.join('\n'))
  try {
    app?.kill()
  } catch {
    /* already gone */
  }
  await wait(800)
  try {
    if (!process.env.KEEP) {
      rmSync(profile, { recursive: true, force: true })
      rmSync(work, { recursive: true, force: true })
    } else console.log(profile, work)
  } catch {
    /* a file still held by a dying process */
  }
  process.exit(results.some((r) => r.startsWith('FAIL')) ? 1 : 0)
}
