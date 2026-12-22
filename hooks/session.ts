import type { EngineInterface, PluginOptions, SessionContextUsage, SessionMessage, SessionUsage } from 'claude-code'

import type { Guard, Legend, Live, Picker, Recent, Snapshot, Square } from '../types'
import {
  EaterIndex,
  eaterLabel,
  fmt,
  padWidth,
  projectSlug,
  reasonOf,
  requestsOf,
  titleOf,
  toolTokens,
  widthOf,
} from './analysis'
import { cacheEndOf, cacheOf, checkCacheAlarmOnTick, readPin } from './cache'
import { redactSafe } from './caps'
import { type CompactSeq, HISTORY, compactedSnapshot, isStaleBreakdown, isStaleFill, isUnheardCompaction, memoOf, setupIn, wholeOf } from './compact'
import { readMetrics } from './metrics'
import { glyphOf, scaled, top, TITLE } from './pane'

// The running figures and the engine-reading helpers the event router works
// through. Atoms stay in register.tsx; the router hands them in through these
// small dependency callbacks so this module never holds state of its own
// beyond its in-flight readings.
export type SessionDeps = {
  getLive: () => Promise<Live>
  patch: (fn: (l: Live) => Partial<Live>) => Promise<void>
  setLive: (v: Live) => Promise<void>
  getPicker: () => Promise<Picker>
  setPicker: (p: Picker) => Promise<void>
  getStorage: () => Promise<boolean>
  setPaneOpen: (v: boolean) => Promise<void>
  setTick: (n: number) => Promise<void>
  getGuards: () => Promise<Guard[]>
}

const PANE = 'side-context'
// Below this the cold-cache warning is not worth a toast
const COLD_FLOOR = 20_000
// Past sessions the resume list offers
const RECENT = 5
// How much of a transcript's start and end is read for its title
const PEEK = 256 * 1024

export const FRESH: Live = {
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

// Running figures shared with the compaction module
export const seq: CompactSeq = { fillSeq: 0, compactSeq: 0, activeCompactId: null, isRunning: false }

const percentOf = (tokens: number, window: number) => (window > 0 ? Math.round((tokens / window) * 100) : 0)

// The fill a response reported: the figure, how far the turn has grown it
// since it began, and the peak
export const filled = (l: Live, context: SessionContextUsage): Partial<Live> => {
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
export const findCachedToolUse = (id: string) => index.toolUseById(id)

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

export async function refresh($: EngineInterface, deps: SessionDeps, detail: Snapshot['detail']) {
  const gen = generation
  const fill = seq.fillSeq
  const usage = await $.session.usage({ breakdown: detail })
  const now = await $.clock.now()
  if (gen !== generation || fill !== seq.fillSeq) return
  const { seed, compacted, snapshot: prev } = await deps.getLive()
  const b = usage.context.breakdown
  const setup = setupIn(b?.categories ?? [])
  // Until its first response a resumed conversation has no fill of its own:
  // the transcript's last one stands in, not the estimate, with the setup
  // put back where that figure is the conversation's alone
  const seeded = usage.context.tokens === undefined && seed !== null ? wholeOf(seed, setup) : undefined
  const context = seeded !== undefined ? { ...usage.context, tokens: seeded, percent: undefined } : usage.context
  let next: Snapshot
  const freshAfterCompact = compacted !== undefined && !isStaleBreakdown(b, compacted)
  const unhookedCompact = compacted === undefined && isUnheardCompaction(b, prev)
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
  } else if (unhookedCompact) {
    next = toSnapshot({ ...usage.context, tokens: undefined, percent: undefined }, detail, now, usage)
  } else {
    next = toSnapshot(context, detail, now, usage)
  }
  const scheduleRetry = compacted !== undefined && !freshAfterCompact && (compacted.retries ?? 0) < 2
  const scale = detail === 'full' ? scaleOf(next) : undefined
  if (gen !== generation || fill !== seq.fillSeq) return
  await deps.patch(l => {
    const compactPatch: Partial<Live> =
      l.compacted && freshAfterCompact
        ? {
            compacted: { ...l.compacted, after: next.tokens, retries: 0 },
            last: next.tokens,
            delta: l.compacted.before !== undefined ? next.tokens - l.compacted.before : 0,
            warned: { ...l.warned, quality: false },
            history: (
              l.compacted.after !== undefined && l.history.length > 0 && l.history[l.history.length - 1] === l.compacted.after
                ? [...l.history.slice(0, -1), next.tokens]
                : [...l.history, next.tokens]
            ).slice(-HISTORY),
          }
        : l.compacted && scheduleRetry
          ? { compacted: { ...l.compacted, retries: (l.compacted.retries ?? 0) + 1 } }
          : !l.compacted && unhookedCompact && prev !== null
            ? {
                compacted: { kind: 'compact' as const, before: prev.tokens, after: next.tokens, counted: true, at: now, retries: 0 },
                lastReply: null,
                promptCache: undefined,
                cacheStale: true,
                last: next.tokens,
                delta: next.tokens - prev.tokens,
                history: [...l.history, next.tokens].slice(-HISTORY),
                warned: { ...l.warned, quality: false, cold: false },
              }
            : {
                // The trend starts from the first reading, not from the first turn after it
                history: l.history.length === 0 && next.tokens > 0 ? [next.tokens] : l.history,
              }
    return {
      ...(l.cacheStale || unhookedCompact ? {} : cacheOf(usage)),
      // A seed made whole replaces itself where the figures took it as it was
      ...(seeded !== undefined && seed !== null && seeded !== seed
        ? {
            seed: seeded,
            last: l.last === seed ? seeded : l.last,
            history: l.history[l.history.length - 1] === seed ? [...l.history.slice(0, -1), seeded] : l.history,
          }
        : {}),
      snapshot: next,
      stats: {
        ...l.stats,
        peak: Math.max(l.stats.peak, next.tokens),
        compactions: l.stats.compactions + (!l.compacted && unhookedCompact ? 1 : 0),
      },
      ...compactPatch,
      ...(detail === 'full' ? { exactAt: now, ...(scale !== undefined ? { scale } : {}) } : {}),
    }
  })
  if (scheduleRetry) $.clock.after(1_500, () => remeasure($, deps))
}

// The tool results still in the conversation, biggest first
export async function scan($: EngineInterface, deps: SessionDeps, messages?: readonly SessionMessage[]) {
  const gen = generation
  const all = messages ?? (await $.session.messages())
  const cwd = await $.session.cwd().catch(() => '')
  if (gen !== generation) return
  index.update(all, cwd)
  const fresh = requestsOf(all).length === 0
  await deps.patch(() => ({ eaters: index.top(5), fresh }))
  if (!fresh) await closePicker($, deps)
}

// Both at once, in the background: a failed read leaves the last figures up.
// If the very first reading fails (e.g. desktop session still binding), retry
// once shortly rather than waiting for the 30s tick.
let retryScheduled = false
export function remeasure($: EngineInterface, deps: SessionDeps, detail: Snapshot['detail'] = 'summary') {
  void refresh($, deps, detail).catch(() => {
    void deps
      .getLive()
      .then(l => {
        if (retryScheduled || l.snapshot !== null) return
        retryScheduled = true
        $.clock.after(2_000, () => {
          retryScheduled = false
          void refresh($, deps, detail).catch(() => undefined)
          void scan($, deps).catch(() => undefined)
        })
      })
      .catch(() => undefined)
  })
  void scan($, deps).catch(() => undefined)
}

// The strip above the prompt has drawn the meter: its parts come from the
// breakdown, which is read on while it shows, the pane closed or not
let stripShown = false
export const markStripShown = (): void => {
  stripShown = true
}
export const isStripShown = (): boolean => stripShown

// The breakdown and the eaters as a turn goes: one reading at a time, and
// the responses that land meanwhile fold into one more. The strip alone
// shows no eaters, so it reads the breakdown without them
let reading = false
let readAgain = false
let readEaters = false
let readSeq = 0
export async function readSoon($: EngineInterface, deps: SessionDeps, eaters = true) {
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
      await Promise.all([
        refresh($, deps, 'summary').catch(() => undefined),
        withEaters ? scan($, deps).catch(() => undefined) : undefined,
      ])
    } while (readAgain && readSeq === run)
  } finally {
    if (readSeq === run) reading = false
  }
}

// A main-thread response came back: session.measure waits for the turn's
// end, so a turn of many tool calls would hold the opening figures until
// then. The fill and the cache clock move now, the rest is read behind.
export async function stepped($: EngineInterface, deps: SessionDeps) {
  const usage = await $.session.usage()
  const at = await $.clock.now()
  const prev = await deps.getLive()
  const tokens = usage.context.tokens
  const stale = tokens !== undefined && prev.compacted !== undefined && isStaleFill(tokens, prev.compacted)
  if (tokens !== undefined && !stale) seq.fillSeq++
  // Each request rewrites the cache, so a long turn never lets it go cold
  await deps.patch(l => {
    const stillStale = tokens !== undefined && l.compacted !== undefined && isStaleFill(tokens, l.compacted)
    if (stillStale) return {}
    if (tokens === undefined) {
      if (l.cacheStale || l.compacted) return {}
      return { ...cacheOf(usage), lastReply: at, warned: { ...l.warned, cold: false } }
    }
    const prevAfter = l.compacted?.after
    const reconciledHistory =
      l.compacted !== undefined
        ? (prevAfter !== undefined && l.history.length > 0 && l.history[l.history.length - 1] === prevAfter
            ? [...l.history.slice(0, -1), tokens]
            : [...l.history, tokens]
          ).slice(-HISTORY)
        : l.history
    return {
      ...filled(l, usage.context),
      ...cacheOf(usage),
      cacheStale: undefined,
      lastReply: at,
      warned: { ...l.warned, cold: false },
      ...(l.compacted !== undefined ? { history: reconciledHistory } : {}),
    }
  })
  // The grid keeps /context's own count, recounted at most once a minute
  const open = await isOpen($)
  if (open && !(await deps.getStorage())) await readSoon($, deps)
  else if (!open && stripShown) await readSoon($, deps, false)
}

// The conversation was replaced: readings of the old one still in flight are
// dropped, and the figures start over (from what is known of the new one)
export async function restart($: EngineInterface, deps: SessionDeps, from: Partial<Live> = {}) {
  generation++
  seq.fillSeq++
  readSeq++
  reading = false
  readAgain = false
  readEaters = false
  measuring = false
  seq.isRunning = false
  await deps.setLive({ ...FRESH, ...from })
  await closePicker($, deps)
  remeasure($, deps)
}

// Resuming a past session, offered only before the first message: the list
// is this project's newest transcripts, and picking one runs /resume with it

export async function closePicker($: EngineInterface, deps: SessionDeps) {
  if ((await deps.getPicker()).state !== 'closed') await deps.setPicker({ state: 'closed' } as Picker)
}

// Where this project's transcripts are: the session's own when Claude Code
// said so at its start, else worked out from the config directory
let transcriptDir: string | null = null

export function noteTranscriptPath(path: unknown) {
  // C:\Users\me\.claude\projects\… on Windows
  const cut = typeof path === 'string' ? Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\')) : -1
  if (typeof path === 'string' && cut > 0) transcriptDir = path.slice(0, cut)
}

async function transcriptsOf($: EngineInterface): Promise<string | undefined> {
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
async function peek($: EngineInterface, path: string, size: number): Promise<{ head: string; tail: string }> {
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

async function recentSessions($: EngineInterface): Promise<Recent[]> {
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

export async function resumePressed($: EngineInterface, deps: SessionDeps) {
  if ((await deps.getPicker()).state !== 'closed') return closePicker($, deps)
  if ((await deps.getLive()).fresh !== true) return
  await deps.setPicker({ state: 'loading' } as Picker)
  try {
    const sessions = await recentSessions($)
    // A message sent while the list was read closes it
    if ((await deps.getPicker()).state === 'loading') await deps.setPicker({ state: 'open', sessions } as Picker)
  } catch (err) {
    await closePicker($, deps)
    $.ui.toast(`Could not list past sessions: ${reasonOf(err)}`, { timeoutMs: 8_000 })
  }
}

export async function pick($: EngineInterface, deps: SessionDeps, id: string) {
  await closePicker($, deps)
  if ((await deps.getLive()).fresh !== true) return
  try {
    await $.command.run({ command: 'resume', args: id })
  } catch (err) {
    $.ui.toast(`Could not resume: ${reasonOf(err)}. Try /resume ${id}`, { timeoutMs: 10_000 })
  }
}

export async function paneOf($: EngineInterface) {
  return (await $.ui.panes()).find(p => p.id === PANE)
}
export async function isOpen($: EngineInterface) {
  return (await paneOf($))?.isShown === true
}

// The strip learns of the pane opening and closing here, and of the person's
// own close mark from `ui.close`
export async function open($: EngineInterface, deps: SessionDeps) {
  await $.ui.open({ id: PANE, title: TITLE })
  await deps.setPaneOpen(true)
}

export async function show($: EngineInterface, deps: SessionDeps) {
  // A pane the engine still holds that the person no longer sees (its tab shut
  // by a mark that never reached the engine) is opened afresh, so the surface
  // seats it again rather than taking the open for one it already has
  const held = await paneOf($)
  if (held && !held.isShown) await $.ui.close({ id: PANE })
  await open($, deps)
  await refresh($, deps, 'summary')
  await scan($, deps)
}

// Hiding lasts for this session only: every new session opens the pane again
export async function hide($: EngineInterface, deps: SessionDeps) {
  await $.ui.close({ id: PANE })
  await deps.setPaneOpen(false)
}

// Details and a bare /side-context go by what the person sees, not by the last
// open or close the plugin heard
export async function toggle($: EngineInterface, deps: SessionDeps) {
  return (await paneOf($))?.isShown ? hide($, deps) : show($, deps)
}

// A report of the session short enough to paste anywhere
export async function statsOf($: EngineInterface, deps: SessionDeps): Promise<string> {
  const messages = await $.session.messages()
  await scan($, deps, messages).catch(() => undefined)
  const l = await deps.getLive()
  const snap = l.snapshot
  const gs = await deps.getGuards()
  const memo = await memoOf($, deps.getLive)
  const turns = requestsOf(messages, memo.summaries).length
  const output = Math.round(toolTokens(messages) * l.scale)
  const all = scaled(l)
  const best = all.slice(0, 3)
  const share = output > 0 ? Math.min(100, Math.round((best.reduce((sum, t) => sum + t.tokens, 0) / output) * 100)) : 0
  const width = Math.max(0, ...best.map(t => widthOf(eaterLabel(t))))
  const hits = gs.reduce((sum, g) => sum + (g.hits ?? 0), 0)
  const metrics = await readMetrics($)
  const savedParts = [
    ...(metrics.cacheRewriteTokensSaved > 0 ? [`~${fmt(metrics.cacheRewriteTokensSaved)} cache rewrites avoided`] : []),
    ...(metrics.spilledTokensSaved > 0 ? [`~${fmt(metrics.spilledTokensSaved)} spilled`] : []),
  ]
  const text = [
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
    ...(savedParts.length > 0 ? [`Saved (est.) ${savedParts.join(' · ')}`] : []),
    'github.com/bcanozgur/cc-side-context',
  ].join('\n')
  return redactSafe($, text)
}

// Every half minute: the cache countdown moves, a cache gone cold gets one
// warning, and a pane still without figures is measured again
export async function onTick($: EngineInterface, options: PluginOptions, deps: SessionDeps) {
  const open = await isOpen($)
  // A settings file edited mid-session moves the countdown with it
  await readPin($).catch(() => undefined)
  const l = await deps.getLive()
  const now = await $.clock.now()
  await checkCacheAlarmOnTick($, now).catch(() => undefined)
  // Keep cache countdown live while pane or strip is visible
  if (open || stripShown) await deps.setTick(now)
  const snap = l.snapshot
  if (!snap) {
    if (open) remeasure($, deps)
    else if (stripShown) void readSoon($, deps, false)
    return
  }
  if (l.compacted !== undefined && l.compacted.after === undefined && (open || stripShown)) remeasure($, deps)
  // A compaction no hook told of (the desktop app, a typed /compact or an auto
  // one between turns) shows only in the breakdown. Written over the figures
  // only when it is one, so an exact count stays up
  if (l.compacted === undefined && !seq.isRunning && (open || stripShown)) {
    const usage = await $.session.usage({ breakdown: 'summary' }).catch(() => undefined)
    if (isUnheardCompaction(usage?.context.breakdown, snap)) {
      remeasure($, deps)
      return
    }
  }
  const at = l.lastReply
  if (at === null || snap.tokens < COLD_FLOOR) return
  const end = cacheEndOf(l, options)
  if (end === null || now < end || l.warned.cold) return
  await deps.patch(x => ({ warned: { ...x.warned, cold: true }, stats: { ...x.stats, colds: x.stats.colds + 1 } }))
  $.ui.toast(`Prompt cache expired: your next message re-sends ${fmt(snap.tokens)} tokens uncached. A handoff and /clear is cheaper.`, {
    timeoutMs: 10_000,
  })
}

// Opening a drawing with no figures yet (a resumed or cleared conversation)
// measures once; the write redraws it
let measuring = false
export async function measureOnce($: EngineInterface, deps: SessionDeps) {
  if (measuring) return
  measuring = true
  const gen = generation
  try {
    await refresh($, deps, 'summary')
    await scan($, deps)
  } finally {
    if (gen === generation) measuring = false
  }
}
