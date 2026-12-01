// Packs plugin folders into .gplug packages.
// Usage: node scripts/pack-plugins.mjs <folder> [output folder] [--catalog <base download url>]
//   <folder> is either one plugin (it has manifest.json) or a folder of plugin folders.
//   Packages are written next to the plugin folders unless an output folder is given.
//   --catalog prints the entries for plugins/catalog.json (id, version, SHA-256, size…): the package is expected at
//   <base download url>/<id>.gplug, e.g. the assets of a GitHub release.
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { crc32, deflateRawSync } from 'node:zlib'
import { createHash } from 'node:crypto'

/** minimal zip writer (deflate), same layout as src/main/zip.ts */
function zip(entries) {
  const parts = []
  const central = []
  let offset = 0
  for (const e of entries) {
    const name = Buffer.from(e.name, 'utf8')
    const comp = deflateRawSync(e.data)
    const crc = crc32(e.data)
    const head = Buffer.alloc(30)
    head.writeUInt32LE(0x04034b50, 0)
    head.writeUInt16LE(20, 4)
    head.writeUInt16LE(0x0800, 6)
    head.writeUInt16LE(8, 8)
    head.writeUInt32LE(0x00210000, 10)
    head.writeUInt32LE(crc, 14)
    head.writeUInt32LE(comp.length, 18)
    head.writeUInt32LE(e.data.length, 22)
    head.writeUInt16LE(name.length, 26)
    parts.push(head, name, comp)
    const c = Buffer.alloc(46)
    c.writeUInt32LE(0x02014b50, 0)
    c.writeUInt16LE(20, 4)
    c.writeUInt16LE(20, 6)
    c.writeUInt16LE(0x0800, 8)
    c.writeUInt16LE(8, 10)
    c.writeUInt32LE(0x00210000, 12)
    c.writeUInt32LE(crc, 16)
    c.writeUInt32LE(comp.length, 20)
    c.writeUInt32LE(e.data.length, 24)
    c.writeUInt16LE(name.length, 28)
    c.writeUInt32LE(offset, 42)
    central.push(c, name)
    offset += 30 + name.length + comp.length
  }
  const dir = Buffer.concat(central)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(entries.length, 8)
  end.writeUInt16LE(entries.length, 10)
  end.writeUInt32LE(dir.length, 12)
  end.writeUInt32LE(offset, 16)
  return Buffer.concat([...parts, dir, end])
}

const catalogAt = process.argv.indexOf('--catalog')
const catalogBase = catalogAt > 0 ? (process.argv[catalogAt + 1] ?? '').replace(/\/+$/, '') : null
if (catalogAt > 0) process.argv.splice(catalogAt, 2)
const catalogEntries = []
const src = process.argv[2]
if (!src || !existsSync(src)) {
  console.error('Usage: node scripts/pack-plugins.mjs <plugin folder | folder of plugins> [output folder]')
  process.exit(1)
}
const root = resolve(src)
const single = existsSync(join(root, 'manifest.json'))
const folders = single ? [root] : readdirSync(root).map((n) => join(root, n)).filter((d) => statSync(d).isDirectory() && existsSync(join(d, 'manifest.json')))
const out = resolve(process.argv[3] ?? (single ? dirname(root) : root))
mkdirSync(out, { recursive: true })
if (!folders.length) console.error('No plugin folders (with manifest.json) found in ' + root)
for (const dir of folders) {
  const entries = []
  const walk = (d, prefix) => {
    for (const name of readdirSync(d)) {
      if (name.startsWith('.')) continue
      const p = join(d, name)
      if (statSync(p).isDirectory()) walk(p, prefix + name + '/')
      else entries.push({ name: prefix + name, data: readFileSync(p) })
    }
  }
  walk(dir, '')
  const manifest = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8'))
  const file = join(out, manifest.id + '.gplug')
  const bytes = zip(entries)
  writeFileSync(file, bytes)
  console.log(`${file}  (${entries.length} files, ${manifest.name} ${manifest.version})`)
  if (catalogBase !== null) {
    // a small icon travels inside the catalogue itself, so showing the list asks no other server for anything
    let icon
    const iconFile = manifest.icon ? join(dir, manifest.icon) : null
    if (iconFile && existsSync(iconFile) && statSync(iconFile).size <= 40_000) {
      const mime = /\.svg$/i.test(iconFile) ? 'image/svg+xml' : /\.png$/i.test(iconFile) ? 'image/png' : /\.jpe?g$/i.test(iconFile) ? 'image/jpeg' : /\.webp$/i.test(iconFile) ? 'image/webp' : null
      if (mime) icon = `data:${mime};base64,${readFileSync(iconFile).toString('base64')}`
    }
    catalogEntries.push({
      id: manifest.id,
      name: manifest.name,
      version: manifest.version,
      description: manifest.description ?? '',
      author: manifest.author ?? '',
      ...(icon && { icon }),
      download: `${catalogBase}/${manifest.id}.gplug`,
      sha256: createHash('sha256').update(bytes).digest('hex'),
      size: bytes.length,
      permissions: manifest.permissions ?? []
    })
  }
}
if (catalogBase !== null) console.log('\nEntries for plugins/catalog.json:\n' + JSON.stringify(catalogEntries, null, 2))
