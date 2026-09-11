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
const restarts = []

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
  readRolloutFailureOptions: jest.fn(() => ({}))
}))
jest.unstable_mockModule('../src/commands/restart.js', () => ({
  restartResources: jest.fn(async (client, app, { kinds }) => {
    restarts.push({ app, kinds })
    return [{ group: 'apps', version: 'v1', kind: 'Deployment', namespace: 'ns', name: 'web' }]
  })
}))

const { run } = await import('../src/commands/deploy.js')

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
  diffResult = { hasDiff: false, refreshed: true, resources: [] }
})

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
})
