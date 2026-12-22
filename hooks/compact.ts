import type { EngineInterface, SessionContextUsage, SessionMessage } from 'claude-code'

import type { Live, Memo, Snapshot } from '../types'
import { fmt, messageTokens, preserveOf, reasonOf, requestsOf, summariesOf } from './analysis'
import { cancelCacheAlarm } from './cache'
import { readVcsContext } from './handoff'
import { bumpMetric } from './metrics'

// Turns of context the trend line keeps
export const HISTORY = 48
// Sessions whose compaction memo the store keeps
export const MAX_MEMOS = 30

// Running figures shared with the event router (register.tsx): the engine
// resets and sequences compactions and fills through here
export type CompactSeq = {
  fillSeq: number
  compactSeq: number
  activeCompactId: number | null
  isRunning: boolean
}

export type CompactDeps = {
  getLive: () => Promise<Live>
  patch: (fn: (l: Live) => Partial<Live>) => Promise<void>
  getCompacting: () => Promise<boolean>
  setCompacting: (v: boolean) => Promise<void>
  remeasure: () => void
  seq: CompactSeq
}

// What the setup loaded at start takes in a breakdown's rows: every row in
// use but the conversation. Every request sends it, whatever the conversation
export const setupIn = (rows: readonly { name: string; tokens: number; kind: string }[]): number =>
  rows.filter(r => r.kind === 'used' && !/^messages/i.test(r.name)).reduce((sum, r) => sum + r.tokens, 0)
export const setupOf = (snap: Pick<Snapshot, 'rows'> | null): number => (snap ? setupIn(snap.rows) : 0)

// A count of the conversation alone made a count of the context: the setup
// put back. A compaction's `tokensAfter` is the conversation alone, where its
// `tokensBefore` is the whole context, and so is a resumed or forked
// transcript's last figure when it was compacted after its last reply. A
// whole count is never below the setup every request carries; one below it
// is the conversation's alone. Without this a compacted conversation read
// 20.6k, then 131k at its first reply, the setup's 108k all at once
export const wholeOf = (tokens: number, setup: number): number => (tokens < setup ? tokens + setup : tokens)

// A snapshot adjusted to a post-compaction token count: updates the total,
// percent, Messages row, Free space and grid legend so every view reflects
// the compaction before a fresh breakdown arrives
export const compactedSnapshot = (snap: Snapshot, after: number): Snapshot => {
  const setup = setupIn(snap.rows)
  const conversation = Math.max(0, after - setup)
  const buffer = snap.rows.filter(r => r.kind === 'buffer').reduce((sum, r) => sum + r.tokens, 0)
  const free = Math.max(0, snap.window - after - buffer)
  const rows = snap.rows.map(r => {
    if (r.kind === 'used' && /^messages/i.test(r.name)) return { ...r, tokens: conversation }
    if (r.kind === 'free') return { ...r, tokens: free }
    return r
  })
  const legend = snap.legend.map(l => {
    if (/^messages/i.test(l.name)) return { ...l, tokens: conversation, percent: snap.measuredAgainst > 0 ? (conversation / snap.measuredAgainst) * 100 : 0 }
    if (/^free/i.test(l.name)) return { ...l, tokens: free, percent: snap.measuredAgainst > 0 ? (free / snap.measuredAgainst) * 100 : 0 }
    return l
  })
  return {
    ...snap,
    tokens: after,
    percent: windowPercent(after, snap.window),
    rows,
    legend,
    counted: after,
  }
}

const windowPercent = (tokens: number, window: number) => (window > 0 ? Math.round((tokens / window) * 100) : 0)

// Before the first response of a compacted window, apiUsage is null and the
// breakdown's total reflects the shortened transcript. A non-null apiUsage
// (for a compaction) or a total still near the pre-compact/pre-rewind fill
// means the breakdown still reflects the old conversation. A rewind keeps real
// apiUsage from the earlier turn, so non-null apiUsage is valid there once
// totalTokens has dropped.
export type CompactSeenKey = 'compactSeen' | 'postSeen' | 'startSeen' | 'cmdSeen' | 'appendSeen' | 'boundarySeen' | 'stepSeen'

export const isStaleBreakdown = (b: SessionContextUsage['breakdown'], compacted: NonNullable<Live['compacted']>): boolean => {
  if (!b) return true
  if (compacted.kind === 'compact' && b.apiUsage !== null) return true
  if (
    compacted.before !== undefined &&
    (compacted.after === undefined || compacted.after < compacted.before) &&
    b.totalTokens >= compacted.before * 0.9
  ) {
    return true
  }
  return false
}

export const isStaleFill = (tokens: number, compacted: NonNullable<Live['compacted']>): boolean =>
  compacted.before !== undefined && (compacted.after === undefined || compacted.after < compacted.before) && tokens >= compacted.before * 0.9

export const afterOf = (tokensAfter: number | undefined, messages: readonly SessionMessage[], l: Pick<Live, 'snapshot' | 'scale'>): number | undefined => {
  const raw = tokensAfter ?? (messages.length > 0 ? Math.round(messageTokens(messages) * l.scale) : undefined)
  return raw === undefined ? undefined : wholeOf(raw, setupOf(l.snapshot))
}

// A compaction's conversation is installed only once its hook chain returns,
// and the fill stays unreported until the next response: a reading taken
// straight away still sees the old one. The pane takes core's own count now
// and measures again once the new conversation is in place.
export async function settle(
  $: EngineInterface,
  deps: CompactDeps,
  before?: number,
  after?: number,
  kind?: 'compact' | 'rewind',
  meta: { id?: number; counted?: boolean; compactSeen?: boolean; postSeen?: boolean; startSeen?: boolean } = {},
) {
  const isReset = kind !== undefined
  if (isReset) {
    deps.seq.isRunning = false
    deps.seq.fillSeq++
  }
  if (isReset || after !== undefined) {
    await deps.patch(l => ({
      ...(isReset
        ? {
            compacted: {
              kind,
              ...(before !== undefined ? { before } : {}),
              ...(after !== undefined ? { after } : {}),
              ...meta,
            },
            // A compacted or rewound conversation has no warm cache yet; drop
            // the pre-compact reply timestamp so onTick does not fire a false
            // "Prompt cache expired" toast.
            lastReply: null,
            promptCache: undefined,
            cacheStale: true,
          }
        : {}),
      ...(after !== undefined
        ? {
            snapshot: l.snapshot === null ? null : compactedSnapshot(l.snapshot, after),
            delta: before === undefined ? 0 : after - before,
            last: after,
            history: [...l.history, after].slice(-HISTORY),
            warned: { ...l.warned, quality: false, ...(isReset ? { cold: false } : {}) },
          }
        : isReset
          ? { warned: { ...l.warned, cold: false } }
          : {}),
    }))
  }
  $.clock.after(500, () => deps.remeasure())
}

// Records or merges a compaction atomically inside update($, live, ...), so
// even when classic hooks (PostCompact, SessionStart) fire during session.compact's
// next() — where read($, live) may still see a pre-next() snapshot — the latest
// state is always consulted and compactions/history are never double-counted.
export async function recordCompaction(
  $: EngineInterface,
  opts: {
    seenKey: CompactSeenKey
    id?: number | null
    before?: number
    after?: number
    preferAfter?: boolean
    exactAfter?: boolean
    markMetric?: boolean
    scheduleRemeasure?: boolean
  },
  deps: CompactDeps,
): Promise<{ isNew: boolean; alreadyMetricBumped: boolean }> {
  deps.seq.isRunning = false
  deps.seq.fillSeq++
  const now = await $.clock.now().catch(() => 0)
  let isNew = false
  let alreadyMetricBumped = false
  await deps.patch(l => {
    const c = l.compacted
    const baseBefore = c ? (c.before ?? opts.before) : (opts.before ?? l.snapshot?.tokens)
    const usableAfter =
      opts.after !== undefined && (opts.exactAfter || baseBefore === undefined || opts.after < baseBefore * 0.9) ? opts.after : undefined
    const sameActive = opts.id !== undefined && opts.id !== null && c?.id === opts.id
    const sameFinished = (opts.id === undefined || opts.id === null) && c?.kind === 'compact' && !c[opts.seenKey]
    const sameCompanionAppend =
      (opts.id === undefined || opts.id === null) &&
      opts.seenKey === 'appendSeen' &&
      c?.kind === 'compact' &&
      c.appendSeen === true &&
      c.at !== undefined &&
      now > 0 &&
      now - c.at < 5_000
    if (c && (sameActive || sameFinished || sameCompanionAppend)) {
      isNew = false
      alreadyMetricBumped = Boolean(c.metricBumped)
      const needsCount = !c.counted
      const prevAfterStale = c.after !== undefined && baseBefore !== undefined && c.after >= baseBefore * 0.9
      const nextAfter =
        usableAfter !== undefined && (opts.preferAfter || c.after === undefined || prevAfterStale) ? usableAfter : c.after
      const applyAfter = nextAfter !== undefined && nextAfter !== c.after
      const prevHadAfter = c.after !== undefined
      return {
        ...(needsCount ? { stats: { ...l.stats, compactions: l.stats.compactions + 1 } } : {}),
        compacted: {
          ...c,
          ...(opts.before !== undefined && c.before === undefined ? { before: opts.before } : {}),
          ...(nextAfter !== undefined ? { after: nextAfter } : {}),
          counted: true,
          [opts.seenKey]: true,
          metricBumped: Boolean(c.metricBumped || opts.markMetric),
          at: c.at ?? (now || undefined),
          ...(applyAfter ? { retries: 0 } : {}),
        },
        ...(applyAfter
          ? {
              snapshot: l.snapshot === null ? null : compactedSnapshot(l.snapshot, nextAfter),
              delta: baseBefore === undefined ? 0 : nextAfter - baseBefore,
              last: nextAfter,
              history: (
                prevHadAfter && l.history.length > 0 && l.history[l.history.length - 1] === c.after
                  ? [...l.history.slice(0, -1), nextAfter]
                  : [...l.history, nextAfter]
              ).slice(-HISTORY),
              warned: { ...l.warned, quality: false, cold: false },
            }
          : {}),
      }
    }
    isNew = true
    alreadyMetricBumped = false
    const before = baseBefore
    const after = usableAfter
    return {
      stats: { ...l.stats, compactions: l.stats.compactions + 1 },
      compacted: {
        kind: 'compact' as const,
        ...(opts.id !== undefined && opts.id !== null ? { id: opts.id } : {}),
        ...(before !== undefined ? { before } : {}),
        ...(after !== undefined ? { after } : {}),
        counted: true,
        [opts.seenKey]: true,
        metricBumped: Boolean(opts.markMetric),
        at: now || undefined,
        retries: 0,
      },
      lastReply: null,
      promptCache: undefined,
      cacheStale: true,
      ...(after !== undefined
        ? {
            snapshot: l.snapshot === null ? null : compactedSnapshot(l.snapshot, after),
            delta: before === undefined ? 0 : after - before,
            last: after,
            history: [...l.history, after].slice(-HISTORY),
            warned: { ...l.warned, quality: false, cold: false },
          }
        : { warned: { ...l.warned, cold: false } }),
    }
  })
  if (opts.scheduleRemeasure !== false) $.clock.after(500, () => deps.remeasure())
  return { isNew, alreadyMetricBumped }
}

// The line an auto-compaction leaves: where it ran, on which window, and to
// what the conversation came down
export const autoCompactNote = (l: Pick<Live, 'snapshot'>, before: number | undefined, after: number | undefined, kept: boolean): string => {
  const at = before ?? l.snapshot?.tokens
  const window = l.snapshot?.window
  return [
    `Auto-compacted${at !== undefined ? ` at ${fmt(at)}` : ''}${window !== undefined ? ` (${fmt(window)} auto-compact window)` : ''}`,
    ...(after !== undefined ? [`now ${fmt(after)}`] : []),
    ...(kept ? ['decisions and changed files kept'] : []),
  ].join(' · ')
}

// What compactions took out of the transcript, kept per session in the store
// as well, so a /resume still knows the first request
export async function memoKey($: EngineInterface) {
  return `memo:${await $.session.id()}`
}

export const isMemo = (v: unknown): v is Memo => typeof v === 'object' && v !== null && Array.isArray((v as Memo).summaries)

export async function memoOf($: EngineInterface, getLive: () => Promise<Live>): Promise<Memo> {
  const memo = (await getLive()).memo
  if (memo.goal !== undefined || memo.summaries.length > 0) return memo
  const stored = await memoKey($)
    .then(k => $.store.get(k))
    .catch(() => undefined)
  return isMemo(stored) ? { ...(typeof stored.goal === 'string' ? { goal: stored.goal } : {}), summaries: stored.summaries.filter(s => typeof s === 'string') } : memo
}

export async function remember($: EngineInterface, before: readonly SessionMessage[], after: readonly SessionMessage[], deps: CompactDeps) {
  const memo = await memoOf($, deps.getLive)
  const goal = memo.goal ?? requestsOf(before, memo.summaries)[0]
  const next: Memo = { ...(goal !== undefined ? { goal } : {}), summaries: [...memo.summaries, ...summariesOf(before, after)].slice(-10) }
  await deps.patch(() => ({ memo: next }))
  try {
    const key = await memoKey($)
    await $.store.set(key, next)
    const memos = (await $.store.keys()).filter(k => k.startsWith('memo:') && k !== key)
    for (const old of memos.slice(0, Math.max(0, memos.length - MAX_MEMOS + 1))) await $.store.delete(old)
  } catch {
    // The memo is a nicety: without the store it lasts this session
  }
}

// Whether a reading with no `compacted` on record shows one all the same: no
// response of the window yet, and far fewer tokens than the meter holds
export const isUnheardCompaction = (b: SessionContextUsage['breakdown'], prev: Pick<Snapshot, 'tokens' | 'counted'> | null): boolean =>
  b !== undefined &&
  b.apiUsage === null &&
  prev !== null &&
  prev.tokens > 0 &&
  prev.counted > 0 &&
  b.totalTokens > 0 &&
  b.totalTokens < prev.counted * 0.75 &&
  b.totalTokens < prev.tokens * 0.75

// The /compact the pane ran has come back. The engine skips this plugin's own
// command.run hook for a command the plugin raised, and the desktop app has
// compacted without raising the other compaction hooks either: the meter then
// held the old fill until the next reply. So the outcome is read here, from the
// transcript, and merges with whatever the hooks did record.
async function finishCommand($: EngineInterface, deps: CompactDeps, before: readonly SessionMessage[], from: Live) {
  const messages = await $.session.messages().catch(() => [])
  const l = await deps.getLive()
  // Set anew by a hook since the command began, not left by an earlier compaction
  const isHeard = l.compacted?.kind === 'compact' && l.compacted.at !== from.compacted?.at
  // A command that compacted nothing wrote no summary
  if (isHeard || summariesOf(before, messages).length > 0) {
    const isRemembered = isHeard && l.compacted?.compactSeen === true
    const rec = await recordCompaction(
      $,
      { seenKey: 'cmdSeen', before: from.snapshot?.tokens, after: afterOf(undefined, messages, l), markMetric: true },
      deps,
    )
    if (!isRemembered) await remember($, before, messages, deps)
    if (!rec.alreadyMetricBumped) await bumpMetric($, 'compactionsManual')
  }
  deps.remeasure()
}

// Compaction with the keep-list. The plugin's own call does not pass through
// its own compaction hook, so it brings the list and does its own counting.
// The pane shows "Compacting…" while the summary is written, which takes a while.
export async function compact($: EngineInterface, deps: CompactDeps) {
  if (await deps.getCompacting()) return
  await deps.setCompacting(true)
  await cancelCacheAlarm($)
  const startedId = ++deps.seq.compactSeq
  deps.seq.activeCompactId = startedId
  let messages: readonly SessionMessage[] = []
  try {
    messages = await $.session.messages()
    const vcs = await readVcsContext($)
    const result = await $.session.compact({ instructions: preserveOf(messages, vcs) })
    if (result.skip !== undefined) $.ui.toast(`Not compacted: ${result.skip}`)
    else {
      const l = await deps.getLive()
      const before = result.tokensBefore ?? l.snapshot?.tokens
      const after = afterOf(result.tokensAfter, result.messages, l)
      await recordCompaction(
        $,
        {
          seenKey: 'compactSeen',
          id: startedId,
          before,
          after,
          preferAfter: true,
          exactAfter: result.tokensAfter !== undefined,
          markMetric: true,
        },
        deps,
      )
      await remember($, messages, result.messages, deps)
      await bumpMetric($, 'compactionsManual')
      $.ui.toast(before !== undefined && after !== undefined ? `Compacted ${fmt(before)} → ${fmt(after)}; decisions and changed files kept` : 'Compacted')
    }
  } catch (err) {
    // The desktop app runs a headless session, where compaction only exists as a
    // /compact command. Run it as if typed; the hook below adds the keep-list.
    if (/headless/i.test(reasonOf(err))) {
      if (deps.seq.activeCompactId === startedId) deps.seq.activeCompactId = null
      try {
        $.ui.toast('Compacting with the keep-list…')
        const from = await deps.getLive()
        await $.command.run({ command: 'compact' })
        await finishCommand($, deps, messages, from).catch(() => deps.remeasure())
      } catch (err2) {
        await $.ui.copy({ text: '/compact' }).catch(() => undefined)
        $.ui.toast(`Could not compact from the pane: ${reasonOf(err2)}. Type /compact (copied).`, { timeoutMs: 10_000 })
      }
    } else $.ui.toast(`Compaction failed: ${reasonOf(err)}`, { timeoutMs: 10_000 })
  } finally {
    if (deps.seq.activeCompactId === startedId) deps.seq.activeCompactId = null
    await deps.setCompacting(false)
  }
}
