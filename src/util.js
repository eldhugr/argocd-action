/** Resolve after `ms` milliseconds. Shared by the polling loops. */
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/** Render a resource as `Kind/namespace/name`; namespace omitted for cluster-scoped ones. */
export function resourceId(r) {
  return `${r.kind}/${r.namespace ? `${r.namespace}/` : ''}${r.name}`
}

/** Split a newline/comma-separated input into a trimmed, non-empty list, dropping `#` comment lines. */
export function parseList(raw) {
  if (!raw) return []
  return String(raw).split(/[\n,]/).map((s) => s.trim()).filter((s) => s && !s.startsWith('#'))
}

/**
 * Parse the `resources` input into ArgoCD SyncOperationResource entries that scope a sync (and the wait after it).
 * Each item is `[group:]kind:name`, mirroring `argocd app sync --resource`; a core resource's blank group is written
 * either `:Service:web` or just `Service:web`.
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
      throw new Error(
        `Invalid resource "${item}" - expected [group:]kind:name (e.g. apps:Deployment:web or :Service:web)`
      )
    }
    return spec
  })
}

/**
 * Does a resource (a `status.resources` entry or a resource-tree node) match one of the `resources` a wait is scoped
 * to? Mirrors ArgoCD's `SyncOperationResource.HasIdentity`: group, kind and name must match exactly (a blank group is
 * the core API group), the namespace only when the scope entry names one.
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

/** ArgoCD's health ordering, best to worst. Aggregating several resources works as the app roll-up does: worst wins. */
export const HEALTH_ORDER = ['Healthy', 'Suspended', 'Progressing', 'Missing', 'Degraded', 'Unknown']

/** The worst of several health statuses; an unrecognised token ranks `Unknown`. Empty is `Healthy` - nothing is ill. */
export function worstHealth(statuses) {
  let worst = -1
  for (const s of statuses) {
    const i = HEALTH_ORDER.indexOf(s)
    worst = Math.max(worst, i === -1 ? HEALTH_ORDER.length - 1 : i)
  }
  return worst === -1 ? 'Healthy' : HEALTH_ORDER[worst]
}

/**
 * Heuristic: does this parameter name look like it holds a secret? Matches common substrings (password, token,
 * secret, ...) and any name ending in "key" (`tls.key`, `apiKey`). Separators and case are ignored. Errs toward
 * masking; used to redact values in step summaries and logs.
 *
 * The ambiguous token "auth" is judged on the leaf segment only: a path like `auth-web.release.commitSHA` carries the
 * app/chart name in its ancestor segments, and matching "auth" there would mask the commit SHA everywhere in the job.
 * As a leaf it still catches `basicAuth`, `oauth`.
 */
export function isSecretName(name) {
  const n = String(name || '').toLowerCase().replace(/[-_.]/g, '')
  if (/pass|pwd|secret|token|credential|signature|apikey|accesskey|privatekey/.test(n) || /key$/.test(n)) return true
  const leaf = String(name || '').toLowerCase().split('.').pop().replace(/[-_]/g, '')
  return /auth/.test(leaf)
}
