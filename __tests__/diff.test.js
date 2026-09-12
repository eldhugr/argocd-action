import { readFileSync } from 'node:fs'
import { describe, expect, it } from '@jest/globals'
import {
  deepDiff,
  diffResource,
  diffManagedResources,
  isSecretField,
  renderUnifiedDiff,
  imageChanges
} from '../src/diff.js'

describe('deepDiff', () => {
  it('produces no diff for identical objects regardless of key order', () => {
    const a = { a: 1, b: { c: [1, 2, 3] } }
    const b = { b: { c: [1, 2, 3] }, a: 1 }
    expect(deepDiff(a, b)).toEqual([])
  })

  it('detects a changed primitive', () => {
    const diff = deepDiff({ a: 1 }, { a: 2 })
    expect(diff).toHaveLength(1)
    expect(diff[0]).toMatchObject({ type: 'changed', path: 'a' })
  })

  it('detects added and removed keys', () => {
    const diff = deepDiff({ a: 1, b: 2 }, { a: 1, c: 3 })
    const byPath = Object.fromEntries(diff.map((d) => [d.path, d.type]))
    expect(byPath.b).toBe('removed') // present live, absent target
    expect(byPath.c).toBe('added') // absent live, present target
  })

  it('detects array length differences', () => {
    const diff = deepDiff([1, 2], [1, 2, 3])
    expect(diff).toHaveLength(1)
    expect(diff[0]).toMatchObject({ type: 'added', path: '[2]' })
  })

  it('captures before/after values per entry', () => {
    const diff = deepDiff({ a: 1, b: 2 }, { a: 9, c: 3 })
    const byPath = Object.fromEntries(diff.map((d) => [d.path, d]))
    expect(byPath.a).toMatchObject({ type: 'changed', before: 1, after: 9 })
    expect(byPath.b).toMatchObject({ type: 'removed', before: 2 })
    expect(byPath.c).toMatchObject({ type: 'added', after: 3 })
  })
})

describe('diffResource', () => {
  it('flags an image tag change as modified', () => {
    const res = diffResource({
      kind: 'Deployment',
      name: 'comments',
      namespace: 'comments',
      normalizedLiveState: JSON.stringify({ spec: { image: 'app:abc' } }),
      predictedLiveState: JSON.stringify({ spec: { image: 'app:def' } })
    })
    expect(res.changed).toBe(true)
    expect(res.status).toBe('modified')
  })

  it('reports no change when states are equal', () => {
    const state = JSON.stringify({ spec: { replicas: 2 } })
    const res = diffResource({ kind: 'Deployment', name: 'x', normalizedLiveState: state, predictedLiveState: state })
    expect(res.changed).toBe(false)
    expect(res.status).toBe('same')
  })

  it('treats a resource with no live state as added', () => {
    const res = diffResource({
      kind: 'ConfigMap',
      name: 'new',
      normalizedLiveState: '',
      predictedLiveState: JSON.stringify({ data: { k: 'v' } })
    })
    expect(res.status).toBe('added')
    expect(res.changed).toBe(true)
  })

  it('treats a resource with no target state as pruned', () => {
    const res = diffResource({
      kind: 'ConfigMap',
      name: 'old',
      normalizedLiveState: JSON.stringify({ data: { k: 'v' } }),
      predictedLiveState: ''
    })
    expect(res.status).toBe('pruned')
    expect(res.changed).toBe(true)
  })
})

describe('diffManagedResources', () => {
  it('aggregates hasDiff across resources', () => {
    const same = JSON.stringify({ a: 1 })
    const out = diffManagedResources([
      {
        kind: 'A',
        name: '1',
        normalizedLiveState: same,
        predictedLiveState: same
      },
      {
        kind: 'B',
        name: '2',
        normalizedLiveState: JSON.stringify({ a: 1 }),
        predictedLiveState: JSON.stringify({ a: 2 })
      }
    ])
    expect(out.hasDiff).toBe(true)
    expect(out.resources.filter((r) => r.changed)).toHaveLength(1)
  })

  it('reports no diff when every resource matches', () => {
    const same = JSON.stringify({ a: 1 })
    const out = diffManagedResources([{ kind: 'A', name: '1', normalizedLiveState: same, predictedLiveState: same }])
    expect(out.hasDiff).toBe(false)
  })
})

describe('renderUnifiedDiff', () => {
  const modified = (kind = 'Deployment') =>
    diffResource({
      group: 'apps',
      kind,
      name: 'comments',
      namespace: 'comments',
      normalizedLiveState: JSON.stringify({ spec: { image: 'app:old', replicas: 2 } }),
      predictedLiveState: JSON.stringify({ spec: { image: 'app:new', replicas: 2 } })
    })

  it('renders -/+ lines under a hunk header for a modified resource', () => {
    const out = renderUnifiedDiff([modified()])
    expect(out).toContain('@@ Deployment/comments/comments @@')
    expect(out).toContain('- spec.image: app:old')
    expect(out).toContain('+ spec.image: app:new')
  })

  it('skips unchanged resources and returns empty when nothing changed', () => {
    const same = JSON.stringify({ spec: { image: 'app:x' } })
    const res = diffResource({ kind: 'Deployment', name: 'x', normalizedLiveState: same, predictedLiveState: same })
    expect(renderUnifiedDiff([res])).toBe('')
  })

  it('masks the values of Secret resources but still names the changed field', () => {
    const out = renderUnifiedDiff([
      diffResource({
        kind: 'Secret',
        name: 'creds',
        namespace: 'comments',
        normalizedLiveState: JSON.stringify({ data: { password: 'b2xk' } }),
        predictedLiveState: JSON.stringify({ data: { password: 'bmV3' } })
      })
    ])
    expect(out).toContain('data.password')
    expect(out).toContain('- data.password: ***')
    expect(out).toContain('+ data.password: ***')
    expect(out).not.toContain('b2xk')
    expect(out).not.toContain('bmV3')
  })

  it('summarises added and pruned resources on a single line', () => {
    const added = diffResource({
      kind: 'ConfigMap',
      name: 'new',
      normalizedLiveState: '',
      predictedLiveState: JSON.stringify({ data: { k: 'v' } })
    })
    const pruned = diffResource({
      kind: 'ConfigMap',
      name: 'old',
      normalizedLiveState: JSON.stringify({ data: { k: 'v' } }),
      predictedLiveState: ''
    })
    expect(renderUnifiedDiff([added])).toContain('@@ ConfigMap/new (added) @@')
    expect(renderUnifiedDiff([added])).toContain('+ (resource created)')
    expect(renderUnifiedDiff([pruned])).toContain('@@ ConfigMap/old (pruned) @@')
    expect(renderUnifiedDiff([pruned])).toContain('- (resource deleted)')
  })

  it('caps the rendered fields per resource and notes the remainder', () => {
    const live = {}
    const target = {}
    for (let i = 0; i < 5; i++) {
      live[`f${i}`] = i
      target[`f${i}`] = i + 100
    }
    const res = diffResource({
      kind: 'ConfigMap',
      name: 'big',
      normalizedLiveState: JSON.stringify({ data: live }),
      predictedLiveState: JSON.stringify({ data: target })
    })
    const out = renderUnifiedDiff([res], { maxFields: 2 })
    expect(out).toContain('... and 3 more field(s)')
  })
})

describe('imageChanges', () => {
  const deployment = (live, target) =>
    diffResource({
      group: 'apps',
      kind: 'Deployment',
      name: 'web',
      namespace: 'web',
      normalizedLiveState: JSON.stringify(live),
      predictedLiveState: JSON.stringify(target)
    })

  it('extracts a container image transition', () => {
    const r = deployment(
      { spec: { template: { spec: { containers: [{ name: 'web', image: 'repo/web:old' }] } } } },
      { spec: { template: { spec: { containers: [{ name: 'web', image: 'repo/web:new' }] } } } }
    )
    expect(imageChanges([r])).toEqual([{ before: 'repo/web:old', after: 'repo/web:new' }])
  })

  it('ignores non-image field changes', () => {
    const r = deployment({ spec: { replicas: 1 } }, { spec: { replicas: 2 } })
    expect(imageChanges([r])).toEqual([])
  })

  it('dedupes identical transitions across resources', () => {
    const a = deployment({ spec: { image: 'x:1' } }, { spec: { image: 'x:2' } })
    const b = deployment({ spec: { image: 'x:1' } }, { spec: { image: 'x:2' } })
    expect(imageChanges([a, b])).toEqual([{ before: 'x:1', after: 'x:2' }])
  })

  it('does not match lookalike fields like imagePullPolicy', () => {
    const r = deployment(
      { spec: { template: { spec: { containers: [{ imagePullPolicy: 'Always' }] } } } },
      { spec: { template: { spec: { containers: [{ imagePullPolicy: 'IfNotPresent' }] } } } }
    )
    expect(imageChanges([r])).toEqual([])
  })
})

describe('isSecretField', () => {
  it('masks an env value by its sibling name, which the path cannot show', () => {
    // The path ends in the useless `.value`; `API_TOKEN` is the telling half.
    const live = { spec: { containers: [{ env: [{ name: 'API_TOKEN', value: 'old-secret' }] }] } }
    const target = { spec: { containers: [{ env: [{ name: 'API_TOKEN', value: 'new-secret' }] }] } }
    const [entry] = deepDiff(live, target)
    expect(entry.path).toMatch(/\.value$/)
    expect(entry.owner).toBe('API_TOKEN')
    expect(isSecretField(entry)).toBe(true)
  })

  it('leaves an ordinary env value alone', () => {
    const live = { env: [{ name: 'LOG_LEVEL', value: 'info' }] }
    const target = { env: [{ name: 'LOG_LEVEL', value: 'debug' }] }
    const [entry] = deepDiff(live, target)
    expect(isSecretField(entry)).toBe(false)
  })

  it('keeps a secret env value out of the rendered diff of a non-Secret resource', () => {
    const r = {
      kind: 'Deployment',
      name: 'web',
      namespace: 'ns',
      changed: true,
      status: 'modified',
      paths: deepDiff(
        { env: [{ name: 'DB_PASSWORD', value: 'hunter2' }, { name: 'PORT', value: '80' }] },
        { env: [{ name: 'DB_PASSWORD', value: 'hunter3' }, { name: 'PORT', value: '8080' }] }
      )
    }
    const out = renderUnifiedDiff([r])
    expect(out).not.toMatch(/hunter2|hunter3/)
    expect(out).toMatch(/\*\*\*/)
    expect(out).toMatch(/8080/) // the harmless one is still shown
  })
})

describe('isSecretField (credentials that are introduced, not changed)', () => {
  // deepDiff emits a newly added EnvVar as one `added` entry holding the whole
  // `{name, value}` object, so there is no `.value` leaf for isSecretField to
  // judge. The masking used to hold for a credential whose value changed and
  // fail for one that was added, which is the more common direction.
  it('masks the value of an env var that is added rather than changed', () => {
    const paths = deepDiff(
      { spec: { containers: [{ name: 'api', env: [{ name: 'LOG', value: 'info' }] }] } },
      {
        spec: {
          containers: [{ name: 'api', env: [{ name: 'LOG', value: 'info' }, { name: 'API_TOKEN', value: 's3cr3t' }] }]
        }
      }
    )
    const out = renderUnifiedDiff([
      { kind: 'Deployment', name: 'api', namespace: 'ns', changed: true, status: 'modified', paths }
    ])
    expect(out).not.toMatch(/s3cr3t/)
    expect(out).toMatch(/\*\*\*/)
    expect(out).toMatch(/API_TOKEN/) // which variable appeared is the reviewable half
  })

  it('masks credentials inside a whole env block added at once', () => {
    const paths = deepDiff(
      { spec: {} },
      { spec: { env: [{ name: 'LOG', value: 'info' }, { name: 'DB_PASSWORD', value: 'hunter2' }] } }
    )
    const out = renderUnifiedDiff([
      { kind: 'Deployment', name: 'api', namespace: 'ns', changed: true, status: 'modified', paths }
    ])
    expect(out).not.toMatch(/hunter2/)
    expect(out).toMatch(/DB_PASSWORD/)
    expect(out).toMatch(/info/) // the harmless one is still shown
  })
})

describe('isSecretField (fields that must stay readable)', () => {
  // `owner` exists only to rescue the `{name, value}` pair. Consulted for every
  // field it judges a resource by its own name, and isSecretName matches "auth"
  // in a leaf - so `oauth-proxy` had its every field masked, image included.
  it('does not mask a workload just because its name contains "auth"', () => {
    const paths = deepDiff(
      { spec: { containers: [{ name: 'auth', image: 'auth:1' }] } },
      { spec: { containers: [{ name: 'auth', image: 'auth:2' }] } }
    )
    const out = renderUnifiedDiff([
      { kind: 'Deployment', name: 'auth', namespace: 'ns', changed: true, status: 'modified', paths }
    ])
    expect(out).toMatch(/auth:1/)
    expect(out).toMatch(/auth:2/)
    expect(out).not.toMatch(/\*\*\*/)
  })

  it('leaves ordinary fields of an oauth-proxy readable', () => {
    expect(isSecretField({ path: 'metadata.labels.version', owner: 'oauth-proxy' })).toBe(false)
    expect(isSecretField({ path: 'spec.replicas', owner: 'oauth-proxy' })).toBe(false)
  })

  // A reference names *which* Secret, not what is in it. Masking it hides the
  // most review-relevant part of the change and protects nothing.
  it('leaves a reference to a Secret readable', () => {
    expect(isSecretField({ path: 'spec.template.spec.containers[0].envFrom[0].secretRef.name' })).toBe(false)
    expect(isSecretField({ path: 'spec.template.spec.volumes[0].secret.secretName' })).toBe(false)
    expect(isSecretField({ path: 'spec.template.spec.containers[0].env[0].valueFrom.secretKeyRef.key' })).toBe(false)
  })

  it('still masks a value nested under a secret-named parent', () => {
    expect(isSecretField({ path: 'spec.apiToken.value' })).toBe(true)
    expect(isSecretField({ path: 'stringData.apiKey' })).toBe(true)
  })
})

describe('src/diff.js as a reviewable file', () => {
  // A literal NUL byte in a template literal made git report the whole module as
  // `Bin ... bytes` (no diff body, so changes shipped unreviewed) and made grep
  // skip it silently. Write separators as escapes.
  it('contains no NUL byte', () => {
    const source = readFileSync(new URL('../src/diff.js', import.meta.url))
    expect(source.includes(0)).toBe(false)
  })
})
