/**
 * Integration tests for the action entrypoint. `@actions/core` is mocked with
 * the shared fixture, and an in-process HTTP server stands in for the ArgoCD
 * REST API so `run()` can be exercised end to end without a real cluster.
 */
import {
  jest,
  describe,
  it,
  expect,
  beforeAll,
  afterAll,
  beforeEach
} from '@jest/globals'
import http from 'node:http'
import * as core from '../__fixtures__/core.js'

jest.unstable_mockModule('@actions/core', () => core)

const { run } = await import('../src/main.js')
const { computeDiff } = await import('../src/commands/diff.js')
const { warnMalformedKinds } = await import('../src/commands/wait.js')

const APP = 'app.stage.comments'

// Mutable server state the individual tests configure.
let server
let baseUrl
let interactions
let appResponse // (name) => application object
let managedResponse
let appStatus // { [name]: httpStatus } -> make that app's endpoints fail
let writtenSpecs // { [name]: spec } persisted by PUT /spec, so GET reflects it
let dropWrites // { [name]: n } -> silently discard that app's next n spec writes

const helmApp = (name) => ({
  metadata: { name, annotations: {} },
  spec: {
    source: {
      repoURL: 'x',
      helm: { parameters: [{ name: 'comments.release.refName', value: 'old' }] }
    }
  },
  status: {
    // The last operation, as ArgoCD keeps reporting it between syncs.
    operationState: {
      phase: 'Succeeded',
      message: 'successfully synced (all tasks run)',
      startedAt: '2026-09-01T10:00:00Z',
      finishedAt: '2026-09-01T10:00:05Z'
    },
    sync: { status: 'Synced', revision: 'abc123' },
    health: { status: 'Healthy' },
    summary: { images: ['registry/comments:abc123'] },
    history: [
      { id: 1, revision: 'old111' },
      { id: 2, revision: 'abc123' }
    ],
    resources: [
      {
        kind: 'Service',
        namespace: 'comments',
        name: 'comments',
        version: 'v1',
        status: 'Synced',
        health: { status: 'Healthy' }
      },
      {
        group: 'apps',
        version: 'v1',
        kind: 'Deployment',
        namespace: 'comments',
        name: 'comments',
        status: 'Synced',
        health: { status: 'Healthy' }
      }
    ]
  }
})

/**
 * The same app with a legitimately OutOfSync HPA: the app-level sync status is
 * OutOfSync while the Deployment/Service themselves are Synced and Healthy. An
 * unscoped wait for Synced would never finish on it.
 */
const driftedApp = (name) => {
  const a = helmApp(name)
  a.status.sync.status = 'OutOfSync'
  a.status.resources.push({
    group: 'autoscaling',
    version: 'v2',
    kind: 'HorizontalPodAutoscaler',
    namespace: 'comments',
    name: 'comments',
    status: 'OutOfSync',
    health: { status: 'Healthy' }
  })
  return a
}

beforeAll(async () => {
  server = http.createServer((req, res) => {
    let body = ''
    req.on('data', (c) => (body += c))
    req.on('end', () => {
      const { pathname } = new URL(req.url, 'http://x')
      const m = pathname.match(/^\/api\/v1\/applications\/([^/]+)(\/.*)?$/)
      const send = (obj) => {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify(obj))
      }

      // Dex OIDC token-exchange endpoint.
      if (req.method === 'POST' && pathname === '/api/dex/token') {
        interactions.dexExchanges.push({
          auth: req.headers.authorization,
          body
        })
        return send({ access_token: 'oidc-exchanged-token' })
      }

      if (m) {
        const name = decodeURIComponent(m[1])
        const sub = m[2] || ''
        // Simulate an app-level error status (e.g. 404 missing, 403 forbidden)
        // on every endpoint for that app, so the first ArgoCD call fails.
        if (appStatus[name]) {
          res.writeHead(appStatus[name], { 'Content-Type': 'application/json' })
          return res.end(
            JSON.stringify({ message: appStatus[name] === 404 ? 'not found' : 'permission denied' })
          )
        }
        // A write is visible to later reads, as it is on a real server -
        // without that, nothing can test a read-after-write.
        if (req.method === 'GET' && sub === '') {
          const app = appResponse(name)
          return send(writtenSpecs[name] ? { ...app, spec: writtenSpecs[name] } : app)
        }
        if (req.method === 'PUT' && sub === '/spec') {
          const spec = JSON.parse(body)
          interactions.puts.push({ name, spec })
          // `dropWrites` models a concurrent run overwriting ours between our
          // PUT and our read-back: the API accepts the write and it vanishes.
          if (dropWrites[name] > 0) dropWrites[name] -= 1
          else writtenSpecs[name] = spec
          return send(spec)
        }
        if (req.method === 'GET' && sub === '/managed-resources') {
          return send(managedResponse)
        }
        if (req.method === 'POST' && sub === '/sync') {
          interactions.syncs.push({ name, body: JSON.parse(body || '{}') })
          return send({})
        }
        if (req.method === 'POST' && sub === '/resource/actions/v2') {
          interactions.restarts.push({ name, body: JSON.parse(body || '{}') })
          return send({})
        }
        if (req.method === 'POST' && sub === '/rollback') {
          interactions.rollbacks.push({ name, body: JSON.parse(body || '{}') })
          return send({})
        }
        if (req.method === 'DELETE' && sub === '/operation') {
          interactions.terminations.push({ name })
          return send({})
        }
      }
      res.writeHead(404)
      res.end(`no route: ${req.method} ${pathname}`)
    })
  })
  await new Promise((resolve) => server.listen(0, resolve))
  baseUrl = `http://127.0.0.1:${server.address().port}`
})

afterAll(async () => {
  await new Promise((resolve) => server.close(resolve))
})

beforeEach(() => {
  interactions = {
    puts: [],
    syncs: [],
    restarts: [],
    rollbacks: [],
    terminations: [],
    dexExchanges: []
  }
  appResponse = helmApp
  managedResponse = { items: [] }
  appStatus = {}
  writtenSpecs = {}
  dropWrites = {}
})

describe('computeDiff refresh staleness', () => {
  /** A client whose refresh annotation never clears, so the wait times out. */
  const stuckRefresh = {
    getApp: async () => ({ metadata: { annotations: { 'argocd.argoproj.io/refresh': 'normal' } } }),
    getManagedResources: async () => ({ items: [] })
  }

  it('reports refreshed:false and warns when the refresh never lands', async () => {
    core.warning.mockClear()
    const result = await computeDiff(stuckRefresh, APP, { refreshTimeoutMs: 5, log: () => {} })
    expect(result.refreshed).toBe(false)
    expect(result.hasDiff).toBe(false) // and this "no diff" is exactly what must not be trusted
    expect(core.warning).toHaveBeenCalledWith(expect.stringMatching(/stale state/))
  })

  it('reports refreshed:true when the annotation clears', async () => {
    const client = { getApp: async () => ({ metadata: {} }), getManagedResources: async () => ({ items: [] }) }
    const result = await computeDiff(client, APP, { log: () => {} })
    expect(result.refreshed).toBe(true)
  })
})

describe('warnMalformedKinds', () => {
  it('warns on anything that cannot be a Kubernetes Kind', () => {
    core.warning.mockClear()
    expect(warnMalformedKinds(['horizontalpodautoscaler', 'autoscaling:HorizontalPodAutoscaler'])).toHaveLength(2)
    expect(core.warning).toHaveBeenCalledTimes(2)
  })

  it('stays quiet on a well-formed Kind and passes the list through', () => {
    core.warning.mockClear()
    expect(warnMalformedKinds(['HorizontalPodAutoscaler'])).toEqual(['HorizontalPodAutoscaler'])
    expect(core.warning).not.toHaveBeenCalled()
  })
})

/** Drive `core.getInput` from a plain map; unset inputs return ''. */
function setInputs(map) {
  core.getInput.mockImplementation((name) => map[name] ?? '')
}

const baseInputs = (extra) => ({
  application: APP,
  server: baseUrl,
  'auth-token': 'faketoken',
  ...extra
})

const sameItems = () => {
  const same = JSON.stringify({ spec: { replicas: 1 } })
  return {
    items: [
      { kind: 'A', name: '1', normalizedLiveState: same, predictedLiveState: same }
    ]
  }
}

const diffItems = () => ({
  items: [
    {
      kind: 'Deployment',
      name: 'comments',
      normalizedLiveState: JSON.stringify({ spec: { image: 'app:old' } }),
      predictedLiveState: JSON.stringify({ spec: { image: 'app:new' } })
    }
  ]
})

describe('set', () => {
  it('re-applies a spec update that a concurrent run overwrote', async () => {
    // `PUT /spec` carries no resourceVersion, so a lost update cannot be
    // rejected - only detected by reading our own write back.
    dropWrites[APP] = 1
    setInputs(baseInputs({ command: 'set', parameters: 'comments.release.refName=main' }))

    await run()

    expect(core.setFailed).not.toHaveBeenCalled()
    expect(interactions.puts).toHaveLength(2) // clobbered once, then re-applied
    expect(core.warning).toHaveBeenCalledWith(expect.stringMatching(/did not read back; retrying in \d+ms/))
  })

  it('gives up when every spec update is overwritten', async () => {
    dropWrites[APP] = 99
    setInputs(baseInputs({ command: 'set', parameters: 'comments.release.refName=main' }))

    await run()

    expect(core.setFailed).toHaveBeenCalledWith(expect.stringMatching(/did not read back after 3 attempts/))
    expect(interactions.puts).toHaveLength(3)
  })

  it('upserts helm parameters via PUT spec', async () => {
    setInputs(
      baseInputs({
        command: 'set',
        parameters:
          'comments.release.refName=main\ncomments.release.commitSHA=deadbeef'
      })
    )

    await run()

    expect(core.setFailed).not.toHaveBeenCalled()
    const params = interactions.puts[0].spec.source.helm.parameters
    expect(params).toContainEqual({
      name: 'comments.release.refName',
      value: 'main'
    })
    expect(params).toContainEqual({
      name: 'comments.release.commitSHA',
      value: 'deadbeef'
    })
  })

  it('removes parameters named in unset-parameters', async () => {
    setInputs(
      baseInputs({
        command: 'set',
        'unset-parameters': 'comments.release.refName'
      })
    )

    await run()

    expect(core.setFailed).not.toHaveBeenCalled()
    const params = interactions.puts[0].spec.source.helm.parameters
    expect(params).not.toContainEqual(
      expect.objectContaining({ name: 'comments.release.refName' })
    )
  })

  it('sets kustomize images via PUT spec, replacing an existing override by image name', async () => {
    appResponse = (name) => ({
      metadata: { name, annotations: {} },
      spec: { source: { repoURL: 'x', kustomize: { images: ['nginx=nginx:1.20'] } } }
    })
    setInputs(
      baseInputs({
        command: 'set',
        'kustomize-images': 'nginx=nginx:1.21\nbusybox=busybox:1.36'
      })
    )

    await run()

    expect(core.setFailed).not.toHaveBeenCalled()
    expect(interactions.puts[0].spec.source.kustomize.images).toEqual([
      'nginx=nginx:1.21',
      'busybox=busybox:1.36'
    ])
  })
})

/**
 * `deploy`'s step 1 is `set`, but it forwarded only `parameters` - so a deploy
 * given `kustomize-images` (the natural way to ship a Kustomize app) wrote no
 * spec at all and went on to sync the unchanged one.
 */
describe('deploy applies the same spec inputs as set', () => {
  it('applies kustomize-images before diffing and syncing', async () => {
    appResponse = (name) => ({
      metadata: { name, annotations: {} },
      spec: { source: { repoURL: 'x', kustomize: { images: ['nginx=nginx:1.20'] } } },
      status: helmApp(name).status
    })
    managedResponse = diffItems()
    setInputs(
      baseInputs({ command: 'deploy', refresh: 'false', timeout: '30', 'kustomize-images': 'nginx=nginx:1.21' })
    )

    await run()

    expect(core.setFailed).not.toHaveBeenCalled()
    expect(interactions.puts).toHaveLength(1)
    expect(interactions.puts[0].spec.source.kustomize.images).toEqual(['nginx=nginx:1.21'])
    expect(interactions.syncs).toHaveLength(1)
  })

  it('applies unset-parameters', async () => {
    managedResponse = diffItems()
    setInputs(
      baseInputs({ command: 'deploy', refresh: 'false', timeout: '30', 'unset-parameters': 'comments.release.refName' })
    )

    await run()

    expect(core.setFailed).not.toHaveBeenCalled()
    expect(interactions.puts[0].spec.source.helm.parameters).not.toContainEqual(
      expect.objectContaining({ name: 'comments.release.refName' })
    )
  })

  it('writes no spec at all when none of the three is given', async () => {
    // setParameters throws on an empty change set; for `deploy` that case is
    // just "no spec change, only a sync" and must not reach it.
    managedResponse = diffItems()
    setInputs(baseInputs({ command: 'deploy', refresh: 'false', timeout: '30' }))

    await run()

    expect(core.setFailed).not.toHaveBeenCalled()
    expect(interactions.puts).toHaveLength(0)
    expect(interactions.syncs).toHaveLength(1)
  })
})

describe('diff', () => {
  beforeEach(() => {
    managedResponse = diffItems()
  })

  it('sets the diff output to "true" when resources differ', async () => {
    setInputs(baseInputs({ command: 'diff', refresh: 'normal' }))

    await run()

    expect(core.setFailed).not.toHaveBeenCalled()
    expect(core.setOutput).toHaveBeenCalledWith('diff', 'true')
  })

  it('fails the step when fail-on-diff is set and a diff exists', async () => {
    setInputs(
      baseInputs({ command: 'diff', refresh: 'false', 'fail-on-diff': 'true' })
    )

    await run()

    expect(core.setOutput).toHaveBeenCalledWith('diff', 'true')
    expect(core.setFailed).toHaveBeenCalled()
  })

  it('sets the diff output to "false" when there is no difference', async () => {
    managedResponse = sameItems()
    setInputs(baseInputs({ command: 'diff', refresh: 'false' }))

    await run()

    expect(core.setFailed).not.toHaveBeenCalled()
    expect(core.setOutput).toHaveBeenCalledWith('diff', 'false')
  })

  it('renders a unified diff block in the summary when unified-diff is set', async () => {
    setInputs(baseInputs({ command: 'diff', refresh: 'false', 'unified-diff': 'true' }))

    await run()

    const summary = core.summary.addRaw.mock.calls.map((c) => c[0]).join('\n')
    expect(summary).toContain('```diff')
    expect(summary).toContain('- spec.image: app:old')
    expect(summary).toContain('+ spec.image: app:new')
  })

  it('enriches the job log with -/+ values when unified-diff is set', async () => {
    setInputs(baseInputs({ command: 'diff', refresh: 'false', 'unified-diff': 'true' }))

    await run()

    const log = core.info.mock.calls.map((c) => c[0]).join('\n')
    expect(log).toContain('      - spec.image: app:old')
    expect(log).toContain('      + spec.image: app:new')
  })

  it('keeps the terse "type: path" job log by default', async () => {
    setInputs(baseInputs({ command: 'diff', refresh: 'false' }))

    await run()

    const log = core.info.mock.calls.map((c) => c[0]).join('\n')
    expect(log).toContain('      changed: spec.image')
    expect(log).not.toContain('app:old')
  })

  it('omits the unified diff block by default', async () => {
    setInputs(baseInputs({ command: 'diff', refresh: 'false' }))

    await run()

    const summary = core.summary.addRaw.mock.calls.map((c) => c[0]).join('\n')
    expect(summary).not.toContain('```diff')
  })
})

describe('wait', () => {
  it('returns once the app is Synced and Healthy', async () => {
    setInputs(baseInputs({ command: 'wait', timeout: '30', refresh: 'false' }))

    await run()

    expect(core.setFailed).not.toHaveBeenCalled()
    expect(core.setOutput).toHaveBeenCalledWith('sync-status', 'Synced')
    expect(core.setOutput).toHaveBeenCalledWith('health-status', 'Healthy')
  })

  it('scopes a standalone wait to `resources`', async () => {
    appResponse = driftedApp
    setInputs(
      baseInputs({ command: 'wait', timeout: '30', refresh: 'false', resources: 'apps:Deployment:comments, :Service:comments' })
    )

    await run()

    expect(core.setFailed).not.toHaveBeenCalled()
    expect(core.setOutput).toHaveBeenCalledWith('sync-status', 'OutOfSync')
    const summary = core.summary.addRaw.mock.calls.map((c) => c[0]).join('\n')
    expect(summary).toContain('2 selected resource(s) of `app.stage.comments` are Synced and Healthy')
    expect(summary).toContain('| ✓ Ready | Synced (app OutOfSync) | Healthy |')
  })

  it('writes each status output once rather than once per poll', async () => {
    // GITHUB_OUTPUT is append-only, so setting three values on every poll of a
    // 600s wait appended ~600 entries GitHub only ever reads the last of.
    appResponse = driftedApp
    setInputs(baseInputs({ command: 'wait', timeout: '1', refresh: 'false', 'wait-for-health': 'false' }))

    await run()

    const names = core.setOutput.mock.calls.map(([n]) => n)
    expect(names.filter((n) => n === 'sync-status')).toHaveLength(1)
    expect(names.filter((n) => n === 'revision')).toHaveLength(1)
  })

  it('still reports the last observed status when the wait fails', async () => {
    // The reason the outputs were written from every poll in the first place;
    // the `finally` has to keep that working.
    appResponse = driftedApp
    setInputs(baseInputs({ command: 'wait', timeout: '0.05', refresh: 'false' }))

    await run()

    expect(core.setFailed).toHaveBeenCalledWith(expect.stringMatching(/Timed out/))
    expect(core.setOutput).toHaveBeenCalledWith('sync-status', 'OutOfSync')
    const summary = core.summary.addRaw.mock.calls.map((c) => c[0]).join('\n')
    expect(summary).toContain('did not reach the desired state')
    expect(summary).toContain('✗ Not ready')
  })
})

/**
 * A failing step is the one whose summary gets read, and `sync`/`rollback` used
 * to write none at all - only `wait` and `deploy` did.
 */
describe('failure step summaries', () => {
  const summaryText = () => core.summary.addRaw.mock.calls.map((c) => c[0]).join('\n')

  it('writes a summary block when the sync request itself is rejected', async () => {
    appStatus[APP] = 403
    setInputs(baseInputs({ command: 'sync', timeout: '30' }))

    await run()

    expect(core.setFailed).toHaveBeenCalled()
    expect(summaryText()).toContain('### ArgoCD Sync')
    expect(summaryText()).toContain('was not synced')
    expect(summaryText()).toContain('✗ Failed')
    expect(summaryText()).toContain('permission denied')
  })

  it('writes a summary block when the sync succeeds but the wait fails', async () => {
    appResponse = (name) => {
      const a = helmApp(name)
      a.status.sync.status = 'OutOfSync'
      return a
    }
    setInputs(baseInputs({ command: 'sync', timeout: '0.05' }))

    await run()

    expect(interactions.syncs).toHaveLength(1)
    expect(summaryText()).toContain('was not synced')
    expect(summaryText()).toContain('Timed out')
  })

  it('writes a summary block when there is no history to roll back to', async () => {
    appResponse = (name) => {
      const a = helmApp(name)
      a.status.history = []
      return a
    }
    setInputs(baseInputs({ command: 'rollback', timeout: '30' }))

    await run()

    expect(core.setFailed).toHaveBeenCalledWith(expect.stringMatching(/no deployment history/i))
    expect(summaryText()).toContain('### ArgoCD Rollback')
    expect(summaryText()).toContain('was not rolled back')
    expect(summaryText()).toContain('✗ Failed')
  })

  it('leaves the success summary alone when nothing fails', async () => {
    setInputs(baseInputs({ command: 'sync', timeout: '30' }))

    await run()

    expect(summaryText()).toContain('synced')
    expect(summaryText()).not.toContain('was not synced')
  })
})

/**
 * `timeout` is read by the command and again by readRolloutFailureOptions; a
 * malformed value warned once per parse, unnamed, so one mistake produced two
 * copies of "Ignoring input value" with no clue which input was meant.
 */
describe('malformed timeout', () => {
  const parseWarnings = () =>
    core.warning.mock.calls.map(([m]) => m).filter((m) => /Ignoring/.test(m))

  it('warns once, naming the input', async () => {
    setInputs(baseInputs({ command: 'wait', timeout: '10m', refresh: 'false' }))

    await run()

    expect(parseWarnings()).toHaveLength(1)
    expect(parseWarnings()[0]).toContain('`timeout`')
  })

  it('warns once for a deploy too, which reads it in two places', async () => {
    managedResponse = sameItems()
    setInputs(baseInputs({ command: 'deploy', timeout: '10m', refresh: 'false' }))

    await run()

    expect(parseWarnings()).toHaveLength(1)
    expect(parseWarnings()[0]).toContain('`timeout`')
  })

  it('still names `degraded-grace` separately', async () => {
    setInputs(baseInputs({ command: 'wait', timeout: '30', 'degraded-grace': '90s', refresh: 'false' }))

    await run()

    expect(parseWarnings()).toHaveLength(1)
    expect(parseWarnings()[0]).toContain('`degraded-grace`')
  })
})

describe('deploy (single app)', () => {
  it('restarts the chosen workloads when there is no diff and restart is set', async () => {
    managedResponse = sameItems()
    setInputs(
      baseInputs({
        command: 'deploy',
        refresh: 'false',
        timeout: '30',
        restart: 'Deployment',
        parameters: 'comments.release.commitSHA=deadbeef'
      })
    )

    await run()

    expect(core.setFailed).not.toHaveBeenCalled()
    expect(interactions.puts).toHaveLength(1) // set ran
    expect(interactions.syncs).toHaveLength(0) // no diff -> no sync
    expect(interactions.restarts).toHaveLength(1) // one Deployment restarted
    expect(interactions.restarts[0].body).toMatchObject({
      kind: 'Deployment',
      resourceName: 'comments',
      action: 'restart'
    })
    expect(core.setOutput).toHaveBeenCalledWith('diff', 'false')
  })

  it('scopes the post-restart wait to the restarted workloads, ignoring an unrelated OutOfSync resource', async () => {
    appResponse = driftedApp
    managedResponse = sameItems()
    setInputs(
      baseInputs({ command: 'deploy', refresh: 'false', timeout: '30', restart: 'Deployment' })
    )

    await run()

    // Unscoped, this would have timed out waiting for the app to be Synced.
    expect(core.setFailed).not.toHaveBeenCalled()
    expect(interactions.restarts).toHaveLength(1)
    expect(core.setOutput).toHaveBeenCalledWith('outcome', 'success')
    // Outputs keep the application's own status ...
    expect(core.setOutput).toHaveBeenCalledWith('sync-status', 'OutOfSync')
    expect(core.setOutput).toHaveBeenCalledWith('health-status', 'Healthy')
    const results = JSON.parse(core.setOutput.mock.calls.find((c) => c[0] === 'results')[1])
    expect(results[0]).toMatchObject({ status: 'restarted', action: 'restart(1)', syncStatus: 'OutOfSync' })
    expect(results[0].scope).toBeUndefined()
    // ... while the summary leads with what the wait tracked.
    const summary = core.summary.addRaw.mock.calls.map((c) => c[0]).join('\n')
    expect(summary).toContain('| ✓ Restarted | Synced (app OutOfSync) | Healthy |')
    expect(summary).toContain('Sync/Health show the restarted or selectively synced resources')
    const log = core.info.mock.calls.map((c) => c[0]).join('\n')
    expect(log).toContain('Waiting on 1 selected resource(s) only: Deployment/comments/comments')
  })

  it('does not abort the post-restart wait on the previous sync having failed', async () => {
    // A restart is not an operation: the app keeps reporting the old failed
    // sync. That is history, not this deploy's result.
    appResponse = (name) => {
      const a = driftedApp(name)
      a.status.operationState = {
        phase: 'Failed',
        message: 'old: one or more synchronization tasks failed',
        startedAt: '2026-09-01T09:00:00Z',
        finishedAt: '2026-09-01T09:00:07Z'
      }
      return a
    }
    managedResponse = sameItems()
    setInputs(baseInputs({ command: 'deploy', refresh: 'false', timeout: '30', restart: 'Deployment' }))

    await run()

    expect(core.setFailed).not.toHaveBeenCalled()
    expect(interactions.restarts).toHaveLength(1)
    expect(core.setOutput).toHaveBeenCalledWith('outcome', 'success')
    const log = core.info.mock.calls.map((c) => c[0]).join('\n')
    expect(log).toContain('operation=Failed (prior, ignored)')
    const summary = core.summary.addRaw.mock.calls.map((c) => c[0]).join('\n')
    expect(summary).not.toContain('one or more synchronization tasks failed')
  })

  it('waits on the whole application after a full sync', async () => {
    appResponse = driftedApp
    managedResponse = diffItems()
    // timeout 0 is rejected by parseNumber's positive check, so use a tiny wait
    // and a fast first poll: the deadline trips on the poll after the first.
    setInputs(baseInputs({ command: 'deploy', refresh: 'false', timeout: '0.001' }))

    await run()

    expect(interactions.syncs).toHaveLength(1)
    expect(core.setFailed).toHaveBeenCalledWith(expect.stringMatching(/Timed out .* \(sync=OutOfSync\)/))
    const log = core.info.mock.calls.map((c) => c[0]).join('\n')
    expect(log).not.toContain('selected resource(s) only')
  }, 10000)

  it('does nothing on no diff when restart is off (default)', async () => {
    managedResponse = sameItems()
    setInputs(baseInputs({ command: 'deploy', refresh: 'false', timeout: '30' }))

    await run()

    expect(core.setFailed).not.toHaveBeenCalled()
    expect(interactions.syncs).toHaveLength(0)
    expect(interactions.restarts).toHaveLength(0)
    const results = JSON.parse(
      core.setOutput.mock.calls.find((c) => c[0] === 'results')[1]
    )
    expect(results[0].action).toBe('none')
  })

  it('syncs when there is a rendered diff', async () => {
    managedResponse = diffItems()
    setInputs(
      baseInputs({ command: 'deploy', refresh: 'false', timeout: '30' })
    )

    await run()

    expect(core.setFailed).not.toHaveBeenCalled()
    expect(interactions.syncs).toHaveLength(1) // diff -> sync
    expect(interactions.restarts).toHaveLength(0)
    expect(core.setOutput).toHaveBeenCalledWith('diff', 'true')
    expect(core.setOutput).toHaveBeenCalledWith('sync-status', 'Synced')

    // Details cell shows the image transition (old -> new), not just the end state.
    const summary = core.summary.addRaw.mock.calls.map((c) => c[0]).join('\n')
    expect(summary).toContain('`app:old` → `app:new`')

    // The transition data stays out of the results output.
    const results = JSON.parse(
      core.setOutput.mock.calls.find((c) => c[0] === 'results')[1]
    )
    expect(results[0].imageChanges).toBeUndefined()
  })

  it('honors unified-diff in the per-app job log', async () => {
    managedResponse = diffItems()
    setInputs(
      baseInputs({ command: 'deploy', refresh: 'false', timeout: '30', 'unified-diff': 'true' })
    )

    await run()

    const log = core.info.mock.calls.map((c) => c[0]).join('\n')
    expect(log).toContain('- spec.image: app:old')
    expect(log).toContain('+ spec.image: app:new')
  })

  it('adds a collapsible unified diff to the deploy summary, kept out of the results output', async () => {
    managedResponse = diffItems()
    setInputs(
      baseInputs({ command: 'deploy', refresh: 'false', timeout: '30', 'unified-diff': 'true' })
    )

    await run()

    const summary = core.summary.addRaw.mock.calls.map((c) => c[0]).join('\n')
    expect(summary).toContain('**Diff for')
    expect(summary).toContain('```diff')
    expect(summary).toContain('- spec.image: app:old')
    expect(summary).toContain('+ spec.image: app:new')

    // The (potentially large) diff text must not leak into the `results` output.
    const results = JSON.parse(
      core.setOutput.mock.calls.find((c) => c[0] === 'results')[1]
    )
    expect(results[0].diff).toBe(true)
    expect(results[0].diffText).toBeUndefined()
  })

  it('omits the unified diff from the deploy summary when unified-diff is off', async () => {
    managedResponse = diffItems()
    setInputs(baseInputs({ command: 'deploy', refresh: 'false', timeout: '30' }))

    await run()

    const summary = core.summary.addRaw.mock.calls.map((c) => c[0]).join('\n')
    expect(summary).not.toContain('```diff')
    expect(summary).not.toContain('**Diff for')
  })
})

describe('deploy (multiple apps)', () => {
  it('deploys every application in the JSON list', async () => {
    managedResponse = sameItems()
    setInputs({
      command: 'deploy',
      server: baseUrl,
      'auth-token': 'faketoken',
      refresh: 'false',
      timeout: '30',
      restart: 'Deployment',
      applications: JSON.stringify(['app.stage.comments', 'app.dev.comments'])
    })

    await run()

    expect(core.setFailed).not.toHaveBeenCalled()
    const restartedApps = interactions.restarts.map((r) => r.name).sort()
    expect(restartedApps).toEqual(['app.dev.comments', 'app.stage.comments'])

    const results = JSON.parse(
      core.setOutput.mock.calls.find((c) => c[0] === 'results')[1]
    )
    expect(results).toHaveLength(2)
    expect(results.every((r) => !r.error)).toBe(true)
  })
})

describe('deploy (failure handling)', () => {
  // Make one specific app fail the way a sync failing during the deploy looks:
  // the first read (the pre-action snapshot) still shows the old successful
  // operation; every later read shows a *new* operation that has failed, with
  // the app and its resources OutOfSync/Degraded. The wait must abort on it.
  const withFailingApp = (badName) => {
    let reads = 0
    appResponse = (name) => {
      const a = helmApp(name)
      if (name !== badName || reads++ === 0) return a
      a.status.sync.status = 'OutOfSync'
      a.status.health.status = 'Degraded'
      a.status.operationState = {
        phase: 'Failed',
        message: 'boom: sync failed',
        startedAt: '2026-09-04T12:00:00Z',
        finishedAt: '2026-09-04T12:00:03Z'
      }
      for (const r of a.status.resources) {
        r.status = 'OutOfSync'
        r.health = { status: 'Degraded' }
      }
      return a
    }
  }

  beforeEach(() => {
    managedResponse = sameItems() // no diff -> restart path
  })

  it('fails the job when an app fails and allow-failure is off', async () => {
    withFailingApp('app.dev.comments')
    setInputs({
      command: 'deploy',
      server: baseUrl,
      'auth-token': 'faketoken',
      refresh: 'false',
      timeout: '30',
      applications: JSON.stringify(['app.stage.comments', 'app.dev.comments'])
    })

    await run()

    expect(core.setFailed).toHaveBeenCalled()
    expect(core.setOutput).toHaveBeenCalledWith('outcome', 'partial')
    const summary = JSON.parse(
      core.setOutput.mock.calls.find((c) => c[0] === 'summary')[1]
    )
    expect(summary.failed).toEqual(['app.dev.comments'])
  })

  it('does not fail the job when allow-failure is on, and reports status', async () => {
    withFailingApp('app.dev.comments')
    setInputs({
      command: 'deploy',
      server: baseUrl,
      'auth-token': 'faketoken',
      refresh: 'false',
      timeout: '30',
      'allow-failure': 'true',
      applications: JSON.stringify(['app.stage.comments', 'app.dev.comments'])
    })

    await run()

    expect(core.setFailed).not.toHaveBeenCalled()
    expect(core.warning).toHaveBeenCalled()
    expect(core.setOutput).toHaveBeenCalledWith('outcome', 'partial')

    const results = JSON.parse(
      core.setOutput.mock.calls.find((c) => c[0] === 'results')[1]
    )
    const bad = results.find((r) => r.app === 'app.dev.comments')
    const good = results.find((r) => r.app === 'app.stage.comments')
    expect(good.error).toBeUndefined()
    expect(bad.error).toMatch(/boom: sync failed/)
    // A report was written to the step summary.
    expect(core.summary.write).toHaveBeenCalled()
  })

  it('forces fail-fast off when allow-failure is on (sequential, failing app first)', async () => {
    withFailingApp('app.bad')
    setInputs({
      command: 'deploy',
      server: baseUrl,
      'auth-token': 'faketoken',
      refresh: 'false',
      timeout: '30',
      restart: 'Deployment',
      parallel: 'false',
      'fail-fast': 'true', // explicitly on - allow-failure must override it
      'allow-failure': 'true',
      applications: JSON.stringify(['app.bad', 'app.good'])
    })

    await run()

    expect(core.setFailed).not.toHaveBeenCalled()
    const results = JSON.parse(
      core.setOutput.mock.calls.find((c) => c[0] === 'results')[1]
    )
    // The good app after the failing one is still attempted (no early break).
    expect(results.map((r) => r.app)).toEqual(['app.bad', 'app.good'])
    expect(results.find((r) => r.app === 'app.bad').error).toMatch(/boom/)
    expect(results.find((r) => r.app === 'app.good').error).toBeUndefined()
  })

  it('does not fail the job for a missing/forbidden app when ignore-missing is set', async () => {
    appStatus = { 'app.gone': 403 } // ArgoCD masks a missing app as a 403
    setInputs({
      command: 'deploy',
      server: baseUrl,
      'auth-token': 'faketoken',
      refresh: 'false',
      timeout: '30',
      'ignore-missing': 'true',
      applications: JSON.stringify(['app.ok', 'app.gone'])
    })

    await run()

    expect(core.setFailed).not.toHaveBeenCalled()
    expect(core.warning).toHaveBeenCalledWith(expect.stringMatching(/ignore-missing/))
    // The outcome stays honest - the app was not deployed - the job just isn't failed.
    expect(core.setOutput).toHaveBeenCalledWith('outcome', 'partial')
    const summary = JSON.parse(
      core.setOutput.mock.calls.find((c) => c[0] === 'summary')[1]
    )
    expect(summary.forbidden).toEqual(['app.gone'])
  })

  it('still fails the job when a real failure accompanies an ignored missing app', async () => {
    withFailingApp('app.bad') // a genuine operation failure -> status `failed`
    appStatus = { 'app.gone': 404 }
    setInputs({
      command: 'deploy',
      server: baseUrl,
      'auth-token': 'faketoken',
      refresh: 'false',
      timeout: '30',
      'ignore-missing': 'true',
      applications: JSON.stringify(['app.gone', 'app.bad'])
    })

    await run()

    // app.gone is tolerated, but app.bad is a hard failure -> the job fails.
    expect(core.setFailed).toHaveBeenCalled()
    expect(core.setOutput).toHaveBeenCalledWith('outcome', 'failure')
  })
})

describe('deploy (status classification + summary)', () => {
  it('classifies a 404 as missing and a 403 as forbidden, and groups them in summary', async () => {
    managedResponse = sameItems() // good app -> no diff -> unchanged
    appStatus = { 'app.gone': 404, 'app.denied': 403 }
    setInputs({
      command: 'deploy',
      server: baseUrl,
      'auth-token': 'faketoken',
      refresh: 'false',
      timeout: '30',
      'allow-failure': 'true', // keep the job green so we can inspect the outputs
      applications: JSON.stringify(['app.ok', 'app.gone', 'app.denied'])
    })

    await run()

    expect(core.setFailed).not.toHaveBeenCalled()
    expect(core.setOutput).toHaveBeenCalledWith('outcome', 'partial')

    const results = JSON.parse(
      core.setOutput.mock.calls.find((c) => c[0] === 'results')[1]
    )
    const byApp = Object.fromEntries(results.map((r) => [r.app, r]))
    expect(byApp['app.ok'].status).toBe('unchanged')
    expect(byApp['app.gone']).toMatchObject({ status: 'missing' })
    expect(byApp['app.gone'].error).toMatch(/not found/)
    expect(byApp['app.denied']).toMatchObject({ status: 'forbidden' })
    expect(byApp['app.denied'].error).toMatch(/permission denied/)

    const summary = JSON.parse(
      core.setOutput.mock.calls.find((c) => c[0] === 'summary')[1]
    )
    expect(summary).toEqual({
      updated: [],
      restarted: [],
      unchanged: ['app.ok'],
      missing: ['app.gone'],
      forbidden: ['app.denied'],
      failed: []
    })
  })

  it('groups a synced single app under summary.updated', async () => {
    managedResponse = diffItems()
    setInputs(baseInputs({ command: 'deploy', refresh: 'false', timeout: '30' }))

    await run()

    expect(core.setFailed).not.toHaveBeenCalled()
    const summary = JSON.parse(
      core.setOutput.mock.calls.find((c) => c[0] === 'summary')[1]
    )
    expect(summary.updated).toEqual([APP])
    expect(summary.missing).toEqual([])
    expect(summary.forbidden).toEqual([])
  })
})

describe('sync', () => {
  it('syncs with options and waits', async () => {
    setInputs(
      baseInputs({
        command: 'sync',
        refresh: 'false',
        timeout: '30',
        prune: 'true',
        force: 'true',
        'sync-options': 'CreateNamespace=true'
      })
    )

    await run()

    expect(core.setFailed).not.toHaveBeenCalled()
    expect(interactions.syncs).toHaveLength(1)
    expect(interactions.syncs[0].body).toMatchObject({
      prune: true,
      syncOptions: { items: ['CreateNamespace=true'] },
      strategy: { apply: { force: true } }
    })
    expect(core.setOutput).toHaveBeenCalledWith('sync-status', 'Synced')
  })

  it('does not wait for a dry-run sync', async () => {
    setInputs(
      baseInputs({ command: 'sync', 'dry-run': 'true', timeout: '30' })
    )

    await run()

    expect(core.setFailed).not.toHaveBeenCalled()
    expect(interactions.syncs[0].body).toMatchObject({ dryRun: true })
  })

  it('scopes the sync to the resources listed in `resources`', async () => {
    setInputs(
      baseInputs({
        command: 'sync',
        refresh: 'false',
        timeout: '30',
        resources: 'apps:Deployment:comments\n:Service:comments'
      })
    )

    await run()

    expect(core.setFailed).not.toHaveBeenCalled()
    expect(interactions.syncs[0].body.resources).toEqual([
      { group: 'apps', kind: 'Deployment', name: 'comments' },
      { group: '', kind: 'Service', name: 'comments' }
    ])
  })

  it('fails fast when the sync it triggered fails', async () => {
    let reads = 0
    appResponse = (name) => {
      const a = helmApp(name)
      if (reads++ === 0) return a // the pre-sync snapshot: old successful op
      a.status.sync.status = 'OutOfSync'
      a.status.operationState = {
        phase: 'Failed',
        message: 'boom: sync failed',
        startedAt: '2026-09-04T12:00:00Z',
        finishedAt: '2026-09-04T12:00:03Z'
      }
      return a
    }
    setInputs(baseInputs({ command: 'sync', timeout: '30' }))

    await run()

    expect(interactions.syncs).toHaveLength(1)
    expect(core.setFailed).toHaveBeenCalledWith(expect.stringMatching(/Operation failed .*boom: sync failed/))
  })

  it('scopes the wait after a selective sync to the same resources', async () => {
    appResponse = driftedApp
    setInputs(
      baseInputs({ command: 'sync', refresh: 'false', timeout: '30', resources: 'apps:Deployment:comments' })
    )

    await run()

    expect(core.setFailed).not.toHaveBeenCalled()
    expect(core.setOutput).toHaveBeenCalledWith('sync-status', 'OutOfSync')
    const summary = core.summary.addRaw.mock.calls.map((c) => c[0]).join('\n')
    expect(summary).toContain('synced (1 selected resource(s))')
    expect(summary).toContain('| ✓ Synced | Synced (app OutOfSync) | Healthy |')
  })
})

describe('get', () => {
  it('exposes status, images and history as outputs', async () => {
    setInputs(baseInputs({ command: 'get', refresh: 'false' }))

    await run()

    expect(core.setFailed).not.toHaveBeenCalled()
    expect(core.setOutput).toHaveBeenCalledWith('sync-status', 'Synced')
    expect(core.setOutput).toHaveBeenCalledWith('health-status', 'Healthy')
    expect(core.setOutput).toHaveBeenCalledWith('revision', 'abc123')
    expect(core.setOutput).toHaveBeenCalledWith(
      'images',
      JSON.stringify(['registry/comments:abc123'])
    )
  })
})

describe('rollback', () => {
  it('rolls back to the previous deployment by default and waits', async () => {
    setInputs(baseInputs({ command: 'rollback', timeout: '30' }))

    await run()

    expect(core.setFailed).not.toHaveBeenCalled()
    expect(interactions.rollbacks).toHaveLength(1)
    expect(interactions.rollbacks[0].body).toMatchObject({ id: 1 })
    expect(core.setOutput).toHaveBeenCalledWith('sync-status', 'Synced')
  })

  it('fails fast when the rollback it triggered fails, ignoring the older failed sync', async () => {
    let reads = 0
    appResponse = (name) => {
      const a = helmApp(name)
      // Before the rollback: the last sync had failed. That is history.
      a.status.operationState = {
        phase: 'Failed',
        message: 'old: sync failed',
        startedAt: '2026-09-01T09:00:00Z',
        finishedAt: '2026-09-01T09:00:07Z'
      }
      if (reads++ === 0) return a
      // After: the rollback operation itself failed.
      a.status.sync.status = 'OutOfSync'
      a.status.operationState = {
        phase: 'Failed',
        message: 'boom: rollback failed',
        startedAt: '2026-09-04T12:00:00Z',
        finishedAt: '2026-09-04T12:00:03Z'
      }
      return a
    }
    setInputs(baseInputs({ command: 'rollback', timeout: '30' }))

    await run()

    expect(interactions.rollbacks).toHaveLength(1)
    expect(core.setFailed).toHaveBeenCalledWith(expect.stringMatching(/Operation failed .*boom: rollback failed/))
    expect(core.setFailed).not.toHaveBeenCalledWith(expect.stringMatching(/old: sync failed/))
  })

  it('rolls back to an explicit history id', async () => {
    setInputs(
      baseInputs({ command: 'rollback', 'rollback-id': '2', timeout: '30' })
    )

    await run()

    expect(core.setFailed).not.toHaveBeenCalled()
    expect(interactions.rollbacks[0].body).toMatchObject({ id: 2 })
  })
})

describe('history', () => {
  it('sets the history output', async () => {
    setInputs(baseInputs({ command: 'history' }))

    await run()

    expect(core.setFailed).not.toHaveBeenCalled()
    const history = JSON.parse(
      core.setOutput.mock.calls.find((c) => c[0] === 'history')[1]
    )
    expect(history).toHaveLength(2)
    expect(history[1]).toMatchObject({ id: 2, revision: 'abc123' })
  })
})

describe('terminate-op', () => {
  it('terminates the running operation', async () => {
    setInputs(baseInputs({ command: 'terminate-op' }))

    await run()

    expect(core.setFailed).not.toHaveBeenCalled()
    expect(interactions.terminations).toHaveLength(1)
    expect(interactions.terminations[0].name).toBe(APP)
  })
})

describe('auth (oidc)', () => {
  const ORIGINAL_ENV = process.env.ACTIONS_ID_TOKEN_REQUEST_URL

  beforeEach(() => {
    // Presence of this env var is how the action knows OIDC is available.
    process.env.ACTIONS_ID_TOKEN_REQUEST_URL = 'https://token.example/req'
    core.getIDToken.mockResolvedValue('gh-id-token')
  })

  afterAll(() => {
    if (ORIGINAL_ENV === undefined) delete process.env.ACTIONS_ID_TOKEN_REQUEST_URL
    else process.env.ACTIONS_ID_TOKEN_REQUEST_URL = ORIGINAL_ENV
  })

  it('exchanges a GitHub ID token at the Dex endpoint and uses the result', async () => {
    setInputs({
      command: 'get',
      application: APP,
      server: baseUrl,
      'auth-method': 'oidc',
      refresh: 'false'
    })

    await run()

    expect(core.setFailed).not.toHaveBeenCalled()
    expect(core.getIDToken).toHaveBeenCalled()
    // The exchanged token is minted at runtime, so the runner cannot know to
    // redact it unless we register it.
    expect(core.setSecret).toHaveBeenCalledWith('oidc-exchanged-token')
    expect(interactions.dexExchanges).toHaveLength(1)
    const exchange = interactions.dexExchanges[0]
    expect(exchange.body).toContain('subject_token=gh-id-token')
    expect(exchange.body).toContain('connector_id=github-actions')
    expect(exchange.body).toContain(
      'grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Atoken-exchange'
    )
    // `argo-cd-cli:` base64-encoded.
    expect(exchange.auth).toBe(`Basic ${Buffer.from('argo-cd-cli:').toString('base64')}`)
    // The command ran with the exchanged token.
    expect(core.setOutput).toHaveBeenCalledWith('sync-status', 'Synced')
  })

  it('infers oidc when no other credentials are provided', async () => {
    setInputs({ command: 'get', application: APP, server: baseUrl, refresh: 'false' })

    await run()

    expect(core.setFailed).not.toHaveBeenCalled()
    expect(interactions.dexExchanges).toHaveLength(1)
  })

  it('uses a custom oidc-client-id and oidc-connector-id in the exchange', async () => {
    setInputs({
      command: 'get',
      application: APP,
      server: baseUrl,
      'auth-method': 'oidc',
      'oidc-client-id': 'my-client',
      'oidc-connector-id': 'my-connector',
      refresh: 'false'
    })

    await run()

    expect(core.setFailed).not.toHaveBeenCalled()
    expect(interactions.dexExchanges).toHaveLength(1)
    const exchange = interactions.dexExchanges[0]
    expect(exchange.body).toContain('connector_id=my-connector')
    expect(exchange.auth).toBe(`Basic ${Buffer.from('my-client:').toString('base64')}`)
  })
})

describe('dispatch', () => {
  it('fails on an unknown command', async () => {
    setInputs(baseInputs({ command: 'bogus' }))

    await run()

    expect(core.setFailed).toHaveBeenCalledWith(
      expect.stringMatching(/Unknown command/)
    )
  })
})
