/** Resolve after `ms` milliseconds. Shared by the polling loops. */
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/**
 * Render a managed/status resource as `Kind/namespace/name` (namespace omitted
 * for cluster-scoped resources). Shared by the diff and restart log output.
 */
export function resourceId(r) {
  return `${r.kind}/${r.namespace ? `${r.namespace}/` : ''}${r.name}`
}

/**
 * Split a newline/comma-separated input into a trimmed, non-empty list,
 * dropping `#` comment lines. Used for sync-options and similar list inputs.
 */
export function parseList(raw) {
  if (!raw) return []
  return String(raw)
    .split(/[\n,]/)
    .map((s) => s.trim())
    .filter((s) => s && !s.startsWith('#'))
}

/**
 * Parse the `resources` input into ArgoCD SyncOperationResource entries that
 * scope a sync (and the wait that follows it) to specific resources. Each
 * newline/comma item is `[group:]kind:name` (mirrors `argocd app sync
 * --resource`); the group is blank for core resources, given as either
 * `:Service:web` or just `Service:web`.
 */
export function parseResources(raw) {
  return parseList(raw).map((item) => {
    const parts = item.split(':').map((s) => s.trim())
    const spec =
      parts.length === 2
        ? { group: '', kind: parts[0], name: parts[1] }
        : parts.length === 3
          ? { group: parts[0], kind: parts[1], name: parts[2] }
          : null
    if (!spec || !spec.kind || !spec.name) {
      throw new Error(`Invalid resource "${item}" - expected [group:]kind:name (e.g. apps:Deployment:web or :Service:web)`)
    }
    return spec
  })
}

/**
 * Does a resource (a `status.resources` entry or a resource-tree node, i.e.
 * anything with group/kind/namespace/name) match one of the `resources` a wait
 * is scoped to? Mirrors ArgoCD's own selective-sync matching
 * (`SyncOperationResource.HasIdentity`): group, kind and name must match
 * exactly (a blank group is the core API group), the namespace only when the
 * scope entry names one.
 */
export function matchesResource(resource, resources) {
  if (!resource) return false
  return resources.some(
    (s) =>
      (resource.group || '') === (s.group || '') &&
      resource.kind === s.kind &&
      resource.name === s.name &&
      (!s.namespace || resource.namespace === s.namespace)
  )
}

/**
 * ArgoCD's health-status ordering, best to worst. Used to aggregate the health
 * of several resources the way the app-level health does: the worst one wins.
 */
export const HEALTH_ORDER = ['Healthy', 'Suspended', 'Progressing', 'Missing', 'Degraded', 'Unknown']

/**
 * The worst of several health statuses per HEALTH_ORDER; an unrecognised token
 * ranks as `Unknown`. An empty list is `Healthy` - nothing is unhealthy.
 */
export function worstHealth(statuses) {
  let worst = -1
  for (const s of statuses) {
    const i = HEALTH_ORDER.indexOf(s)
    worst = Math.max(worst, i === -1 ? HEALTH_ORDER.length - 1 : i)
  }
  return worst === -1 ? 'Healthy' : HEALTH_ORDER[worst]
}
