// Layers refer to other layers by id: an instance to its main component, an interaction to the frame it goes to,
// a Spec card to the frames it is wired to. When layers are copied (paste, duplicate, pages imported from another
// file) every copy gets a new id, and these references have to follow to the copies.
import type { GNode } from './types'

/**
 * Point the references of a copied layer at the copies. `map` returns the new id of a layer that was copied too,
 * or undefined for a layer that was not (the reference then stays as it is: within one document it is still right).
 * Changes `n` in place and returns it.
 */
export function remapRefs<T extends GNode>(n: T, map: (id: string) => string | undefined): T {
  const one = (id: string | undefined): string | undefined => (id ? (map(id) ?? id) : id)
  const many = (ids: string[] | undefined): string[] | undefined => ids?.map((id) => map(id) ?? id)
  if (n.componentId) n.componentId = one(n.componentId)
  if (n.sourceId) n.sourceId = one(n.sourceId)
  if (n.swapId) n.swapId = one(n.swapId)
  if (n.propValues) {
    // the value of an instance swap property is the id of a main component
    const next: Record<string, boolean | string> = {}
    for (const [k, v] of Object.entries(n.propValues)) next[k] = typeof v === 'string' ? (map(v) ?? v) : v
    n.propValues = next
  }
  if (n.reactions) n.reactions = n.reactions.map((r) => (r.destinationId && map(r.destinationId) ? { ...r, destinationId: map(r.destinationId) } : r))
  if (n.spec?.targets || n.spec?.sources) n.spec = { ...n.spec, targets: many(n.spec.targets), sources: many(n.spec.sources) }
  if (n.guide?.targets) n.guide = { ...n.guide, targets: many(n.guide.targets) }
  return n
}
