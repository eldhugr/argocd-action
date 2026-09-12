import * as core from '@actions/core'
import { parseBool } from '../config.js'
import { setParameters, toParams } from './set.js'
import { computeDiff, logDiff } from './diff.js'
import { renderUnifiedDiff, imageChanges } from '../diff.js'
import { readRolloutFailureOptions, readTimeoutSeconds, waitForApp } from './wait.js'
import { restartResources } from './restart.js'
import { buildSyncBody, readSyncOptions } from './sync.js'
import {
  appLink,
  code,
  escapeCell,
  fail,
  imagesCell,
  ok,
  shortImage,
  statusCell,
  table,
  writeSummary
} from '../summary.js'

/**
 * The `deploy` umbrella command. For each application it runs the same sequence the deploy-application workflow used
 * to run as shell:
 *
 *   argocd app set <app> --parameter ...
 *   argocd app diff <app> --refresh && argocd app actions run <app> restart --kind Deployment || argocd app sync <app>
 *   argocd app wait <app> --timeout <t>
 *
 * i.e. set params, refresh+diff, then **no rendered diff → restart** / **rendered diff → sync**, then wait.
 *
 * Targets are a single `app` or a list of `applications`; every target gets the same settings.
 */

/**
 * Parse `restart` into the workload kinds to restart on a no-diff deploy. `false`/empty → [] (disabled), otherwise a
 * comma-separated list of explicit kinds ("Deployment", "Deployment,StatefulSet").
 */
export function parseRestartKinds(value) {
  const v = (value || '').trim()
  if (!v || /^(false|0|no|off)$/i.test(v)) return []
  return v.split(',').map((k) => k.trim()).filter(Boolean)
}

/** Read the settings applied to every target application. */
function readSettings() {
  // Read once and handed to readRolloutFailureOptions below: parsing `timeout` twice warns twice about one mistake.
  const timeout = readTimeoutSeconds()
  return {
    parameters: core.getInput('parameters'),
    // `deploy`'s step 1 is `set`, so it takes the same three spec inputs. Read only by `set` before, which meant a
    // deploy given `kustomize-images` - the natural way to ship a Kustomize app - ignored them and synced unchanged.
    unsetParameters: core.getInput('unset-parameters'),
    kustomizeImages: core.getInput('kustomize-images'),
    sourceName: core.getInput('source-name'),
    sourcePosition: core.getInput('source-position'),
    refresh: core.getInput('refresh') || 'normal',
    timeout,
    syncBody: buildSyncBody(readSyncOptions()),
    restartKinds: parseRestartKinds(core.getInput('restart')),
    unified: parseBool(core.getInput('unified-diff'), false),
    forSync: parseBool(core.getInput('wait-for-sync'), true),
    forHealth: parseBool(core.getInput('wait-for-health'), true),
    forOperation: parseBool(core.getInput('wait-for-operation'), true),
    // Kept as one object rather than spread, so deployOne can forward the whole group to waitForApp. Spreading here
    // would mean re-listing every key at the call site - the drift readRolloutFailureOptions exists to prevent.
    rolloutFailure: readRolloutFailureOptions({ timeoutSeconds: timeout }),
    // Latch for warnRestartDrift, here rather than at module scope so it resets per run() call.
    restartDriftWarned: false
  }
}

/**
 * Warn that a restart and `wait-for-sync` cannot both be satisfied. A rollout restart patches the live workload with
 * `kubectl.kubernetes.io/restartedAt`, which ArgoCD reports as OutOfSync unless `ignoreDifferences` covers it - so the
 * scoped post-restart wait never sees the workload reach Synced, burns the whole timeout, and then reports the very
 * drift the restart caused. README documents it; the cost of not having read that is 600s of silence per app.
 *
 * Warned when a restart actually happens rather than from the inputs, because `restart` only applies to the no-diff
 * case: a run that finds a diff syncs instead and has nothing to be warned about, so warning from the inputs would
 * fire on the runs that worked. Latched to once per run, as readRolloutFailureOptions treats the grace-vs-timeout
 * warning. The check and the set are synchronous, so the latch needs no guarding against the parallel path.
 */
function warnRestartDrift(settings, kinds) {
  if (settings.restartDriftWarned) return
  settings.restartDriftWarned = true
  core.warning(
    `\`restart\` is set and \`wait-for-sync\` is on. A rollout restart patches ` +
      `${kinds.join('/')} with the kubectl.kubernetes.io/restartedAt annotation, which ArgoCD ` +
      'reports as OutOfSync unless that field is covered by ignoreDifferences - the wait will ' +
      `then never see the restarted workload reach Synced and will time out after ` +
      `${settings.timeout}s. Set \`wait-for-sync: false\` to wait on health only, or ignore the ` +
      'annotation on the server.'
  )
}

/** Resolve the application names from `applications` (JSON array or newline/comma list) or the single `app`. */
export function resolveAppNames(app, applicationsRaw) {
  const raw = (applicationsRaw || '').trim()
  if (raw) {
    let names
    if (raw.startsWith('[')) {
      try {
        names = JSON.parse(raw)
      } catch (err) {
        throw new Error(`Invalid \`applications\` JSON: ${err.message}`)
      }
      if (!Array.isArray(names) || names.some((n) => typeof n !== 'string')) {
        throw new Error('`applications` JSON must be an array of strings.')
      }
    } else {
      names = raw.split(/[\n,]/)
    }
    names = names.map((n) => n.trim()).filter(Boolean)
    if (names.length === 0) {
      throw new Error('`applications` did not contain any application names.')
    }
    // Deduped: a repeated name deploys the same application twice at once, and the two runs then fight over its
    // spec - each PUT overwrites the other, which setParameters reads back as a lost update and, after
    // MAX_SPEC_ATTEMPTS, fails the deploy. Never intentional, so say so rather than silently deploying one fewer.
    const unique = [...new Set(names)]
    if (unique.length !== names.length) {
      const repeated = [...new Set(names.filter((n, i) => names.indexOf(n) !== i))]
      core.warning(`\`applications\` lists ${repeated.join(', ')} more than once; each is deployed once.`)
    }
    return unique
  }
  if (!app) {
    throw new Error('Provide `application` (single) or `applications` (multiple).')
  }
  return [app]
}

/**
 * Cap on how many applications deploy concurrently. A fixed pool of workers drains the queue, so any number of apps
 * can be passed without opening an unbounded number of connections to the ArgoCD gateway at once.
 */
const MAX_PARALLEL = 8

/**
 * Run `worker` over `items` with at most `limit` in flight: a fixed pool of workers drains a shared queue
 * (`limit >= items.length` just runs them all). Resolves to a Promise.allSettled-style array aligned to `items`, so a
 * single failure never rejects the whole batch.
 */
export async function settledWithConcurrency(items, limit, worker) {
  if (limit >= items.length) {
    return Promise.allSettled(items.map((item, i) => worker(item, i)))
  }
  const results = new Array(items.length)
  let next = 0
  const runner = async () => {
    while (next < items.length) {
      const i = next++
      try {
        results[i] = { status: 'fulfilled', value: await worker(items[i], i) }
      } catch (reason) {
        results[i] = { status: 'rejected', reason }
      }
    }
  }
  await Promise.all(Array.from({ length: limit }, runner))
  return results
}

/** Run the set → diff → (restart|sync) → wait sequence for one application. */
async function deployOne(client, app, settings) {
  const log = (msg) => core.info(`[${app}] ${msg}`)
  const result = {
    app,
    status: 'unchanged',
    diff: false,
    action: 'none',
    syncStatus: '',
    healthStatus: '',
    revision: '',
    images: []
  }

  // 1. Update the spec - Helm parameters to set or unset, Kustomize image overrides. Skipped when none of the three
  //    is given: setParameters throws on an empty change set, which for `set` is a misuse but for `deploy` is just
  //    the ordinary "no spec change, only a sync" case.
  const params = toParams(settings.parameters)
  if (params.length > 0 || settings.unsetParameters || settings.kustomizeImages) {
    await setParameters(client, app, {
      parameters: params,
      unsetParameters: settings.unsetParameters,
      kustomizeImages: settings.kustomizeImages,
      sourceName: settings.sourceName,
      sourcePosition: settings.sourcePosition,
      log
    })
  }

  // 2. Refresh + diff.
  const diff = await computeDiff(client, app, { refresh: settings.refresh, log })
  logDiff(app, diff, { log, unified: settings.unified })
  result.diff = diff.hasDiff
  // With unified-diff on, stash the rendered (Secret-masked) +/- block so the step summary can show it per app.
  // Kept off the `results` output (stripped in run) to avoid bloating it.
  if (settings.unified && diff.hasDiff) {
    result.diffText = renderUnifiedDiff(diff.resources)
  }
  // Image transitions (old → new) drive the summary's Details cell, so a row shows what changed, not the end state.
  if (diff.hasDiff) {
    result.imageChanges = imageChanges(diff.resources)
  }

  // 3. Rendered diff → sync. No diff → restart the chosen workloads if any, otherwise nothing: already converged.
  //
  //    A "no diff" computed against stale state is not evidence there is nothing to do - the refresh simply did not
  //    land in time - so that syncs as well: an ArgoCD sync of an already-converged app is a no-op, while trusting
  //    the stale diff is how a deploy silently ships nothing. It belongs in the first branch, ahead of `restart`,
  //    not in a fallback after it: with `restart` set, a stale no-diff would otherwise restart the workload against
  //    the *old* spec and report `restarted`, and the new image would never be synced at all.
  //
  //    `waitOn` is what the wait below is scoped to. A full sync and a no-op leave it empty (wait on the whole app).
  //    A selective sync and a restart touch only some resources, so only those are waited on - an unrelated resource
  //    that is legitimately OutOfSync (an HPA, say) must not turn a successful restart into a sync-wait timeout.
  //
  //    The operation ArgoCD reports now is snapshotted *before* we act. A restart is a resource action, not an
  //    operation, so afterwards the app still shows the previous sync's outcome - a failed one must read as history,
  //    not as this deploy failing. After a sync, anything newer than the snapshot is ours.
  const priorOperation = (await client.getApp(app)).status?.operationState
  let waitOn = []
  if (diff.hasDiff || !diff.refreshed) {
    log(
      diff.hasDiff
        ? `Syncing ${app}...`
        : `No diff for ${app}, but the refresh did not complete - syncing rather than trusting a stale diff.`
    )
    await client.sync(app, settings.syncBody)
    result.action = 'sync'
    waitOn = settings.syncBody.resources || []
  } else if (settings.restartKinds.length > 0) {
    const restarted = await restartResources(client, app, { kinds: settings.restartKinds, log })
    // Nothing of the chosen kinds is part of this application, so no workload was touched - the same outcome as the
    // branch below, reported as such. `restart(0)` would otherwise claim a restart that did not happen, in the
    // `results`/`summary` a downstream step gates on as much as in the step summary, and force a needless refresh.
    result.action = restarted.length > 0 ? `restart(${restarted.length})` : 'none'
    waitOn = restarted
    // Only once a workload was really patched, and only while the wait will insist on Synced - see warnRestartDrift.
    if (restarted.length > 0 && settings.forSync) warnRestartDrift(settings, settings.restartKinds)
  } else {
    log(`No diff for ${app} - nothing to do.`)
    result.action = 'none'
  }

  // 4. Wait for the resulting operation to settle. Having just triggered a sync/restart, force a refresh on the
  //    first poll so we observe the new operation rather than a cached pre-sync Synced/Healthy state.
  const status = await waitForApp(client, app, {
    timeoutSeconds: settings.timeout,
    forSync: settings.forSync,
    forHealth: settings.forHealth,
    forOperation: settings.forOperation,
    ...settings.rolloutFailure,
    resources: waitOn,
    priorOperation,
    refresh: result.action !== 'none' ? settings.refresh : undefined,
    log
  })
  result.syncStatus = status.syncStatus
  result.healthStatus = status.healthStatus
  result.revision = status.revision
  result.images = status.images
  // The scoped aggregate drives the summary's Sync/Health cells; like diffText it stays out of `results`.
  if (status.scope) result.scope = status.scope
  result.status = statusForAction(result.action)
  return result
}

/**
 * Did this action actually restart a workload? The single spelling of that question: the result status
 * (statusForAction) and the label rendering it (resultLabel) must not be able to disagree. A zero count is not a
 * restart - deployOne already collapses that to `none`, and requiring a non-zero count here means a `restart(0)`
 * reaching this point could not be reported as one either.
 */
const isRestart = (action) => /^restart\([1-9]\d*\)$/.test(action)

/** Map a successful deploy's action token to its canonical result status. */
function statusForAction(action) {
  if (action === 'sync') return 'updated'
  if (isRestart(action)) return 'restarted'
  return 'unchanged'
}

/**
 * Classify a per-application failure from the HTTP status of the underlying ArgoCD error: 404 -> `missing`,
 * 403 -> `forbidden` (returned both for a non-existent app and a genuine RBAC denial), anything else -> `failed`.
 */
function statusForError(err) {
  if (err?.status === 404) return 'missing'
  if (err?.status === 403) return 'forbidden'
  return 'failed'
}

/**
 * Statuses `ignore-missing` downgrades from job-failure to a warning: the app does not exist (404) or ArgoCD masked a
 * missing app as 403. `forbidden` is included because, without a `project`, ArgoCD returns 403 for a non-existent
 * app, so covering only 404 would miss the common case. The cost is tolerating a genuine RBAC denial too; the app is
 * still reported, only the job-failure is suppressed.
 */
const tolerated = (r) => r.status === 'missing' || r.status === 'forbidden'

/** The status buckets reported in the `summary` output, in display order. */
const SUMMARY_STATUSES = ['updated', 'restarted', 'unchanged', 'missing', 'forbidden', 'failed']

/** Group application names by their result status into the `summary` object. */
function summarize(results) {
  const summary = Object.fromEntries(SUMMARY_STATUSES.map((s) => [s, []]))
  for (const r of results) {
    ;(summary[r.status] || (summary[r.status] = [])).push(r.app)
  }
  return summary
}

export async function run(client, app) {
  const settings = readSettings()
  const apps = resolveAppNames(app, core.getInput('applications'))
  const parallel = parseBool(core.getInput('parallel'), true)
  const allowFailure = parseBool(core.getInput('allow-failure'), false)
  const ignoreMissing = parseBool(core.getInput('ignore-missing'), false)
  // allow-failure forces fail-fast off, so every app is attempted and reported.
  const failFast = allowFailure ? false : parseBool(core.getInput('fail-fast'), true)

  const capped = parallel && apps.length > MAX_PARALLEL
  core.info(
    `Deploying ${apps.length} application(s)${capped ? ` (max ${MAX_PARALLEL} at a time)` : ''}: ${apps.join(', ')}`
  )

  const toError = (name, err) => ({
    app: name,
    status: statusForError(err),
    error: err instanceof Error ? err.message : String(err)
  })

  let results
  if (parallel && apps.length > 1) {
    const settled = await settledWithConcurrency(apps, MAX_PARALLEL, (name) => deployOne(client, name, settings))
    results = settled.map((s, i) => (s.status === 'fulfilled' ? s.value : toError(apps[i], s.reason)))
  } else {
    results = []
    for (const name of apps) {
      try {
        results.push(await deployOne(client, name, settings))
      } catch (err) {
        core.error(`[${name}] ${err instanceof Error ? err.message : err}`)
        const errored = toError(name, err)
        results.push(errored)
        // A tolerated (not-found) app under ignore-missing must not trip fail-fast and abort the rest.
        if (failFast && !(ignoreMissing && tolerated(errored))) break
      }
    }
  }

  const failures = results.filter((r) => r.error)
  const succeeded = results.filter((r) => !r.error)
  const outcome = failures.length === 0 ? 'success' : succeeded.length === 0 ? 'failure' : 'partial'

  // `diffText`/`imageChanges`/`scope` are summary-only; keep them out of the output so its shape stays stable.
  core.setOutput('results', JSON.stringify(results.map(({ diffText, imageChanges: _i, scope: _s, ...r }) => r)))
  core.setOutput('outcome', outcome)
  // `summary` groups names by status so a downstream step can render "updated / not found / forbidden / failed"
  // without reparsing `results`. The names that did not deploy are the union of the last three buckets.
  core.setOutput('summary', JSON.stringify(summarize(results)))
  // Convenience scalar outputs when deploying exactly one application.
  if (results.length === 1 && !results[0].error) {
    const r = results[0]
    core.setOutput('diff', String(r.diff))
    core.setOutput('sync-status', r.syncStatus)
    core.setOutput('health-status', r.healthStatus)
    core.setOutput('revision', r.revision)
  }

  await reportStatus(client, results, outcome)

  // ignore-missing downgrades not-found / 403 apps to a warning; allow-failure tolerates every failure. Whatever
  // remains is a hard failure that fails the job.
  const ignored = ignoreMissing ? failures.filter(tolerated) : []
  const blocking = failures.filter((f) => !ignored.includes(f))

  if (ignored.length > 0) {
    core.warning(
      `${ignored.length}/${apps.length} application(s) not found and ignored (ignore-missing): ` +
        ignored.map((f) => f.app).join(', ')
    )
  }
  if (blocking.length > 0 && !allowFailure) {
    throw new Error(
      `Deploy failed for ${blocking.length}/${apps.length} application(s): ` +
        blocking.map((f) => `${f.app}: ${f.error}`).join('; ')
    )
  }
  if (blocking.length > 0) {
    core.warning(
      `${blocking.length}/${apps.length} application(s) failed, but allow-failure is set - not failing the job.`
    )
  }
}

/** Map a successful deploy's action token to a single "what happened" label. */
function resultLabel(action) {
  if (action === 'sync') return ok('Deployed')
  if (isRestart(action)) return ok('Restarted')
  return ok('No change')
}

/** The Result-column label for a failed application, by its result status. */
function errorLabel(status) {
  if (status === 'missing') return fail('Not found')
  if (status === 'forbidden') return fail('Forbidden')
  return fail('Failed')
}

/**
 * The Details cell for a successful deploy: the image transition (`old → new`, shortened to `basename:tag`) when a
 * container image changed, otherwise the running image(s). Multiple changes stack with a line break.
 */
function detailsCell(r) {
  if (r.imageChanges && r.imageChanges.length > 0) {
    return r.imageChanges
      .map(({ before, after }) => `${code(shortImage(before))} → ${code(shortImage(after))}`)
      .join('<br>')
  }
  return imagesCell(r.images)
}

/** Log a per-application summary and write a table to the GitHub step summary. */
async function reportStatus(client, results, outcome) {
  const succeeded = results.filter((r) => !r.error)
  const failed = results.filter((r) => r.error)
  const total = results.length

  core.info(`Deploy ${outcome}: ${succeeded.length} succeeded, ${failed.length} failed.`)
  for (const r of results) {
    if (r.error) core.info(`  ✗ ${r.app}: ${r.error}`)
    else {
      const sync = statusCell(r.syncStatus, r.scope?.syncStatus)
      const health = statusCell(r.healthStatus, r.scope?.healthStatus)
      core.info(`  ✓ ${r.app} (${r.action}) sync=${sync} health=${health}`)
    }
  }

  const plural = (n) => (n === 1 ? 'application' : 'applications')
  const headline =
    outcome === 'success'
      ? `**${succeeded.length} ${plural(succeeded.length)} deployed.**`
      : outcome === 'failure'
        ? `**${failed.length} ${plural(failed.length)} failed.**`
        : `**${succeeded.length} of ${total} deployed**, ${failed.length} failed.`

  const rows = results.map((r) =>
    r.error
      ? [appLink(r.app, client), errorLabel(r.status), '', '', escapeCell(r.error)]
      : [
          appLink(r.app, client),
          resultLabel(r.action),
          statusCell(r.syncStatus, r.scope?.syncStatus),
          statusCell(r.healthStatus, r.scope?.healthStatus),
          detailsCell(r)
        ]
  )
  const lines = [headline, '', table(['Application', 'Result', 'Sync', 'Health', 'Details'], rows)]
  // When a wait was scoped (restart / selective sync), the Sync and Health cells lead with the selected resources'
  // status and add the app-wide one in parentheses if it differs; say so once, so `Synced (app OutOfSync)` reads as
  // intended rather than as a contradiction.
  if (results.some((r) => r.scope)) {
    lines.push(
      '',
      'Sync/Health show the restarted or selectively synced resources; where the whole application differs, ' +
        'its status follows in parentheses.'
    )
  }
  // Per-application unified diff (when unified-diff is set), under a per-app heading. Secret values are already
  // masked in the rendered text; apps without a rendered diff add nothing.
  for (const r of results) {
    if (r.diffText) {
      lines.push('', `**Diff for ${code(r.app)}**`, '', '```diff', r.diffText, '```')
    }
  }
  await writeSummary('ArgoCD Deploy', lines)
}
