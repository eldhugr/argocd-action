/**
 * The set -> diff -> (sync|restart|nothing) decision in `deploy`, driven
 * directly so each branch is reached without a 60s refresh wait.
 *
 * The ordering here is load-bearing and was wrong: the stale-refresh sync sat
 * *after* the restart branch, so with `restart` set a no-diff computed against
 * stale state restarted the workload against the old spec, reported success,
 * and never synced the new image.
 */
import { jest, describe, it, expect, beforeEach } from '@jest/globals'
import * as core from '../__fixtures__/core.js'

jest.unstable_mockModule('@actions/core', () => core)

let diffResult
let restartReturn
const restarts = []

/** The one workload the restart mock reports by default. */
const WEB = { group: 'apps', version: 'v1', kind: 'Deployment', namespace: 'ns', name: 'web' }

jest.unstable_mockModule('../src/commands/diff.js', () => ({
  computeDiff: jest.fn(async () => diffResult),
  logDiff: jest.fn()
}))
jest.unstable_mockModule('../src/commands/wait.js', () => ({
  waitForApp: jest.fn(async () => ({
    syncStatus: 'Synced',
    healthStatus: 'Healthy',
    revision: 'abc123',
    images: []
  })),
  readRolloutFailureOptions: jest.fn(() => ({})),
  readTimeoutSeconds: jest.fn(() => Number(core.getInput('timeout')) || 600)
}))
jest.unstable_mockModule('../src/commands/restart.js', () => ({
  restartResources: jest.fn(async (client, app, { kinds }) => {
    restarts.push({ app, kinds })
    return restartReturn
  })
}))

const { run } = await import('../src/commands/deploy.js')
const { waitForApp } = await import('../src/commands/wait.js')

const APP = 'app.stage.comments'
const syncs = []

const client = {
  baseUrl: 'https://argocd.example.com',
  getApp: async () => ({ status: { operationState: { phase: 'Succeeded' } } }),
  sync: async (name, body) => syncs.push({ name, body })
}

/** Only `command` and the inputs a case sets; everything else reads as unset. */
const setInputs = (inputs) => core.getInput.mockImplementation((name) => inputs[name] ?? '')

beforeEach(() => {
  jest.clearAllMocks()
  syncs.length = 0
  restarts.length = 0
  restartReturn = [WEB]
  diffResult = { hasDiff: false, refreshed: true, resources: [] }
})

/** The single per-app entry of the `results` output for the last run. */
const results = () =>
  JSON.parse(core.setOutput.mock.calls.find(([name]) => name === 'results')[1])

describe('deploy: sync / restart / nothing', () => {
  it('syncs a stale no-diff instead of restarting, when restart is set', async () => {
    // The regression: `restart` used to win this and ship nothing.
    diffResult = { hasDiff: false, refreshed: false, resources: [] }
    setInputs({ restart: 'Deployment' })

    await run(client, APP)

    expect(syncs).toHaveLength(1)
    expect(restarts).toHaveLength(0)
    expect(core.info).toHaveBeenCalledWith(expect.stringMatching(/refresh did not complete/))
  })

  it('syncs a stale no-diff when restart is off', async () => {
    diffResult = { hasDiff: false, refreshed: false, resources: [] }
    setInputs({})

    await run(client, APP)

    expect(syncs).toHaveLength(1)
    expect(restarts).toHaveLength(0)
  })

  it('restarts on a no-diff the refresh actually landed for', async () => {
    setInputs({ restart: 'Deployment' })

    await run(client, APP)

    expect(restarts).toEqual([{ app: APP, kinds: ['Deployment'] }])
    expect(syncs).toHaveLength(0)
  })

  it('syncs a rendered diff rather than restarting', async () => {
    diffResult = { hasDiff: true, refreshed: true, resources: [] }
    setInputs({ restart: 'Deployment' })

    await run(client, APP)

    expect(syncs).toHaveLength(1)
    expect(restarts).toHaveLength(0)
  })

  it('does nothing on a clean no-diff with restart off', async () => {
    setInputs({})

    await run(client, APP)

    expect(syncs).toHaveLength(0)
    expect(restarts).toHaveLength(0)
    expect(core.setOutput).toHaveBeenCalledWith('outcome', 'success')
  })

  it('reports a restart that matched a workload as restarted', async () => {
    setInputs({ restart: 'Deployment' })

    await run(client, APP)

    expect(results()).toEqual([expect.objectContaining({ status: 'restarted', action: 'restart(1)' })])
    expect(core.setOutput).toHaveBeenCalledWith(
      'summary',
      expect.stringContaining(`"restarted":["${APP}"]`)
    )
  })
})

/**
 * `restart` whose kinds match nothing in the application. restartResources logs
 * "No Deployment resources found ... to restart" and returns [], and the deploy
 * used to record that as `restart(0)` - which `statusForAction`'s `\d+` read as
 * a restart, so `results`/`summary` and the step summary all claimed a restart
 * that never touched a resource. Nothing happened, so it is `unchanged`.
 */
describe('deploy: a restart that matches no workload', () => {
  beforeEach(() => {
    restartReturn = []
    setInputs({ restart: 'Deployment' })
  })

  it('reports it as unchanged, not restarted', async () => {
    await run(client, APP)

    expect(restarts).toEqual([{ app: APP, kinds: ['Deployment'] }])
    expect(results()).toEqual([expect.objectContaining({ status: 'unchanged', action: 'none' })])
  })

  it('keeps the application out of the summary\'s restarted bucket', async () => {
    await run(client, APP)

    const summary = JSON.parse(
      core.setOutput.mock.calls.find(([name]) => name === 'summary')[1]
    )
    expect(summary.restarted).toEqual([])
    expect(summary.unchanged).toEqual([APP])
  })

  it('does not force a refresh on the first wait poll', async () => {
    // The refresh exists to make the first poll observe the operation we just
    // triggered. Nothing was triggered, so it is a wasted `refresh=normal` GET.
    await run(client, APP)

    expect(waitForApp).toHaveBeenCalledWith(
      client,
      APP,
      expect.objectContaining({ refresh: undefined })
    )
  })

  it('still fails the job when the wait fails, rather than reporting no change', async () => {
    waitForApp.mockRejectedValueOnce(new Error('Timed out after 600s waiting for app'))

    await expect(run(client, APP)).rejects.toThrow(/Deploy failed for 1\/1/)
    expect(results()).toEqual([expect.objectContaining({ status: 'failed' })])
  })
})

/**
 * A restart patches the workload with kubectl.kubernetes.io/restartedAt, which
 * ArgoCD calls OutOfSync unless ignoreDifferences covers it - so `restart` plus
 * the default `wait-for-sync: true` cannot both be satisfied and burns the whole
 * timeout in silence. README documented it; now the run says so, before the wait.
 */
describe('deploy: restart with wait-for-sync on', () => {
  const warnings = () => core.warning.mock.calls.map(([m]) => m)
  const driftWarnings = () => warnings().filter((m) => /restartedAt/.test(m))

  it('warns, naming the kinds, the timeout and both ways out', async () => {
    setInputs({ restart: 'Deployment,StatefulSet', timeout: '120' })

    await run(client, APP)

    expect(driftWarnings()).toHaveLength(1)
    const [msg] = driftWarnings()
    expect(msg).toContain('Deployment/StatefulSet')
    expect(msg).toContain('time out after 120s')
    expect(msg).toContain('`wait-for-sync: false`')
    expect(msg).toContain('ignoreDifferences')
  })

  it('stays quiet when wait-for-sync is off', async () => {
    setInputs({ restart: 'Deployment', 'wait-for-sync': 'false' })

    await run(client, APP)

    expect(restarts).toHaveLength(1)
    expect(driftWarnings()).toEqual([])
  })

  it('stays quiet when the deploy syncs instead of restarting', async () => {
    // `restart` is only the no-diff fallback, so a run that finds a diff never
    // reaches it. Warning from the inputs alone would fire on every such run.
    diffResult = { hasDiff: true, refreshed: true, resources: [] }
    setInputs({ restart: 'Deployment' })

    await run(client, APP)

    expect(syncs).toHaveLength(1)
    expect(driftWarnings()).toEqual([])
  })

  it('stays quiet when the restart matched no workload', async () => {
    restartReturn = []
    setInputs({ restart: 'Deployment' })

    await run(client, APP)

    expect(driftWarnings()).toEqual([])
  })

  it('warns once for a parallel deploy of many applications, not once each', async () => {
    setInputs({ applications: 'a,b,c,d', restart: 'Deployment' })

    await run(client, '')

    expect(restarts).toHaveLength(4)
    expect(driftWarnings()).toHaveLength(1)
  })

  it('warns again on a second run rather than latching for the process', async () => {
    setInputs({ restart: 'Deployment' })

    await run(client, APP)
    await run(client, APP)

    expect(driftWarnings()).toHaveLength(2)
  })
})
