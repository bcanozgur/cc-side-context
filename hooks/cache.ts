import type { EngineInterface, PluginOptions } from 'claude-code'

import type { Live, Snapshot } from '../types'
import { fmt, projectSlug, reasonOf } from './analysis'
import { markCap } from './caps'
import { bumpMetric } from './metrics'

export type Ttl = '5m' | '1h'
export const TTL_MS: Record<Ttl, number> = { '5m': 5 * 60_000, '1h': 60 * 60_000 }
export const ttlWord = (v: unknown): Ttl | undefined => (v === '5m' || v === '1h' ? v : undefined)
export const isOn = (v: unknown) => typeof v === 'string' && /^(1|true|yes|on)$/i.test(v.trim())

// The lifetime Claude Code was told to give the main conversation's cache, in
// its own order: FORCE_PROMPT_CACHING_5M, CLAUDE_CODE_PROMPT_CACHE_TTL, the
// promptCacheTtl setting, then ENABLE_PROMPT_CACHING_1H. An env var set in a
// settings file's `env` counts as one set in the shell
let pinnedTtl: Ttl | undefined
export const pinnedTtlOf = (): Ttl | undefined => pinnedTtl
export const pinOf = (env: (key: string) => unknown, settings: Readonly<Record<string, unknown>>): Ttl | undefined => {
  if (isOn(env('FORCE_PROMPT_CACHING_5M'))) return '5m'
  const named = ttlWord(env('CLAUDE_CODE_PROMPT_CACHE_TTL')) ?? ttlWord(settings.promptCacheTtl)
  if (named) return named
  return isOn(env('ENABLE_PROMPT_CACHING_1H')) ? '1h' : undefined
}

export async function readPin($: EngineInterface): Promise<Ttl | undefined> {
  const settings = await $.settings.read().catch(() => ({}) as Readonly<Record<string, unknown>>)
  const fromFiles = typeof settings.env === 'object' && settings.env !== null ? (settings.env as Record<string, unknown>) : {}
  // Each name spelled out, so the variables the module reads can be listed
  const [force, named, hour] = await Promise.all([
    $.env.get('FORCE_PROMPT_CACHING_5M').catch(() => undefined),
    $.env.get('CLAUDE_CODE_PROMPT_CACHE_TTL').catch(() => undefined),
    $.env.get('ENABLE_PROMPT_CACHING_1H').catch(() => undefined),
  ])
  const shell: Record<string, string | undefined> = { FORCE_PROMPT_CACHING_5M: force, CLAUDE_CODE_PROMPT_CACHE_TTL: named, ENABLE_PROMPT_CACHING_1H: hour }
  pinnedTtl = pinOf(k => shell[k] ?? fromFiles[k], settings)
  return pinnedTtl
}

// A plan window used up: past it the session draws on usage credits, and
// Claude Code drops the main conversation to the five-minute cache
export const isOverPlan = (snap: Snapshot) => snap.limits.some(l => (l.kind === 'five_hour' || l.kind === 'seven_day') && l.percent >= 100)

// The prompt cache lasts five minutes on an API key, usage credits or a cloud
// provider, and an hour on a subscription within its limits; a subscription
// is the session that reports rate limits. The plugin's own option wins, then
// what Claude Code itself was set to
export const ttlOf = (options: PluginOptions, snap: Snapshot | null): number => {
  const ttl = ttlWord(options.cacheTtl) ?? pinnedTtl
  if (ttl) return TTL_MS[ttl]
  return snap && snap.limits.length > 0 && !isOverPlan(snap) ? TTL_MS['1h'] : TTL_MS['5m']
}

// When the prompt cache goes cold. The engine says so itself from 2.1.335
// (the lifetime its last write was actually given); before that it is worked
// out from the last reply. The guess can be wrong: a desktop session writing
// a 1h cache read as cold 13 minutes after its last reply. The plugin's own
// cacheTtl option still wins
export const cacheEndOf = (l: Pick<Live, 'lastReply' | 'promptCache' | 'snapshot'>, options: PluginOptions): number | null => {
  const pinned = ttlWord(options.cacheTtl)
  if (!pinned && l.promptCache?.expiresAt !== undefined) return l.promptCache.expiresAt
  if (l.lastReply === null) return null
  return l.lastReply + (pinned ? TTL_MS[pinned] : l.promptCache ? TTL_MS[l.promptCache.ttl] : ttlOf(options, l.snapshot))
}

// The engine's reading of the prompt cache, where it gives one. Read by its
// shape: an engine before 2.1.335 has no such field, nor its type
export const cacheOf = (usage: object): Partial<Live> => {
  const c = (usage as { promptCache?: { expiresAt?: unknown; ttl?: unknown } }).promptCache
  const ttl = ttlWord(c?.ttl)
  if (!c || !ttl) return {}
  markCap('promptCache', 'ok')
  return { promptCache: { ...(typeof c.expiresAt === 'number' ? { expiresAt: c.expiresAt } : {}), ttl } }
}

// Pre-expiry OS notification so an idle session with a large warm prompt cache
// can be kept alive with a quick reply or handed off before it goes cold
export const CACHE_ALARM_FLOOR = 25_000
export const LEAD_1H_MS = 3 * 60_000
export const LEAD_5M_MS = 90_000
export const CACHE_NOTIFY_KEY = 'cache-expiry'

type AlarmState = {
  end: number
  fireAt: number
  tokens: number
  msg: string
  title: string
  key: string
  fired: boolean
  desktopScheduled: boolean
  toastOnly?: boolean
  seq: number
} | null

async function cacheNotifyKey($: EngineInterface): Promise<string> {
  let cwd = ''
  let sessionId = ''
  try {
    cwd = await $.session.cwd()
  } catch {
    cwd = ''
  }
  try {
    sessionId = await $.session.id()
  } catch {
    sessionId = ''
  }
  if (!cwd && !sessionId) return CACHE_NOTIFY_KEY
  const slug = cwd ? projectSlug(cwd).slice(-32) : 'session'
  const sid = sessionId ? sessionId.slice(0, 8) : 'default'
  return `${CACHE_NOTIFY_KEY}:${slug}:${sid}`
}

async function cacheNotifyTitle($: EngineInterface): Promise<string> {
  let cwd = ''
  try {
    cwd = await $.session.cwd()
  } catch {
    cwd = ''
  }
  if (!cwd) return 'cc-side-context'
  const base = cwd.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || cwd
  let branch: string | null | undefined
  try {
    const detected = await $.vcs.detect({ path: '.' })
    markCap('vcs', 'ok')
    branch = detected?.branch
  } catch {
    branch = undefined
  }
  return `cc-side-context · ${base}${branch ? ` (${branch})` : ''}`
}

let alarmState: AlarmState = null
let alarmSeq = 0

export const resetCacheAlarm = (): void => {
  alarmState = null
  alarmSeq++
}

export const alarmEnabledFor = (ttlMs: number, options: PluginOptions): { enabled: boolean; leadMs: number } =>
  ttlMs >= TTL_MS['1h']
    ? { enabled: options.cacheNotify !== false, leadMs: LEAD_1H_MS }
    : { enabled: options.cacheNotify5m === true, leadMs: LEAD_5M_MS }

export const effectiveTtlMs = (l: Pick<Live, 'promptCache' | 'snapshot'>, options: PluginOptions): number => {
  const pinned = ttlWord(options.cacheTtl)
  if (pinned) return TTL_MS[pinned]
  if (l.promptCache) return TTL_MS[l.promptCache.ttl]
  return ttlOf(options, l.snapshot)
}

async function raiseToastFallback($: EngineInterface, state: NonNullable<AlarmState>): Promise<void> {
  try {
    $.ui.toast(state.msg, { timeoutMs: 12_000 })
    await bumpMetric($, 'cacheAlarmsShown')
  } catch {
    // Fail-open if toast is unavailable
  }
}

async function deliverTerminalAlarm($: EngineInterface, state: NonNullable<AlarmState>): Promise<void> {
  try {
    const sent = await $.ui.notify(state.msg, { title: state.title, key: state.key })
    if (sent?.isSent !== false) {
      markCap('notify', 'ok')
      await bumpMetric($, 'cacheAlarmsShown')
    } else {
      const reason = 'reason' in sent && typeof sent.reason === 'string' ? sent.reason : undefined
      markCap('notify', 'unavailable', reason)
      await raiseToastFallback($, state)
    }
  } catch (err) {
    markCap('notify', 'unavailable', reasonOf(err))
    await raiseToastFallback($, state)
  }
}

async function fireTerminalAlarm($: EngineInterface, mySeq: number): Promise<void> {
  const now = await $.clock.now()
  if (!alarmState || alarmState.seq !== mySeq || alarmState.fired || alarmState.desktopScheduled) return
  if (now < alarmState.fireAt || now >= alarmState.end) return
  alarmState.fired = true
  if (alarmState.toastOnly) {
    await raiseToastFallback($, alarmState)
    return
  }
  await deliverTerminalAlarm($, alarmState)
}

export async function checkCacheAlarmOnTick($: EngineInterface, now: number): Promise<void> {
  if (!alarmState || alarmState.fired || alarmState.desktopScheduled) return
  if (now < alarmState.fireAt || now >= alarmState.end) return
  alarmState.fired = true
  if (alarmState.toastOnly) {
    await raiseToastFallback($, alarmState)
    return
  }
  await deliverTerminalAlarm($, alarmState)
}

export async function cancelCacheAlarm($: EngineInterface, opts?: { countSaved?: boolean; now?: number }): Promise<number> {
  const prev = alarmState
  alarmState = null
  alarmSeq++
  if (!prev) return 0
  let saved = 0
  if (opts?.countSaved) {
    const wasShown = prev.fired || (prev.desktopScheduled && opts.now !== undefined && opts.now >= prev.fireAt)
    if (wasShown && opts.now !== undefined && opts.now < prev.end) {
      if (prev.desktopScheduled && !prev.fired) await bumpMetric($, 'cacheAlarmsShown')
      await bumpMetric($, 'cacheAlarmsSaved')
      await bumpMetric($, 'cacheRewriteTokensSaved', prev.tokens)
      saved = prev.tokens
    }
  }
  if (prev.desktopScheduled) {
    try {
      const res = await $.ui.cancelNotify(prev.key)
      markCap('cancelNotify', res?.isSent !== false ? 'ok' : 'unavailable')
    } catch {
      markCap('cancelNotify', 'unavailable')
    }
  }
  return saved
}

// Terminal $.ui.notify ignores delayMs and raises immediately, so terminal
// waits on a clock timer (backed up by onTick); desktop/web delegates the delay
// to the host with untilBack so it cancels if the person returns first.
export async function scheduleCacheAlarm(
  $: EngineInterface,
  l: Live,
  options: PluginOptions,
  now: number,
  isWebSurface: boolean,
): Promise<void> {
  await cancelCacheAlarm($)
  const snap = l.snapshot
  if (!snap || snap.tokens < CACHE_ALARM_FLOOR) return
  const end = cacheEndOf(l, options)
  const ttlMs = effectiveTtlMs(l, options)
  const { enabled, leadMs } = alarmEnabledFor(ttlMs, options)
  if (!enabled || end === null || end <= now) return
  const fireAt = end - leadMs
  if (fireAt <= now) return
  const wait = leadMs % 60_000 === 0 ? `${leadMs / 60_000}m` : `${Math.round(leadMs / 1000)}s`
  const mySeq = ++alarmSeq
  const [key, title] = await Promise.all([cacheNotifyKey($), cacheNotifyTitle($)])
  if (alarmSeq !== mySeq) return
  const msg = `Prompt cache expires in ${wait} (${fmt(snap.tokens)} tokens cached). Going cold means a full ~${fmt(snap.tokens)} rewrite on next send — reply to keep warm, ${isWebSurface ? 'or start a handoff (0 tokens)' : 'or press w to hand off (0 tokens)'}.`
  alarmState = { end, fireAt, tokens: snap.tokens, msg, title, key, fired: false, desktopScheduled: false, seq: mySeq }
  if (isWebSurface) {
    try {
      const sent = await $.ui.notify(msg, {
        title,
        key,
        delayMs: Math.max(1_000, fireAt - now),
        untilBack: true,
      })
      if (sent?.isSent !== false) {
        markCap('notify', 'ok')
        if (alarmState && alarmState.seq === mySeq) alarmState.desktopScheduled = true
        else await $.ui.cancelNotify(key).catch(() => undefined)
      } else {
        const reason = 'reason' in sent && typeof sent.reason === 'string' ? sent.reason : undefined
        markCap('notify', 'unavailable', reason)
        if (alarmState && alarmState.seq === mySeq) {
          alarmState.desktopScheduled = false
          alarmState.toastOnly = true
          $.clock.after(Math.max(1_000, fireAt - now), () => void fireTerminalAlarm($, mySeq).catch(() => undefined))
        }
      }
    } catch (err) {
      markCap('notify', 'unavailable', reasonOf(err))
      if (alarmState && alarmState.seq === mySeq) {
        alarmState.desktopScheduled = false
        alarmState.toastOnly = true
        $.clock.after(Math.max(1_000, fireAt - now), () => void fireTerminalAlarm($, mySeq).catch(() => undefined))
      }
    }
  } else {
    $.clock.after(Math.max(1_000, fireAt - now), () => void fireTerminalAlarm($, mySeq).catch(() => undefined))
  }
}
