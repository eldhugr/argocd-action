import { jest, describe, expect, it } from '@jest/globals'
import * as core from '../__fixtures__/core.js'

jest.unstable_mockModule('@actions/core', () => core)

const { findPodFailures, isPriorOperation, ownedByScope, podFailureReason, readRolloutFailureOptions, waitForApp } =
  await import('../src/commands/wait.js')

/** A client whose getApp always returns the same canned application. */
const clientReturning = (application) => ({ getApp: async () => application })

/**
 * A client that serves `apps` one per `getApp` call, then sticks on the last.
 * The empty tree keeps the pod fail-fast inert, so only app-level checks fire.
 */
const clientWalking = (apps) => {
  let i = 0
  return { getApp: async () => apps[Math.min(i++, apps.length - 1)], getResourceTree: async () => ({ nodes: [] }) }
}

/**
 * A client that walks a list of `{app, tree}` states, one per poll. `getApp`
 * reads the current state; `getResourceTree` reads it then advances. A `tree`
 * that is an Error is thrown, to exercise the best-effort tree read.
 */
const clientPolling = (states) => {
  let i = 0
  const at = () => states[Math.min(i, states.length - 1)]
  return {
    getApp: async () => at().app,
    getResourceTree: async () => {
      const { tree } = at()
      i += 1
      if (tree instanceof Error) throw tree
      return tree
    }
  }
}

/** A Progressing app with a settled (Succeeded) operation - pod fail-fast is active. */
const progressing = {
  status: {
    operationState: { phase: 'Succeeded' },
    sync: { status: 'Synced' },
    health: { status: 'Progressing' }
  }
}
const healthy = {
  status: {
    operationState: { phase: 'Succeeded' },
    sync: { status: 'Synced' },
    health: { status: 'Healthy' }
  }
}
const podTree = (name, reason) => ({
  nodes: [
    { kind: 'Pod', name, info: [{ name: 'Status Reason', value: reason }], health: { status: 'Degraded' } }
  ]
})

const opts = (extra) => ({
  timeoutSeconds: 0, // deadline = now, so the first poll trips the timeout
  forSync: false,
  forHealth: false,
  forOperation: true,
  // The 90s production default would exceed the 0s test deadline and trip the
  // "grace can never fire" warning in every case below; 0 keeps that check
  // quiet without weakening it (a streak still needs two observations).
  degradedGraceMs: 0,
  log: () => {},
  ...extra
})

describe('waitForApp operation reason', () => {
  it('reports a merely queued operation as "pending", not its stale phase', async () => {
    const app = {
      operation: { sync: {} }, // a newly queued op
      status: {
        operationState: { phase: 'Succeeded' }, // phase of the *previous* op
        sync: { status: 'Synced' },
        health: { status: 'Healthy' }
      }
    }
    await expect(waitForApp(clientReturning(app), 'app', opts())).rejects.toThrow(/operation pending/)
    await expect(waitForApp(clientReturning(app), 'app', opts())).rejects.not.toThrow(/operation Succeeded/)
  })

  it('reports a live Running phase as-is', async () => {
    const app = {
      status: {
        operationState: { phase: 'Running' },
        sync: { status: 'Synced' },
        health: { status: 'Healthy' }
      }
    }
    await expect(waitForApp(clientReturning(app), 'app', opts())).rejects.toThrow(/operation Running/)
  })
})

describe('waitForApp Degraded fail-fast', () => {
  const degraded = {
    status: {
      operationState: { phase: 'Succeeded' },
      sync: { status: 'Synced' },
      health: { status: 'Degraded' },
      resources: [
        { kind: 'Deployment', name: 'web', health: { status: 'Degraded', message: 'ImagePullBackOff' } }
      ]
    }
  }
  // A client stuck Degraded, with an empty resource tree so only the app-level
  // Degraded check (not the pod check) can fire.
  const stuckDegraded = clientWalking([degraded])

  /** A settled, Synced, Degraded app whose `status.resources` are `resources`. */
  const degradedWith = (...resources) => ({
    status: {
      operationState: { phase: 'Succeeded' },
      sync: { status: 'Synced' },
      health: { status: 'Degraded' },
      resources
    }
  })

  // A grace of 0 still needs two observations to abort, so these exercise the
  // streak logic rather than the deadline; intervalMs: 1 keeps them instant.
  const graceOpts = (extra) =>
    opts({ timeoutSeconds: 600, intervalMs: 1, forHealth: true, degradedGraceMs: 0, ...extra })

  it('aborts once Degraded has held for the grace period', async () => {
    // A generous timeout: the abort must come from the Degraded check, not the
    // deadline. intervalMs: 1 and a 0ms grace so the window elapses instantly -
    // the streak still needs a second observation to have any duration at all.
    const promise = waitForApp(stuckDegraded, 'app', graceOpts())
    await expect(promise).rejects.toThrow(/Rollout Degraded for app \(\d+s without recovering\)/)
    await expect(promise).rejects.toThrow(/ImagePullBackOff/)
  })

  it('never aborts on the first Degraded poll, however short the grace', async () => {
    // Degraded once, Healthy next: even a 0ms grace has nothing to measure yet
    // on the poll that starts the streak, so the blip cannot trip the abort.
    const status = await waitForApp(clientWalking([degraded, healthy]), 'app', graceOpts())
    expect(status.healthStatus).toBe('Healthy')
  })

  it('does not abort a Degraded spell that recovers inside the grace window', async () => {
    // The HPA case: a healthy rollout drags the app to Degraded for a while
    // ("did not receive metrics for targeted pods") and then recovers on its
    // own. Several consecutive Degraded polls, all well inside the grace.
    const status = await waitForApp(
      clientWalking([degraded, degraded, degraded, degraded, healthy]),
      'app',
      graceOpts({ degradedGraceMs: 60000 })
    )
    expect(status.healthStatus).toBe('Healthy')
  })

  it('restarts the grace clock when the app leaves Degraded and returns', async () => {
    // Degraded, recovered, Degraded again - the second spell is measured from
    // scratch, so a flapping app is not aborted on its accumulated time.
    const status = await waitForApp(clientWalking([degraded, progressing, degraded, healthy]), 'app', graceOpts())
    expect(status.healthStatus).toBe('Healthy')
  })

  it('does not fail-fast on Degraded when fail-on-rollout-failure is off', async () => {
    // The unified switch gates the Degraded abort too; getResourceTree must not
    // be reached either (the pod check shares the switch).
    const client = {
      getApp: async () => degraded,
      getResourceTree: async () => {
        throw new Error('should not be called when fail-on-rollout-failure is off')
      }
    }
    // timeoutSeconds: 0 -> times out on the first poll instead of aborting.
    const promise = waitForApp(client, 'app', opts({ forHealth: true, failOnRolloutFailure: false }))
    await expect(promise).rejects.toThrow(/Timed out/)
    await expect(promise).rejects.not.toThrow(/Rollout Degraded/)
  })

  it('does not fail-fast on Degraded while a sync operation is still running', async () => {
    const app = {
      status: {
        operationState: { phase: 'Running' },
        sync: { status: 'Synced' },
        health: { status: 'Degraded' }
      }
    }
    // timeoutSeconds: 0 -> the deadline trips on the first poll, so we get the
    // timeout error (reasons include health=Degraded), not an early abort.
    const promise = waitForApp(clientReturning(app), 'app', opts({ forHealth: true }))
    await expect(promise).rejects.toThrow(/Timed out/)
    await expect(promise).rejects.not.toThrow(/Rollout Degraded/)
  })

  it('does not fail-fast when only an ignored kind is Degraded', async () => {
    // The api-gateway case: the Deployment rolled out fine, but the HPA cannot
    // read metrics for the pods that have just been replaced, which drags the
    // app-level roll-up to Degraded. With the kind ignored, that is not a
    // rollout failure - the wait runs to the timeout instead of aborting.
    const hpaOnly = degradedWith(
      { kind: 'Deployment', name: 'api-gateway', status: 'Synced', health: { status: 'Healthy' } },
      {
        kind: 'HorizontalPodAutoscaler',
        name: 'api-gateway',
        status: 'Synced',
        health: { status: 'Degraded', message: 'failed to get cpu utilization' }
      }
    )
    // The app must survive *several* Degraded polls and then finish. A
    // timeoutSeconds: 0 variant would prove nothing: the deadline trips on poll
    // one, where the streak has no elapsed time and cannot abort anyway - so
    // the assertion would hold even with the ignore list disabled entirely.
    const status = await waitForApp(
      clientWalking([hpaOnly, hpaOnly, hpaOnly, hpaOnly, healthy]),
      'app',
      graceOpts({ ignoreDegradedKinds: ['HorizontalPodAutoscaler'] })
    )
    expect(status.healthStatus).toBe('Healthy')
  })

  it('fails fast on the same app once the ignored kind is no longer ignored', async () => {
    // The control for the test above: identical app and identical polls, with
    // only the ignore list removed. Without this pair, a change that made the
    // list a no-op would still pass.
    const hpaOnly = degradedWith(
      { kind: 'Deployment', name: 'api-gateway', status: 'Synced', health: { status: 'Healthy' } },
      {
        kind: 'HorizontalPodAutoscaler',
        name: 'api-gateway',
        status: 'Synced',
        health: { status: 'Degraded', message: 'failed to get cpu utilization' }
      }
    )
    const promise = waitForApp(clientWalking([hpaOnly, hpaOnly, hpaOnly, hpaOnly, healthy]), 'app', graceOpts())
    await expect(promise).rejects.toThrow(/Rollout Degraded for app/)
  })

  it('leaves an ignored kind out of the abort message, but not out of a timeout', async () => {
    // The ignore list says the HPA is not a rollout failure, so it must not be
    // quoted as the reason one was declared - while a timeout, which the HPA
    // genuinely does hold up, still reports it.
    const both = degradedWith(
      { kind: 'Deployment', name: 'web', health: { status: 'Degraded', message: 'ProgressDeadlineExceeded' } },
      { kind: 'HorizontalPodAutoscaler', name: 'web', health: { status: 'Degraded', message: 'hpa noise' } }
    )
    const ignore = { ignoreDegradedKinds: ['HorizontalPodAutoscaler'] }
    const aborted = waitForApp(clientWalking([both]), 'app', graceOpts(ignore))
    await expect(aborted).rejects.toThrow(/ProgressDeadlineExceeded/)
    await expect(aborted).rejects.not.toThrow(/hpa noise/)

    const timedOut = waitForApp(clientWalking([both]), 'app', graceOpts({ ...ignore, timeoutSeconds: 0 }))
    await expect(timedOut).rejects.toThrow(/Timed out.*hpa noise/)
  })

  it('falls back to the roll-up when no resource explains the Degraded health', async () => {
    // An ignore list must not switch off the fail-fast for an app whose
    // `status.resources` shows nothing Degraded to attribute the roll-up to.
    const opaque = {
      status: {
        operationState: { phase: 'Succeeded' },
        sync: { status: 'Synced' },
        health: { status: 'Degraded' }
      }
    }
    const promise = waitForApp(
      clientWalking([opaque]),
      'app',
      graceOpts({ ignoreDegradedKinds: ['HorizontalPodAutoscaler'] })
    )
    await expect(promise).rejects.toThrow(/Rollout Degraded for app/)
  })

  it('waits out a real grace window before aborting, and not before', async () => {
    // Pins the comparison and the ms/seconds units: with a 60ms grace and 5ms
    // polls the abort must come after the window, not on the second poll. A
    // flipped comparison or a units slip fails one half or the other.
    const started = Date.now()
    const promise = waitForApp(stuckDegraded, 'app', graceOpts({ intervalMs: 5, degradedGraceMs: 60 }))
    await expect(promise).rejects.toThrow(/Rollout Degraded for app/)
    expect(Date.now() - started).toBeGreaterThanOrEqual(60)
  })

  it('still fails fast when a non-ignored kind is Degraded alongside an ignored one', async () => {
    const both = degradedWith(
      { kind: 'Deployment', name: 'web', health: { status: 'Degraded', message: 'ProgressDeadlineExceeded' } },
      { kind: 'HorizontalPodAutoscaler', name: 'web', health: { status: 'Degraded' } }
    )
    const promise = waitForApp(
      clientWalking([both]),
      'app',
      graceOpts({ ignoreDegradedKinds: ['HorizontalPodAutoscaler'] })
    )
    await expect(promise).rejects.toThrow(/Rollout Degraded for app/)
    await expect(promise).rejects.toThrow(/ProgressDeadlineExceeded/)
  })

  it('does not treat Degraded as terminal when wait-for-health is off', async () => {
    const app = {
      status: {
        operationState: { phase: 'Succeeded' },
        sync: { status: 'Synced' },
        health: { status: 'Degraded' }
      }
    }
    // forHealth: false and forOperation: false -> nothing left to wait on, so
    // the app is considered done rather than aborted for being Degraded.
    const status = await waitForApp(
      clientReturning(app),
      'app',
      opts({ timeoutSeconds: 600, forOperation: false, forHealth: false })
    )
    expect(status.healthStatus).toBe('Degraded')
  })
})

describe('podFailureReason / findPodFailures', () => {
  it('detects an image fault from a Pod info value', () => {
    const node = { kind: 'Pod', name: 'p', info: [{ name: 'Status Reason', value: 'ImagePullBackOff' }] }
    expect(podFailureReason(node)).toEqual({ reason: 'ImagePullBackOff', cls: 'image' })
  })

  it('detects a crash fault and classifies it for the longer debounce', () => {
    const node = { kind: 'Pod', name: 'p', info: [{ name: 'Status Reason', value: 'CrashLoopBackOff' }] }
    expect(podFailureReason(node)).toEqual({ reason: 'CrashLoopBackOff', cls: 'crash' })
  })

  it('matches the reason from the health message when info lacks it', () => {
    const node = { kind: 'Pod', name: 'p', health: { status: 'Degraded', message: 'x: CreateContainerConfigError' } }
    expect(podFailureReason(node)).toEqual({ reason: 'CreateContainerConfigError', cls: 'config' })
  })

  it('matches the info reason even when the health message is the verbose back-off text', () => {
    // ArgoCD puts the token in "Status Reason"; health.message is the verbose
    // back-off text and does not contain it.
    const node = {
      kind: 'Pod',
      name: 'web-6f9c4d8b7-abcde',
      health: {
        status: 'Degraded',
        message: 'back-off 2m40s restarting failed container=web pod=web-6f9c4d8b7-abcde_ns(...)'
      },
      info: [
        { name: 'Status Reason', value: 'CrashLoopBackOff' },
        { name: 'Restart Count', value: '5' }
      ]
    }
    expect(podFailureReason(node)).toEqual({ reason: 'CrashLoopBackOff', cls: 'crash' })
  })

  it('falls back to the Status Reason info for an unrecognised, restarting Degraded Pod', () => {
    const node = {
      kind: 'Pod',
      name: 'p',
      health: { status: 'Degraded', message: 'back-off restarting failed container=...' },
      info: [
        { name: 'Status Reason', value: 'OOMKilled' },
        { name: 'Restart Count', value: '4' }
      ]
    }
    // Prefers the concise Status Reason over the verbose health message.
    expect(podFailureReason(node)).toEqual({ reason: 'OOMKilled', cls: 'crash' })
  })

  it('falls back to the health message for a restarting Degraded Pod with no Status Reason', () => {
    const node = {
      kind: 'Pod',
      name: 'p',
      health: { status: 'Degraded', message: 'container terminated with exit code 137' },
      info: [{ name: 'Restart Count', value: '2' }]
    }
    expect(podFailureReason(node)).toEqual({ reason: 'container terminated with exit code 137', cls: 'crash' })
  })

  it('ignores a terminal Degraded Pod that is not restarting (e.g. Evicted, preempted)', () => {
    // An Evicted/preempted pod lingers in the tree as Degraded with zero
    // restarts; the controller replaces it, so it must not trip the abort.
    const evicted = { kind: 'Pod', name: 'p', health: { status: 'Degraded', message: 'Evicted' } }
    expect(podFailureReason(evicted)).toBeNull()
    const zeroRestarts = {
      kind: 'Pod',
      name: 'p',
      health: { status: 'Degraded', message: 'Evicted' },
      info: [{ name: 'Status Reason', value: 'Evicted' }, { name: 'Restart Count', value: '0' }]
    }
    expect(podFailureReason(zeroRestarts)).toBeNull()
  })

  it('ignores healthy pods and non-Pod nodes', () => {
    expect(podFailureReason({ kind: 'Pod', name: 'p', health: { status: 'Healthy' } })).toBeNull()
    expect(podFailureReason({ kind: 'ReplicaSet', name: 'r', health: { status: 'Degraded' } })).toBeNull()
    const tree = {
      nodes: [
        { kind: 'Deployment', name: 'web', health: { status: 'Degraded' } },
        { kind: 'Pod', name: 'web-ok', health: { status: 'Healthy' } },
        { kind: 'Pod', name: 'web-bad', info: [{ name: 'Status Reason', value: 'ImagePullBackOff' }] }
      ]
    }
    expect(findPodFailures(tree)).toEqual([{ name: 'web-bad', reason: 'ImagePullBackOff', cls: 'image' }])
  })
})

describe('waitForApp pod fail-fast', () => {
  // podCheckIntervalMs: 0 disables the tree-fetch throttle so each poll checks
  // the tree, keeping these debounce assertions about poll counts.
  const podOpts = (extra) =>
    opts({
      timeoutSeconds: 600,
      intervalMs: 1,
      podCheckIntervalMs: 0,
      forHealth: true,
      forOperation: true,
      ...extra
    })

  it('aborts on an image fault once it persists past the debounce', async () => {
    const client = clientPolling([
      { app: progressing, tree: podTree('web-abc', 'ImagePullBackOff') },
      { app: progressing, tree: podTree('web-abc', 'ImagePullBackOff') }
    ])
    const promise = waitForApp(client, 'app', podOpts())
    await expect(promise).rejects.toThrow(/web-abc.*not starting: ImagePullBackOff/)
  })

  it('does not abort a crash loop that clears within the debounce window', async () => {
    const client = clientPolling([
      { app: progressing, tree: podTree('web-1', 'CrashLoopBackOff') },
      { app: progressing, tree: podTree('web-1', 'CrashLoopBackOff') },
      { app: healthy, tree: { nodes: [] } } // recovered before the crash threshold (3)
    ])
    const status = await waitForApp(client, 'app', podOpts())
    expect(status.healthStatus).toBe('Healthy')
  })

  it('aborts a crash loop that persists past its (longer) debounce', async () => {
    const client = clientPolling([
      { app: progressing, tree: podTree('web-2', 'CrashLoopBackOff') },
      { app: progressing, tree: podTree('web-2', 'CrashLoopBackOff') },
      { app: progressing, tree: podTree('web-2', 'CrashLoopBackOff') }
    ])
    const promise = waitForApp(client, 'app', podOpts())
    await expect(promise).rejects.toThrow(/web-2.*not starting: CrashLoopBackOff/)
  })

  it('is best-effort: a resource-tree read error just skips that poll', async () => {
    const client = clientPolling([
      { app: progressing, tree: new Error('rpc unavailable') },
      { app: progressing, tree: podTree('web-3', 'ImagePullBackOff') },
      { app: progressing, tree: podTree('web-3', 'ImagePullBackOff') }
    ])
    const promise = waitForApp(client, 'app', podOpts())
    await expect(promise).rejects.toThrow(/ImagePullBackOff/)
    await expect(promise).rejects.not.toThrow(/rpc unavailable/)
  })

  it('does not watch pods while a sync operation is still running', async () => {
    const app = {
      status: {
        operationState: { phase: 'Running' },
        sync: { status: 'Synced' },
        health: { status: 'Progressing' }
      }
    }
    // getResourceTree would throw if called; the operationPending guard must
    // skip it, so the run ends at the (zero) deadline instead.
    const client = {
      getApp: async () => app,
      getResourceTree: async () => {
        throw new Error('should not be called while operation is running')
      }
    }
    const promise = waitForApp(client, 'app', opts({ forHealth: true }))
    await expect(promise).rejects.toThrow(/Timed out/)
  })

  it('delays the first resource-tree fetch by podCheckIntervalMs', async () => {
    let calls = 0
    const client = {
      getApp: async () => progressing,
      getResourceTree: async () => {
        calls += 1
        return { nodes: [] }
      }
    }
    // A large throttle plus an immediate deadline: the first poll trips the
    // timeout before the grace window elapses, so the tree is never fetched.
    const promise = waitForApp(
      client,
      'app',
      opts({ timeoutSeconds: 0, forHealth: true, podCheckIntervalMs: 100000 })
    )
    await expect(promise).rejects.toThrow(/Timed out/)
    expect(calls).toBe(0)
  })

  it('does not fetch the resource tree while the app is Healthy', async () => {
    let calls = 0
    const app = {
      status: {
        operationState: { phase: 'Succeeded' },
        sync: { status: 'OutOfSync' },
        health: { status: 'Healthy' }
      }
    }
    const client = {
      getApp: async () => app,
      getResourceTree: async () => {
        calls += 1
        return { nodes: [] }
      }
    }
    // Waiting for both sync and health; health is Healthy so there are no
    // failing pods to find. forHealth: true and podCheckIntervalMs: 0 rule out
    // the other two skips - the Healthy skip is what keeps the tree unfetched.
    const promise = waitForApp(
      client,
      'app',
      opts({ timeoutSeconds: 0, forSync: true, forHealth: true, podCheckIntervalMs: 0 })
    )
    await expect(promise).rejects.toThrow(/Timed out/)
    expect(calls).toBe(0)
  })

  it('does not watch pods when wait-for-health is off', async () => {
    let calls = 0
    // Not Healthy and past the operation, so only the forHealth gate can stop
    // the pod check. Waiting on sync keeps the loop going to the deadline.
    const app = {
      status: {
        operationState: { phase: 'Succeeded' },
        sync: { status: 'OutOfSync' },
        health: { status: 'Degraded' }
      }
    }
    const client = {
      getApp: async () => app,
      getResourceTree: async () => {
        calls += 1
        return { nodes: [] }
      }
    }
    const promise = waitForApp(
      client,
      'app',
      opts({ timeoutSeconds: 0, forSync: true, forHealth: false, podCheckIntervalMs: 0 })
    )
    await expect(promise).rejects.toThrow(/Timed out/)
    await expect(promise).rejects.not.toThrow(/not starting/)
    expect(calls).toBe(0)
  })
})

describe('waitForApp scoped to resources', () => {
  const web = { group: 'apps', kind: 'Deployment', name: 'web' }
  const WEB = { ...web, namespace: 'ns' }
  const hpa = { group: 'autoscaling', kind: 'HorizontalPodAutoscaler', namespace: 'ns', name: 'web' }

  /** An app whose HPA is legitimately OutOfSync, dragging the app-level sync down. */
  const appWith = (webRes, extra = {}) => ({
    status: {
      operationState: { phase: 'Succeeded' },
      sync: { status: 'OutOfSync', revision: 'abc123' },
      health: { status: 'Healthy' },
      resources: [
        { ...WEB, status: 'Synced', health: { status: 'Healthy' }, ...webRes },
        { ...hpa, status: 'OutOfSync', health: { status: 'Healthy' } }
      ],
      ...extra
    }
  })

  const scopedOpts = (extra) =>
    opts({ timeoutSeconds: 600, intervalMs: 1, forSync: true, forHealth: true, resources: [web], ...extra })

  it('ignores an unrelated OutOfSync resource and reports both the scoped and app-level status', async () => {
    const status = await waitForApp(clientReturning(appWith({})), 'app', scopedOpts())
    // Outputs keep the application's own status; the scope carries the aggregate
    // the wait actually tracked.
    expect(status.syncStatus).toBe('OutOfSync')
    expect(status.healthStatus).toBe('Healthy')
    expect(status.scope).toEqual({ syncStatus: 'Synced', healthStatus: 'Healthy', resources: ['Deployment/ns/web'] })
  })

  it('still waits on a scoped resource that is itself OutOfSync, naming it in the timeout', async () => {
    const promise = waitForApp(
      clientReturning(appWith({ status: 'OutOfSync' })),
      'app',
      scopedOpts({ timeoutSeconds: 0 })
    )
    await expect(promise).rejects.toThrow(/Deployment\/ns\/web sync=OutOfSync/)
    await expect(promise).rejects.not.toThrow(/HorizontalPodAutoscaler/)
  })

  it('still waits on a scoped resource that is Progressing', async () => {
    const promise = waitForApp(
      clientReturning(appWith({ health: { status: 'Progressing' } })),
      'app',
      scopedOpts({ timeoutSeconds: 0 })
    )
    await expect(promise).rejects.toThrow(/Deployment\/ns\/web health=Progressing/)
  })

  it('resolves once the scoped resource settles, whatever the rest of the app does', async () => {
    const apps = [appWith({ health: { status: 'Progressing' } }), appWith({})]
    let i = 0
    const client = { getApp: async () => apps[Math.min(i++, apps.length - 1)] }
    const status = await waitForApp(client, 'app', scopedOpts())
    expect(status.scope.healthStatus).toBe('Healthy')
  })

  it('leaves a resource with no health (ConfigMap) out of the health check', async () => {
    const app = {
      status: {
        sync: { status: 'OutOfSync' },
        health: { status: 'Degraded' },
        resources: [
          { group: '', kind: 'ConfigMap', namespace: 'ns', name: 'cfg', status: 'Synced' },
          { ...hpa, status: 'OutOfSync' }
        ]
      }
    }
    const status = await waitForApp(
      clientReturning(app),
      'app',
      scopedOpts({ resources: [{ group: '', kind: 'ConfigMap', name: 'cfg' }] })
    )
    expect(status.scope).toEqual({ syncStatus: 'Synced', healthStatus: 'Healthy', resources: ['ConfigMap/ns/cfg'] })
  })

  it('leaves a resource ArgoCD assigns no sync status to (a hook) out of the sync check', async () => {
    const app = {
      status: {
        sync: { status: 'OutOfSync' },
        health: { status: 'Healthy' },
        resources: [
          { group: 'batch', kind: 'Job', namespace: 'ns', name: 'migrate', hook: true, health: { status: 'Healthy' } }
        ]
      }
    }
    const status = await waitForApp(
      clientReturning(app),
      'app',
      scopedOpts({ resources: [{ group: 'batch', kind: 'Job', name: 'migrate' }] })
    )
    expect(status.scope.syncStatus).toBe('Synced')
  })

  it('refuses to report success for a scope that matches nothing, and warns', async () => {
    // aggregateScope([]) is Synced/Healthy, so an empty selection used to
    // satisfy every condition and return "reached the desired state" having
    // observed nothing - a typo in `resources` passing a job that waited on
    // nothing at all.
    core.warning.mockClear()
    const promise = waitForApp(
      clientReturning(appWith({})),
      'app',
      scopedOpts({ timeoutSeconds: 0, resources: [{ group: 'apps', kind: 'Deployment', name: 'typo' }] })
    )
    await expect(promise).rejects.toThrow(
      /none of the selected resource\(s\) are part of the application: Deployment\/typo/
    )
    expect(core.warning).toHaveBeenCalledWith(expect.stringMatching(/Deployment\/typo is not part of app/))
  })

  it('waits for a scoped resource that has not appeared in status.resources yet', async () => {
    // The controller fills status.resources, so a freshly created resource can
    // be absent for a poll or two. Blocking on an empty scope must not turn
    // that into a failure - it clears itself as soon as the entry shows up.
    const absent = {
      status: {
        operationState: { phase: 'Succeeded' },
        sync: { status: 'OutOfSync' },
        health: { status: 'Healthy' },
        resources: []
      }
    }
    const status = await waitForApp(clientWalking([absent, appWith({})]), 'app', scopedOpts())
    expect(status.scope.resources).toEqual(['Deployment/ns/web'])
  })

  it('still succeeds on the resources that are present, warning about one that is not', async () => {
    // A partly-matched scope is not vacuous: the wait has real evidence from
    // the entry that is there, so it stands - but the absent one is annotated.
    core.warning.mockClear()
    const status = await waitForApp(
      clientReturning(appWith({})),
      'app',
      scopedOpts({ resources: [web, { group: 'apps', kind: 'Deployment', name: 'gone' }] })
    )
    expect(status.scope.resources).toEqual(['Deployment/ns/web'])
    expect(core.warning).toHaveBeenCalledWith(expect.stringMatching(/Deployment\/gone is not part of app/))
  })

  it('matches the namespace only when the scope names one', async () => {
    const app = {
      status: {
        sync: { status: 'OutOfSync' },
        health: { status: 'Healthy' },
        resources: [
          { ...web, namespace: 'a', status: 'Synced', health: { status: 'Healthy' } },
          { ...web, namespace: 'b', status: 'OutOfSync', health: { status: 'Healthy' } }
        ]
      }
    }
    // Namespaced scope: only ns "a" is selected, which is Synced.
    const scopedToA = await waitForApp(clientReturning(app), 'app', scopedOpts({
      resources: [{ ...web, namespace: 'a' }]
    }))
    expect(scopedToA.scope.resources).toEqual(['Deployment/a/web'])
    // Namespace-less scope: both are selected, and "b" is OutOfSync.
    const both = waitForApp(clientReturning(app), 'app', scopedOpts({ timeoutSeconds: 0 }))
    await expect(both).rejects.toThrow(/Deployment\/b\/web sync=OutOfSync/)
  })

  it('requires an exact group match, like ArgoCD selective sync', async () => {
    core.warning.mockClear()
    // `Deployment:web` (core group) does not select apps/Deployment web, so the
    // scope is empty and there is nothing for the wait to observe.
    const promise = waitForApp(
      clientReturning(appWith({ status: 'OutOfSync' })),
      'app',
      scopedOpts({ timeoutSeconds: 0, resources: [{ group: '', kind: 'Deployment', name: 'web' }] })
    )
    await expect(promise).rejects.toThrow(/none of the selected resource\(s\) are part of the application/)
    expect(core.warning).toHaveBeenCalledWith(expect.stringMatching(/not part of app/))
  })

  it('keeps the operation check app-level', async () => {
    const app = { operation: { sync: {} }, ...appWith({}) }
    const promise = waitForApp(clientReturning(app), 'app', scopedOpts({ timeoutSeconds: 0 }))
    await expect(promise).rejects.toThrow(/operation pending/)
  })

  it('does not fail-fast on an unrelated Degraded resource', async () => {
    const app = appWith({}, { health: { status: 'Degraded' } })
    app.status.resources[1].health = { status: 'Degraded', message: 'unable to fetch metrics' }
    const client = { getApp: async () => app, getResourceTree: async () => ({ nodes: [] }) }
    const status = await waitForApp(client, 'app', scopedOpts())
    expect(status.healthStatus).toBe('Degraded')
    expect(status.scope.healthStatus).toBe('Healthy')
  })

  it('fails fast when a scoped resource is Degraded, reporting only scoped problems', async () => {
    const app = appWith(
      { health: { status: 'Degraded', message: 'ProgressDeadlineExceeded' } },
      { health: { status: 'Degraded' } }
    )
    app.status.resources[1].health = { status: 'Degraded', message: 'hpa noise' }
    const client = { getApp: async () => app, getResourceTree: async () => ({ nodes: [] }) }
    const promise = waitForApp(client, 'app', scopedOpts({ degradedGraceMs: 0 }))
    await expect(promise).rejects.toThrow(/Rollout Degraded for app.*ProgressDeadlineExceeded/)
    await expect(promise).rejects.not.toThrow(/hpa noise/)
  })

  // Resource tree: Deployment web -> ReplicaSet -> Pod, and an unrelated
  // Deployment other -> ReplicaSet -> Pod, each Pod stuck with `reason`.
  const tree = ({ webReason, otherReason }) => ({
    nodes: [
      { ...WEB, uid: 'd1' },
      {
        group: 'apps',
        kind: 'ReplicaSet',
        namespace: 'ns',
        name: 'web-6f9',
        uid: 'r1',
        parentRefs: [{ ...WEB, uid: 'd1' }]
      },
      { group: 'apps', kind: 'Deployment', namespace: 'ns', name: 'other', uid: 'd2' },
      {
        group: 'apps',
        kind: 'ReplicaSet',
        namespace: 'ns',
        name: 'other-a1',
        uid: 'r2',
        parentRefs: [{ group: 'apps', kind: 'Deployment', namespace: 'ns', name: 'other', uid: 'd2' }]
      },
      ...(webReason
        ? [
            {
              kind: 'Pod',
              namespace: 'ns',
              name: 'web-6f9-x',
              uid: 'p1',
              parentRefs: [{ group: 'apps', kind: 'ReplicaSet', namespace: 'ns', name: 'web-6f9', uid: 'r1' }],
              info: [{ name: 'Status Reason', value: webReason }]
            }
          ]
        : []),
      ...(otherReason
        ? [
            {
              kind: 'Pod',
              namespace: 'ns',
              name: 'other-a1-y',
              uid: 'p2',
              parentRefs: [{ group: 'apps', kind: 'ReplicaSet', namespace: 'ns', name: 'other-a1', uid: 'r2' }],
              info: [{ name: 'Status Reason', value: otherReason }]
            }
          ]
        : [])
    ]
  })

  it('findPodFailures only reports Pods owned by a scoped resource', () => {
    const t = tree({ webReason: 'CrashLoopBackOff', otherReason: 'ImagePullBackOff' })
    expect(findPodFailures(t).map((f) => f.name).sort()).toEqual(['other-a1-y', 'web-6f9-x'])
    expect(findPodFailures(t, [web]).map((f) => f.name)).toEqual(['web-6f9-x'])
    expect(findPodFailures(t, [{ group: 'apps', kind: 'Deployment', name: 'other' }]).map((f) => f.name)).toEqual([
      'other-a1-y'
    ])
    // A parentRef whose node is missing from the tree is still matched on its identity.
    const orphanRef = {
      nodes: [
        {
          kind: 'Pod',
          name: 'p',
          parentRefs: [{ ...WEB, uid: 'gone' }],
          info: [{ name: 'Status Reason', value: 'ErrImagePull' }]
        }
      ]
    }
    expect(findPodFailures(orphanRef, [web]).map((f) => f.name)).toEqual(['p'])
    // A bare Pod named in the scope matches itself.
    const barePod = {
      nodes: [{ kind: 'Pod', namespace: 'ns', name: 'solo', info: [{ name: 'Status Reason', value: 'ErrImagePull' }] }]
    }
    expect(findPodFailures(barePod, [{ group: '', kind: 'Pod', name: 'solo' }]).map((f) => f.name)).toEqual(['solo'])
  })

  it('ownedByScope survives a parentRefs cycle', () => {
    const a = { kind: 'ReplicaSet', name: 'a', uid: 'a', parentRefs: [{ uid: 'b' }] }
    const b = { kind: 'ReplicaSet', name: 'b', uid: 'b', parentRefs: [{ uid: 'a' }] }
    const byUid = new Map([['a', a], ['b', b]])
    expect(ownedByScope(a, byUid, [web])).toBe(false)
  })

  it('ignores a stuck Pod of an unrelated workload during a scoped wait', async () => {
    const progressing = appWith({ health: { status: 'Progressing' } })
    const client = clientPolling([
      { app: progressing, tree: tree({ otherReason: 'ImagePullBackOff' }) },
      // unscoped, this poll would abort (image threshold 2)
      { app: progressing, tree: tree({ otherReason: 'ImagePullBackOff' }) },
      { app: appWith({}), tree: { nodes: [] } }
    ])
    const status = await waitForApp(client, 'app', scopedOpts({ podCheckIntervalMs: 0 }))
    expect(status.scope.healthStatus).toBe('Healthy')
  })

  it('still fails fast on a stuck Pod owned by the scoped workload', async () => {
    const progressing = appWith({ health: { status: 'Progressing' } })
    const client = clientPolling([
      { app: progressing, tree: tree({ webReason: 'ImagePullBackOff', otherReason: 'ImagePullBackOff' }) },
      { app: progressing, tree: tree({ webReason: 'ImagePullBackOff', otherReason: 'ImagePullBackOff' }) }
    ])
    const promise = waitForApp(client, 'app', scopedOpts({ podCheckIntervalMs: 0 }))
    await expect(promise).rejects.toThrow(/Pod web-6f9-x for app is not starting: ImagePullBackOff/)
  })

  it('does not fetch the resource tree while the scoped resources are Healthy, even if the app is not', async () => {
    let calls = 0
    const app = appWith({}, { health: { status: 'Progressing' } })
    app.status.resources[1].health = { status: 'Progressing' }
    const client = {
      getApp: async () => app,
      getResourceTree: async () => {
        calls += 1
        return { nodes: [] }
      }
    }
    const status = await waitForApp(client, 'app', scopedOpts({ podCheckIntervalMs: 0 }))
    expect(status.scope.healthStatus).toBe('Healthy')
    expect(calls).toBe(0)
  })
})

describe('isPriorOperation', () => {
  const prior = { phase: 'Failed', startedAt: '2026-09-01T10:00:00Z', finishedAt: '2026-09-01T10:00:05Z' }

  it('recognises the same finished operation by its timestamps', () => {
    expect(isPriorOperation({ ...prior, message: 'x' }, prior)).toBe(true)
  })

  it('is false for a newer operation, or when there is nothing to compare', () => {
    expect(
      isPriorOperation({ ...prior, startedAt: '2026-09-01T11:00:00Z', finishedAt: '2026-09-01T11:00:02Z' }, prior)
    ).toBe(false)
    expect(isPriorOperation(undefined, prior)).toBe(false)
    expect(isPriorOperation(prior, undefined)).toBe(false)
  })

  it('never treats an operation that was still running at the snapshot as history', () => {
    const running = { phase: 'Running', startedAt: prior.startedAt }
    expect(isPriorOperation(prior, running)).toBe(false)
  })
})

describe('waitForApp prior operation', () => {
  const T = (m, s) => `2026-09-01T10:${m}:${s}Z`
  const oldFailed = {
    phase: 'Failed',
    message: 'old: sync failed',
    startedAt: T('00', '00'),
    finishedAt: T('00', '05')
  }
  const newFailed = {
    phase: 'Failed',
    message: 'new: sync failed',
    startedAt: T('10', '00'),
    finishedAt: T('10', '03')
  }
  // An app mid-rollout (Progressing, Synced) whose operationState is `op`.
  const rolling = (op) => ({
    status: {
      operationState: op,
      sync: { status: 'Synced' },
      health: { status: 'Progressing' },
      resources: [
        {
          group: 'apps',
          kind: 'Deployment',
          namespace: 'ns',
          name: 'web',
          status: 'Synced',
          health: { status: 'Progressing' }
        }
      ]
    }
  })
  const healthyAfter = {
    status: {
      operationState: oldFailed,
      sync: { status: 'Synced' },
      health: { status: 'Healthy' }
    }
  }
  const waitOpts = (extra) => opts({ forSync: true, forHealth: true, intervalMs: 1, ...extra })

  it('ignores a Failed operation that had already finished before the caller acted', async () => {
    // Timed out (deadline now) rather than aborted; and the stale message is
    // not quoted as the reason.
    const promise = waitForApp(clientReturning(rolling(oldFailed)), 'app', waitOpts({ priorOperation: oldFailed }))
    await expect(promise).rejects.toThrow(/Timed out/)
    await expect(promise).rejects.not.toThrow(/Operation failed/)
    await expect(promise).rejects.not.toThrow(/old: sync failed/)
  })

  it('lets a restart-style wait complete despite the stale failure', async () => {
    const apps = [rolling(oldFailed), healthyAfter]
    let i = 0
    const lines = []
    const client = { getApp: async () => apps[Math.min(i++, apps.length - 1)] }
    const status = await waitForApp(
      client,
      'app',
      waitOpts({ timeoutSeconds: 600, priorOperation: oldFailed, log: (m) => lines.push(m) })
    )
    expect(status.healthStatus).toBe('Healthy')
    expect(lines.join('\n')).toContain('operation=Failed (prior, ignored)')
  })

  it('still fails fast on a Failed operation newer than the snapshot', async () => {
    const promise = waitForApp(
      clientReturning(rolling(newFailed)),
      'app',
      waitOpts({ timeoutSeconds: 600, priorOperation: oldFailed })
    )
    await expect(promise).rejects.toThrow(/Operation failed for app: operation: new: sync failed/)
  })

  it('treats the failure of an operation that was still running at the snapshot as news', async () => {
    const running = { phase: 'Running', startedAt: newFailed.startedAt }
    const promise = waitForApp(
      clientReturning(rolling(newFailed)),
      'app',
      waitOpts({ timeoutSeconds: 600, priorOperation: running })
    )
    await expect(promise).rejects.toThrow(/Operation failed/)
  })

  it('without a snapshot, any finished Failed operation is terminal (standalone wait)', async () => {
    const promise = waitForApp(clientReturning(rolling(oldFailed)), 'app', waitOpts({ timeoutSeconds: 600 }))
    await expect(promise).rejects.toThrow(/Operation failed for app: operation: old: sync failed/)
  })

  it('does not quote a successful operation message as a problem', async () => {
    const app = rolling({
      phase: 'Succeeded',
      message: 'successfully synced (all tasks run)',
      startedAt: T('00', '00'),
      finishedAt: T('00', '05')
    })
    app.status.sync.status = 'OutOfSync'
    const promise = waitForApp(clientReturning(app), 'app', waitOpts())
    await expect(promise).rejects.toThrow(/Timed out .*\(sync=OutOfSync, health=Progressing\)/)
    await expect(promise).rejects.not.toThrow(/successfully synced/)
  })

  it('still quotes the message of a running operation on a timeout', async () => {
    const app = rolling({
      phase: 'Running',
      message: 'waiting for healthy state of apps/Deployment/web',
      startedAt: T('10', '00')
    })
    const promise = waitForApp(clientReturning(app), 'app', waitOpts())
    await expect(promise).rejects.toThrow(/waiting for healthy state/)
  })
})

describe('ignore-degraded-kinds is scoped to the Degraded fail-fast', () => {
  // The list declares which kinds are not a *rollout* failure. It says nothing
  // about why ArgoCD failed an operation, and filtering the operation-failure
  // detail by it stripped the only resource that explained the failure, leaving
  // a bare phase.
  it('does not filter the operation-failure detail', async () => {
    const app = {
      status: {
        operationState: { phase: 'Failed', message: 'one or more objects failed to apply' },
        sync: { status: 'OutOfSync' },
        health: { status: 'Healthy' },
        resources: [
          {
            group: 'autoscaling',
            kind: 'HorizontalPodAutoscaler',
            namespace: 'ns',
            name: 'web',
            status: 'OutOfSync',
            health: { status: 'Degraded', message: 'hpa could not be applied' }
          }
        ]
      }
    }
    const promise = waitForApp(
      clientReturning(app),
      'app',
      // forSync keeps the wait unsatisfied, so the operation fail-fast is
      // reached rather than the app being declared done with nothing pending.
      opts({ forSync: true, ignoreDegradedKinds: ['HorizontalPodAutoscaler'] })
    )
    await expect(promise).rejects.toThrow(/Operation failed for app/)
    await expect(promise).rejects.toThrow(/hpa could not be applied/)
  })
})

describe('readRolloutFailureOptions', () => {
  const inputs = (map) => core.getInput.mockImplementation((name) => map[name] ?? '')

  it('warns when the grace exceeds the timeout, so the fail-fast can never fire', () => {
    core.warning.mockClear()
    inputs({ 'degraded-grace': '120', timeout: '60' })
    expect(readRolloutFailureOptions().degradedGraceMs).toBe(120000)
    expect(core.warning).toHaveBeenCalledWith(expect.stringMatching(/can never fire/))
  })

  it('stays quiet when the grace equals the timeout, which still fires', () => {
    // The Degraded abort is evaluated before the deadline check, so on the poll
    // where both come due the abort wins - `>=` called that dead config.
    core.warning.mockClear()
    inputs({ 'degraded-grace': '60', timeout: '60' })
    readRolloutFailureOptions()
    expect(core.warning).not.toHaveBeenCalled()
  })

  it('stays quiet for a grace inside the timeout', () => {
    core.warning.mockClear()
    inputs({ 'degraded-grace': '30', timeout: '600' })
    readRolloutFailureOptions()
    expect(core.warning).not.toHaveBeenCalled()
  })

  it('stays quiet when the fail-fast is off entirely', () => {
    core.warning.mockClear()
    inputs({ 'degraded-grace': '120', timeout: '60', 'fail-on-rollout-failure': 'false' })
    readRolloutFailureOptions()
    expect(core.warning).not.toHaveBeenCalled()
  })

  it('takes the timeout from the caller rather than re-parsing it', () => {
    // Re-reading `timeout` here ran parseNumber over it a second time, so one
    // malformed value produced two identical warnings per run.
    core.warning.mockClear()
    inputs({ 'degraded-grace': '120', timeout: '10m' })

    readRolloutFailureOptions({ timeoutSeconds: 600 })

    expect(core.warning).not.toHaveBeenCalled()
  })

  it('falls back to reading the timeout itself when the caller passes none', () => {
    core.warning.mockClear()
    inputs({ 'degraded-grace': '120', timeout: '60' })
    readRolloutFailureOptions()
    expect(core.warning).toHaveBeenCalledWith(expect.stringMatching(/can never fire/))
  })

  it('aborts rather than timing out when the grace equals the timeout', async () => {
    // The behavioural half of the comparison above: both come due on the same
    // poll and the Degraded abort, checked first, is what fires.
    const degraded = {
      status: {
        operationState: { phase: 'Succeeded' },
        sync: { status: 'Synced' },
        health: { status: 'Degraded' }
      }
    }
    const promise = waitForApp(
      { getApp: async () => degraded, getResourceTree: async () => ({ nodes: [] }) },
      'app',
      opts({ forHealth: true, timeoutSeconds: 0.03, degradedGraceMs: 30, intervalMs: 5 })
    )
    await expect(promise).rejects.toThrow(/Rollout Degraded for app/)
  })

  it('still aborts when the grace equals the timeout and the first poll is slow', async () => {
    // The grace used to start after the first response, so its latency alone let the timeout win.
    const degraded = {
      status: {
        operationState: { phase: 'Succeeded' },
        sync: { status: 'Synced' },
        health: { status: 'Degraded' }
      }
    }
    let polls = 0
    const getApp = async () => {
      polls += 1
      if (polls === 1) await new Promise((resolve) => setTimeout(resolve, 20))
      return degraded
    }

    const promise = waitForApp(
      { getApp, getResourceTree: async () => ({ nodes: [] }) },
      'app',
      opts({ forHealth: true, timeoutSeconds: 0.06, degradedGraceMs: 60, intervalMs: 5 })
    )

    await expect(promise).rejects.toThrow(/Rollout Degraded for app/)
  })
})

/**
 * `timeout` bounds the polling. It used to be checked only once per iteration,
 * after every HTTP call the poll makes and before a full `intervalMs` sleep, so
 * a wait could run well past the deadline it was given.
 */
describe('waitForApp deadline', () => {
  const progressing = {
    status: {
      operationState: { phase: 'Succeeded' },
      sync: { status: 'OutOfSync' },
      health: { status: 'Progressing' }
    }
  }

  it('does not sleep a whole interval past the deadline', async () => {
    // An interval far larger than the remaining budget: uncapped, the last sleep
    // alone would push the reported timeout ~2s beyond `timeout`.
    const started = Date.now()
    await expect(
      waitForApp(clientWalking([progressing]), 'app', {
        ...opts({ forSync: true, timeoutSeconds: 0.08, intervalMs: 2000 })
      })
    ).rejects.toThrow(/Timed out after 0.08s/)
    expect(Date.now() - started).toBeLessThan(1000)
  })

  it('still polls again when the interval fits inside the deadline', async () => {
    // The cap must not collapse the loop into a single poll: the app becomes
    // ready on the second one, which only happens if the wait actually sleeps.
    const ready = {
      status: {
        operationState: { phase: 'Succeeded' },
        sync: { status: 'Synced' },
        health: { status: 'Healthy' }
      }
    }
    const status = await waitForApp(clientWalking([progressing, ready]), 'app', {
      ...opts({ forSync: true, timeoutSeconds: 5, intervalMs: 5 })
    })
    expect(status.syncStatus).toBe('Synced')
  })

  it('skips the resource-tree fetch once the budget is spent', async () => {
    // The tree read is not covered by the wait's deadline - it has the client's
    // own timeout and retries - so starting one we can no longer act on only
    // delays reporting the timeout.
    let treeReads = 0
    const client = {
      getApp: async () => ({
        status: {
          operationState: { phase: 'Succeeded' },
          sync: { status: 'Synced' },
          health: { status: 'Degraded' }
        }
      }),
      getResourceTree: async () => {
        treeReads += 1
        return { nodes: [] }
      }
    }
    await expect(
      waitForApp(client, 'app', {
        ...opts({ forHealth: true, timeoutSeconds: 0, degradedGraceMs: 999999, podCheckIntervalMs: 0 })
      })
    ).rejects.toThrow(/Timed out/)
    expect(treeReads).toBe(0)
  })
})
