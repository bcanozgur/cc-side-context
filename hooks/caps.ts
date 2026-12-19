import type { EngineInterface } from 'claude-code'

import { fmt, reasonOf } from './analysis'
import type { Metrics } from './metrics'

// What this engine can do, learned as it is asked. Each starts unknown and
// only a real call moves it: a refusal leaves the feature absent, never
// breaking the pane or the handoff.

export type CapStatus = 'unknown' | 'ok' | 'unavailable'
export type CapName = 'redact' | 'vcs' | 'notify' | 'cancelNotify' | 'sessionLoad' | 'promptFill' | 'promptCache'

const CORE_CAPS: readonly CapName[] = ['promptCache', 'redact', 'vcs', 'notify']
const ON_DEMAND_CAPS: readonly CapName[] = ['cancelNotify', 'sessionLoad', 'promptFill']

export const CAP_NAMES: readonly CapName[] = [...CORE_CAPS, ...ON_DEMAND_CAPS]

const freshCaps = (): Record<CapName, CapStatus> => ({
  promptCache: 'unknown',
  redact: 'unknown',
  vcs: 'unknown',
  notify: 'unknown',
  cancelNotify: 'unknown',
  sessionLoad: 'unknown',
  promptFill: 'unknown',
})

let caps: Record<CapName, CapStatus> = freshCaps()
let capReasons: Partial<Record<CapName, string>> = {}

export const markCap = (name: CapName, status: CapStatus, reason?: string): void => {
  caps[name] = status
  if (status === 'ok') {
    delete capReasons[name]
  } else if (status === 'unavailable' && reason) {
    capReasons[name] = reason
  }
}

export const getCaps = (): Record<CapName, CapStatus> => ({ ...caps })

export const getCapReasons = (): Partial<Record<CapName, string>> => ({ ...capReasons })

// For tests: every capability back to unknown before the next engine
export const resetCaps = (): void => {
  caps = freshCaps()
  capReasons = {}
}

const REDACT_CHUNK_CHARS = 64_000

const chunkForRedact = (text: string): string[] => {
  if (text.length <= REDACT_CHUNK_CHARS) return [text]
  const chunks: string[] = []
  let i = 0
  while (i < text.length) {
    let end = Math.min(text.length, i + REDACT_CHUNK_CHARS)
    if (end < text.length) {
      const nl = text.lastIndexOf('\n', end - 1)
      if (nl > i) end = nl + 1
    }
    chunks.push(text.slice(i, end))
    i = end
  }
  return chunks
}

// Mask secrets before text leaves the plugin (handoff note, shared stats,
// spilled outputs). Chunks inputs larger than REDACT_CHUNK_CHARS on line
// boundaries because $.session.redact rejects oversized payloads (~256 KB+).
// Best effort: an engine without session.redact, or one refusing the text,
// fails open with the original text and records redaction unavailable.
export async function redactSafe($: EngineInterface, text: string): Promise<string> {
  if (text.length <= REDACT_CHUNK_CHARS) {
    try {
      const redacted = await $.session.redact(text)
      markCap('redact', 'ok')
      return typeof redacted === 'string' ? redacted : text
    } catch (err) {
      markCap('redact', 'unavailable', reasonOf(err))
      return text
    }
  }
  const parts: string[] = []
  let hadErr = false
  let firstErr: unknown
  for (const chunk of chunkForRedact(text)) {
    try {
      const redacted = await $.session.redact(chunk)
      parts.push(typeof redacted === 'string' ? redacted : chunk)
    } catch (err) {
      if (!hadErr) {
        hadErr = true
        firstErr = err
      }
      parts.push(chunk)
    }
  }
  if (hadErr) markCap('redact', 'unavailable', reasonOf(firstErr))
  else markCap('redact', 'ok')
  return parts.join('')
}

export type DoctorContext = {
  caps: Record<CapName, CapStatus>
  capReasons?: Partial<Record<CapName, string>>
  gitignoreStatus: 'present' | 'missing' | 'unknown'
  localGuardCount: number
  repoGuardCount: number
  metrics: Metrics
  cacheTtlSource?: string
  spillsDir?: { count: number; bytes: number }
}

const fmtBytes = (bytes: number): string => {
  if (bytes < 1024) return `${Math.max(0, Math.round(bytes))} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

const formatCapLine = (name: CapName, status: CapStatus, reason: string | undefined): string => {
  if (status === 'ok') return `• ✓ ${name} ok`
  if (status === 'unavailable') {
    if (name === 'notify') {
      return `• ✗ notify unavailable (${reason ? `${reason} — using in-app toast` : 'using in-app toast'})`
    }
    return `• ✗ ${name} unavailable${reason ? ` (${reason})` : ''}`
  }
  return `• ○ ${name} untested`
}

// A concise local report for /side-context doctor: no network, no prompt
// data, only what this engine has answered and what the store holds.
export const doctorReport = (ctx: DoctorContext): string => {
  const m = ctx.metrics
  const reasons = ctx.capReasons ?? {}
  const savedParts = [
    ...(m.cacheRewriteTokensSaved > 0 ? [`~${fmt(m.cacheRewriteTokensSaved)} cache`] : []),
    ...(m.spilledTokensSaved > 0 ? [`~${fmt(m.spilledTokensSaved)} spilled`] : []),
  ]
  const capLines = CORE_CAPS.map(name => formatCapLine(name, ctx.caps[name], reasons[name]))
  const untestedOnDemand: CapName[] = []
  for (const name of ON_DEMAND_CAPS) {
    const status = ctx.caps[name]
    if (status === 'unknown') untestedOnDemand.push(name)
    else capLines.push(formatCapLine(name, status, reasons[name]))
  }
  if (untestedOnDemand.length > 0) {
    capLines.push(`• ○ untested: ${untestedOnDemand.join(', ')}`)
  }
  const storageLines = [
    `• Gitignore: ${ctx.gitignoreStatus} (.claude/side-context/.gitignore)`,
    `• Guards: ${ctx.localGuardCount} local · ${ctx.repoGuardCount} repo`,
    ...(ctx.spillsDir !== undefined
      ? [`• Spills: ${ctx.spillsDir.count} file${ctx.spillsDir.count === 1 ? '' : 's'} · ${fmtBytes(ctx.spillsDir.bytes)} (.claude/side-context/spills)`]
      : []),
    ...(ctx.cacheTtlSource !== undefined ? [`• Cache TTL: ${ctx.cacheTtlSource}`] : []),
  ]
  const metricLines = [
    `• saved: ${savedParts.length > 0 ? savedParts.join(', ') : '0'}`,
    `• spills ${m.spillsCount} · guard hits ${m.guardHits}`,
    `• handoffs ${m.handoffsRun} (${m.handoffsRotated} rotated) · compactions ${m.compactionsAuto} auto, ${m.compactionsManual} manual`,
    `• badges ${m.badgesShown} · hints ${m.hintsShown} (${m.hintsAccepted} accepted) · cache alarms ${m.cacheAlarmsShown} (${m.cacheAlarmsSaved} saved)`,
  ]
  return [
    'Side-context doctor',
    '',
    'Capabilities',
    ...capLines,
    '',
    'Storage',
    ...storageLines,
    '',
    'Metrics',
    ...metricLines,
  ].join('\n')
}
