import * as core from '@actions/core'
import { resourceId } from '../util.js'

/**
 * Run the "restart" resource action on every managed resource whose kind is in
 * `kinds` (e.g. Deployment, StatefulSet, DaemonSet). Mirrors
 * `argocd app actions run <app> restart --kind`.
 *
 * @returns {Promise<Array<{group: string, version: string, kind: string, namespace: string, name: string}>>}
 *   the resources restarted (empty when none matched), so the caller can scope
 *   its wait to exactly those workloads.
 */
export async function restartResources(client, app, { kinds = ['Deployment'], action = 'restart', log = core.info } = {}) {
  const application = await client.getApp(app)
  const resources = (application.status?.resources || []).filter((r) => kinds.includes(r.kind))

  if (resources.length === 0) {
    log(`No ${kinds.join('/')} resources found for ${app} to ${action}.`)
    return []
  }

  const restarted = []
  for (const r of resources) {
    const target = {
      group: r.group || '',
      version: r.version || 'v1',
      kind: r.kind,
      namespace: r.namespace || '',
      name: r.name
    }
    await client.runResourceAction(app, { ...target, resourceName: target.name, action })
    log(`${action} ${resourceId(r)}`)
    restarted.push(target)
  }
  return restarted
}
