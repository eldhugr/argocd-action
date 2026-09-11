import * as core from '@actions/core'
import { diffManagedResources, isSecretField, renderUnifiedDiff, renderFieldValue } from '../diff.js'
import { parseBool } from '../config.js'
import { sleep, resourceId } from '../util.js'
import { appLink, code, table, writeSummary } from '../summary.js'

const REFRESH_ANNOTATION = 'argocd.argoproj.io/refresh'

/** How long to wait for the controller to finish a requested refresh. */
export const REFRESH_TIMEOUT_MS = 60000

/**
 * Trigger a refresh and wait until the controller has cleared the refresh
 * annotation, so managed-resources reflects the freshly reconciled state.
 *
 * @returns {Promise<boolean>} whether the refresh actually completed. A `false`
 *   means the diff that follows is computed against *stale* state, which the
 *   caller must not read as authoritative - see computeDiff.
 */
async function refreshAndWait(client, app, refresh, { timeoutMs = REFRESH_TIMEOUT_MS, intervalMs = 2000 } = {}) {
  await client.getApp(app, { refresh })
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const application = await client.getApp(app)
    const annotations = application.metadata?.annotations || {}
    if (!annotations[REFRESH_ANNOTATION]) return true
    await sleep(intervalMs)
  }
  return false
}

/**
 * Refresh (optionally) and compute the live-vs-target diff for an application.
 * Reusable op shared by the `diff` and `deploy` commands.
 *
 * `refreshed` reports whether the target state the diff is based on is current.
 * It is `false` only when a requested refresh did not finish in time, and it
 * matters most when the diff comes back *empty*: "no diff" computed against
 * stale state is indistinguishable from "nothing to do", and in `deploy` that
 * is the difference between syncing the new image and silently not deploying
 * at all. Callers that branch on `hasDiff` must check it.
 *
 * @returns {Promise<{hasDiff: boolean, resources: object[], refreshed: boolean}>}
 */
export async function computeDiff(client, app, { refresh = 'normal', refreshTimeoutMs, log = core.info } = {}) {
  let refreshed = true
  if (refresh && refresh !== 'false') {
    log(`Refreshing ${app} (${refresh})...`)
    refreshed = await refreshAndWait(client, app, refresh, { timeoutMs: refreshTimeoutMs })
    if (!refreshed) {
      core.warning(
        `Refresh of ${app} did not complete within ${Math.round((refreshTimeoutMs || REFRESH_TIMEOUT_MS) / 1000)}s; ` +
          'the diff below is computed against stale state and may under-report changes.'
      )
    }
  }
  const managed = await client.getManagedResources(app)
  return { ...diffManagedResources(managed.items || []), refreshed }
}

/**
 * Emit a human-readable summary of a computeDiff() result to the job log. By
 * default each changed field is listed as `type: path`; with `unified: true`
 * the old/new values are shown as `-`/`+` lines (Secret values masked).
 */
export function logDiff(app, { hasDiff, resources }, { log = core.info, unified = false } = {}) {
  const changed = resources.filter((r) => r.changed)
  if (!hasDiff) {
    log(`No differences for ${app}.`)
    return
  }
  log(`Found differences in ${changed.length} resource(s) for ${app}:`)
  for (const r of changed) {
    log(`  ${r.status.padEnd(8)} ${resourceId(r)}`)
    const wholeResourceIsSecret = r.kind === 'Secret'
    for (const p of r.paths.slice(0, 25)) {
      const secret = wholeResourceIsSecret || isSecretField(p)
      if (!unified) {
        log(`      ${p.type}: ${p.path}`)
      } else if (p.type === 'added') {
        log(`      + ${p.path}: ${renderFieldValue(p.after, { secret })}`)
      } else if (p.type === 'removed') {
        log(`      - ${p.path}: ${renderFieldValue(p.before, { secret })}`)
      } else {
        log(`      - ${p.path}: ${renderFieldValue(p.before, { secret })}`)
        log(`      + ${p.path}: ${renderFieldValue(p.after, { secret })}`)
      }
    }
    if (r.paths.length > 25) {
      log(`      ... and ${r.paths.length - 25} more`)
    }
  }
}

export async function run(client, app) {
  const refresh = core.getInput('refresh') || 'normal'
  const failOnDiff = parseBool(core.getInput('fail-on-diff'), false)
  const unified = parseBool(core.getInput('unified-diff'), false)

  const result = await computeDiff(client, app, { refresh })
  logDiff(app, result, { unified })

  core.setOutput('diff', String(result.hasDiff))

  await reportDiff(client, app, result, { unified })

  if (result.hasDiff && failOnDiff) {
    core.setFailed(`Application ${app} has differences.`)
  }

  return result.hasDiff
}

/** Title-case a diff status token (`modified` -> `Modified`). */
function statusLabel(status) {
  return status ? status.charAt(0).toUpperCase() + status.slice(1) : ''
}

/** Write the diff result to the GitHub step summary. */
async function reportDiff(client, app, result, { unified = false } = {}) {
  if (!result.hasDiff) {
    await writeSummary('ArgoCD Diff', [`**No differences for ${appLink(app, client)}.**`])
    return
  }
  const changed = result.resources.filter((r) => r.changed)
  const plural = changed.length === 1 ? 'resource' : 'resources'
  const rows = changed.map((r) => [
    code(resourceId(r)),
    statusLabel(r.status),
    r.paths.length > 0 ? String(r.paths.length) : '-'
  ])
  const lines = [
    `**${changed.length} ${plural} differ for ${appLink(app, client)}.**`,
    '',
    table(['Resource', 'Change', 'Changed fields'], rows)
  ]
  // Optional field-level +/- rendering, in a ```diff fence so GitHub colours it.
  if (unified) {
    const body = renderUnifiedDiff(changed)
    if (body) lines.push('', '```diff', body, '```')
  }
  await writeSummary('ArgoCD Diff', lines)
}
