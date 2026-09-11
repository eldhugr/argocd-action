/**
 * Source selection for multi-source applications - `source-name` and the
 * 1-based `source-position`, and the four ways they can be wrong. Reached
 * through setParameters, since selectSource is private to the module.
 */
import { jest, describe, it, expect, beforeEach } from '@jest/globals'
import * as core from '../__fixtures__/core.js'

jest.unstable_mockModule('@actions/core', () => core)

const { setParameters } = await import('../src/commands/set.js')

const APP = 'app.stage.comments'
const PARAM = 'comments.release.commitSHA=deadbeef'

/** A client that persists the written spec, so the read-back verification passes. */
const clientFor = (spec) => {
  let stored = spec
  return {
    getApp: async () => ({ spec: structuredClone(stored) }),
    updateSpec: async (name, written) => {
      stored = structuredClone(written)
      return written
    },
    written: () => stored
  }
}

const sourced = (...names) => ({ sources: names.map((name) => ({ name, repoURL: `repo/${name}` })) })
const helmOf = (source) => source.helm.parameters

const apply = (client, extra = {}) =>
  setParameters(client, APP, { parameters: PARAM, log: () => {}, ...extra })

beforeEach(() => jest.clearAllMocks())

describe('single-source applications', () => {
  it('uses spec.source', async () => {
    const client = clientFor({ source: { repoURL: 'repo' } })
    await apply(client)
    expect(helmOf(client.written().source)).toEqual([{ name: 'comments.release.commitSHA', value: 'deadbeef' }])
  })

  it('creates spec.source when the application has none', async () => {
    const client = clientFor({})
    await apply(client)
    expect(helmOf(client.written().source)).toHaveLength(1)
  })
})

describe('multi-source applications', () => {
  it('uses the only source when there is exactly one, with no selector', async () => {
    const client = clientFor(sourced('web'))
    await apply(client)
    expect(helmOf(client.written().sources[0])).toHaveLength(1)
  })

  it('applies to the source named by source-name', async () => {
    const client = clientFor(sourced('chart', 'values'))
    await apply(client, { sourceName: 'values' })
    expect(client.written().sources[0].helm).toBeUndefined()
    expect(helmOf(client.written().sources[1])).toEqual([
      { name: 'comments.release.commitSHA', value: 'deadbeef' }
    ])
  })

  it('applies to the 1-based source-position', async () => {
    const client = clientFor(sourced('chart', 'values'))
    await apply(client, { sourcePosition: '1' })
    expect(helmOf(client.written().sources[0])).toHaveLength(1)
    expect(client.written().sources[1].helm).toBeUndefined()
  })

  it('rejects a source-name that is not in the application', async () => {
    await expect(apply(clientFor(sourced('chart', 'values')), { sourceName: 'nope' })).rejects.toThrow(
      /No source named "nope" in application/
    )
  })

  it('rejects a source-position outside the range, naming the range', async () => {
    await expect(apply(clientFor(sourced('chart', 'values')), { sourcePosition: '3' })).rejects.toThrow(
      /source-position 3 out of range \(1\.\.2\)/
    )
    await expect(apply(clientFor(sourced('chart', 'values')), { sourcePosition: '0' })).rejects.toThrow(
      /out of range \(1\.\.2\)/
    )
  })

  it('rejects a non-numeric source-position rather than silently picking one', async () => {
    await expect(apply(clientFor(sourced('chart', 'values')), { sourcePosition: 'second' })).rejects.toThrow(
      /out of range/
    )
  })

  it('refuses to guess between several sources when neither selector is given', async () => {
    await expect(apply(clientFor(sourced('chart', 'values')))).rejects.toThrow(
      /multiple sources - set `source-name` or `source-position`/
    )
  })

  it('prefers source-name over source-position when both are set', async () => {
    const client = clientFor(sourced('chart', 'values'))
    await apply(client, { sourceName: 'values', sourcePosition: '1' })
    expect(client.written().sources[0].helm).toBeUndefined()
    expect(helmOf(client.written().sources[1])).toHaveLength(1)
  })
})
