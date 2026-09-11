import * as core from '@actions/core'
import { parseBool, parseNumber } from '../config.js'
import { matchesResource, parseList, parseResources, resourceId, sleep, worstHealth } from '../util.js'
import { appLink, code, escapeCell, fail, imagesCell, ok, statusCell, table, writeSummary } from '../summary.js'

/**
 * Aggregate the sync/health of the `status.resources` entries a wait is scoped
 * to, the way the app-level status does for the whole app: sync is `Synced`
 * only when every entry is, health is the worst entry health. An entry without
 * a `status` (ArgoCD assigns none to hooks and compare-ignored resources) or
 * without a `health` (ConfigMaps, Secrets, ...) has nothing to be out of sync
 * or unhealthy, and is left out of that aggregate - an empty aggregate is
 * `Synced`/`Healthy`.
 */
function aggregateScope(selected) {
  const syncStatuses = selected.map((r) => r.status).filter(Boolean)
  const syncStatus = syncStatuses.every((st) => st === 'Synced')
    ? 'Synced'
    : syncStatuses.includes('OutOfSync')
      ? 'OutOfSync'
      : 'Unknown'
  const healthStatus = worstHealth(selected.map((r) => r.health?.status).filter(Boolean))
  return { syncStatus, healthStatus }
}

/**
 * Is `op` (the app's current `status.operationState`) the very operation the
 * caller saw *before* it acted, i.e. history rather than the result of what we
 * are waiting for? A restart is a resource action, not an operation, so after
 * it ArgoCD keeps reporting the previous sync's outcome - a failed one must not
 * abort the post-restart wait. Compared by identity (start and finish
 * timestamps, both server-side), never by the runner's clock, so clock skew
 * cannot confuse it. A `prior` that had not finished yet is never history: its
 * outcome, whenever it lands, is news for this wait.
 */
export function isPriorOperation(op, prior) {
  if (!op || !prior || !prior.finishedAt) return false
  return op.startedAt === prior.startedAt && op.finishedAt === prior.finishedAt
}

/**
 * Evaluate whether the application currently satisfies the wait conditions.
 *
 * `priorOperation` is the operation state observed before the caller acted;
 * that operation's outcome is ignored as history (see isPriorOperation).
 * Without it, any finished Failed/Error operation is treated as terminal.
 *
 * With `resources` set the wait is *scoped*: the sync/health conditions are
 * judged on those `status.resources` entries only (like `argocd app wait
 * --resource`), not on the app-level roll-up - so after a selective sync or a
 * workload restart, an unrelated resource that is legitimately OutOfSync or
 * unhealthy does not hold the wait up. A scoped resource that is not (or no
 * longer) part of the app has nothing to wait on. The operation check stays
 * app-level either way, since operations are.
 */
function evaluate(app, { forSync, forHealth, forOperation, resources = [], ignoreDegradedKinds = [], priorOperation }) {
  const status = app.status || {}
  const syncStatus = status.sync?.status || 'Unknown'
  const healthStatus = status.health?.status || 'Unknown'
  const opPhase = status.operationState?.phase
  const operationStale = isPriorOperation(status.operationState, priorOperation)
  // `app.operation` is set while an operation is queued but not yet started.
  const operationPending =
    Boolean(app.operation) || opPhase === 'Running' || opPhase === 'Terminating'

  const reasons = []
  if (forOperation && operationPending) {
    // `opPhase` reflects the *last finished* operation while `app.operation`
    // holds a newly queued one, so only report a live phase; a queued op is
    // "pending" rather than the stale (e.g. "Succeeded") phase.
    const phase = opPhase === 'Running' || opPhase === 'Terminating' ? opPhase : 'pending'
    reasons.push(`operation ${phase}`)
  }

  const scoped = resources.length > 0
  const selected = scoped ? (status.resources || []).filter((r) => matchesResource(r, resources)) : []
  // The health the fail-fasts are judged on: the scoped aggregate when scoped,
  // the app-level roll-up otherwise.
  const scope = scoped ? { ...aggregateScope(selected), resources: selected.map(resourceId) } : undefined
  const effectiveHealth = scope ? scope.healthStatus : healthStatus

  if (scoped) {
    // Per-resource reasons, so a timeout names the resource that held it up.
    // As in aggregateScope, an entry with no sync status / no health has
    // nothing to wait on for that condition.
    for (const r of selected) {
      const rs = r.status
      if (forSync && rs && rs !== 'Synced') reasons.push(`${resourceId(r)} sync=${rs}`)
      const rh = r.health?.status
      if (forHealth && rh && rh !== 'Healthy') reasons.push(`${resourceId(r)} health=${rh}`)
    }
  } else {
    if (forSync && syncStatus !== 'Synced') reasons.push(`sync=${syncStatus}`)
    if (forHealth && healthStatus !== 'Healthy') reasons.push(`health=${healthStatus}`)
  }

  // Fail fast: a finished-but-failed operation will never satisfy the wait -
  // unless it is the one that had already finished before the caller acted,
  // which says nothing about this wait (a restart leaves it in place).
  const operationFailed =
    forOperation && (opPhase === 'Failed' || opPhase === 'Error') && !app.operation && !operationStale

  // Fail fast: `Degraded` means Kubernetes/ArgoCD has given up on the rollout
  // (e.g. a Deployment past its progressDeadlineSeconds, or a failing resource
  // health check) - it will not recover within this deploy, so don't burn the
  // rest of the timeout. Guarded on no in-flight operation, since a queued or
  // running sync may still flip the app back to Progressing. Scoped: only a
  // Degraded resource *in scope* counts.
  //
  // `ignoreDegradedKinds` narrows it further, by kind: a `HorizontalPodAutoscaler`
  // that cannot read metrics for pods that have not been scraped yet drags the
  // whole app to `Degraded` on every rollout, and says nothing about whether the
  // rollout worked. When the list is set, the roll-up must still be `Degraded`
  // *and* a resource of some other kind must be the one that is - so a
  // `status.resources` we cannot see (empty or absent) never fails fast.
  const degradedResources = (scoped ? selected : status.resources || []).filter(
    (r) => r.health?.status === 'Degraded' && !ignoreDegradedKinds.includes(r.kind)
  )
  const healthDegraded =
    forHealth &&
    effectiveHealth === 'Degraded' &&
    !operationPending &&
    (ignoreDegradedKinds.length === 0 || degradedResources.length > 0)

  return {
    syncStatus,
    healthStatus,
    effectiveHealth,
    scope,
    opPhase,
    operationStale,
    operationPending,
    done: reasons.length === 0,
    reasons,
    operationFailed,
    healthDegraded,
    operationMessage: status.operationState?.message
  }
}

/**
 * Container "waiting"/pod reasons that mean a Pod will not start on its own,
 * mapped to how aggressively the wait aborts. `image`/`config` faults never
 * self-heal without a new push or a manifest fix, so they trip after a couple
 * of polls; `crash` (CrashLoopBackOff) is debounced longer, since a slowly
 * initialising container can flap through it before it settles.
 */
export const POD_FAIL_REASONS = {
  ImagePullBackOff: 'image',
  ErrImagePull: 'image',
  InvalidImageName: 'image',
  ErrImageNeverPull: 'image',
  CreateContainerConfigError: 'config',
  CreateContainerError: 'config',
  RunContainerError: 'config',
  CrashLoopBackOff: 'crash'
}

/** Consecutive polls a fault class must persist before it aborts the wait. */
export const POD_FAIL_THRESHOLD = { image: 2, config: 2, crash: 3 }

/**
 * How long (ms) the app must stay *continuously* `Degraded` before the wait
 * aborts. A duration rather than a poll count: the debounce has to outlast a
 * real transient, and how many polls that takes depends on `intervalMs`.
 *
 * The window rides out a stale/lagging snapshot (right after a sync/restart the
 * API can briefly echo the *previous* deploy's Degraded state before the new
 * operation registers) and, more importantly, the health blips a healthy
 * rollout produces on its own: an HPA reports `ScalingActive=False`
 * ("did not receive metrics for targeted pods") for as long as metrics-server
 * has not scraped the freshly rolled pods, which drags the whole application to
 * `Degraded` for 15-45s while the Deployment itself is perfectly fine.
 *
 * A rollout Kubernetes has genuinely given up on stays Degraded indefinitely,
 * so the grace only delays that abort - still an order of magnitude below the
 * default 600s timeout.
 */
export const DEGRADED_GRACE_MS = 90000

/**
 * How often (ms) the pod fail-fast fetches the (potentially large) resource
 * tree, throttled well below the poll interval so a long but healthy rollout
 * does not pull the whole tree on every poll. The first fetch is delayed by
 * this much as well, so a quick clean rollout that reaches Healthy first never
 * fetches the tree at all. A stuck rollout is still caught far inside the
 * timeout: image/config faults abort ~2 intervals after this delay.
 */
export const POD_CHECK_INTERVAL_MS = 15000

/**
 * Inspect one resource-tree node and, when it is a Pod stuck in an
 * unrecoverable state, return `{reason, cls}`. The reason keyword is matched
 * against every `info` value and the health message - ArgoCD surfaces
 * "ImagePullBackOff" et al. in one or the other depending on version, so we do
 * not depend on a single field name. A `Degraded` Pod with no recognised reason
 * falls back to the debounced `crash` class, but only when it is actually
 * restarting (see below) rather than terminal-but-replaced.
 */
export function podFailureReason(node) {
  if (node?.kind !== 'Pod') return null
  const info = node.info || []
  const haystacks = info.map((i) => i && i.value).filter(Boolean).map(String)
  if (node.health?.message) haystacks.push(String(node.health.message))
  for (const [reason, cls] of Object.entries(POD_FAIL_REASONS)) {
    if (haystacks.some((h) => h.includes(reason))) return { reason, cls }
  }
  // No named reason, but ArgoCD still calls the Pod Degraded (e.g. a container
  // terminated with a non-zero exit, or OOMKilled). Only treat it as a failure
  // when the container is genuinely restarting - a positive "Restart Count".
  // That excludes terminal-but-replaced pods (Evicted, preempted, node-lost)
  // that the controller simply recreates: those linger in the tree as Degraded
  // with zero restarts and would otherwise be a phantom, never-clearing abort.
  // A genuinely stuck rollout with no restarts is still caught by the app-level
  // `Degraded` health check, just not as early.
  if (node.health?.status === 'Degraded') {
    const restarts = Number(info.find((i) => i?.name === 'Restart Count')?.value)
    if (restarts > 0) {
      const statusReason = info.find((i) => i?.name === 'Status Reason')?.value
      return { reason: statusReason || node.health.message || 'Degraded', cls: 'crash' }
    }
  }
  return null
}

/**
 * Is a resource-tree node, or any of its ancestors (a Pod's ReplicaSet, the
 * ReplicaSet's Deployment, ...), one of the `resources` a wait is scoped to?
 * Walks `parentRefs` through the tree's uid index; a ref whose node is not in
 * the tree is still matched on its own identity, it just ends the walk there.
 */
export function ownedByScope(node, byUid, resources) {
  const seen = new Set()
  const queue = [node]
  while (queue.length > 0) {
    const n = queue.shift()
    if (!n) continue
    const key = n.uid || `${n.group || ''}/${n.kind}/${n.namespace || ''}/${n.name}`
    if (seen.has(key)) continue
    seen.add(key)
    if (matchesResource(n, resources)) return true
    for (const ref of n.parentRefs || []) {
      queue.push((ref.uid && byUid.get(ref.uid)) || ref)
    }
  }
  return false
}

/**
 * Collect every Pod node in the resource tree that is in an unrecoverable
 * state. With `resources` set (a scoped wait), only Pods owned - directly or
 * through a ReplicaSet/Job/... - by one of those resources are considered, so a
 * crash-looping Pod of an unrelated workload cannot abort the wait.
 */
export function findPodFailures(tree, resources = []) {
  const nodes = tree?.nodes || []
  const byUid = new Map(nodes.filter((n) => n?.uid).map((n) => [n.uid, n]))
  const failures = []
  for (const node of nodes) {
    const f = podFailureReason(node)
    if (!f) continue
    if (resources.length > 0 && !ownedByScope(node, byUid, resources)) continue
    failures.push({ name: node.name, reason: f.reason, cls: f.cls })
  }
  return failures
}

/**
 * Collect human-readable problem descriptions from an application's status -
 * the operation message, app conditions, and any non-Healthy resources (only
 * the scoped ones, for a scoped wait) - so a failure/timeout can report *why*
 * rather than just the state. The operation message is left out when it is not
 * a problem: a successful operation's ("successfully synced ..."), or that of
 * the operation that had already finished before the caller acted.
 */
function describeProblems(application, { resources = [], priorOperation } = {}) {
  const problems = []
  const op = application.status?.operationState
  if (op?.message && op.phase !== 'Succeeded' && !isPriorOperation(op, priorOperation)) {
    problems.push(`operation: ${op.message}`)
  }
  for (const c of application.status?.conditions || []) {
    if (c.message) problems.push(`${c.type || 'condition'}: ${c.message}`)
  }
  for (const r of application.status?.resources || []) {
    // Scoped: an unrelated resource's health is not this wait's problem.
    if (resources.length > 0 && !matchesResource(r, resources)) continue
    const h = r.health
    if (h?.status && h.status !== 'Healthy') {
      problems.push(`${r.kind}/${r.name} ${h.status}${h.message ? `: ${h.message}` : ''}`)
    }
  }
  return problems.slice(0, 5)
}

/**
 * Poll an application until it satisfies the wait conditions. Resolves with the
 * final status; throws on a failed operation or timeout. Reusable op shared by
 * the `wait`, `sync`, `rollback` and `deploy` commands.
 *
 * `resources` (a list of `{group, kind, name, namespace?}`) scopes the wait to
 * those resources: sync/health are judged on their `status.resources` entries
 * and the pod fail-fast on their Pods only, while the operation check stays
 * app-level. Used after a selective sync or a workload restart, where the rest
 * of the app was deliberately left alone. The returned `syncStatus`/
 * `healthStatus` are always the application's own; a scoped wait adds `scope`
 * with the aggregate over the selected resources.
 *
 * `ignoreDegradedKinds` is a list of resource kinds whose `Degraded` health
 * does not count as a failed rollout, so the app-level roll-up going Degraded
 * because of one of them (a metrics-starved `HorizontalPodAutoscaler`, say)
 * does not abort the wait. They still hold a health wait up until the timeout -
 * this only disables the *fail-fast* for them.
 *
 * `priorOperation` is the `status.operationState` the caller observed before
 * it triggered anything. A Failed/Error operation aborts the wait only if it is
 * *not* that one: what had already finished before we acted is history, not the
 * outcome of this sync/restart. Callers that trigger nothing (`wait`) pass none,
 * and any finished failed operation is then terminal.
 *
 * @returns {Promise<{syncStatus: string, healthStatus: string, revision: string, images: string[], opPhase: string, scope?: {syncStatus: string, healthStatus: string, resources: string[]}}>}
 */
export async function waitForApp(client, app, {
  timeoutSeconds = 600,
  forSync = true,
  forHealth = true,
  forOperation = true,
  failOnRolloutFailure = true,
  resources = [],
  ignoreDegradedKinds = [],
  priorOperation,
  refresh,
  intervalMs = 3000,
  degradedGraceMs = DEGRADED_GRACE_MS,
  podCheckIntervalMs = POD_CHECK_INTERVAL_MS,
  log = core.info,
  onPoll
} = {}) {
  const deadline = Date.now() + timeoutSeconds * 1000
  if (resources.length > 0) {
    log(`Waiting on ${resources.length} selected resource(s) only: ${resources.map(resourceId).join(', ')}`)
  }
  // Scoped resources reported once as not being part of the app (a typo, or
  // already pruned), so a vacuous "nothing to wait on" is visible in the log.
  const missingReported = new Set()
  let lastSummary = ''
  let firstPoll = true
  // Pod name -> {reason, cls, count} of consecutive polls a fault has persisted,
  // for the debounce in the pod fail-fast below.
  let podSeen = new Map()
  // When the current unbroken `Degraded` streak started, for the grace below.
  // Reset to null whenever the app is seen in any other state.
  let degradedSince = null
  // Timestamp of the last resource-tree fetch, to throttle it below the poll
  // interval. Seeded to now so the first fetch waits one podCheckIntervalMs.
  let lastPodCheck = Date.now()

  for (;;) {
    const application = await client.getApp(app, firstPoll && refresh && refresh !== 'false' ? { refresh } : {})
    firstPoll = false

    const ev = evaluate(application, { forSync, forHealth, forOperation, resources, ignoreDegradedKinds, priorOperation })
    const problems = () => describeProblems(application, { resources, priorOperation })
    const status = {
      syncStatus: ev.syncStatus,
      healthStatus: ev.healthStatus,
      revision:
        application.status?.sync?.revision ||
        (application.status?.sync?.revisions || []).join(',') ||
        '',
      images: application.status?.summary?.images || [],
      opPhase: ev.opPhase
    }
    if (ev.scope) status.scope = ev.scope
    onPoll?.(status)

    if (ev.scope) {
      for (const r of resources) {
        const id = resourceId(r)
        if (missingReported.has(id)) continue
        if (!(application.status?.resources || []).some((res) => matchesResource(res, [r]))) {
          missingReported.add(id)
          log(`${id} is not part of ${app} (missing, or already pruned) - nothing to wait on for it.`)
        }
      }
    }

    const scopeSummary = ev.scope
      ? ` | selected: sync=${ev.scope.syncStatus} health=${ev.scope.healthStatus}`
      : ''
    // A stale phase is labelled so a `Failed` from before this deploy is not
    // read as the result of it.
    const opSummary = ev.opPhase ? ` operation=${ev.opPhase}${ev.operationStale ? ' (prior, ignored)' : ''}` : ''
    const summary = `sync=${ev.syncStatus} health=${ev.healthStatus}${opSummary}${scopeSummary}`
    if (summary !== lastSummary) {
      log(summary)
      lastSummary = summary
    }

    if (ev.done) {
      log(
        ev.scope
          ? `Selected resources of ${app} reached the desired state.`
          : `Application ${app} reached the desired state.`
      )
      return status
    }

    // A finished-but-failed operation is a reliable terminal signal, so abort
    // at once.
    if (ev.operationFailed) {
      const detail = problems().join('; ') || ev.operationMessage || ev.opPhase
      throw new Error(`Operation failed for ${app}: ${detail}`)
    }

    // A `Degraded` rollout is aborted too, but only once it has held for
    // `degradedGraceMs` - the health can be a stale post-sync snapshot, or a
    // blip a *healthy* rollout produces on its own (see DEGRADED_GRACE_MS).
    // ev.healthDegraded already resets to false while an operation is pending,
    // so a fresh sync restarts the clock.
    if (failOnRolloutFailure && ev.healthDegraded) {
      if (degradedSince === null) {
        degradedSince = Date.now()
        log(`Degraded; allowing ${Math.round(degradedGraceMs / 1000)}s for it to recover before failing the rollout.`)
      } else if (Date.now() - degradedSince >= degradedGraceMs) {
        const detail = problems().join('; ') || ev.opPhase
        const held = Math.round((Date.now() - degradedSince) / 1000)
        throw new Error(`Rollout Degraded for ${app} (${held}s without recovering): ${detail}`)
      }
    } else {
      degradedSince = null
    }

    // Fail fast on a Pod that cannot start (bad image, missing config, crash
    // loop). For a Deployment such a Pod keeps the app "Progressing" right up to
    // progressDeadlineSeconds, so watching the resource tree catches it far
    // sooner. Like the `Degraded` check above this only applies when we are
    // actually waiting for health - a sync-only wait does not care about pod
    // readiness. Gated further to keep the (potentially large) tree fetch cheap:
    // only once the sync operation has settled (pods churn during it), never
    // while the app is already Healthy (nothing to find), and at most every
    // podCheckIntervalMs rather than every poll. Best-effort: a tree-fetch error
    // just skips the check this poll. The per-pod counter debounces blips. For a
    // scoped wait "Healthy" means the selected resources are, and only their
    // Pods are inspected.
    if (
      failOnRolloutFailure &&
      forHealth &&
      !ev.operationPending &&
      ev.effectiveHealth !== 'Healthy' &&
      Date.now() - lastPodCheck >= podCheckIntervalMs
    ) {
      lastPodCheck = Date.now()
      let tree
      try {
        tree = await client.getResourceTree(app)
      } catch (err) {
        log(`Skipping pod fail-fast this poll (resource tree unavailable: ${err instanceof Error ? err.message : err}).`)
      }
      if (tree) {
        const next = new Map()
        for (const f of findPodFailures(tree, resources)) {
          const prev = podSeen.get(f.name)
          const count = prev && prev.reason === f.reason ? prev.count + 1 : 1
          next.set(f.name, { reason: f.reason, cls: f.cls, count })
        }
        podSeen = next
        const tripped = [...next.entries()].find(([, v]) => v.count >= (POD_FAIL_THRESHOLD[v.cls] || 3))
        if (tripped) {
          const [podName, v] = tripped
          const detail = problems().join('; ')
          throw new Error(`Pod ${podName} for ${app} is not starting: ${v.reason}${detail ? ` - ${detail}` : ''}.`)
        }
      }
    }

    if (Date.now() >= deadline) {
      const detail = problems()
      const extra = detail.length ? ` - ${detail.join('; ')}` : ''
      throw new Error(`Timed out after ${timeoutSeconds}s waiting for ${app} (${ev.reasons.join(', ')})${extra}.`)
    }

    await sleep(intervalMs)
  }
}

/**
 * The two fail-fast tuning inputs shared by every command that waits, read once
 * so `wait`, `sync`, `deploy` and `rollback` cannot drift apart on them.
 */
export function readRolloutFailureOptions() {
  return {
    ignoreDegradedKinds: parseList(core.getInput('ignore-degraded-kinds')),
    degradedGraceMs: parseNumber(core.getInput('degraded-grace'), DEGRADED_GRACE_MS / 1000) * 1000
  }
}

export async function run(client, app) {
  try {
    // `resources` scopes a standalone wait the same way it scopes a sync, so a
    // `wait` step after a selective sync (or a restart) tracks just those.
    const status = await waitForApp(client, app, {
      timeoutSeconds: parseNumber(core.getInput('timeout'), 600),
      forSync: parseBool(core.getInput('wait-for-sync'), true),
      forHealth: parseBool(core.getInput('wait-for-health'), true),
      forOperation: parseBool(core.getInput('wait-for-operation'), true),
      failOnRolloutFailure: parseBool(core.getInput('fail-on-rollout-failure'), true),
      ...readRolloutFailureOptions(),
      resources: parseResources(core.getInput('resources')),
      refresh: core.getInput('refresh'),
      onPoll: (s) => {
        core.setOutput('sync-status', s.syncStatus)
        core.setOutput('health-status', s.healthStatus)
        core.setOutput('revision', s.revision)
      }
    })
    const sync = statusCell(status.syncStatus, status.scope?.syncStatus)
    const health = statusCell(status.healthStatus, status.scope?.healthStatus)
    const headline = status.scope
      ? `**${status.scope.resources.length} selected resource(s) of ${code(app)} are ${status.scope.syncStatus} and ${status.scope.healthStatus}.**`
      : `**${code(app)} is ${status.syncStatus} and ${status.healthStatus}.**`
    await writeSummary('ArgoCD Wait', [
      headline,
      '',
      table(
        ['Application', 'Result', 'Sync', 'Health', 'Details'],
        [[appLink(app, client), ok('Ready'), sync, health, imagesCell(status.images)]]
      )
    ])
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err)
    await writeSummary('ArgoCD Wait', [
      `**${code(app)} did not reach the desired state.**`,
      '',
      table(
        ['Application', 'Result', 'Sync', 'Health', 'Details'],
        [[appLink(app, client), fail('Not ready'), '', '', escapeCell(reason)]]
      )
    ])
    throw err
  }
}
