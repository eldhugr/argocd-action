/**
 * The read-back retry in `setParameters`.
 *
 * `PUT /spec` has no optimistic concurrency, so the only way to know the write
 * landed is to read it back - but ArgoCD serves `Get` from an informer cache,
 * and a read issued immediately after our own PUT can still show the pre-write
 * spec. With no delay between attempts all three fired inside a few hundred
 * milliseconds, saw the same lagging snapshot, and failed the deploy blaming a
 * concurrent writer that was not there.
 */
import { jest, describe, expect, it, beforeEach } from '@jest/globals'
import * as core from '../__fixtures__/core.js'

jest.unstable_mockModule('@actions/core', () => core)

const { MAX_SPEC_ATTEMPTS, setParameters } = await import('../src/commands/set.js')

const PARAMS = 'comments.release.refName=main'

/**
 * A client that accepts every write but whose *read-back* - the GET issued right
 * after a PUT - still shows the pre-write spec, `staleReads` times, before the
 * informer catches up. Only that read lags: a read after the backoff sees the
 * write, which is exactly what makes waiting the difference between recovering
 * and failing. Records the wall-clock time of every getApp so the gaps between
 * attempts can be measured.
 */
function laggingClient(staleReads) {
  const empty = () => ({ spec: { source: { helm: { parameters: [] } } } })
  let written = null
  let justWrote = false
  let stale = staleReads
  const client = {
    gets: [],
    puts: 0,
    async getApp() {
      client.gets.push(Date.now())
      const lagging = justWrote && stale > 0
      justWrote = false
      if (lagging) {
        stale -= 1
        return empty()
      }
      return written ? { spec: written } : empty()
    },
    async updateSpec(_name, spec) {
      client.puts += 1
      written = JSON.parse(JSON.stringify(spec))
      justWrote = true
    }
  }
  return client
}

/** Gaps between consecutive getApp calls. */
const gaps = (times) => times.slice(1).map((t, i) => t - times[i])

beforeEach(() => {
  jest.clearAllMocks()
})

describe('setParameters read-back retry', () => {
  it('recovers when the read-back lags once, rather than failing the deploy', async () => {
    const client = laggingClient(1)

    await setParameters(client, 'app', { parameters: PARAMS, retryBaseMs: 20, log: () => {} })

    expect(client.puts).toBe(2)
    expect(core.warning).toHaveBeenCalledWith(expect.stringMatching(/did not read back; retrying/))
  })

  it('waits between attempts instead of re-reading immediately', async () => {
    const client = laggingClient(1)

    await setParameters(client, 'app', { parameters: PARAMS, retryBaseMs: 60, log: () => {} })

    // gets: [attempt1 read, attempt1 read-back (stale), attempt2 read, attempt2 read-back]
    // The backoff sits between the stale read-back and the next attempt.
    expect(client.gets).toHaveLength(4)
    expect(gaps(client.gets)[1]).toBeGreaterThanOrEqual(55)
  })

  it('backs off further on each attempt', async () => {
    const client = laggingClient(2)

    await setParameters(client, 'app', { parameters: PARAMS, retryBaseMs: 40, log: () => {} })

    expect(client.puts).toBe(3)
    const [, first, , second] = gaps(client.gets)
    expect(first).toBeGreaterThanOrEqual(35)
    expect(second).toBeGreaterThan(first)
  })

  it('does not delay the first attempt', async () => {
    const client = laggingClient(0)
    const started = Date.now()

    await setParameters(client, 'app', { parameters: PARAMS, retryBaseMs: 5000, log: () => {} })

    expect(client.puts).toBe(1)
    expect(Date.now() - started).toBeLessThan(1000)
    expect(core.warning).not.toHaveBeenCalled()
  })

  it('still gives up after MAX_SPEC_ATTEMPTS, naming the likely cause', async () => {
    const client = laggingClient(Infinity)

    await expect(
      setParameters(client, 'app', { parameters: PARAMS, retryBaseMs: 1, log: () => {} })
    ).rejects.toThrow(/did not read back after 3 attempts.*concurrently/)
    expect(client.puts).toBe(MAX_SPEC_ATTEMPTS)
  })
})
