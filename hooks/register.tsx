import { atom, read, update } from 'claude-code'
import type { EngineInterface, PluginOptions, Register, SessionContextUsage, SessionMessage, SessionUsage } from 'claude-code'

import type { Guard, Legend, Live, Memo, Picker, Recent, Snapshot, Square } from '../types'
import {
  EaterIndex,
  GUARD_FLOOR,
  PRESERVE_MARK,
  bashKey,
  projectSlug,
  titleOf,
  eaterLabel,
  estimate,
  fmt,
  guardHit,
  guardMessage,
  handoffOf,
  isLive,
  messageTokens,
  padWidth,
  preserveOf,
  requestsOf,
  stamp,
  summariesOf,
  toolTokens,
  widthOf,
} from './analysis'
import { drawWebPane, unfollowOffset } from './pane-web'
import { TITLE, drawPane, glyphOf, nextGuard, scaled, shownEaters, top } from './pane'
import { drawStrip } from './strip'

export { fmt }

const PANE = 'side-context'
// Turns of context the trend line keeps
const HISTORY = 48
const HANDOFF = '.claude/side-context/handoff.md'
const HANDOFF_PREV = '.claude/side-context/handoff.prev.md'
const HANDOFF_IGNORE = '.claude/side-context/.gitignore'
const RESUME = `Read @${HANDOFF} and continue from the next step.`
// Below this the cold-cache warning is not worth a toast
const COLD_FLOOR = 20_000
// The grid view keeps /context's exact count, taken again at most this often
const EXACT_EVERY = 60_000
// A guarded call asked again within this long goes through
const RETRY_WINDOW = 10 * 60_000
// Guards one project keeps; the oldest goes first
const MAX_GUARDS = 50
// The quality limit unless the person sets one: where long conversations start
// losing early details on a 1M window. A window that compacts sooner (400k)
// leaves it past auto-compact, so it is not drawn there
export const QUALITY = 400_000
// Sessions whose compaction memo the store keeps
const MAX_MEMOS = 30
// Past sessions the resume list offers
const RECENT = 5
// How much of a transcript's start and end is read for its title
const PEEK = 256 * 1024

const FRESH: Live = {
  snapshot: null,
  delta: 0,
  last: null,
  history: [],
  eaters: [],
  lastReply: null,
  warned: { cold: false, quality: false },
  stats: { peak: 0, compactions: 0, colds: 0 },
  scale: 1,
  exactAt: null,
  memo: { summaries: [] },
  fresh: null,
  seed: null,
}

const live = atom({ plugin: 'cc-side-context', key: 'live' } as const, FRESH)
const expanded = atom({ plugin: 'cc-side-context', key: 'expanded' } as const, false)
const storage = atom({ plugin: 'cc-side-context', key: 'storage' } as const, false)
const tick = atom({ plugin: 'cc-side-context', key: 'tick' } as const, 0)
const compacting = atom({ plugin: 'cc-side-context', key: 'compacting' } as const, false)
const guards = atom({ plugin: 'cc-side-context', key: 'guards' } as const, [])
const picker = atom({ plugin: 'cc-side-context', key: 'picker' } as const, { state: 'closed' } as Picker)
// Mirrors whether the pane is open, so the strip's button redraws when it changes
const paneOpen = atom({ plugin: 'cc-side-context', key: 'paneOpen' } as const, false)

// Several figures change together: they land in one write, one redraw
const patch = ($: EngineInterface, fn: (l: Live) => Partial<Live>) => update($, live, l => ({ ...l, ...fn(l) }))

const percentOf = (tokens: number, window: number) => (window > 0 ? Math.round((tokens / window) * 100) : 0)

// The fill a response reported: the figure, how far the turn has grown it
// since it began, and the peak
const filled = (l: Live, context: SessionContextUsage): Partial<Live> => {
  const tokens = context.tokens
  if (tokens === undefined) return {}
  // The first turn counts from the opening measurement
  const from = l.last ?? l.snapshot?.tokens ?? null
  return {
    delta: from === null ? 0 : tokens - from,
    last: from,
    // Of the snapshot's window, not the status line's percent of the model's:
    // the two differ once auto-compact runs on a smaller window
    snapshot: l.snapshot === null ? null : { ...l.snapshot, tokens, percent: percentOf(tokens, l.snapshot.window) },
    stats: { ...l.stats, peak: Math.max(l.stats.peak, tokens) },
    seed: null,
    compacted: undefined,
    cacheStale: undefined,
  }
}

// The window a conversation can fill before Claude Code compacts it: the
// auto-compact window /context measures against (rawMaxTokens) when it is
// smaller than the model's. A 1M model on a 400k auto-compact window (the
// desktop app's default since 2.1.334) compacts near 367k: a meter spanning
// 1M showed that as a sudden fall at a third of the bar, with no mark at it.
export const windowOf = (modelWindow: number, compactWindow: number | undefined): number =>
  compactWindow !== undefined && compactWindow > 0 && (modelWindow <= 0 || compactWindow < modelWindow) ? compactWindow : modelWindow

export const toSnapshot = (
  context: SessionContextUsage,
  detail: Snapshot['detail'],
  at: number,
  meter: Pick<SessionUsage, 'rateLimits' | 'cost'> = { rateLimits: [] },
): Snapshot => {
  const b = context.breakdown
  const tokens = context.tokens ?? b?.totalTokens ?? 0
  const modelWindow = context.window
  const categories = b?.categories ?? []
  const kindOf = new Map(categories.map(c => [c.name, c.kind]))
  const measuredAgainst = b?.rawMaxTokens ?? modelWindow
  const window = windowOf(modelWindow, b?.rawMaxTokens)

  const grid: Square[][] = (b?.gridRows ?? []).map(row =>
    row.map(sq => {
      const kind = kindOf.get(sq.categoryName) ?? (sq.categoryName === 'Free space' ? 'free' : 'used')
      return { glyph: glyphOf(kind, sq.squareFullness), color: kind === 'free' ? 'subtle' : sq.color }
    }),
  )
  // /context lists every row it draws, and leaves out the ones loaded on demand
  const legend: Legend[] = categories
    .filter(c => c.kind !== 'deferred')
    .map(c => ({
      name: c.name,
      tokens: c.tokens,
      percent: measuredAgainst > 0 ? (c.tokens / measuredAgainst) * 100 : 0,
      color: c.kind === 'free' ? 'subtle' : c.color,
      glyph: glyphOf(c.kind),
    }))

  return {
    at,
    detail,
    tokens,
    window,
    modelWindow,
    percent: percentOf(tokens, window),
    compactAt: b?.isAutoCompactEnabled ? b.autoCompactThreshold : undefined,
    rows: categories.map(c => ({ name: c.name, tokens: c.tokens, color: c.color, kind: c.kind })),
    memory: top((b?.memoryFiles ?? []).map(f => ({ name: f.path.split(/[\\/]/).slice(-2).join('/'), tokens: f.tokens }))),
    mcp: top(
      (b?.mcpTools ?? [])
        .filter(t => t.isLoaded)
        .map(t => ({ name: t.name.replace(/^mcp__/, '').replace('__', ' › '), tokens: t.tokens })),
    ),
    skills: top((b?.skills?.skillFrontmatter ?? []).map(s => ({ name: s.name, tokens: s.tokens }))),
    model: b?.model ?? '',
    grid,
    legend,
    counted: b?.totalTokens ?? tokens,
    measuredAgainst,
    limits: meter.rateLimits.map(l => ({ kind: l.kind, percent: l.percentUsed, resetsAt: l.resetsAt })),
    cost: meter.cost?.usd,
  }
}

// The tool results already counted, so each scan folds in only the new ones
const index = new EaterIndex()

// An exact count of the conversation over the transcript's own estimate:
// how far off "about four characters a token" is for this session
const scaleOf = (snap: Snapshot): number | undefined => {
  const exact = snap.rows.find(r => /^messages/i.test(r.name))?.tokens
  if (exact === undefined || index.total < 2_000) return undefined
  return Math.min(1.6, Math.max(0.6, exact / index.total))
}

// Bumped each time the conversation is replaced (/clear, /resume): a reading
// begun before is of the old one, and is dropped rather than written over the new
let generation = 0
// Bumped whenever a fresh fill or compaction/rewind/model-switch lands: an
// in-flight refresh() started before it is dropped rather than overwriting it
let fillSeq = 0
// Identifies each compaction initiated by compact() or session.compact so
// nested classic hooks (PostCompact, SessionStart) cannot double-count it
let compactSeq = 0
let activeCompactId: number | null = null

// What the setup loaded at start takes in a breakdown's rows: every row in
// use but the conversation. Every request sends it, whatever the conversation
const setupIn = (rows: readonly { name: string; tokens: number; kind: string }[]): number =>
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
const compactedSnapshot = (snap: Snapshot, after: number): Snapshot => {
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
    percent: percentOf(after, snap.window),
    rows,
    legend,
    counted: after,
  }
}

// Before the first response of a compacted window, apiUsage is null and the
// breakdown's total reflects the shortened transcript. A non-null apiUsage
// (for a compaction) or a total still near the pre-compact/pre-rewind fill
// means the breakdown still reflects the old conversation. A rewind keeps real
// apiUsage from the earlier turn, so non-null apiUsage is valid there once
// totalTokens has dropped.
export const isStaleBreakdown = (b: SessionContextUsage['breakdown'], compacted: NonNullable<Live['compacted']>): boolean => {
  if (!b) return true
  if (compacted.kind === 'compact' && b.apiUsage !== null) return true
  if (compacted.before !== undefined && compacted.after !== undefined && compacted.after < compacted.before && b.totalTokens >= compacted.before * 0.9) return true
  return false
}

const isStaleFill = (tokens: number, compacted: NonNullable<Live['compacted']>): boolean =>
  compacted.before !== undefined && (compacted.after === undefined || compacted.after < compacted.before) && tokens >= compacted.before * 0.9

const afterOf = (tokensAfter: number | undefined, messages: readonly SessionMessage[], l: Pick<Live, 'snapshot' | 'scale'>): number | undefined => {
  const raw = tokensAfter ?? (messages.length > 0 ? Math.round(messageTokens(messages) * l.scale) : undefined)
  return raw === undefined ? undefined : wholeOf(raw, setupOf(l.snapshot))
}

const refresh = async ($: EngineInterface, detail: Snapshot['detail']) => {
  const gen = generation
  const seq = fillSeq
  const usage = await $.session.usage({ breakdown: detail })
  const now = await $.clock.now()
  if (gen !== generation || seq !== fillSeq) return
  const { seed, compacted, snapshot: prev } = await read($, live)
  const b = usage.context.breakdown
  const setup = setupIn(b?.categories ?? [])
  // Until its first response a resumed conversation has no fill of its own:
  // the transcript's last one stands in, not the estimate, with the setup
  // put back where that figure is the conversation's alone
  const seeded = usage.context.tokens === undefined && seed !== null ? wholeOf(seed, setup) : undefined
  const context = seeded !== undefined ? { ...usage.context, tokens: seeded, percent: undefined } : usage.context
  let next: Snapshot
  const freshAfterCompact = compacted !== undefined && !isStaleBreakdown(b, compacted)
  if (compacted) {
    // Until the first response of the compacted window arrives, any reported
    // context.tokens belongs to the pre-compact window: ignore it.
    const unmeasured = { ...usage.context, tokens: undefined, percent: undefined }
    if (freshAfterCompact && b) {
      next = toSnapshot(unmeasured, detail, now, usage)
    } else {
      const base = b ? toSnapshot(unmeasured, detail, now, usage) : prev
      const fallback = compacted.after ?? prev?.tokens
      next = base && fallback !== undefined ? compactedSnapshot(base, wholeOf(fallback, setup)) : toSnapshot(unmeasured, detail, now, usage)
    }
  } else {
    next = toSnapshot(context, detail, now, usage)
  }
  const scale = detail === 'full' ? scaleOf(next) : undefined
  if (gen !== generation || seq !== fillSeq) return
  await patch($, l => ({
    ...(l.cacheStale ? {} : cacheOf(usage)),
    // A seed made whole replaces itself where the figures took it as it was
    ...(seeded !== undefined && seed !== null && seeded !== seed
      ? {
          seed: seeded,
          last: l.last === seed ? seeded : l.last,
          history: l.history[l.history.length - 1] === seed ? [...l.history.slice(0, -1), seeded] : l.history,
        }
      : {}),
    ...(l.compacted && freshAfterCompact ? { compacted: { ...l.compacted, after: next.tokens } } : {}),
    snapshot: next,
    stats: { ...l.stats, peak: Math.max(l.stats.peak, next.tokens) },
    // The trend starts from the first reading, not from the first turn after it
    history: l.history.length === 0 && next.tokens > 0 ? [next.tokens] : l.history,
    ...(detail === 'full' ? { exactAt: now, ...(scale !== undefined ? { scale } : {}) } : {}),
  }))
}

// The tool results still in the conversation, biggest first
const scan = async ($: EngineInterface, messages?: readonly SessionMessage[]) => {
  const gen = generation
  const all = messages ?? (await $.session.messages())
  const cwd = await $.session.cwd().catch(() => '')
  if (gen !== generation) return
  index.update(all, cwd)
  const fresh = requestsOf(all).length === 0
  await patch($, () => ({ eaters: index.top(5), fresh }))
  if (!fresh) await closePicker($)
}

// Both at once, in the background: a failed read leaves the last figures up.
// If the very first reading fails (e.g. desktop session still binding), retry
// once shortly rather than waiting for the 30s tick.
let retryScheduled = false
const remeasure = ($: EngineInterface, detail: Snapshot['detail'] = 'summary') => {
  void refresh($, detail).catch(() => {
    void read($, live)
      .then(l => {
        if (retryScheduled || l.snapshot !== null) return
        retryScheduled = true
        $.clock.after(2_000, () => {
          retryScheduled = false
          void refresh($, detail).catch(() => undefined)
          void scan($).catch(() => undefined)
        })
      })
      .catch(() => undefined)
  })
  void scan($).catch(() => undefined)
}

// A turn of the main thread is running: the meters hold still meanwhile
let isRunning = false

// The strip above the prompt has drawn the meter: its parts come from the
// breakdown, which is read on while it shows, the pane closed or not
let stripShown = false

// The breakdown and the eaters as a turn goes: one reading at a time, and
// the responses that land meanwhile fold into one more. The strip alone
// shows no eaters, so it reads the breakdown without them
let reading = false
let readAgain = false
let readEaters = false
let readSeq = 0
const readSoon = async ($: EngineInterface, eaters = true) => {
  readEaters ||= eaters
  if (reading) {
    readAgain = true
    return
  }
  reading = true
  const run = ++readSeq
  try {
    do {
      readAgain = false
      const withEaters = readEaters
      readEaters = false
      await Promise.all([refresh($, 'summary').catch(() => undefined), withEaters ? scan($).catch(() => undefined) : undefined])
    } while (readAgain && readSeq === run)
  } finally {
    if (readSeq === run) reading = false
  }
}

// A main-thread response came back: session.measure waits for the turn's
// end, so a turn of many tool calls would hold the opening figures until
// then. The fill and the cache clock move now, the rest is read behind.
const stepped = async ($: EngineInterface) => {
  const usage = await $.session.usage()
  const at = await $.clock.now()
  fillSeq++
  // Each request rewrites the cache, so a long turn never lets it go cold
  await patch($, l => ({ ...filled(l, usage.context), ...cacheOf(usage), cacheStale: undefined, lastReply: at, warned: { ...l.warned, cold: false } }))
  // The grid keeps /context's own count, recounted at most once a minute
  const open = await isOpen($)
  if (open && !(await read($, storage))) await readSoon($)
  else if (!open && stripShown) await readSoon($, false)
}

// A compaction's conversation is installed only once its hook chain returns,
// and the fill stays unreported until the next response: a reading taken
// straight away still sees the old one. The pane takes core's own count now
// and measures again once the new conversation is in place.
const settle = async (
  $: EngineInterface,
  before?: number,
  after?: number,
  kind?: 'compact' | 'rewind',
  meta: { id?: number; counted?: boolean; compactSeen?: boolean; postSeen?: boolean; startSeen?: boolean } = {},
) => {
  const isReset = kind !== undefined
  if (isReset) {
    isRunning = false
    fillSeq++
  }
  if (isReset || after !== undefined) {
    await patch($, l => ({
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
  $.clock.after(500, () => remeasure($))
}

// Records or merges a compaction atomically inside update($, live, ...), so
// even when classic hooks (PostCompact, SessionStart) fire during session.compact's
// next() — where read($, live) may still see a pre-next() snapshot — the latest
// state is always consulted and compactions/history are never double-counted.
const recordCompaction = async (
  $: EngineInterface,
  opts: {
    seenKey: 'compactSeen' | 'postSeen' | 'startSeen'
    id?: number | null
    before?: number
    after?: number
    preferAfter?: boolean
    scheduleRemeasure?: boolean
  },
) => {
  isRunning = false
  fillSeq++
  await patch($, l => {
    const c = l.compacted
    const sameActive = opts.id !== undefined && opts.id !== null && c?.id === opts.id
    const sameFinished = (opts.id === undefined || opts.id === null) && c?.kind === 'compact' && !c[opts.seenKey]
    if (c && (sameActive || sameFinished)) {
      const needsCount = !c.counted
      const nextAfter = opts.after !== undefined && (opts.preferAfter || c.after === undefined) ? opts.after : c.after
      const applyAfter = nextAfter !== undefined && nextAfter !== c.after
      const prevHadAfter = c.after !== undefined
      const baseBefore = opts.before ?? c.before
      return {
        ...(needsCount ? { stats: { ...l.stats, compactions: l.stats.compactions + 1 } } : {}),
        compacted: {
          ...c,
          ...(opts.before !== undefined && c.before === undefined ? { before: opts.before } : {}),
          ...(nextAfter !== undefined ? { after: nextAfter } : {}),
          counted: true,
          [opts.seenKey]: true,
        },
        ...(applyAfter
          ? {
              snapshot: l.snapshot === null ? null : compactedSnapshot(l.snapshot, nextAfter),
              delta: baseBefore === undefined ? 0 : nextAfter - baseBefore,
              last: nextAfter,
              history: (prevHadAfter && l.history.length > 0 ? [...l.history.slice(0, -1), nextAfter] : [...l.history, nextAfter]).slice(-HISTORY),
              warned: { ...l.warned, quality: false, cold: false },
            }
          : {}),
      }
    }
    const before = opts.before ?? l.snapshot?.tokens
    const after = opts.after
    return {
      stats: { ...l.stats, compactions: l.stats.compactions + 1 },
      compacted: {
        kind: 'compact' as const,
        ...(opts.id !== undefined && opts.id !== null ? { id: opts.id } : {}),
        ...(before !== undefined ? { before } : {}),
        ...(after !== undefined ? { after } : {}),
        counted: true,
        [opts.seenKey]: true,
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
  if (opts.scheduleRemeasure !== false) $.clock.after(500, () => remeasure($))
}

// The conversation was replaced: readings of the old one still in flight are
// dropped, and the figures start over (from what is known of the new one)
const restart = async ($: EngineInterface, from: Partial<Live> = {}) => {
  generation++
  fillSeq++
  readSeq++
  reading = false
  readAgain = false
  readEaters = false
  measuring = false
  isRunning = false
  await update($, live, () => ({ ...FRESH, ...from }))
  await closePicker($)
  remeasure($)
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
const memoKey = async ($: EngineInterface) => `memo:${await $.session.id()}`

const isMemo = (v: unknown): v is Memo => typeof v === 'object' && v !== null && Array.isArray((v as Memo).summaries)

const memoOf = async ($: EngineInterface): Promise<Memo> => {
  const memo = (await read($, live)).memo
  if (memo.goal !== undefined || memo.summaries.length > 0) return memo
  const stored = await memoKey($)
    .then(k => $.store.get(k))
    .catch(() => undefined)
  return isMemo(stored) ? { ...(typeof stored.goal === 'string' ? { goal: stored.goal } : {}), summaries: stored.summaries.filter(s => typeof s === 'string') } : memo
}

const remember = async ($: EngineInterface, before: readonly SessionMessage[], after: readonly SessionMessage[]) => {
  const memo = await memoOf($)
  const goal = memo.goal ?? requestsOf(before, memo.summaries)[0]
  const next: Memo = { ...(goal !== undefined ? { goal } : {}), summaries: [...memo.summaries, ...summariesOf(before, after)].slice(-10) }
  await patch($, () => ({ memo: next }))
  try {
    const key = await memoKey($)
    await $.store.set(key, next)
    const memos = (await $.store.keys()).filter(k => k.startsWith('memo:') && k !== key)
    for (const old of memos.slice(0, Math.max(0, memos.length - MAX_MEMOS + 1))) await $.store.delete(old)
  } catch {
    // The memo is a nicety: without the store it lasts this session
  }
}

// Resuming a past session, offered only before the first message: the list
// is this project's newest transcripts, and picking one runs /resume with it

const closePicker = async ($: EngineInterface) => {
  if ((await read($, picker)).state !== 'closed') await update($, picker, () => ({ state: 'closed' }) as Picker)
}

// Where this project's transcripts are: the session's own when Claude Code
// said so at its start, else worked out from the config directory
let transcriptDir: string | null = null

const transcriptsOf = async ($: EngineInterface): Promise<string | undefined> => {
  if (transcriptDir !== null && (await $.fs.exists(transcriptDir).catch(() => false))) return transcriptDir
  const cwd = await $.session.cwd()
  // Windows has no HOME as a rule, only USERPROFILE
  const home = (await $.env.get('HOME').catch(() => undefined)) ?? (await $.env.get('USERPROFILE').catch(() => undefined))
  const config = (await $.env.get('CLAUDE_CONFIG_DIR').catch(() => undefined)) ?? (home ? `${home}/.claude` : undefined)
  if (!config) return undefined
  const dir = `${config.replace(/[\\/]+$/, '')}/projects/${projectSlug(cwd)}`
  return (await $.fs.exists(dir).catch(() => false)) ? dir : undefined
}

// The start and the end of a transcript, without reading all of a long one
const peek = async ($: EngineInterface, path: string, size: number): Promise<{ head: string; tail: string }> => {
  if (size <= PEEK * 2) {
    const text = await $.fs.read(path)
    return { head: text, tail: text }
  }
  try {
    const [head, tail] = await Promise.all([$.process.run(['head', '-c', String(PEEK), path]), $.process.run(['tail', '-c', String(PEEK), path])])
    if (head.exitCode === 0 && tail.exitCode === 0) return { head: head.stdout, tail: tail.stdout }
  } catch {
    // No head or tail on this system: read it whole below
  }
  const text = size <= 32 * 1024 * 1024 ? await $.fs.read(path) : ''
  return { head: text.slice(0, PEEK), tail: text.slice(-PEEK) }
}

const recentSessions = async ($: EngineInterface): Promise<Recent[]> => {
  const dir = await transcriptsOf($)
  if (!dir) return []
  const current = await $.session.id().catch(() => '')
  const files = (await $.fs.list(dir))
    .filter(f => f.kind === 'file' && f.name.endsWith('.jsonl') && f.name !== `${current}.jsonl` && f.size > 0)
    .sort((a, b) => b.mtimeMs - a.mtimeMs)
  const found: Recent[] = []
  // Sessions nobody typed in are skipped, so look a little further than five
  for (const f of files.slice(0, RECENT * 3)) {
    if (found.length >= RECENT) break
    const { head, tail } = await peek($, `${dir}/${f.name}`, f.size).catch(() => ({ head: '', tail: '' }))
    const title = titleOf(head, tail)
    if (title) found.push({ id: f.name.replace(/\.jsonl$/, ''), title, at: f.mtimeMs })
  }
  return found
}

const resumePressed = async ($: EngineInterface) => {
  if ((await read($, picker)).state !== 'closed') return closePicker($)
  if ((await read($, live)).fresh !== true) return
  await update($, picker, () => ({ state: 'loading' }) as Picker)
  try {
    const sessions = await recentSessions($)
    // A message sent while the list was read closes it
    if ((await read($, picker)).state === 'loading') await update($, picker, () => ({ state: 'open', sessions }) as Picker)
  } catch (err) {
    await closePicker($)
    $.ui.toast(`Could not list past sessions: ${reasonOf(err)}`, { timeoutMs: 8_000 })
  }
}

const pick = async ($: EngineInterface, id: string) => {
  await closePicker($)
  if ((await read($, live)).fresh !== true) return
  try {
    await $.command.run({ command: 'resume', args: id })
  } catch (err) {
    $.ui.toast(`Could not resume: ${reasonOf(err)}. Try /resume ${id}`, { timeoutMs: 10_000 })
  }
}

const isOpen = async ($: EngineInterface) => (await paneOf($))?.isShown === true

// The strip learns of the pane opening and closing here, and of the person's
// own close mark from `ui.close`
const open = async ($: EngineInterface) => {
  await $.ui.open({ id: PANE, title: TITLE })
  await update($, paneOpen, () => true)
}

const paneOf = async ($: EngineInterface) => (await $.ui.panes()).find(p => p.id === PANE)

const show = async ($: EngineInterface) => {
  // A pane the engine still holds that the person no longer sees (its tab shut
  // by a mark that never reached the engine) is opened afresh, so the surface
  // seats it again rather than taking the open for one it already has
  const held = await paneOf($)
  if (held && !held.isShown) await $.ui.close({ id: PANE })
  await open($)
  await refresh($, 'summary')
  await scan($)
}

// Hiding lasts for this session only: every new session opens the pane again
const hide = async ($: EngineInterface) => {
  await $.ui.close({ id: PANE })
  await update($, paneOpen, () => false)
}

// Details and a bare /side-context go by what the person sees, not by the last
// open or close the plugin heard
const toggle = async ($: EngineInterface) => ((await paneOf($))?.isShown ? hide($) : show($))

type Ttl = '5m' | '1h'
const TTL_MS: Record<Ttl, number> = { '5m': 5 * 60_000, '1h': 60 * 60_000 }
const ttlWord = (v: unknown): Ttl | undefined => (v === '5m' || v === '1h' ? v : undefined)
const isOn = (v: unknown) => typeof v === 'string' && /^(1|true|yes|on)$/i.test(v.trim())

// The lifetime Claude Code was told to give the main conversation's cache, in
// its own order: FORCE_PROMPT_CACHING_5M, CLAUDE_CODE_PROMPT_CACHE_TTL, the
// promptCacheTtl setting, then ENABLE_PROMPT_CACHING_1H. An env var set in a
// settings file's `env` counts as one set in the shell
let pinnedTtl: Ttl | undefined
export const pinOf = (env: (key: string) => unknown, settings: Readonly<Record<string, unknown>>): Ttl | undefined => {
  if (isOn(env('FORCE_PROMPT_CACHING_5M'))) return '5m'
  const named = ttlWord(env('CLAUDE_CODE_PROMPT_CACHE_TTL')) ?? ttlWord(settings.promptCacheTtl)
  if (named) return named
  return isOn(env('ENABLE_PROMPT_CACHING_1H')) ? '1h' : undefined
}
const readPin = async ($: EngineInterface) => {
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
}

// A plan window used up: past it the session draws on usage credits, and
// Claude Code drops the main conversation to the five-minute cache
const isOverPlan = (snap: Snapshot) => snap.limits.some(l => (l.kind === 'five_hour' || l.kind === 'seven_day') && l.percent >= 100)

// The prompt cache lasts five minutes on an API key, usage credits or a cloud
// provider, and an hour on a subscription within its limits; a subscription
// is the session that reports rate limits. The plugin's own option wins, then
// what Claude Code itself was set to
const ttlOf = (options: PluginOptions, snap: Snapshot | null): number => {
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
const cacheOf = (usage: object): Partial<Live> => {
  const c = (usage as { promptCache?: { expiresAt?: unknown; ttl?: unknown } }).promptCache
  const ttl = ttlWord(c?.ttl)
  if (!c || !ttl) return {}
  return { promptCache: { ...(typeof c.expiresAt === 'number' ? { expiresAt: c.expiresAt } : {}), ttl } }
}

// Guards last across sessions, one list a project
const guardKey = async ($: EngineInterface) => `guards:${await $.session.cwd().catch(() => '')}`

const isGuard = (v: unknown): v is Guard =>
  typeof v === 'object' && v !== null && ((v as Guard).tool === 'Read' || (v as Guard).tool === 'Bash') && typeof (v as Guard).key === 'string'

const saveGuards = async ($: EngineInterface, fn: (gs: Guard[]) => Guard[]) => {
  await update($, guards, gs => fn(gs).slice(-MAX_GUARDS))
  const gs = await read($, guards)
  const key = await guardKey($)
  await (gs.length > 0 ? $.store.set(key, gs) : $.store.delete(key))
}

// Guards left idle past their lifetime are dropped as they load
const loadGuards = async ($: EngineInterface) => {
  const stored = await $.store.get(await guardKey($))
  const now = await $.clock.now()
  const all = Array.isArray(stored) ? stored.filter(isGuard) : []
  const kept = all.map(g => (g.at === undefined ? { ...g, at: now } : g)).filter(g => isLive(g, now))
  await update($, guards, () => kept)
  if (kept.length !== all.length || all.some(g => g.at === undefined)) await saveGuards($, () => kept)
}

const guardPressed = async ($: EngineInterface, quality: number) => {
  const g = nextGuard(shownEaters(await read($, live), quality), await read($, guards))
  // The button stays drawn, dim, when there is nothing to guard
  if (!g) {
    $.ui.toast('Nothing to guard yet: a guard takes a large whole-file Read or Bash output', { timeoutMs: 5_000 })
    return
  }
  const at = await $.clock.now()
  await saveGuards($, gs => [...gs, { ...g, at, hits: 0 }])
  $.ui.toast(
    g.tool === 'Read'
      ? `Guarded: a whole read of ${g.label} now asks for a range first (this project)`
      : `Guarded: \`${g.label}\` now asks for its output trimmed first (this project)`,
    { timeoutMs: 8_000 },
  )
}

// The calls sent back, and when: one asked again unchanged goes through, as
// the model asked twice. Each call has its own entry, so parallel calls and
// calls in between do not use up another's retry.
const denied = new Map<string, number>()

// Above this a file is sized by its bytes alone, not read through
const READ_TO_SIZE = 4 * 1024 * 1024

// A file's size in tokens as it reads now: its text estimated as an eater's
// is, or its bytes at four a token when it is too large to read or unreadable
const sizeOf = async ($: EngineInterface, path: string): Promise<number | undefined> => {
  const bytes = await $.fs
    .stat(path)
    .then(s => s.size)
    .catch(() => undefined)
  if (bytes === undefined) return undefined
  if (bytes > READ_TO_SIZE) return Math.ceil(bytes / 4)
  const text = await $.fs.read(path).catch(() => undefined)
  return typeof text === 'string' ? estimate(text) : Math.ceil(bytes / 4)
}

const guardCall = async ($: EngineInterface, call: { tool: string; input: Record<string, unknown> }) => {
  const now = await $.clock.now()
  const hit = guardHit(await read($, guards), call, now)
  if (!hit) return undefined
  for (const [k, at] of denied) if (now - at > RETRY_WINDOW) denied.delete(k)
  const id = `${hit.tool}\u0000${hit.tool === 'Bash' ? bashKey(hit.key) : hit.key}`
  if (denied.has(id)) {
    denied.delete(id)
    return undefined
  }
  // A file that has shrunk since is no longer worth sending back. It is sized
  // as the eaters are, so Turkish or CJK text is not counted at a quarter
  let tokens = hit.tokens
  if (hit.tool === 'Read') {
    const current = await sizeOf($, hit.key)
    if (current !== undefined) {
      tokens = current
      if (tokens < GUARD_FLOOR) return undefined
    }
  }
  denied.set(id, now)
  await saveGuards($, gs => gs.map(g => (g.tool === hit.tool && g.key === hit.key ? { ...g, lastHit: now, hits: (g.hits ?? 0) + 1 } : g))).catch(() => undefined)
  return guardMessage(hit, tokens)
}

// A report of the session short enough to paste anywhere
const statsOf = async ($: EngineInterface): Promise<string> => {
  const messages = await $.session.messages()
  await scan($, messages).catch(() => undefined)
  const l = await read($, live)
  const snap = l.snapshot
  const gs = await read($, guards)
  const memo = await memoOf($)
  const turns = requestsOf(messages, memo.summaries).length
  const output = Math.round(toolTokens(messages) * l.scale)
  const all = scaled(l)
  const best = all.slice(0, 3)
  const share = output > 0 ? Math.min(100, Math.round((best.reduce((sum, t) => sum + t.tokens, 0) / output) * 100)) : 0
  const width = Math.max(0, ...best.map(t => widthOf(eaterLabel(t))))
  const hits = gs.reduce((sum, g) => sum + (g.hits ?? 0), 0)
  return [
    'Session stats',
    ...(snap
      ? [
          `Context      ${fmt(snap.tokens)} / ${fmt(snap.window)}${snap.modelWindow !== undefined && snap.window < snap.modelWindow ? ` (auto-compact window; model ${fmt(snap.modelWindow)})` : ''}`,
        ]
      : []),
    `Turns        ${turns}${memo.summaries.length > 0 ? ' since the last compaction' : ''}${snap?.cost !== undefined && snap.cost >= 0.01 ? ` · $${snap.cost.toFixed(2)}` : ''}`,
    // The transcript keeps no sizes or cache times, so these count from launch
    `Since launch peak ${fmt(Math.max(l.stats.peak, snap?.tokens ?? 0))} · compactions ${l.stats.compactions} · cache went cold ${l.stats.colds}×`,
    `Tool output  ~${fmt(output)} in context${best.length > 0 ? ` · the top ${best.length} took ${share}%` : ''}`,
    ...best.map(t => `  ${padWidth(eaterLabel(t), width)}  ~${fmt(t.tokens)}`),
    ...(gs.length > 0 ? [`Guards       ${gs.length} on in this project${hits > 0 ? ` · sent back ${hits} call${hits === 1 ? '' : 's'}` : ''}`] : []),
    'github.com/bcanozgur/cc-side-context',
  ].join('\n')
}

const reasonOf = (err: unknown) => (err instanceof Error ? err.message : String(err))

// Compaction with the keep-list. The plugin's own call does not pass through
// its own compaction hook, so it brings the list and does its own counting.
// The pane shows "Compacting…" while the summary is written, which takes a while.
const compact = async ($: EngineInterface) => {
  if (await read($, compacting)) return
  await update($, compacting, () => true)
  const startedId = ++compactSeq
  activeCompactId = startedId
  let figures: { before?: number; after?: number; done?: boolean } = {}
  try {
    const messages = await $.session.messages()
    const result = await $.session.compact({ instructions: preserveOf(messages) })
    if (result.skip !== undefined) $.ui.toast(`Not compacted: ${result.skip}`)
    else {
      const l = await read($, live)
      const before = result.tokensBefore ?? l.snapshot?.tokens
      const after = afterOf(result.tokensAfter, result.messages, l)
      figures = { before, after, done: true }
      await recordCompaction($, { seenKey: 'compactSeen', id: startedId, before, after, preferAfter: true })
      await remember($, messages, result.messages)
      $.ui.toast(before !== undefined && after !== undefined ? `Compacted ${fmt(before)} → ${fmt(after)}; decisions and changed files kept` : 'Compacted')
    }
  } catch (err) {
    // The desktop app runs a headless session, where compaction only exists as a
    // /compact command. Run it as if typed; the hook below adds the keep-list.
    if (/headless/i.test(reasonOf(err))) {
      if (activeCompactId === startedId) activeCompactId = null
      try {
        $.ui.toast('Compacting with the keep-list…')
        await $.command.run({ command: 'compact' })
      } catch (err2) {
        await $.ui.copy({ text: '/compact' }).catch(() => undefined)
        $.ui.toast(`Could not compact from the pane: ${reasonOf(err2)}. Type /compact (copied).`, { timeoutMs: 10_000 })
      }
    } else $.ui.toast(`Compaction failed: ${reasonOf(err)}`, { timeoutMs: 10_000 })
  } finally {
    if (activeCompactId === startedId) activeCompactId = null
    await update($, compacting, () => false)
  }
}

// The note goes in the project, so it keeps itself out of git, and the one
// before it is kept beside it
const handoff = async ($: EngineInterface): Promise<string> => {
  const messages = await $.session.messages()
  const note = handoffOf(messages, stamp(await $.clock.now()), await memoOf($))
  const prev = await $.fs.read(HANDOFF).catch(() => undefined)
  await $.fs.write(HANDOFF, note)
  if (typeof prev === 'string' && prev.trim() && prev !== note) await $.fs.write(HANDOFF_PREV, prev).catch(() => undefined)
  if (!(await $.fs.exists(HANDOFF_IGNORE).catch(() => true))) {
    await $.fs.write(HANDOFF_IGNORE, '# Written by cc-side-context: handoff notes hold your prompts, so they stay out of git\n*\n').catch(() => undefined)
  }
  await $.ui.copy({ text: RESUME }).catch(() => undefined)
  return `Handoff written to ${HANDOFF}. Run /clear, then paste (copied): ${RESUME}`
}

// A toast is one line: the path and the copied line do not fit, the step does
const handoffPressed = async ($: EngineInterface) => {
  try {
    await handoff($)
    $.ui.toast('Handoff saved · /clear, then paste (copied)', { timeoutMs: 10_000 })
  } catch (err) {
    $.ui.toast(`Could not write the handoff: ${reasonOf(err)}`, { timeoutMs: 10_000 })
  }
}

// Every half minute: the cache countdown moves, a cache gone cold gets one
// warning, and a pane still without figures is measured again
const onTick = async ($: EngineInterface, options: PluginOptions) => {
  const open = await isOpen($)
  // A settings file edited mid-session moves the countdown with it
  await readPin($).catch(() => undefined)
  const l = await read($, live)
  const now = await $.clock.now()
  // A closed pane has no countdown to move
  if (open) await update($, tick, () => now)
  const snap = l.snapshot
  if (!snap) {
    if (open) remeasure($)
    else if (stripShown) void readSoon($, false)
    return
  }
  const at = l.lastReply
  if (at === null || snap.tokens < COLD_FLOOR) return
  const end = cacheEndOf(l, options)
  if (end === null || now < end || l.warned.cold) return
  await patch($, x => ({ warned: { ...x.warned, cold: true }, stats: { ...x.stats, colds: x.stats.colds + 1 } }))
  $.ui.toast(`Prompt cache expired: your next message re-sends ${fmt(snap.tokens)} tokens uncached. A handoff and /clear is cheaper.`, {
    timeoutMs: 10_000,
  })
}

// Opening a drawing with no figures yet (a resumed or cleared conversation)
// measures once; the write redraws it
let measuring = false
const measureOnce = async ($: EngineInterface) => {
  if (measuring) return
  measuring = true
  try {
    await refresh($, 'summary')
    await scan($)
  } finally {
    measuring = false
  }
}

// The desktop app draws the pane in a proportional font, where glyphs run
// wider than the cells the layout counts; asked once, it does not change
let desktop: Promise<boolean> | undefined
const isDesktop = ($: EngineInterface) =>
  (desktop ??= $.env
    .get('CLAUDE_CODE_ENTRYPOINT')
    .then(v => v === 'claude-desktop')
    .catch(() => false))

export const register: Register = (on, options) => {
  const quality = typeof options.qualityBudget === 'number' && options.qualityBudget >= 0 ? options.qualityBudget : QUALITY
  const smartCompact = options.smartCompact !== false

  on('session.start', async ($, e, next) => {
    await $.command.register({
      name: 'side-context',
      description: 'Live context pane: toggle it, compact with a keep-list, write a handoff, or share session stats',
      argumentHint: '[on|off|full|compact|handoff|stats|guards [clear]]',
    })
    await loadGuards($).catch(() => undefined)
    await readPin($).catch(() => undefined)
    isRunning = false
    // The terminal docks the pane; everywhere else the strip above the prompt
    // shows the context, and the pane opens from it
    if (e.surface === 'terminal' && !(await isDesktop($))) void open($)
    remeasure($)
    $.clock.every(30_000, () => void onTick($, options).catch(() => undefined))

    return next(e)
  })

  // A conversation that replaced the last one (/clear, /resume) starts the
  // running figures over and is measured at once, not at its first reply
  on('session.end', async ($, e, next) => {
    if (e.reason === 'clear' || e.reason === 'resume') await restart($)
    return next(e)
  })

  on('command.run', { command: 'side-context' }, async ($, e) => {
    const arg = e.args.trim().toLowerCase().replace(/\s+/g, ' ')

    // A command holds the turn it runs in and compacting under it is refused,
    // so the compaction starts once the command has answered
    if (arg === 'compact') {
      $.clock.after(250, () => void compact($))
      return { text: 'Compacting with the keep-list (goal, rules, changed files, decisions, next step)…' }
    }
    if (arg === 'handoff') {
      try {
        return { text: await handoff($) }
      } catch (err) {
        return { text: `Could not write the handoff: ${reasonOf(err)}` }
      }
    }
    if (arg === 'stats') {
      const text = await statsOf($)
      await $.ui.copy({ text }).catch(() => undefined)
      return { text: `${text}\n\n(copied)` }
    }
    if (arg === 'guards clear') {
      await saveGuards($, () => [])
      return { text: 'Guards cleared for this project.' }
    }
    if (arg === 'guards') {
      const gs = await read($, guards)
      return {
        text:
          gs.length === 0
            ? 'No guards in this project. Press x in the pane to guard the biggest context eater.'
            : [
                'Guards in this project:',
                ...gs.map(g => `- ${g.tool} ${g.label} (~${fmt(g.tokens)})${g.hits ? ` · sent back ${g.hits}×` : ''}`),
                '',
                'A guard left unused for 30 days is dropped. /side-context guards clear removes them all.',
              ].join('\n'),
      }
    }
    if (arg === 'help' || arg === '?') {
      return {
        text: [
          '/side-context            toggle the pane',
          '/side-context on|off     show or hide it',
          '/side-context full       show it with an exact count (token-count API)',
          '/side-context compact    compact, keeping goal, rules, files, decisions, next step',
          '/side-context handoff    write .claude/side-context/handoff.md for a fresh session',
          '/side-context stats      a shareable summary of this session (copied)',
          '/side-context guards     list the guards in this project; "guards clear" removes them',
        ].join('\n'),
      }
    }

    const known = ['', 'on', 'show', 'off', 'hide', 'full']
    if (!known.includes(arg)) return { text: `Unknown option "${arg}". /side-context help lists them.` }

    const shown = (await paneOf($))?.isShown === true
    if (arg === 'off' || arg === 'hide' || (arg === '' && shown)) {
      await hide($)
      return { text: 'Context pane hidden. /side-context brings it back.' }
    }
    await show($)
    if (arg === 'full') await refresh($, 'full')

    return { text: 'Context pane shown.' }
  })

  // Observe only: the fill lands now, the breakdown is read in the background
  // so the engine never waits on it
  on('session.measure', async ($, e, next) => {
    if (e.changed.includes('context')) {
      const tokens = e.context.tokens
      const prev = await read($, live)
      const stale = tokens !== undefined && prev.compacted !== undefined && isStaleFill(tokens, prev.compacted)
      if (tokens !== undefined && !stale) {
        fillSeq++
        await patch($, l => ({ ...filled(l, e.context), history: [...l.history, tokens].slice(-HISTORY) }))
      }
      if (await isOpen($)) {
        // The grid stands for /context, so it keeps /context's own count, taken
        // again now and then; the list is redrawn from the free estimate
        const l = await read($, live)
        const now = await $.clock.now()
        if (!(await read($, storage))) void refresh($, 'summary').catch(() => undefined)
        else if (l.exactAt === null || now - l.exactAt >= EXACT_EVERY) void refresh($, 'full').catch(() => undefined)
      } else if (stripShown) {
        void readSoon($, false)
      }

      // One warning on crossing the quality budget, again only after dropping back
      const l = await read($, live)
      const limit = l.snapshot?.compactAt ?? l.snapshot?.window ?? e.context.window
      if (tokens !== undefined && !stale && quality > 0 && quality < limit) {
        const over = tokens >= quality
        if (over && !l.warned.quality) {
          $.ui.toast(`Context passed ${fmt(quality)}, the quality limit: long conversations start losing early details. Compact keeps your decisions; a handoff starts fresh.`, {
            timeoutMs: 10_000,
          })
        }
        if (over !== l.warned.quality) await patch($, x => ({ warned: { ...x.warned, quality: over } }))
      }
    }
    if ((e.changed as readonly string[]).includes('promptCache')) await patch($, () => cacheOf(e))
    if (e.changed.includes('rateLimits') || e.changed.includes('cost')) {
      await patch($, l => ({
        snapshot:
          l.snapshot === null
            ? null
            : { ...l.snapshot, limits: e.rateLimits.map(r => ({ kind: r.kind, percent: r.percentUsed, resetsAt: r.resetsAt })), cost: e.cost?.usd ?? l.snapshot.cost },
      }))
    }

    return next(e)
  })

  // Remembers where this session's transcript is, for the resume list. A
  // resumed conversation is in place by now, where session.end saw the old
  // one: the figures start over from it, its fill and its cache age taken
  // from the transcript until its first response reports its own
  on('classic.SessionStart', async ($, e, next) => {
    const path = (e as { transcript_path?: unknown }).transcript_path
    // C:\Users\me\.claude\projects\… on Windows
    const cut = typeof path === 'string' ? Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\')) : -1
    if (typeof path === 'string' && cut > 0) transcriptDir = path.slice(0, cut)
    if (e.source === 'resume' || e.source === 'fork' || e.source === 'clear') {
      const tokens = typeof e.context_tokens === 'number' && e.context_tokens > 0 ? e.context_tokens : null
      const since = typeof e.seconds_since_last_response === 'number' ? e.seconds_since_last_response : undefined
      const now = await $.clock.now()
      await restart($, {
        seed: tokens,
        last: tokens,
        history: tokens === null ? [] : [tokens],
        lastReply: since === undefined ? null : now - since * 1000,
        warned: { ...FRESH.warned, cold: e.prompt_cache_likely_expired === true },
      })
      settle($)
    } else if (e.source === 'compact') {
      isRunning = false
      await update($, compacting, () => false)
      const l = await read($, live)
      const raw = typeof e.context_tokens === 'number' && e.context_tokens > 0 ? e.context_tokens : undefined
      const msgs = raw === undefined ? await $.session.messages().catch(() => []) : []
      const after = raw !== undefined ? wholeOf(raw, setupOf(l.snapshot)) : afterOf(undefined, msgs, l)
      await recordCompaction($, { seenKey: 'startSeen', id: activeCompactId, before: l.snapshot?.tokens, after })
      remeasure($)
    }
    return next(e)
  }).catch(($, e, next) => next(e))

  // Runs once a compaction's new conversation is installed: catches desktop or
  // headless compactions whose session.compact hook returned before the new
  // transcript was in place (or without tokensAfter)
  on('classic.PostCompact', async ($, e, next) => {
    isRunning = false
    await update($, compacting, () => false)
    const l = await read($, live)
    const summary = typeof e.compact_summary === 'string' && e.compact_summary.length > 0 ? Math.round(estimate(e.compact_summary) * l.scale) : undefined
    const msgs = summary === undefined ? await $.session.messages().catch(() => []) : []
    const after = summary !== undefined ? wholeOf(summary, setupOf(l.snapshot)) : afterOf(undefined, msgs, l)
    await recordCompaction($, { seenKey: 'postSeen', id: activeCompactId, before: l.snapshot?.tokens, after })
    remeasure($)
    return next(e)
  }).catch(($, e, next) => next(e))

  // A model switch changes the window, auto-compact threshold and invalidates
  // the previous model's prompt cache
  on('classic.PostModelSwitch', async ($, e, next) => {
    if (e.source !== 'resume' && e.from_model !== e.to_model) {
      fillSeq++
      await patch($, l => ({ lastReply: null, promptCache: undefined, cacheStale: true, warned: { ...l.warned, cold: false } }))
      remeasure($)
    }
    return next(e)
  }).catch(($, e, next) => next(e))

  // Settings edited mid-session (/autocompact, promptCacheTtl, MCP/skills)
  on('classic.ConfigChange', async ($, e, next) => {
    await readPin($).catch(() => undefined)
    remeasure($)
    return next(e)
  }).catch(($, e, next) => next(e))

  // A turn cut short by Esc or an API error never reaches turn.complete
  on('classic.Interrupt', async ($, e, next) => {
    isRunning = false
    if (e.reason === 'rewind') remeasure($)
    return next(e)
  }).catch(($, e, next) => next(e))

  on('classic.StopFailure', async ($, e, next) => {
    isRunning = false
    return next(e)
  }).catch(($, e, next) => next(e))

  // A rewind swaps the transcript to an earlier point without session.end
  on('session.load', async ($, e, next) => {
    const result = await next(e)
    if (result.skip === undefined && e.messages !== undefined) {
      const l = await read($, live)
      const after = e.messages.length === 0 ? setupOf(l.snapshot) : afterOf(undefined, e.messages, l)
      await settle($, l.snapshot?.tokens, after, 'rewind')
    }
    return result
  }).catch(($, e, next) => next(e))

  // The first message ends the chance to resume: the button goes, and a list
  // still open closes
  on('prompt.submit', async ($, e, next) => {
    if ((await read($, live)).fresh !== false) await patch($, () => ({ fresh: false }))
    await closePicker($)
    return next(e)
  }).catch(($, e, next) => next(e))

  // A turn's growth counts from where the context stood as it began, whatever
  // measures in between (a rate-limit window moving, the session's first);
  // the last turn's leaves the bar's end as this one starts
  on('turn.start', async ($, e, next) => {
    isRunning = true
    await patch($, l => ({ last: l.snapshot?.tokens ?? l.last, delta: 0 }))
    return next(e)
  }).catch(($, e, next) => next(e))

  // Each response of the main thread moves the pane, not only the turn's end;
  // the stream passes through untouched and nothing waits on the reading
  on('turn.step', async function* ($, e, next) {
    const result = yield* next(e)
    if (!e.agentId && result.usage !== null) void stepped($).catch(() => undefined)
    return result
  })

  on('turn.complete', async ($, e, next) => {
    if (!e.agentId) {
      isRunning = false
      const at = await $.clock.now()
      await patch($, l => ({ lastReply: at, cacheStale: undefined, warned: { ...l.warned, cold: false } }))
      await update($, tick, () => at)
      if (await isOpen($)) void scan($).catch(() => undefined)
    }
    return next(e)
  })

  // Every compaction, auto and /compact alike, keeps what a summary tends to
  // drop: the person's own rules, the files changed, the decisions, the next step
  on('session.compact', async ($, e, next) => {
    const isOurs = (e.instructions ?? '').includes(PRESERVE_MARK)
    const track = e.trigger !== 'precompute' && !e.agentId && !isOurs
    const instructions = smartCompact && !isOurs && e.messages.length > 0 ? [e.instructions, preserveOf(e.messages)].filter(Boolean).join('\n\n') : e.instructions
    const startedId = track ? ++compactSeq : null
    if (track) {
      activeCompactId = startedId
      await update($, compacting, () => true)
    }
    try {
      const result = await next({ ...e, instructions })
      // The pane's own compaction counts itself once it has the figures
      if (e.trigger !== 'precompute' && !e.agentId && result.skip === undefined) {
        const l = await read($, live)
        const before = result.tokensBefore ?? l.snapshot?.tokens
        const after = afterOf(result.tokensAfter, result.messages, l)
        // Nobody asked for this one: say so, or the meter's fall reads as a fault
        if (e.trigger === 'auto') $.ui.toast(autoCompactNote(l, before, after, smartCompact), { timeoutMs: 10_000 })
        await remember($, e.messages, result.messages).catch(() => undefined)
        if (!isOurs) {
          await recordCompaction($, { seenKey: 'compactSeen', id: startedId, before, after, preferAfter: true })
        }
      }
      return result
    } finally {
      if (track) {
        if (activeCompactId === startedId) activeCompactId = null
        await update($, compacting, () => false)
      }
    }
    // A failure here must never stop the compaction itself
  }).catch(($, e, next) => next(e))

  // A guarded call is sent back once with how to make it smaller; a guard
  // that fails lets the call through
  on('tool.call', { tool: 'Read' }, async ($, e, next) => {
    const deny = await guardCall($, { tool: 'Read', input: e as unknown as Record<string, unknown> })
    return deny ? { deny } : next(e)
  }).catch(($, e, next) => next(e))

  on('tool.call', { tool: 'Bash' }, async ($, e, next) => {
    const deny = await guardCall($, { tool: 'Bash', input: e as unknown as Record<string, unknown> })
    return deny ? { deny } : next(e)
  }).catch(($, e, next) => next(e))

  // Scrolling up from the pane's bottom lets go of the end (unfollowOffset)
  on('ui.scroll', { component: 'Pane', requestId: PANE }, async ($, e, next) => {
    const offset = unfollowOffset(e)
    return next(offset === e.offset ? e : { ...e, offset })
  })

  // The person's close mark
  on('ui.close', { id: PANE }, async ($, e, next) => {
    const result = await next(e)
    await update($, paneOpen, () => false)
    return result
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (e.props.hasSurvey) return next(e)
    stripShown = true
    const l = await read($, live)
    const snapshot = l.snapshot
    void (await read($, paneOpen))
    const isPaneOpen = await isOpen($)
    const surface = (await isDesktop($)) ? 'desktop' : e.surface
    // The terminal docks the pane beside the transcript, where it already
    // shows all the strip would: the strip waits until it is closed
    if (surface === 'terminal' && isPaneOpen) return next(e)
    if (!snapshot) void measureOnce($).catch(() => undefined)
    return drawStrip(
      $.ui.resolve(e),
      {
        snapshot,
        delta: l.delta,
        compacting: await read($, compacting),
        paneOpen: isPaneOpen,
        quality,
        columns: e.props.bodyColumns,
        surface,
        isRunning,
        now: await $.clock.now(),
      },
      {
        details: () => void toggle($).catch(() => undefined),
        compact: () => void compact($),
      },
    )
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const ui = $.ui.resolve(e)
    const l = await read($, live)
    const isStorage = await read($, storage)
    const data = {
      live: l,
      expanded: await read($, expanded),
      storage: isStorage,
      compacting: await read($, compacting),
      guards: await read($, guards),
      picker: await read($, picker),
      now: Math.max(await read($, tick), await $.clock.now()),
      columns: e.props.bodyColumns,
      desktop: await isDesktop($),
      surface: e.surface,
      rows: e.props.placement === 'dock' ? e.props.scroll?.bodyRows : undefined,
      // The page's room, whatever the placement: its footer stands on it
      bodyRows: e.props.scroll?.bodyRows,
      quality,
      cacheEnd: cacheEndOf(l, options),
      isRunning,
    }
    // Started once every read is in, so the figures it writes redraw the pane
    if (!l.snapshot) void measureOnce($).catch(() => undefined)
    // Every surface but the terminal lays the tree out as HTML, and gets the page's own layout
    const draw = data.desktop || e.surface !== 'terminal' ? drawWebPane : drawPane
    return draw(
      ui,
      data,
      {
        compact: () => void compact($),
        handoff: () => void handoffPressed($),
        guard: () => void guardPressed($, quality).catch(() => undefined),
        toggleExpanded: () => void update($, expanded, v => !v),
        toggleStorage: () => {
          void update($, storage, v => !v)
          // The grid is /context's, so it is drawn from /context's own count
          if (!isStorage) void refresh($, 'full').catch(() => undefined)
        },
        exact: () => void refresh($, 'full').catch(() => undefined),
        resume: () => void resumePressed($).catch(() => undefined),
        pick: (id: string) => void pick($, id),
      },
    )
  })
}
