import { describe, expect, it } from '@jest/globals'
import { restartResources } from '../src/commands/restart.js'

const app = {
  status: {
    resources: [
      { kind: 'Service', namespace: 'ns', name: 'web', version: 'v1' },
      { group: 'apps', version: 'v1', kind: 'Deployment', namespace: 'ns', name: 'web' },
      { group: 'apps', version: 'v1', kind: 'StatefulSet', namespace: 'ns', name: 'db' }
    ]
  }
}

const clientFor = (application) => {
  const actions = []
  return {
    actions,
    getApp: async () => application,
    runResourceAction: async (_app, body) => {
      actions.push(body)
      return {}
    }
  }
}

describe('restartResources', () => {
  it('restarts every resource of the given kinds and returns their identities', async () => {
    const client = clientFor(app)
    const restarted = await restartResources(client, 'app', { kinds: ['Deployment', 'StatefulSet'], log: () => {} })

    expect(client.actions.map((a) => [a.kind, a.resourceName, a.action])).toEqual([
      ['Deployment', 'web', 'restart'],
      ['StatefulSet', 'db', 'restart']
    ])
    // The returned list is what the deploy wait is scoped to: full identities.
    expect(restarted).toEqual([
      { group: 'apps', version: 'v1', kind: 'Deployment', namespace: 'ns', name: 'web' },
      { group: 'apps', version: 'v1', kind: 'StatefulSet', namespace: 'ns', name: 'db' }
    ])
  })

  it('returns an empty list, and restarts nothing, when no resource matches', async () => {
    const client = clientFor(app)
    const restarted = await restartResources(client, 'app', { kinds: ['DaemonSet'], log: () => {} })
    expect(restarted).toEqual([])
    expect(client.actions).toEqual([])
  })

  it('defaults a missing group/version to the core group and v1', async () => {
    const client = clientFor({ status: { resources: [{ kind: 'Pod', namespace: 'ns', name: 'solo' }] } })
    const restarted = await restartResources(client, 'app', { kinds: ['Pod'], log: () => {} })
    expect(restarted).toEqual([{ group: '', version: 'v1', kind: 'Pod', namespace: 'ns', name: 'solo' }])
    expect(client.actions[0]).toMatchObject({
      group: '',
      version: 'v1',
      kind: 'Pod',
      namespace: 'ns',
      resourceName: 'solo'
    })
  })
})
