import * as core from '@actions/core'
import { isSecretName } from './util.js'

// Re-exported: it lives in util.js so the pure diff module can use it too.
export { isSecretName }

/**
 * Shared helpers for the per-command GitHub step-summary blocks. Every command
 * renders through {@link writeSummary} so that, when a job runs several action
 * steps, each block is self-contained and visually separated by a rule.
 */

/** One Markdown table cell: strip pipes/newlines and cap the length. */
export function escapeCell(value) {
  return String(value).replace(/\|/g, '\\|').replace(/\s*\n\s*/g, ' ').slice(0, 300)
}

/** Wrap a value in an escaped, monospace code span (empty stays empty). */
export function code(value) {
  const v = escapeCell(value)
  return v ? `\`${v}\`` : ''
}

/** A ✓-prefixed success label for the Result column. */
export const ok = (text) => `✓ ${text}`

/** A ✗-prefixed failure label for the Result column. */
export const fail = (text) => `✗ ${text}`

/**
 * Application name as a monospace label, linked to its ArgoCD UI page when the
 * client knows the server. A namespace segment is added only when `appNamespace`
 * is set (apps-in-any-namespace); otherwise the classic `/applications/<name>`
 * URL is used, which the UI resolves for apps in the default namespace - rather
 * than guessing a namespace that may produce a dead link.
 */
export function appLink(app, client) {
  const label = code(app)
  const baseUrl = client?.baseUrl || ''
  if (!baseUrl) return label
  const ns = client?.appNamespace
  const path = ns
    ? `${encodeURIComponent(ns)}/${encodeURIComponent(app)}`
    : encodeURIComponent(app)
  return `[${label}](${baseUrl}/applications/${path})`
}

/**
 * Shorten a full image reference to `basename:tag` (or `basename@sha256:1234567`
 * for digests), dropping the registry/namespace prefix. A registry port colon
 * (e.g. `registry:5000/...`) is not mistaken for the tag separator.
 */
export function shortImage(ref) {
  const s = String(ref || '').trim()
  if (!s) return ''
  const at = s.indexOf('@')
  let name = s
  let suffix = ''
  if (at !== -1) {
    name = s.slice(0, at)
    const m = /^([a-z0-9]+):([0-9a-f]+)$/i.exec(s.slice(at + 1))
    suffix = m ? `@${m[1]}:${m[2].slice(0, 7)}` : `@${s.slice(at + 1)}`
  } else {
    const lastColon = s.lastIndexOf(':')
    if (lastColon > s.lastIndexOf('/')) {
      name = s.slice(0, lastColon)
      suffix = `:${s.slice(lastColon + 1)}`
    }
  }
  return name.slice(name.lastIndexOf('/') + 1) + suffix
}

/**
 * The container image(s) reported running, shortened to `basename:tag`. Shows
 * the first image plus a `(+N)` count when several run; '' when none are known.
 */
export function imagesCell(images) {
  const list = (images || []).map(shortImage).filter(Boolean)
  if (list.length === 0) return ''
  const extra = list.length > 1 ? ` (+${list.length - 1})` : ''
  return `${code(list[0])}${extra}`
}

/**
 * A Sync/Health cell for a wait that was scoped to specific resources: the
 * scoped status first (what the wait actually tracked), with the application-
 * wide status in parentheses when the two differ - e.g. `Synced (app OutOfSync)`
 * after a restart on an app whose HPA is legitimately out of sync. With no
 * scope (or agreeing statuses) it is just the application status.
 */
export function statusCell(appStatus, scopeStatus) {
  const app = appStatus || 'Unknown'
  if (!scopeStatus || scopeStatus === app) return app
  return `${scopeStatus} (app ${app})`
}

/** Placeholder shown in place of a masked secret value. */
export const MASK = '***'


/** The first revision, shortened to a 7-char sha when it looks like one. */
export function shortRevision(revision) {
  const first = String(revision || '').split(',')[0].trim()
  if (!first) return ''
  return /^[0-9a-f]{8,}$/i.test(first) ? first.slice(0, 7) : first
}

/** Format an RFC3339 timestamp as `YYYY-MM-DD HH:MM[ UTC]`; passthrough on miss. */
export function fmtTime(iso) {
  const s = String(iso || '').trim()
  const m = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})(?::\d{2})?(?:\.\d+)?(Z)?/.exec(s)
  return m ? `${m[1]} ${m[2]}${m[3] ? ' UTC' : ''}` : s
}

/** Build a left-aligned Markdown table from headers and an array of row arrays. */
export function table(headers, rows) {
  return [
    `| ${headers.join(' | ')} |`,
    `| ${headers.map(() => ':--').join(' | ')} |`,
    ...rows.map((cells) => `| ${cells.join(' | ')} |`)
  ].join('\n')
}

/**
 * Budget for one summary block. GitHub caps the whole step-summary file at
 * 1MiB and rejects the write once it is exceeded - losing the *entire* summary,
 * not just the overflow. `unified-diff` on a large application can get there on
 * its own, so a block is truncated to fit rather than risking the lot.
 */
export const MAX_SUMMARY_BYTES = 800 * 1024

/**
 * The step-summary block for a single-application command that failed, in the
 * same five columns the success blocks use so a job summary reads the same way
 * whichever direction the step went. One spelling shared by `wait`, `sync` and
 * `rollback`: the failing run is exactly the one whose summary gets read, and
 * three hand-rolled copies of this table is how one of them ends up missing.
 *
 * @param {string} title   section heading, e.g. "ArgoCD Sync"
 * @param {object} opts    app, client, headline, Result-column label, reason
 */
export async function writeFailureSummary(title, { app, client, headline, label = 'Failed', reason }) {
  await writeSummary(title, [
    headline,
    '',
    table(
      ['Application', 'Result', 'Sync', 'Health', 'Details'],
      [[appLink(app, client), fail(label), '', '', escapeCell(reason)]]
    )
  ])
}

/**
 * Append a self-contained summary block to the GitHub step summary, followed by
 * a horizontal rule so several action steps in one job stay visually separated.
 * Best-effort: never throws (the step summary is unavailable when run locally),
 * but a failure is reported at debug level rather than vanishing - a summary
 * that silently never appeared is otherwise indistinguishable from one that was
 * never written.
 *
 * @param {string} title  section heading, e.g. "ArgoCD Deploy"
 * @param {string[]} lines body lines (headline, tables, notes)
 */
export async function writeSummary(title, lines) {
  try {
    let body = lines.join('\n')
    if (Buffer.byteLength(body, 'utf8') > MAX_SUMMARY_BYTES) {
      body = `${Buffer.from(body, 'utf8').subarray(0, MAX_SUMMARY_BYTES).toString('utf8')}\n\n_Summary truncated._`
      core.warning(`${title} summary exceeded ${Math.round(MAX_SUMMARY_BYTES / 1024)}KB and was truncated.`)
    }
    core.summary.addRaw(`### ${title}\n\n${body}\n`, true).addSeparator()
    await core.summary.write()
  } catch (err) {
    // Still best-effort, but say so: this is where a missing summary is lost.
    core.debug(`Step summary unavailable (${err instanceof Error ? err.message : err}).`)
  }
}
