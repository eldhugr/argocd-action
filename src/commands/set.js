import * as core from '@actions/core'
import { parseList, sleep } from '../util.js'
import { appLink, code, isSecretName, MASK, table, writeSummary } from '../summary.js'

/** Parse newline-separated `name=value` pairs into [{name, value}]. */
export function parseParameters(raw) {
  if (!raw) return []
  return raw
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#'))
    .map((line) => {
      const idx = line.indexOf('=')
      if (idx === -1) {
        throw new Error(`Invalid parameter "${line}" - expected name=value`)
      }
      return { name: line.slice(0, idx).trim(), value: line.slice(idx + 1) }
    })
}

/** Pick the source to mutate. Single-source apps use `spec.source`; multi-source need a name or 1-based position. */
function selectSource(spec, { sourceName, sourcePosition }) {
  if (Array.isArray(spec.sources) && spec.sources.length > 0) {
    if (sourceName) {
      const match = spec.sources.find((s) => s.name === sourceName)
      if (!match) throw new Error(`No source named "${sourceName}" in application`)
      return match
    }
    if (sourcePosition) {
      const pos = Number(sourcePosition)
      if (!Number.isInteger(pos) || pos < 1 || pos > spec.sources.length) {
        throw new Error(`source-position ${sourcePosition} out of range (1..${spec.sources.length})`)
      }
      return spec.sources[pos - 1]
    }
    if (spec.sources.length === 1) return spec.sources[0]
    throw new Error('Application has multiple sources - set `source-name` or `source-position`.')
  }
  if (!spec.source) {
    spec.source = {}
  }
  return spec.source
}

/** Upsert helm parameters into a source, replacing existing entries by name. */
export function applyHelmParameters(source, params) {
  if (!params || params.length === 0) return source
  if (!source.helm) source.helm = {}
  if (!Array.isArray(source.helm.parameters)) source.helm.parameters = []
  const existing = source.helm.parameters
  for (const { name, value } of params) {
    const found = existing.find((p) => p.name === name)
    if (found) found.value = value
    else existing.push({ name, value })
  }
  return source
}

/** Remove helm parameters from a source by name. No-op when none are present. */
export function removeHelmParameters(source, names) {
  if (!names || names.length === 0) return source
  if (!source.helm || !Array.isArray(source.helm.parameters)) return source
  const remove = new Set(names)
  source.helm.parameters = source.helm.parameters.filter((p) => !remove.has(p.name))
  return source
}

/** The delimiter splitting a kustomize override into its matchable name: first of `=`, `:`, `@`, else `:`. */
function kustomizeImageDelim(image) {
  for (const d of ['=', ':', '@']) {
    if (image.includes(d)) return d
  }
  return ':'
}

/**
 * Does an existing kustomize override target the same image as an incoming one? Mirrors `KustomizeImage.Match`: cut
 * both at the *incoming* override's delimiter and compare the name part.
 */
function kustomizeImageMatch(existing, incoming) {
  const delim = kustomizeImageDelim(incoming)
  const name = (s) => {
    const i = s.indexOf(delim)
    return i === -1 ? s : s.slice(0, i)
  }
  return name(existing) === name(incoming)
}

/**
 * Upsert kustomize image overrides, replacing an existing override for the same image by match (else appending).
 * Mirrors `ApplicationSourceKustomize.MergeImage`. No-op when none are given.
 */
export function applyKustomizeImages(source, images) {
  if (!images || images.length === 0) return source
  if (!source.kustomize) source.kustomize = {}
  if (!Array.isArray(source.kustomize.images)) source.kustomize.images = []
  const existing = source.kustomize.images
  for (const image of images) {
    const idx = existing.findIndex((e) => kustomizeImageMatch(e, image))
    if (idx !== -1) existing[idx] = image
    else existing.push(image)
  }
  return source
}

/** Normalize `parameters`: a newline-separated string, an array of `name=value`, or an array of `{name, value}`. */
export function toParams(parameters) {
  if (!parameters) return []
  if (Array.isArray(parameters)) {
    return parameters.flatMap((p) => (typeof p === 'string' ? parseParameters(p) : [p]))
  }
  return parseParameters(parameters)
}

/**
 * Is every requested change present in `source`? Detects a lost update: ArgoCD's `PUT /spec` takes no resourceVersion,
 * so it cannot reject a stale write and two runs against one application silently overwrite each other. Reading our
 * own write back is the only detection available.
 */
export function changesApplied(source, { params = [], unset = [], images = [] }) {
  const helm = source?.helm?.parameters || []
  const kustomize = source?.kustomize?.images || []
  return (
    params.every((p) => helm.some((e) => e.name === p.name && e.value === p.value)) &&
    unset.every((name) => !helm.some((e) => e.name === name)) &&
    images.every((img) => kustomize.includes(img))
  )
}

/** How many times to re-apply a spec update that did not read back. */
export const MAX_SPEC_ATTEMPTS = 3

/**
 * Base delay before re-reading a spec that did not stick, doubled per attempt. Not a courtesy pause: ArgoCD serves
 * `Get` from an informer cache, so a read issued immediately after our own `PUT` can legitimately still show the
 * pre-write spec. With no delay all three attempts land inside a few hundred milliseconds, see the same lagging
 * snapshot, and fail the deploy blaming a concurrent writer that does not exist. Backing off lets the cache catch up,
 * which is what separates a lagging read from a real conflict.
 */
export const SPEC_RETRY_BASE_MS = 500

/**
 * Apply Helm parameters and Kustomize images to an application's source and persist the spec. Reusable op shared by
 * `set` and `deploy`. Returns the parsed inputs ({ params, unset, images }) so callers need not re-parse them.
 *
 * The read-modify-write is verified and retried. `PUT /spec` has no optimistic concurrency, so a second run landing
 * between our GET and our PUT takes the spec with it and our parameters are gone - the deploy then syncs the *other*
 * run's version and reports success. Reading the spec back catches that, and re-applying converges: each attempt
 * rebases on whatever is now current.
 */
export async function setParameters(
  client,
  app,
  {
    parameters,
    unsetParameters,
    kustomizeImages,
    sourceName,
    sourcePosition,
    log = core.info,
    retryBaseMs = SPEC_RETRY_BASE_MS
  } = {}
) {
  const params = toParams(parameters)
  const unset = parseList(unsetParameters)
  const images = parseList(kustomizeImages)
  if (params.length === 0 && unset.length === 0 && images.length === 0) {
    throw new Error(
      'command "set" requires at least one parameter to set (`parameters`), unset (`unset-parameters`), ' +
        'or a kustomize image (`kustomize-images`).'
    )
  }

  // Arm GitHub's redaction before anything can transmit or print these values. The PUT below sends them, and a
  // rejected spec comes back as an ArgoApiError carrying ArgoCD's own message - which routinely echoes the rendered
  // helm invocation - into core.error, the step summary and the `results` output. Registering them alongside the log
  // lines at the end of this function would arm it only once the write succeeded, never on the path that prints.
  for (const { name, value } of params) {
    if (value && isSecretName(name)) core.setSecret(value)
  }

  for (let attempt = 1;; attempt++) {
    const application = await client.getApp(app)
    const spec = application.spec
    const source = selectSource(spec, { sourceName, sourcePosition })

    applyHelmParameters(source, params)
    removeHelmParameters(source, unset)
    applyKustomizeImages(source, images)

    await client.updateSpec(app, spec)

    const after = await client.getApp(app)
    const written = selectSource(after.spec, { sourceName, sourcePosition })
    if (changesApplied(written, { params, unset, images })) break

    if (attempt >= MAX_SPEC_ATTEMPTS) {
      throw new Error(
        `Spec update for ${app} did not read back after ${MAX_SPEC_ATTEMPTS} attempts - ` +
          'another run is most likely updating the same application concurrently.'
      )
    }
    // "did not read back", not "was overwritten": from here the two are indistinguishable, and the backoff below
    // exists precisely because the innocent one, a lagging read, is real - see SPEC_RETRY_BASE_MS.
    const delay = retryBaseMs * 2 ** (attempt - 1)
    core.warning(
      `Spec update for ${app} did not read back; retrying in ${delay}ms (${attempt}/${MAX_SPEC_ATTEMPTS}).`
    )
    await sleep(delay)
  }

  for (const { name, value } of params) {
    // Already registered with the runner above; shown masked here too.
    log(`set ${name}=${isSecretName(name) ? MASK : value}`)
  }
  for (const name of unset) {
    log(`unset ${name}`)
  }
  for (const image of images) {
    log(`set image ${image}`)
  }

  log(`Updated spec for ${app}`)
  return { params, unset, images }
}

/** Headline like "Set 2 parameters, unset 1 parameter and set 1 image on <app>." */
function changeHeadline({ set = 0, unset = 0, images = 0 }, link) {
  const noun = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`
  const parts = []
  if (set) parts.push(`set ${noun(set, 'parameter')}`)
  if (unset) parts.push(`unset ${noun(unset, 'parameter')}`)
  if (images) parts.push(`set ${noun(images, 'image')}`)
  const phrase = parts.length <= 1 ? parts.join('') : `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}`
  return `**${phrase.charAt(0).toUpperCase()}${phrase.slice(1)} on ${link}.**`
}

export async function run(client, app) {
  const { params, unset, images } = await setParameters(client, app, {
    parameters: core.getInput('parameters'),
    unsetParameters: core.getInput('unset-parameters'),
    kustomizeImages: core.getInput('kustomize-images'),
    sourceName: core.getInput('source-name'),
    sourcePosition: core.getInput('source-position')
  })

  const paramRows = [
    ...params.map((p) => [code(p.name), code(isSecretName(p.name) ? MASK : p.value)]),
    ...unset.map((name) => [code(name), 'removed'])
  ]
  const lines = [
    changeHeadline({ set: params.length, unset: unset.length, images: images.length }, appLink(app, client)),
    ''
  ]
  if (paramRows.length > 0) lines.push(table(['Parameter', 'Value'], paramRows))
  if (images.length > 0) {
    if (paramRows.length > 0) lines.push('')
    lines.push(table(['Kustomize image'], images.map((img) => [code(img)])))
  }
  await writeSummary('ArgoCD Set', lines)
}
