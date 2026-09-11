/**
 * Password (session) login, and the retry treatment the two authentication
 * POSTs get. Both were uncovered: `ArgoClient.login` is a documented auth
 * method with no test at all, and the POSTs are the first request of every run,
 * so a cold ingress meets them before anything else.
 */
import { jest, describe, it, expect, afterAll, beforeEach } from '@jest/globals'
import * as core from '../__fixtures__/core.js'

jest.unstable_mockModule('@actions/core', () => core)

const { ArgoClient } = await import('../src/client.js')

const BASE = 'https://argocd.example.com'

const response = (status, payload) => ({
  ok: status >= 200 && status < 300,
  status,
  headers: { get: () => null },
  text: async () => (typeof payload === 'string' ? payload : JSON.stringify(payload)),
  json: async () => payload
})

const realFetch = globalThis.fetch
beforeEach(() => jest.clearAllMocks())
afterAll(() => {
  globalThis.fetch = realFetch
})

describe('ArgoClient.login (username/password)', () => {
  it('posts the credentials and returns a client on the session token', async () => {
    globalThis.fetch = jest.fn(async () => response(200, { token: 'session-abc' }))

    const client = await ArgoClient.login({ baseUrl: BASE, username: 'ci', password: 'hunter2' })

    expect(client.token).toBe('session-abc')
    expect(client.baseUrl).toBe(BASE)
    const [url, init] = globalThis.fetch.mock.calls[0]
    expect(url).toBe(`${BASE}/api/v1/session`)
    expect(init.method).toBe('POST')
    expect(init.headers['Content-Type']).toBe('application/json')
    expect(JSON.parse(init.body)).toEqual({ username: 'ci', password: 'hunter2' })
  })

  it('registers the minted session token with the runner', async () => {
    globalThis.fetch = jest.fn(async () => response(200, { token: 'session-abc' }))

    await ArgoClient.login({ baseUrl: BASE, username: 'ci', password: 'hunter2' })

    expect(core.setSecret).toHaveBeenCalledWith('session-abc')
  })

  it('carries appNamespace onto the client', async () => {
    globalThis.fetch = jest.fn(async () => response(200, { token: 't' }))

    const client = await ArgoClient.login({ baseUrl: BASE, username: 'ci', password: 'p', appNamespace: 'team-a' })

    expect(client.appNamespace).toBe('team-a')
  })

  it('reports the status and body when the credentials are rejected', async () => {
    globalThis.fetch = jest.fn(async () => response(401, 'Invalid username or password'))

    await expect(ArgoClient.login({ baseUrl: BASE, username: 'ci', password: 'wrong' })).rejects.toThrow(
      /Login failed \(401\): Invalid username or password/
    )
  })

  it('rejects a 200 that carries no token rather than returning a tokenless client', async () => {
    globalThis.fetch = jest.fn(async () => response(200, {}))

    await expect(ArgoClient.login({ baseUrl: BASE, username: 'ci', password: 'p' })).rejects.toThrow(
      /no token was returned/
    )
  })
})

describe('authentication POSTs are retryable', () => {
  // A POST is not retried on 500/504 because re-sending `POST /sync` can start
  // a second sync. Issuing a second session or token exchange leaves nothing
  // behind, so these two opt in - and as the first request of a run they are
  // the ones that meet a cold ingress.
  it('retries a 504 on the session endpoint', async () => {
    globalThis.fetch = jest
      .fn()
      .mockResolvedValueOnce(response(504, 'gateway timeout'))
      .mockResolvedValueOnce(response(200, { token: 'session-abc' }))

    const client = await ArgoClient.login({ baseUrl: BASE, username: 'ci', password: 'p' })

    expect(client.token).toBe('session-abc')
    expect(globalThis.fetch).toHaveBeenCalledTimes(2)
  })

  it('retries a 504 on the Dex token exchange', async () => {
    globalThis.fetch = jest
      .fn()
      .mockResolvedValueOnce(response(504, 'gateway timeout'))
      .mockResolvedValueOnce(response(200, { access_token: 'argocd-abc' }))

    const client = await ArgoClient.loginOidc({ baseUrl: BASE, idToken: 'gh-id-token' })

    expect(client.token).toBe('argocd-abc')
    expect(globalThis.fetch).toHaveBeenCalledTimes(2)
  })
})
