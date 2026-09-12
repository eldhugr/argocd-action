/**
 * Structural JSON diff reproducing `argocd app diff`'s diff / no-diff decision. We compare the server-computed
 * `normalizedLiveState` (live, with ignoreDifferences and normalizers already applied) against `predictedLiveState`
 * (target) - what the CLI renders, without reimplementing ArgoCD's normalization engine, which runs server-side.
 */

import { isSecretName, resourceId } from './util.js'

function isObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
}

/**
 * Walk two JSON values and collect the paths that differ, as { path, type, owner } where type is
 * 'added' | 'removed' | 'changed'.
 *
 * `owner` is the `name` of the nearest enclosing named object, carried down so the renderer can judge a value by what
 * it belongs to rather than by its own key. Kubernetes puts secrets in `{name, value}` pairs: an EnvVar's path ends in
 * the useless `.value` while the telling half, `API_TOKEN`, sits in a sibling the path cannot see.
 */
export function deepDiff(live, target, path = '', acc = [], owner = '') {
  if (live === target) return acc

  if (Array.isArray(live) && Array.isArray(target)) {
    const max = Math.max(live.length, target.length)
    for (let i = 0; i < max; i++) {
      const p = `${path}[${i}]`
      if (i >= live.length) acc.push({ path: p, type: 'added', after: target[i], owner })
      else if (i >= target.length) acc.push({ path: p, type: 'removed', before: live[i], owner })
      else deepDiff(live[i], target[i], p, acc, owner)
    }
    return acc
  }

  if (isObject(live) && isObject(target)) {
    // A named object renames the scope for everything beneath it; anything else inherits the name it sits under.
    const named = typeof live.name === 'string' ? live.name : typeof target.name === 'string' ? target.name : owner
    const keys = new Set([...Object.keys(live), ...Object.keys(target)])
    for (const key of keys) {
      const p = path ? `${path}.${key}` : key
      const inLive = Object.prototype.hasOwnProperty.call(live, key)
      const inTarget = Object.prototype.hasOwnProperty.call(target, key)
      if (!inLive) acc.push({ path: p, type: 'added', after: target[key], owner: named })
      else if (!inTarget) acc.push({ path: p, type: 'removed', before: live[key], owner: named })
      else deepDiff(live[key], target[key], p, acc, named)
    }
    return acc
  }

  // Primitives (or type mismatch) that aren't strictly equal.
  acc.push({ path: path || '(root)', type: 'changed', before: live, after: target, owner })
  return acc
}

function parseState(state) {
  if (state === undefined || state === null || state === '') return null
  if (typeof state === 'object') return state
  try {
    return JSON.parse(state)
  } catch {
    return null
  }
}

/**
 * Compare one managed-resource entry. Returns { changed, kind, name, namespace, status, paths }, where status is
 * 'added' (target only, will be created), 'pruned' (live only, will be deleted), 'modified' or 'same'.
 */
export function diffResource(item) {
  const live = parseState(item.normalizedLiveState ?? item.liveState)
  const target = parseState(item.predictedLiveState ?? item.targetState)

  const meta = {
    group: item.group || '',
    kind: item.kind || '',
    name: item.name || '',
    namespace: item.namespace || ''
  }

  if (live === null && target !== null) {
    return { ...meta, changed: true, status: 'added', paths: [] }
  }
  if (live !== null && target === null) {
    return { ...meta, changed: true, status: 'pruned', paths: [] }
  }
  if (live === null && target === null) {
    return { ...meta, changed: false, status: 'same', paths: [] }
  }

  const paths = deepDiff(live, target)
  return { ...meta, changed: paths.length > 0, status: paths.length > 0 ? 'modified' : 'same', paths }
}

/** Diff every item in a managed-resources response. Returns { hasDiff, resources: [diffResource(...)] }. */
export function diffManagedResources(items = []) {
  const resources = items.map(diffResource)
  return { hasDiff: resources.some((r) => r.changed), resources }
}

/**
 * Container-image changes among diffed resources: changed fields whose path ends in `.image`. Returns deduped
 * `{ before, after }` pairs for a concise `old → new` transition. Non-string or missing values are skipped.
 */
export function imageChanges(resources = []) {
  const seen = new Set()
  const changes = []
  for (const r of resources) {
    if (!r.changed) continue
    for (const p of r.paths || []) {
      if (p.type !== 'changed' || !/(^|\.)image$/.test(p.path)) continue
      const before = typeof p.before === 'string' ? p.before : ''
      const after = typeof p.after === 'string' ? p.after : ''
      if (!before && !after) continue
      const key = `${before}\u0000${after}`
      if (seen.has(key)) continue
      seen.add(key)
      changes.push({ before, after })
    }
  }
  return changes
}

// --- Unified (pretty) diff rendering ---------------------------------------

/** Max field changes rendered per resource before the rest are summarised. */
const DEFAULT_MAX_FIELDS = 50
/** Cap a single rendered value so one long field can't dominate the block. */
const VALUE_CAP = 160
/** Masked-value placeholder. Mirrors MASK in summary.js, unimportable here without pulling in @actions/core. */
const SECRET_MASK = '***'

/** Render a JSON value as a single-line string for a diff line. */
function formatValue(v) {
  if (v === undefined) return ''
  if (v === null) return 'null'
  if (typeof v === 'string') return v
  if (typeof v === 'number' || typeof v === 'boolean') return String(v)
  try {
    return JSON.stringify(v)
  } catch {
    return String(v)
  }
}

/** Collapse newlines/runs of whitespace and cap the length of a value cell. */
function oneLine(value, cap = VALUE_CAP) {
  const s = String(value).replace(/\s*\n\s*/g, ' ')
  return s.length > cap ? `${s.slice(0, cap)}...` : s
}

/**
 * Path segments whose children name a *reference* to a secret rather than a secret: `secretRef.name` is which Secret
 * a workload mounts, `secretKeyRef.key` which key of it. Masking those hides the most review-relevant part of a change
 * - that a workload moved from `db-creds-v1` to `db-creds-v2` - while protecting nothing, since the value itself lives
 * in the Secret and never appears in this diff.
 */
const REFERENCE_PARENTS = new Set([
  'secret',
  'secretref',
  'secretkeyref',
  'configmap',
  'configmapref',
  'configmapkeyref'
])

/** The last and second-to-last `.` segments of a field path, array index stripped. */
function pathSegments(path) {
  const segments = String(path).split('.')
  return {
    leaf: segments[segments.length - 1] || '',
    parent: (segments[segments.length - 2] || '').replace(/\[\d+\]$/, '').toLowerCase()
  }
}

/**
 * Should this field's value be masked? True for every field of a `Secret`, and for any field whose own path looks like
 * a credential. Kind alone is not enough: the same credential passed to a Deployment as
 * `env: [{name: API_TOKEN, value: ...}]` is an ordinary field of an ordinary resource, and with `unified-diff` would
 * otherwise be printed verbatim into the job log and step summary.
 *
 * `owner` (the sibling `name`, carried down by deepDiff) is what catches that, and is consulted for the `value` half
 * of a `{name, value}` pair and nowhere else - the one case it was introduced for. Applied to every field it judges a
 * resource by its own name instead: isSecretName matches "auth" in a leaf, so a Deployment called `oauth-proxy` had
 * every field masked, image tag and commit SHA included, while the summary went on printing the real images.
 */
export function isSecretField({ path = '', owner = '' } = {}) {
  const { leaf, parent } = pathSegments(path)
  if (REFERENCE_PARENTS.has(parent)) return false
  if (leaf === 'value' && isSecretName(owner)) return true
  return isSecretName(path)
}

/**
 * Mask credential values *inside* a composite value before it is rendered. isSecretField judges a field by its own
 * identity, which works only once the diff has descended to the leaf. A newly *added* EnvVar never gets that far:
 * deepDiff emits the whole `{name, value}` object as one `added` entry (there is no sibling to read a name from,
 * because the sibling is inside the value), and a whole `env: [...]` key can arrive the same way. Both used to render
 * verbatim - so masking held for a credential whose value changed and failed for one that was introduced, the more
 * common direction.
 *
 * Redacting in place rather than masking the whole composite keeps the half that matters for review, which variable
 * was added, and drops only its value.
 */
function redactValues(value, parentKey = '') {
  if (REFERENCE_PARENTS.has(parentKey)) return value
  if (Array.isArray(value)) return value.map((v) => redactValues(v, parentKey))
  if (!isObject(value)) return value
  const named = typeof value.name === 'string' && isSecretName(value.name)
  const out = {}
  for (const [key, v] of Object.entries(value)) {
    if (key === 'value' && named) out[key] = SECRET_MASK
    else if (isSecretName(key)) out[key] = SECRET_MASK
    else out[key] = redactValues(v, key.toLowerCase())
  }
  return out
}

/**
 * Format one field value for a diff line. `Secret` values are masked so they never reach the step summary, a PR
 * comment, or the job log. Shared by the unified renderer and the `diff` command's job log.
 */
export function renderFieldValue(value, { secret = false } = {}) {
  return secret ? SECRET_MASK : oneLine(formatValue(redactValues(value)))
}

/**
 * Render one resource's changes as unified-diff lines (`-` old / `+` new), headed by a `@@ Kind/namespace/name @@`
 * hunk line. `Secret` values are masked. Returns an array of lines.
 */
function renderResourceDiff(r, { maxFields = DEFAULT_MAX_FIELDS } = {}) {
  const id = resourceId(r)
  if (r.status === 'added') return [`@@ ${id} (added) @@`, '+ (resource created)']
  if (r.status === 'pruned') return [`@@ ${id} (pruned) @@`, '- (resource deleted)']

  const wholeResourceIsSecret = r.kind === 'Secret'
  const lines = [`@@ ${id} @@`]
  for (const p of r.paths.slice(0, maxFields)) {
    const secret = wholeResourceIsSecret || isSecretField(p)
    const value = (x) => renderFieldValue(x, { secret })
    if (p.type === 'added') {
      lines.push(`+ ${p.path}: ${value(p.after)}`)
    } else if (p.type === 'removed') {
      lines.push(`- ${p.path}: ${value(p.before)}`)
    } else {
      lines.push(`- ${p.path}: ${value(p.before)}`)
      lines.push(`+ ${p.path}: ${value(p.after)}`)
    }
  }
  if (r.paths.length > maxFields) {
    lines.push(`  ... and ${r.paths.length - maxFields} more field(s)`)
  }
  return lines
}

/**
 * Render the changed resources of a computeDiff() result as one unified diff string (no code fence), for a ```diff
 * block in the step summary or a PR comment. Unchanged resources are skipped; '' when nothing changed.
 */
export function renderUnifiedDiff(resources = [], { maxFields = DEFAULT_MAX_FIELDS } = {}) {
  return resources.filter((r) => r.changed).map((r) => renderResourceDiff(r, { maxFields }).join('\n')).join('\n')
}
