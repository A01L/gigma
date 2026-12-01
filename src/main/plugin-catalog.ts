// The plugin catalogue: a list of plugins kept in the Gigma repository (plugins/catalog.json), read only when the
// user asks for it. Gigma stays an offline program: nothing is fetched until the catalogue is opened or a plugin is
// installed from it. Every package is checked against the SHA-256 written in the catalogue before it is installed.
import { app, net } from 'electron'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { CatalogEntry, CatalogState, PluginInfo } from '../shared/api'
import { installPackage, listPlugins, PLUGIN_EXT } from './plugins'

/** where the catalogue lives; GIGMA_PLUGIN_CATALOG points a test (or a team) at another list */
const CATALOG_URL = process.env.GIGMA_PLUGIN_CATALOG || 'https://raw.githubusercontent.com/A01L/gigma/main/plugins/catalog.json'
const MAX_INDEX = 2 * 1024 * 1024
const MAX_PACKAGE = 40 * 1024 * 1024
const ID_RE = /^[a-z0-9][a-z0-9-]{1,48}$/

const cacheFile = () => {
  const d = join(app.getPath('userData'), 'plugins')
  mkdirSync(d, { recursive: true })
  return join(d, 'catalog-cache.json')
}

async function download(url: string, limit: number): Promise<Buffer> {
  const u = new URL(url)
  // a local list is allowed for tests and for a team that keeps its own catalogue on disk
  if (u.protocol === 'file:') {
    const buf = readFileSync(fileURLToPath(u))
    if (buf.length > limit) throw new Error('the file is too large')
    return buf
  }
  const local = u.hostname === '127.0.0.1' || u.hostname === 'localhost'
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && local)) throw new Error('only https addresses are allowed')
  const ctl = new AbortController()
  const timer = setTimeout(() => ctl.abort(), 30_000)
  try {
    const res = await net.fetch(u.href, { signal: ctl.signal, credentials: 'omit', cache: 'no-store' })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    const size = Number(res.headers.get('content-length') ?? 0)
    if (size > limit) throw new Error('the file is too large')
    const buf = Buffer.from(await res.arrayBuffer())
    if (buf.length > limit) throw new Error('the file is too large')
    return buf
  } catch (e) {
    throw new Error((e as Error).name === 'AbortError' ? 'the server did not answer in time' : (e as Error).message)
  } finally {
    clearTimeout(timer)
  }
}

/** an entry of the catalogue, or null when it is not one (a list written by hand may have mistakes: they are skipped) */
function entryOf(raw: unknown, base: string): CatalogEntry | null {
  const e = raw as Record<string, unknown>
  if (!e || typeof e !== 'object') return null
  const str = (v: unknown, max: number) => (typeof v === 'string' ? v.slice(0, max) : '')
  const id = str(e.id, 60)
  const sha256 = str(e.sha256, 64).toLowerCase()
  if (!ID_RE.test(id) || !/^[0-9a-f]{64}$/.test(sha256) || !str(e.name, 80).trim() || !str(e.version, 30)) return null
  let url: string
  try {
    // a package may be named relative to the catalogue itself
    url = new URL(str(e.download, 600), base).href
  } catch {
    return null
  }
  const icon = str(e.icon, 60_000)
  let homepage = str(e.homepage, 300)
  if (!/^https:\/\//i.test(homepage)) homepage = ''
  return {
    id,
    name: str(e.name, 80).trim(),
    version: str(e.version, 30),
    description: str(e.description, 400),
    author: str(e.author, 80),
    homepage: homepage || undefined,
    // pictures come inside the list itself, so showing the catalogue asks no other server for anything
    icon: /^data:image\/(png|svg\+xml|jpeg|webp);/i.test(icon) ? icon : undefined,
    download: url,
    sha256,
    size: typeof e.size === 'number' && e.size > 0 ? e.size : undefined,
    permissions: Array.isArray(e.permissions) ? e.permissions.filter((p): p is string => typeof p === 'string').slice(0, 8) : []
  }
}

function parse(text: string, base: string): CatalogEntry[] {
  const data = JSON.parse(text) as { plugins?: unknown[] } | unknown[]
  const list = Array.isArray(data) ? data : Array.isArray(data?.plugins) ? data.plugins : null
  if (!list) throw new Error('the catalogue has no list of plugins')
  const seen = new Set<string>()
  const out: CatalogEntry[] = []
  for (const raw of list.slice(0, 2000)) {
    const e = entryOf(raw, base)
    if (e && !seen.has(e.id)) {
      seen.add(e.id)
      out.push(e)
    }
  }
  return out.sort((a, b) => a.name.localeCompare(b.name))
}

function cached(): { items: CatalogEntry[]; fetchedAt: number } | null {
  try {
    const c = JSON.parse(readFileSync(cacheFile(), 'utf8')) as { items: CatalogEntry[]; fetchedAt: number; url?: string }
    return Array.isArray(c.items) && c.url === CATALOG_URL ? { items: c.items, fetchedAt: c.fetchedAt } : null
  } catch {
    return null
  }
}

/** the catalogue as last read; `refresh` reads it from the network again (the only time anything is fetched) */
export async function catalog(refresh: boolean): Promise<CatalogState> {
  const old = cached()
  if (!refresh) return { items: old?.items ?? [], fetchedAt: old?.fetchedAt ?? null }
  try {
    const items = parse((await download(CATALOG_URL, MAX_INDEX)).toString('utf8'), CATALOG_URL)
    const state = { items, fetchedAt: Date.now() }
    writeFileSync(cacheFile(), JSON.stringify({ ...state, url: CATALOG_URL }))
    return state
  } catch (e) {
    // offline or a broken list: the last one that was read stays on screen
    return { items: old?.items ?? [], fetchedAt: old?.fetchedAt ?? null, error: (e as Error).message }
  }
}

/** Download a plugin of the catalogue, check it and install it (an installed one is replaced: this is also the update). */
export async function installFromCatalog(id: string): Promise<PluginInfo> {
  const entry = cached()?.items.find((e) => e.id === id)
  if (!entry) throw new Error('this plugin is not in the catalogue (load the catalogue again)')
  const bytes = await download(entry.download, MAX_PACKAGE)
  const sum = createHash('sha256').update(bytes).digest('hex')
  if (sum !== entry.sha256) throw new Error('the downloaded package does not match the catalogue (checksum mismatch): it was not installed')
  const tmp = join(app.getPath('temp'), `gigma-catalog-${process.pid}-${Date.now()}${PLUGIN_EXT}`)
  writeFileSync(tmp, bytes)
  // an installed plugin of the same id is replaced by installPackage; when the new package is not what the catalogue
  // promised, the old one is put back
  const before = listPlugins().find((p) => p.id === id && !p.devPath)
  const backup = before ? readPackageDir(id) : null
  try {
    const info = installPackage(tmp)
    if (info.id !== id) {
      rmSync(join(app.getPath('userData'), 'plugins', info.id), { recursive: true, force: true })
      throw new Error(`the package is the plugin "${info.id}", not "${id}": it was not installed`)
    }
    return info
  } catch (e) {
    if (backup) restorePackageDir(id, backup)
    throw e
  } finally {
    rmSync(tmp, { force: true })
  }
}

// ---- a copy of an installed plugin, kept in memory while its update is installed
type Files = { name: string; data: Buffer }[]
function readPackageDir(id: string): Files | null {
  const root = join(app.getPath('userData'), 'plugins', id)
  if (!existsSync(root)) return null
  const out: Files = []
  const walk = (dir: string, prefix: string) => {
    for (const name of readdirSync(dir)) {
      const full = join(dir, name)
      if (statSync(full).isDirectory()) walk(full, prefix + name + '/')
      else out.push({ name: prefix + name, data: readFileSync(full) })
    }
  }
  walk(root, '')
  return out
}
function restorePackageDir(id: string, files: Files): void {
  const root = join(app.getPath('userData'), 'plugins', id)
  rmSync(root, { recursive: true, force: true })
  for (const f of files) {
    const target = join(root, f.name)
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, f.data)
  }
}
