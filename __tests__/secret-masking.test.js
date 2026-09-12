/**
 * Credentials must be registered with the runner *before* the first thing that can transmit or print them, not after
 * it succeeds. Both cases below used to mask only on the success path, so the run that printed a value was exactly
 * the run that had not armed GitHub's redaction yet.
 */
import { jest, describe, it, expect, afterAll, beforeEach } from '@jest/globals'
import * as core from '../__fixtures__/core.js'

jest.unstable_mockModule('@actions/core', () => core)

const { ArgoClient } = await import('../src/client.js')
const { setParameters } = await import('../src/commands/set.js')

const APP = 'app.stage.comments'
const ID_TOKEN = 'eyJhbGciOi.github-id-token.signature'

/** A minimal non-ok Response, enough for fetchWithRetry and the error path. */
const errorResponse = (status, body) => ({
  ok: false,
  status,
  headers: { get: () => null },
  text: async () => body,
  json: async () => JSON.parse(body)
})

const realFetch = globalThis.fetch
beforeEach(() => jest.clearAllMocks())
afterAll(() => {
  globalThis.fetch = realFetch
})

describe('ArgoClient.loginOidc', () => {
  it('registers the GitHub ID token even when the exchange fails', async () => {
    // A 400 is not retryable, so this is the single-attempt failure path: the
    // token has already been sent as `subject_token` and the Dex body lands in
    // the thrown message.
    globalThis.fetch = jest.fn(async () => errorResponse(400, '{"error":"invalid_request"}'))

    await expect(
      ArgoClient.loginOidc({ baseUrl: 'https://argocd.example.com', idToken: ID_TOKEN })
    ).rejects.toThrow(/OIDC token exchange failed \(400\)/)

    expect(core.setSecret).toHaveBeenCalledWith(ID_TOKEN)
  })

  it('registers the ID token before the request that carries it', async () => {
    let registeredAtRequest = null
    globalThis.fetch = jest.fn(async () => {
      registeredAtRequest = core.setSecret.mock.calls.map(([v]) => v)
      return errorResponse(500, 'upstream exploded')
    })

    await expect(ArgoClient.loginOidc({ baseUrl: 'https://argocd.example.com', idToken: ID_TOKEN })).rejects.toThrow()

    expect(registeredAtRequest).toContain(ID_TOKEN)
  })
})

describe('setParameters', () => {
  /**
   * A client that persists the written spec, so the read-back in setParameters sees it and the lost-update retry
   * converges the way a real server makes it.
   */
  const specClient = (onUpdate) => {
    let stored = { source: { repoURL: 'x' } }
    return {
      getApp: async () => ({ spec: structuredClone(stored) }),
      updateSpec: async (name, spec) => {
        const result = await onUpdate(name, spec)
        stored = structuredClone(spec)
        return result
      }
    }
  }

  it('registers a secret parameter value even when the spec write is rejected', async () => {
    const client = specClient(async () => {
      // ArgoCD messages routinely echo the rendered helm invocation back.
      throw new Error(
        'ArgoCD API PUT /applications/x/spec failed (400): helm template failed: --set db.password=hunter2'
      )
    })

    await expect(
      setParameters(client, APP, { parameters: 'db.password=hunter2', log: () => {} })
    ).rejects.toThrow(/helm template failed/)

    expect(core.setSecret).toHaveBeenCalledWith('hunter2')
  })

  it('registers the value before the spec write sends it', async () => {
    let registeredAtWrite = null
    const client = specClient(async (name, spec) => {
      registeredAtWrite = core.setSecret.mock.calls.map(([v]) => v)
      return spec
    })

    await setParameters(client, APP, { parameters: 'db.password=hunter2', log: () => {} })

    expect(registeredAtWrite).toContain('hunter2')
  })

  it('leaves an ordinary parameter value unregistered', async () => {
    await setParameters(specClient(async (n, s) => s), APP, {
      parameters: 'comments.release.commitSHA=deadbeef',
      log: () => {}
    })

    expect(core.setSecret).not.toHaveBeenCalled()
  })
})
