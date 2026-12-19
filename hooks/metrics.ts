import type { EngineInterface } from 'claude-code'

// Local counters kept in the plugin's store. Nothing here is required for the
// pane to work: every read and write fails open.

export type Metrics = {
  badgesShown: number
  hintsShown: number
  hintsAccepted: number
  cacheAlarmsShown: number
  cacheAlarmsSaved: number
  handoffsRun: number
  handoffsRotated: number
  guardHits: number
  spillsCount: number
  spilledTokensSaved: number
  cacheRewriteTokensSaved: number
  compactionsAuto: number
  compactionsManual: number
}

export const EMPTY_METRICS: Metrics = {
  badgesShown: 0,
  hintsShown: 0,
  hintsAccepted: 0,
  cacheAlarmsShown: 0,
  cacheAlarmsSaved: 0,
  handoffsRun: 0,
  handoffsRotated: 0,
  guardHits: 0,
  spillsCount: 0,
  spilledTokensSaved: 0,
  cacheRewriteTokensSaved: 0,
  compactionsAuto: 0,
  compactionsManual: 0,
}

const METRICS_KEY = 'metrics'
const KEYS = Object.keys(EMPTY_METRICS) as (keyof Metrics)[]

const sanitize = (value: unknown): Metrics => {
  const out = { ...EMPTY_METRICS }
  if (typeof value !== 'object' || value === null) return out
  const record = value as Record<string, unknown>
  for (const key of KEYS) {
    const n = record[key]
    if (typeof n === 'number' && Number.isFinite(n) && n >= 0) out[key] = n
  }
  return out
}

export async function readMetrics($: EngineInterface): Promise<Metrics> {
  try {
    return sanitize(await $.store.get(METRICS_KEY))
  } catch {
    return { ...EMPTY_METRICS }
  }
}

export async function bumpMetric($: EngineInterface, key: keyof Metrics, by = 1): Promise<void> {
  try {
    const current = await readMetrics($)
    await $.store.set(METRICS_KEY, { ...current, [key]: current[key] + by })
  } catch {
    // Metrics are a nicety: no store or a failed write changes nothing
  }
}
