import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register, ToolUseSummary } from 'claude-code'

import type { Guard, HandoffConfirm, Live, Picker, Subagent, SubagentsFold } from '../types'
import {
  type AgentsDeps,
  cycleAgent,
  focusAgent,
  getAgentRecord,
  guardAgentEater,
  hasActiveAgents,
  onAgentCompact,
  onAgentReport,
  onAgentSpawn,
  onAgentTurnComplete,
  onAgentTurnStart,
  onAgentTurnStep,
  onMainPromptSubmit,
  resetAgentsState,
  resolveEffectiveFocus,
  scanAgentEaters,
  syncAgentList,
  wrapUpAgent,
} from './agents'
import {
  HEAVY_TOOL_BADGE_FLOOR,
  PRESERVE_MARK,
  estimate,
  estimateOutput,
  findToolUse,
  fmt,
  guardHit,
  guardOf,
  isGuardTool,
  isGuarded,
  preserveOf,
  rawOf,
  targetOf,
} from './analysis'
import { cacheEndOf, cacheOf, cancelCacheAlarm, effectiveTtlMs, readPin, resetCacheAlarm, scheduleCacheAlarm } from './cache'
import {
  type CompactDeps,
  HISTORY,
  afterOf,
  autoCompactNote,
  compact,
  isStaleFill,
  recordCompaction,
  remember,
  settle,
  setupOf,
  wholeOf,
} from './compact'
import { type GuardsState, guardCall, guardPressed, guardSpecific, loadGuards } from './guards'
import { handoffPressed, readVcsContext, rotateHandoff } from './handoff'
import { bumpMetric, readMetrics } from './metrics'
import { runCommand } from './commands'
import { drawWebPane, unfollowOffset } from './pane-web'
import { drawPane } from './pane'
import {
  DEFAULT_SPILL_THRESHOLD,
  armAllowNextFull,
  getSpillRecord,
  maybeSpillResult,
  pruneSpills,
  resetSpillState,
  spillsForAgent,
} from './spill'
import {
  type SessionDeps,
  FRESH,
  closePicker,
  filled,
  findCachedToolUse,
  isOpen,
  isStripShown,
  markStripShown,
  measureOnce,
  noteTranscriptPath,
  onTick,
  open,
  pick,
  readSoon,
  refresh,
  remeasure,
  restart,
  resumePressed,
  scan,
  seq,
  stepped,
  toggle,
} from './session'
import { drawStrip } from './strip'
import { derivePromptHint, formatAgentContextTag } from './viewmodel'

export { fmt }
export { autoCompactNote, isStaleBreakdown, setupOf, wholeOf } from './compact'
export { cacheEndOf, pinOf } from './cache'
export { toSnapshot, windowOf } from './session'

const PANE = 'side-context'
// The grid view keeps /context's exact count, taken again at most this often
const EXACT_EVERY = 60_000
// The quality limit unless the person sets one: where long conversations start
// losing early details on a 1M window. A window that compacts sooner (400k)
// leaves it past auto-compact, so it is not drawn there
export const QUALITY = 400_000

const live = atom({ plugin: 'cc-side-context', key: 'live' } as const, FRESH)
const expanded = atom({ plugin: 'cc-side-context', key: 'expanded' } as const, false)
const storage = atom({ plugin: 'cc-side-context', key: 'storage' } as const, false)
const tick = atom({ plugin: 'cc-side-context', key: 'tick' } as const, 0)
const compacting = atom({ plugin: 'cc-side-context', key: 'compacting' } as const, false)
const guards = atom({ plugin: 'cc-side-context', key: 'guards' } as const, [])
const guardTargetIdx = atom({ plugin: 'cc-side-context', key: 'guardTargetIdx' } as const, 0)
const picker = atom({ plugin: 'cc-side-context', key: 'picker' } as const, { state: 'closed' } as Picker)
const handoffConfirm = atom({ plugin: 'cc-side-context', key: 'handoffConfirm' } as const, null as HandoffConfirm | null)
// Mirrors whether the pane is open, so the strip's button redraws when it changes
const paneOpen = atom({ plugin: 'cc-side-context', key: 'paneOpen' } as const, false)
const savedTokens = atom({ plugin: 'cc-side-context', key: 'savedTokens' } as const, 0)
const agents = atom({ plugin: 'cc-side-context', key: 'agents' } as const, [] as Subagent[])
const selectedAgentId = atom({ plugin: 'cc-side-context', key: 'selectedAgentId' } as const, null as string | null)
const agentGuardTargetIdx = atom({ plugin: 'cc-side-context', key: 'agentGuardTargetIdx' } as const, 0)
const agentExpanded = atom({ plugin: 'cc-side-context', key: 'agentExpanded' } as const, false)
const subagentsFold = atom({ plugin: 'cc-side-context', key: 'subagentsFold' } as const, 'auto' as SubagentsFold)

// Several figures change together: they land in one write, one redraw
const patch = ($: EngineInterface, fn: (l: Live) => Partial<Live>) => update($, live, l => ({ ...l, ...fn(l) }))

const sessionDepsOf = ($: EngineInterface): SessionDeps => ({
  getLive: () => read($, live),
  patch: async fn => {
    await patch($, fn)
  },
  setLive: async v => {
    await update($, live, () => v)
  },
  getPicker: () => read($, picker),
  setPicker: async p => {
    await update($, picker, () => p)
  },
  getStorage: () => read($, storage),
  setPaneOpen: async v => {
    await update($, paneOpen, () => v)
  },
  setTick: async n => {
    await update($, tick, () => n)
  },
  getGuards: () => read($, guards),
})

// Shared state the compaction module works through (register keeps the atoms
// and counters so its hooks stay in one place)
const compactDepsOf = ($: EngineInterface): CompactDeps => {
  const session = sessionDepsOf($)
  return {
    getLive: session.getLive,
    patch: session.patch,
    getCompacting: () => read($, compacting),
    setCompacting: async v => {
      await update($, compacting, () => v)
    },
    remeasure: () => remeasure($, sessionDepsOf($)),
    seq,
  }
}

const guardsOf = ($: EngineInterface): GuardsState => ({
  read: () => read($, guards),
  update: async fn => {
    await update($, guards, gs => fn(gs))
  },
})

const getLiveOf = ($: EngineInterface) => () => read($, live)

const agentsDepsOf = ($: EngineInterface): AgentsDeps => ({
  after: (ms, fn) => $.clock.after(ms, fn),
  getAgents: () => read($, agents),
  setAgents: async next => {
    await update($, agents, () => next)
  },
  getSelectedAgentId: () => read($, selectedAgentId),
  setSelectedAgentId: async id => {
    await update($, selectedAgentId, () => id)
  },
  setAgentGuardTargetIdx: async fn => {
    await update($, agentGuardTargetIdx, fn)
  },
  setAgentExpanded: async v => {
    await update($, agentExpanded, () => v)
  },
  setSubagentsFold: async fn => {
    await update($, subagentsFold, fn)
  },
  onFocusedComplete: id => {
    void scanAgentEaters($, id, agentsDepsOf($), true).catch(() => undefined)
  },
})

const resolveFocus = async ($: EngineInterface, viewAgentId: string | undefined): Promise<string | null> => {
  const selected = await read($, selectedAgentId)
  const { effectiveId, shouldClearSelected } = resolveEffectiveFocus(selected, viewAgentId)
  if (shouldClearSelected) await update($, selectedAgentId, () => null)
  return effectiveId
}

const MAX_SEEN = 200
const seenBadgeIds = new Set<string>()
const seenHintKeys = new Set<string>()
const resolvedToolUses = new Map<string, ToolUseSummary>()
let lastHintAction: 'open' | 'compact' | 'guard' | null = null

const rememberToolUse = (id: string, use: ToolUseSummary) => {
  if (resolvedToolUses.has(id)) resolvedToolUses.delete(id)
  else if (resolvedToolUses.size >= MAX_SEEN) {
    const oldest = resolvedToolUses.keys().next().value
    if (oldest !== undefined) resolvedToolUses.delete(oldest)
  }
  resolvedToolUses.set(id, use)
}

const rememberKey = (set: Set<string>, key: string): boolean => {
  if (set.has(key)) return false
  if (set.size >= MAX_SEEN) {
    const oldest = set.values().next().value
    if (oldest !== undefined) set.delete(oldest)
  }
  set.add(key)
  return true
}

const resetInlineState = () => {
  seenBadgeIds.clear()
  seenHintKeys.clear()
  resolvedToolUses.clear()
  lastHintAction = null
}

const acceptHint = ($: EngineInterface, action: 'open' | 'compact' | 'guard') => {
  if (lastHintAction !== action) return
  lastHintAction = null
  void bumpMetric($, 'hintsAccepted')
}

const syncSavedTokens = async ($: EngineInterface) => {
  const m = await readMetrics($)
  await update($, savedTokens, () => m.spilledTokensSaved + m.cacheRewriteTokensSaved)
}

const bumpSavedTokens = async ($: EngineInterface, delta: number) => {
  if (delta > 0) await update($, savedTokens, v => v + delta)
}

// The desktop app draws the pane in a proportional font, where glyphs run
// wider than the cells the layout counts; asked once, it does not change
let desktop: Promise<boolean> | undefined
let lastSurface = 'terminal'
const isDesktop = ($: EngineInterface) =>
  (desktop ??= $.env
    .get('CLAUDE_CODE_ENTRYPOINT')
    .then(v => v === 'claude-desktop')
    .catch(() => false))

const appendTextOf = (content: readonly { type: string; [field: string]: unknown }[]): string =>
  content
    .map(b => (b.type === 'text' && typeof b.text === 'string' ? b.text : ''))
    .filter(Boolean)
    .join('\n')

const isSkippedCompactCommand = (result: { text?: string; exitCode?: number }): boolean =>
  (typeof result.exitCode === 'number' && result.exitCode !== 0) ||
  (typeof result.text === 'string' &&
    /\b(nothing to compact|cannot compact|can't compact|compaction failed|failed to compact|error compacting|skipped|no messages)\b/i.test(result.text))

export const register: Register = (on, options) => {
  const quality = typeof options.qualityBudget === 'number' && options.qualityBudget >= 0 ? options.qualityBudget : QUALITY
  const smartCompact = options.smartCompact !== false
  const spillThreshold = typeof options.spillThreshold === 'number' && options.spillThreshold >= 0 ? options.spillThreshold : DEFAULT_SPILL_THRESHOLD

  on('session.start', async ($, e, next) => {
    lastSurface = e.surface ?? 'terminal'
    resetCacheAlarm()
    resetInlineState()
    resetSpillState()
    await resetAgentsState($, agentsDepsOf($))
    await update($, guardTargetIdx, () => 0)
    await update($, handoffConfirm, () => null)
    await $.command.register({
      name: 'side-context',
      description: 'Live context pane: toggle it, compact with a keep-list, write a handoff, or share session stats',
      argumentHint: '[on|off|full|compact|handoff [rotate]|stats|guard [1-5]|unguard <n|name>|guards [clear|export]|unspill|doctor]',
    })
    await loadGuards($, guardsOf($)).catch(() => undefined)
    await readPin($).catch(() => undefined)
    await syncSavedTokens($).catch(() => undefined)
    void pruneSpills($).catch(() => undefined)
    seq.isRunning = false
    // The terminal docks the pane; everywhere else the strip above the prompt
    // shows the context, and the pane opens from it
    if (e.surface === 'terminal' && !(await isDesktop($))) void open($, sessionDepsOf($))
    remeasure($, sessionDepsOf($))
    $.clock.every(30_000, () => void onTick($, options, sessionDepsOf($)).catch(() => undefined))
    $.clock.every(5_000, () => {
      if (!hasActiveAgents()) return
      void (async () => {
        if ((await isOpen($)) || isStripShown()) {
          await syncAgentList($, agentsDepsOf($))
        }
      })().catch(() => undefined)
    })

    return next(e)
  })

  // A conversation that replaced the last one (/clear, /resume) starts the
  // running figures over and is measured at once, not at its first reply
  on('session.end', async ($, e, next) => {
    await cancelCacheAlarm($)
    if (e.reason === 'clear' || e.reason === 'resume') {
      resetInlineState()
      resetSpillState()
      await resetAgentsState($, agentsDepsOf($))
      await update($, guardTargetIdx, () => 0)
      await update($, handoffConfirm, () => null)
      await restart($, sessionDepsOf($))
    }
    return next(e)
  })

  on('command.run', { command: 'side-context' }, ($, e) =>
    runCommand($, e.args, sessionDepsOf($), compactDepsOf($), guardsOf($), {
      quality,
      getGuardTargetIdx: () => read($, guardTargetIdx),
      resetGuardTargetIdx: async () => {
        await update($, guardTargetIdx, () => 0)
      },
      onAction: action => acceptHint($, action),
    }),
  )

  on('command.run', { command: 'compact' }, async ($, e, next) => {
    await cancelCacheAlarm($)
    const before = (await read($, live)).snapshot?.tokens
    const ownId = seq.activeCompactId === null
    const startedId = seq.activeCompactId ?? ++seq.compactSeq
    if (ownId) {
      seq.activeCompactId = startedId
      await update($, compacting, () => true)
    }
    try {
      const result = await next(e)
      const innerRecorded = (await read($, live)).compacted?.id === startedId
      if (innerRecorded || !isSkippedCompactCommand(result)) {
        const msgs = await $.session.messages().catch(() => [])
        const l = await read($, live)
        const after = afterOf(undefined, msgs, l)
        const rec = await recordCompaction(
          $,
          { seenKey: 'cmdSeen', id: startedId, before: before ?? l.snapshot?.tokens, after, markMetric: true },
          compactDepsOf($),
        )
        if (!rec.alreadyMetricBumped) await bumpMetric($, 'compactionsManual')
      }
      remeasure($, sessionDepsOf($))
      return result
    } finally {
      if (ownId) {
        if (seq.activeCompactId === startedId) seq.activeCompactId = null
        await update($, compacting, () => false)
      }
    }
  }).catch(($, e, next) => next(e))

  on('session.append', { door: ['compaction', 'notice'] }, async ($, e, next) => {
    const result = await next(e)
    if (e.agentId || (e.door === 'notice' && e.message.name !== 'compact_boundary')) return result
    await cancelCacheAlarm($)
    seq.isRunning = false
    await update($, compacting, () => false)
    const l = await read($, live)
    if (e.door === 'compaction') {
      const text = appendTextOf(e.message.content)
      const summary = text.length > 0 ? Math.round(estimate(text) * l.scale) : undefined
      const after = summary !== undefined ? wholeOf(summary, setupOf(l.snapshot)) : undefined
      await recordCompaction(
        $,
        { seenKey: 'appendSeen', id: seq.activeCompactId, before: l.snapshot?.tokens, after, preferAfter: after !== undefined },
        compactDepsOf($),
      )
    } else {
      await recordCompaction($, { seenKey: 'boundarySeen', id: seq.activeCompactId, before: l.snapshot?.tokens }, compactDepsOf($))
    }
    remeasure($, sessionDepsOf($))
    return result
  }).catch(($, e, next) => next(e))

  // Observe only: the fill lands now, the breakdown is read in the background
  // so the engine never waits on it
  on('session.measure', async ($, e, next) => {
    const deps = sessionDepsOf($)
    if (e.changed.includes('context')) {
      const tokens = e.context.tokens
      const prev = await read($, live)
      const stale = tokens !== undefined && prev.compacted !== undefined && isStaleFill(tokens, prev.compacted)
      if (tokens !== undefined && !stale) {
        seq.fillSeq++
        await patch($, l => ({ ...filled(l, e.context), history: [...l.history, tokens].slice(-HISTORY) }))
      }
      if (await isOpen($)) {
        // The grid stands for /context, so it keeps /context's own count, taken
        // again now and then; the list is redrawn from the free estimate
        const l = await read($, live)
        const now = await $.clock.now()
        if (!(await read($, storage))) void refresh($, deps, 'summary').catch(() => undefined)
        else if (l.exactAt === null || now - l.exactAt >= EXACT_EVERY) void refresh($, deps, 'full').catch(() => undefined)
      } else if (isStripShown()) {
        void readSoon($, deps, false)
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
    const deps = sessionDepsOf($)
    noteTranscriptPath((e as { transcript_path?: unknown }).transcript_path)
    if (e.source === 'resume' || e.source === 'fork' || e.source === 'clear') {
      await cancelCacheAlarm($)
      resetInlineState()
      resetSpillState()
      await resetAgentsState($, agentsDepsOf($))
      await update($, guardTargetIdx, () => 0)
      await update($, handoffConfirm, () => null)
      const tokens = typeof e.context_tokens === 'number' && e.context_tokens > 0 ? e.context_tokens : null
      const since = typeof e.seconds_since_last_response === 'number' ? e.seconds_since_last_response : undefined
      const now = await $.clock.now()
      await restart($, deps, {
        seed: tokens,
        last: tokens,
        history: tokens === null ? [] : [tokens],
        lastReply: since === undefined ? null : now - since * 1000,
        warned: { ...FRESH.warned, cold: e.prompt_cache_likely_expired === true },
      })
      settle($, compactDepsOf($))
    } else if (e.source === 'compact') {
      await cancelCacheAlarm($)
      seq.isRunning = false
      await update($, compacting, () => false)
      const l = await read($, live)
      const raw = typeof e.context_tokens === 'number' && e.context_tokens > 0 ? e.context_tokens : undefined
      const msgs = raw === undefined ? await $.session.messages().catch(() => []) : []
      const after = raw !== undefined ? wholeOf(raw, setupOf(l.snapshot)) : afterOf(undefined, msgs, l)
      await recordCompaction($, { seenKey: 'startSeen', id: seq.activeCompactId, before: l.snapshot?.tokens, after }, compactDepsOf($))
      remeasure($, deps)
    }
    return next(e)
  }).catch(($, e, next) => next(e))

  // Runs once a compaction's new conversation is installed: catches desktop or
  // headless compactions whose session.compact hook returned before the new
  // transcript was in place (or without tokensAfter)
  on('classic.PostCompact', async ($, e, next) => {
    await cancelCacheAlarm($)
    seq.isRunning = false
    await update($, compacting, () => false)
    const l = await read($, live)
    const summary = typeof e.compact_summary === 'string' && e.compact_summary.length > 0 ? Math.round(estimate(e.compact_summary) * l.scale) : undefined
    const msgs = summary === undefined ? await $.session.messages().catch(() => []) : []
    const after = summary !== undefined ? wholeOf(summary, setupOf(l.snapshot)) : afterOf(undefined, msgs, l)
    await recordCompaction(
      $,
      { seenKey: 'postSeen', id: seq.activeCompactId, before: l.snapshot?.tokens, after, preferAfter: summary !== undefined },
      compactDepsOf($),
    )
    remeasure($, sessionDepsOf($))
    return next(e)
  }).catch(($, e, next) => next(e))

  // A model switch changes the window, auto-compact threshold and invalidates
  // the previous model's prompt cache
  on('classic.PostModelSwitch', async ($, e, next) => {
    if (e.source !== 'resume' && e.from_model !== e.to_model) {
      await cancelCacheAlarm($)
      seq.fillSeq++
      await patch($, l => ({ lastReply: null, promptCache: undefined, cacheStale: true, warned: { ...l.warned, cold: false } }))
      remeasure($, sessionDepsOf($))
    }
    return next(e)
  }).catch(($, e, next) => next(e))

  // Settings edited mid-session (/autocompact, promptCacheTtl, MCP/skills)
  on('classic.ConfigChange', async ($, e, next) => {
    await readPin($).catch(() => undefined)
    remeasure($, sessionDepsOf($))
    return next(e)
  }).catch(($, e, next) => next(e))

  // A turn cut short by Esc or an API error never reaches turn.complete
  on('classic.Interrupt', async ($, e, next) => {
    seq.isRunning = false
    if (e.reason === 'rewind') remeasure($, sessionDepsOf($))
    return next(e)
  }).catch(($, e, next) => next(e))

  on('classic.StopFailure', async ($, e, next) => {
    seq.isRunning = false
    return next(e)
  }).catch(($, e, next) => next(e))

  // A rewind or resume swaps the transcript without session.end
  on('session.load', async ($, e, next) => {
    const result = await next(e)
    if (result.skip === undefined) {
      await cancelCacheAlarm($)
      if (e.messages !== undefined) {
        const l = await read($, live)
        const after = e.messages.length === 0 ? setupOf(l.snapshot) : afterOf(undefined, e.messages, l)
        await settle($, compactDepsOf($), l.snapshot?.tokens, after, 'rewind')
      }
    }
    return result
  }).catch(($, e, next) => next(e))

  // The first message ends the chance to resume: the button goes, and a list
  // still open closes
  on('prompt.submit', async ($, e, next) => {
    const cacheSaved = await cancelCacheAlarm($, { countSaved: true, now: await $.clock.now() })
    if (cacheSaved > 0) await bumpSavedTokens($, cacheSaved)
    if ((await read($, live)).fresh !== false) await patch($, () => ({ fresh: false }))
    await update($, handoffConfirm, () => null)
    await closePicker($, sessionDepsOf($))
    onMainPromptSubmit(agentsDepsOf($))
    if (!e.command && !(await read($, storage)) && ((await isOpen($)) || isStripShown())) {
      void refresh($, sessionDepsOf($), 'summary').catch(() => undefined)
    }
    return next(e)
  }).catch(($, e, next) => next(e))

  on('agent.spawn', async ($, e, next) => {
    const result = await next(e)
    if (result.agentId) {
      const [now, l] = await Promise.all([$.clock.now(), read($, live)])
      onAgentSpawn($, e, result, l.snapshot?.tokens ?? 0, agentsDepsOf($), now)
    }
    return result
  }).catch(($, e, next) => next(e))

  on('agent.report', async ($, e, next) => {
    onAgentReport(e, await $.clock.now(), agentsDepsOf($))
    return next(e)
  }).catch(($, e, next) => next(e))

  // A turn's growth counts from where the context stood as it began, whatever
  // measures in between (a rate-limit window moving, the session's first);
  // the last turn's leaves the bar's end as this one starts
  on('turn.start', async ($, e, next) => {
    if (!e.agentId) {
      await cancelCacheAlarm($)
      seq.isRunning = true
      await patch($, l => ({ last: l.snapshot?.tokens ?? l.last, delta: 0 }))
    } else {
      onAgentTurnStart(e.agentId, await $.clock.now(), agentsDepsOf($))
    }
    return next(e)
  }).catch(($, e, next) => next(e))

  // Each response of the main thread moves the pane, not only the turn's end;
  // the stream passes through untouched and nothing waits on the reading
  on('turn.step', async function* ($, e, next) {
    const result = yield* next(e)
    if (!e.agentId && result.stopReason === 'compaction') {
      void (async () => {
        const l = await read($, live)
        await recordCompaction($, { seenKey: 'stepSeen', id: seq.activeCompactId, before: l.snapshot?.tokens }, compactDepsOf($))
        remeasure($, sessionDepsOf($))
      })().catch(() => undefined)
    } else if (!e.agentId && result.usage !== null) {
      void stepped($, sessionDepsOf($)).catch(() => undefined)
    } else if (e.agentId) {
      const agentId = e.agentId
      void $.clock
        .now()
        .then(now => onAgentTurnStep(agentId, result, now, agentsDepsOf($)))
        .catch(() => undefined)
    }
    return result
  })

  on('turn.complete', async ($, e, next) => {
    if (!e.agentId) {
      seq.isRunning = false
      const at = await $.clock.now()
      await patch($, l => ({ lastReply: at, cacheStale: undefined, warned: { ...l.warned, cold: false } }))
      await update($, tick, () => at)
      if (await isOpen($)) void scan($, sessionDepsOf($)).catch(() => undefined)
      await scheduleCacheAlarm($, await read($, live), options, at, (await isDesktop($)) || lastSurface !== 'terminal')
    } else {
      onAgentTurnComplete(e.agentId, await $.clock.now(), agentsDepsOf($))
    }
    return next(e)
  })

  // Every compaction, auto and /compact alike, keeps what a summary tends to
  // drop: the person's own rules, the files changed, the decisions, the next step
  on('session.compact', async ($, e, next) => {
    const isOurs = (e.instructions ?? '').includes(PRESERVE_MARK)
    const track = e.trigger !== 'precompute' && !e.agentId && !isOurs
    if (e.trigger !== 'precompute' && !e.agentId) await cancelCacheAlarm($)
    const vcs = smartCompact && !isOurs && e.messages.length > 0 ? await readVcsContext($) : undefined
    const instructions = smartCompact && !isOurs && e.messages.length > 0 ? [e.instructions, preserveOf(e.messages, vcs)].filter(Boolean).join('\n\n') : e.instructions
    const ownId = track && seq.activeCompactId === null
    const startedId = track ? (seq.activeCompactId ?? ++seq.compactSeq) : null
    if (ownId) {
      seq.activeCompactId = startedId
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
        await remember($, e.messages, result.messages, compactDepsOf($)).catch(() => undefined)
        if (!isOurs) {
          const rec = await recordCompaction(
            $,
            {
              seenKey: 'compactSeen',
              id: startedId,
              before,
              after,
              preferAfter: true,
              exactAfter: result.tokensAfter !== undefined,
              markMetric: e.trigger === 'auto' || e.trigger === 'manual',
            },
            compactDepsOf($),
          )
          // Fail-open counters: an engine without a store loses only the figure
          if (!rec.alreadyMetricBumped) {
            if (e.trigger === 'auto') await bumpMetric($, 'compactionsAuto')
            else if (e.trigger === 'manual') await bumpMetric($, 'compactionsManual')
          }
        }
      } else if (e.trigger !== 'precompute' && e.agentId && result.skip === undefined) {
        onAgentCompact(e.agentId, result.tokensAfter, await $.clock.now(), agentsDepsOf($))
      }
      return result
    } finally {
      if (ownId) {
        if (seq.activeCompactId === startedId) seq.activeCompactId = null
        await update($, compacting, () => false)
      }
    }
    // A failure here must never stop the compaction itself
  }).catch(($, e, next) => next(e))

  // A guarded call is sent back once with how to make it smaller; a guard
  // that fails lets the call through
  on('tool.call', { tool: 'Read' }, async ($, e, next) => {
    const deny = await guardCall($, { tool: 'Read', input: e as unknown as Record<string, unknown>, agentId: e.agentId }, guardsOf($))
    return deny ? { deny } : next(e)
  }).catch(($, e, next) => next(e))

  on('tool.call', { tool: 'Bash' }, async ($, e, next) => {
    const deny = await guardCall($, { tool: 'Bash', input: e as unknown as Record<string, unknown>, agentId: e.agentId }, guardsOf($))
    return deny ? { deny } : next(e)
  }).catch(($, e, next) => next(e))

  on('tool.call', { tool: 'Grep' }, async ($, e, next) => {
    const deny = await guardCall($, { tool: 'Grep', input: e as unknown as Record<string, unknown>, agentId: e.agentId }, guardsOf($))
    return deny ? { deny } : next(e)
  }).catch(($, e, next) => next(e))

  on('tool.call', { tool: 'WebFetch' }, async ($, e, next) => {
    const deny = await guardCall($, { tool: 'WebFetch', input: e as unknown as Record<string, unknown>, agentId: e.agentId }, guardsOf($))
    return deny ? { deny } : next(e)
  }).catch(($, e, next) => next(e))

  on('tool.call', { tool: /^mcp__/ }, async ($, e, next) => {
    const tool = (e as unknown as { tool?: unknown }).tool
    if (typeof tool !== 'string') return next(e)
    const deny = await guardCall($, { tool, input: e as unknown as Record<string, unknown>, agentId: e.agentId }, guardsOf($))
    return deny ? { deny } : next(e)
  }).catch(($, e, next) => next(e))

  // Output firewall: spill oversized Bash, Grep, WebFetch, and MCP outputs to disk
  // and replace them with a deterministic head + errors + tail preview. Read/Edit/Write
  // are never intercepted.
  on('tool.run', { tool: 'Bash' }, async ($, e, next) => {
    const out = await next(e)
    try {
      return await maybeSpillResult($, 'Bash', e as { tool_use_id?: string; tool?: string; agentId?: string }, out, spillThreshold, delta => bumpSavedTokens($, delta))
    } catch {
      return out
    }
  }).catch(($, e, next) => next(e))

  on('tool.run', { tool: 'Grep' }, async ($, e, next) => {
    const out = await next(e)
    try {
      return await maybeSpillResult($, 'Grep', e as { tool_use_id?: string; tool?: string; agentId?: string }, out, spillThreshold, delta => bumpSavedTokens($, delta))
    } catch {
      return out
    }
  }).catch(($, e, next) => next(e))

  on('tool.run', { tool: 'WebFetch' }, async ($, e, next) => {
    const out = await next(e)
    try {
      return await maybeSpillResult($, 'WebFetch', e as { tool_use_id?: string; tool?: string; agentId?: string }, out, spillThreshold, delta => bumpSavedTokens($, delta))
    } catch {
      return out
    }
  }).catch(($, e, next) => next(e))

  on('tool.run', { tool: /^mcp__/ }, async ($, e, next) => {
    const out = await next(e)
    try {
      const tool = (e as unknown as { tool?: unknown }).tool
      if (typeof tool !== 'string') return out
      return await maybeSpillResult($, tool, e as { tool_use_id?: string; tool?: string; agentId?: string }, out, spillThreshold, delta => bumpSavedTokens($, delta))
    } catch {
      return out
    }
  }).catch(($, e, next) => next(e))

  // Quiet 1-line token badge under heavy tool results (5k+ tokens) and spilled outputs
  on('ui.render', { component: 'ToolResult' }, async ($, e, next) => {
    if (options.inlineBadges === false || e.props.isErrored || e.props.isExpanded) return next(e)
    const spilled = e.props.tool_use_id ? getSpillRecord(e.props.tool_use_id) : undefined
    if (spilled) {
      const { Box, Text, Button } = $.ui.resolve(e)
      const desktopNow = await isDesktop($)
      const isTerminal = e.surface === 'terminal' && !desktopNow
      return (
        <Box flexDirection="column">
          {await next(e)}
          <Box flexDirection="row" alignItems="center">
            <Text dimColor>{`  ↳ spilled ~${fmt(spilled.origTokens)} → ${fmt(spilled.keptTokens)} tok${spilled.savedTokens > 0 ? ` (saved ~${fmt(spilled.savedTokens)})` : ''} · ${spilled.path} · `}</Text>
            <Button
              key={`unspill-${e.props.tool_use_id}`}
              label="Allow full next"
              plain={isTerminal ? true : undefined}
              variant={!isTerminal ? 'secondary' : undefined}
              onPress={() => {
                armAllowNextFull()
                $.ui.toast('Next oversized tool output will pass through in full (one-shot)', { timeoutMs: 5_000 })
              }}
            />
          </Box>
        </Box>
      )
    }
    const tokens = estimateOutput(e.props.output)
    if (tokens < HEAVY_TOOL_BADGE_FLOOR) return next(e)
    const [l, gs, cwd, desktopNow] = await Promise.all([
      read($, live),
      read($, guards),
      $.session.cwd().catch(() => ''),
      isDesktop($),
    ])
    const snap = l.snapshot
    const conversation = snap?.rows.find(r => r.kind === 'used' && /^messages/i.test(r.name))
    const base = conversation && conversation.tokens > 0 ? conversation.tokens : (snap?.tokens ?? 0)
    const baseLabel = conversation && conversation.tokens > 0 ? 'of conversation' : 'of context'
    const share = base > 0 ? Math.min(100, Math.round((tokens / base) * 100)) : 0
    const shareText = share > 0 ? ` (${share}% ${baseLabel})` : ''
    let cand: Guard | undefined
    if (isGuardTool(e.props.tool) && e.props.tool_use_id) {
      const cached = findCachedToolUse(e.props.tool_use_id) ?? resolvedToolUses.get(e.props.tool_use_id)
      let use = cached && cached.tool === e.props.tool ? cached : undefined
      if (!use) {
        const found = findToolUse(await $.session.messages().catch(() => []), e.props.tool_use_id)
        if (found) {
          rememberToolUse(e.props.tool_use_id, found)
          if (found.tool === e.props.tool) use = found
        }
      }
      if (use && use.tool === e.props.tool) {
        const raw = rawOf(use)
        if (raw) {
          const maybe = guardOf({ tool: e.props.tool, target: targetOf(use, cwd), tokens, count: 1, raw })
          if (maybe && guardHit([maybe], use)) cand = maybe
        }
      }
    }
    if (e.props.tool_use_id && rememberKey(seenBadgeIds, e.props.tool_use_id)) void bumpMetric($, 'badgesShown')
    const { Box, Text, Button } = $.ui.resolve(e)
    const isTerminal = e.surface === 'terminal' && !desktopNow
    const prefix = `  ↳ ~${fmt(tokens)} tok${shareText}`
    return (
      <Box flexDirection="column">
        {await next(e)}
        {cand && isGuarded(gs, cand) ? (
          <Text dimColor>{`${prefix} · ✓ guarded`}</Text>
        ) : cand ? (
          <Box flexDirection="row" alignItems="center">
            <Text dimColor>{`${prefix} · `}</Text>
            <Button
              key={`guard-tr-${e.props.tool_use_id}`}
              label="Guard"
              plain={isTerminal ? true : undefined}
              variant={!isTerminal ? 'secondary' : undefined}
              onPress={() => void guardSpecific($, cand, guardsOf($)).catch(() => undefined)}
            />
          </Box>
        ) : (
          <Text dimColor>{prefix}</Text>
        )}
      </Box>
    )
  }).catch(($, e, next) => next(e))

  // Contextual Turn-0 setup audit, cold-cache warning & pane-closed hint tail on PromptHint
  on('ui.render', { component: 'PromptHint' }, async ($, e, next) => {
    if (options.inlineBadges === false || e.props.isDraft || e.props.isWorking) return next(e)
    const [l, gs, openNow, idx, tickNow, clockNow] = await Promise.all([
      read($, live),
      read($, guards),
      read($, paneOpen),
      read($, guardTargetIdx),
      read($, tick),
      $.clock.now(),
    ])
    const hint = derivePromptHint({
      live: l,
      guards: gs,
      quality,
      paneOpen: openNow,
      guardTargetIdx: idx,
      cacheEnd: cacheEndOf(l, options),
      now: Math.max(tickNow, clockNow),
    })
    if (!hint) return next(e)
    if (rememberKey(seenHintKeys, hint.key)) void bumpMetric($, 'hintsShown')
    lastHintAction = hint.action
    return next({ ...e, props: { ...e.props, tail: hint.tail } })
  }).catch(($, e, next) => next(e))

  // Scrolling up from the pane's bottom lets go of the end (unfollowOffset)
  on('ui.scroll', { component: 'Pane', requestId: PANE }, async ($, e, next) => {
    const offset = unfollowOffset(e)
    return next(offset === e.offset ? e : { ...e, offset })
  }).catch(($, e, next) => next(e))

  // The person's close mark
  on('ui.close', { id: PANE }, async ($, e, next) => {
    const result = await next(e)
    await update($, paneOpen, () => false)
    return result
  }).catch(($, e, next) => next(e))

  // Surface live subagent context in native Background tasks / agent rows
  on('ui.render', { component: 'AgentRow' }, ($, e, next) => {
    const rec = getAgentRecord(e.props.id)
    const tokens = Math.max(e.props.tokenCount ?? 0, rec?.tokens ?? 0)
    const window = e.props.contextWindowSize ?? rec?.window
    const tag = formatAgentContextTag({
      tokens,
      window,
      isFork: rec?.isFork,
      baseTokens: rec?.baseTokens,
      phase: e.props.status,
      reportTokens: rec?.reportTokens,
    })
    if (!tag || e.props.label.startsWith(`[${tag}]`)) return next(e)
    const nextLabel = e.props.label ? `[${tag}] ${e.props.label}` : `[${tag}]`
    return next({ ...e, props: { ...e.props, label: nextLabel } })
  }).catch(($, e, next) => next(e))

  // Surface live subagent context on subagent Spinner rows (leaves Main untouched)
  on('ui.render', { component: 'Spinner' }, ($, e, next) => {
    const rec = e.requestId ? getAgentRecord(e.requestId) : undefined
    if (!rec || rec.tokens <= 0) return next(e)
    const tag = formatAgentContextTag({
      tokens: rec.tokens,
      window: rec.window,
      isFork: rec.isFork,
      baseTokens: rec.baseTokens,
      phase: rec.phase,
    })
    if (!tag) return next(e)
    const base = e.props.suffix || '…'
    if (base.includes(tag)) return next(e)
    return next({ ...e, props: { ...e.props, suffix: `${base} · ${tag}` } })
  }).catch(($, e, next) => next(e))

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (e.props.hasSurvey) return next(e)
    const deps = sessionDepsOf($)
    markStripShown()
    const [l, isPaneOpen, agentList, focusedAgentId] = await Promise.all([
      read($, live),
      isOpen($),
      read($, agents),
      resolveFocus($, e.props.view?.agentId),
    ])
    void (await read($, paneOpen))
    const snapshot = l.snapshot
    const surface = (await isDesktop($)) ? 'desktop' : e.surface
    // The terminal docks the pane beside the transcript, where it already
    // shows all the strip would: the strip waits until it is closed — except
    // when viewing a subagent transcript, where the strip stays visible for it
    if (surface === 'terminal' && isPaneOpen && !e.props.view?.agentId) return next(e)
    if (!snapshot) void measureOnce($, deps).catch(() => undefined)
    const now = Math.max(await read($, tick), await $.clock.now())
    const aDeps = agentsDepsOf($)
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
        isRunning: seq.isRunning,
        now,
        fresh: l.fresh,
        inlineBadges: options.inlineBadges !== false,
        cacheEnd: cacheEndOf(l, options),
        cacheTtlMs: effectiveTtlMs(l, options),
        history: l.history,
        agents: agentList,
        focusedAgentId,
      },
      {
        details: () => {
          if (!isPaneOpen) acceptHint($, 'open')
          void toggle($, deps).catch(() => undefined)
        },
        compact: () => {
          acceptHint($, 'compact')
          void compact($, compactDepsOf($))
        },
        handoff: () => {
          void handoffPressed($, getLiveOf($), c => update($, handoffConfirm, () => c).then(() => undefined)).then(res => {
            if (res && !isPaneOpen) void open($, deps).catch(() => undefined)
          })
        },
        backToMain: () => void focusAgent($, null, aDeps).catch(() => undefined),
        wrapUpAgent: (id: string) => void wrapUpAgent($, id, aDeps).catch(() => undefined),
      },
    )
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const ui = $.ui.resolve(e)
    const deps = sessionDepsOf($)
    const aDeps = agentsDepsOf($)
    const [
      l,
      isStorage,
      targetIdx,
      agentTargetIdx,
      isExpanded,
      isAgentExpanded,
      gs,
      pkr,
      hc,
      saved,
      agentList,
      focusedAgentId,
      foldNow,
      tickNow,
      clockNow,
      desktopNow,
    ] = await Promise.all([
      read($, live),
      read($, storage),
      read($, guardTargetIdx),
      read($, agentGuardTargetIdx),
      read($, expanded),
      read($, agentExpanded),
      read($, guards),
      read($, picker),
      read($, handoffConfirm),
      read($, savedTokens),
      read($, agents),
      resolveFocus($, e.props.view?.agentId),
      read($, subagentsFold),
      read($, tick),
      $.clock.now(),
      isDesktop($),
    ])
    const now = Math.max(tickNow, clockNow)
    if (focusedAgentId) {
      const rec = getAgentRecord(focusedAgentId)
      if (!rec || rec.window === undefined) void syncAgentList($, aDeps, false).catch(() => undefined)
      void scanAgentEaters($, focusedAgentId, aDeps).catch(() => undefined)
    }
    const data = {
      live: l,
      expanded: isExpanded,
      storage: isStorage,
      compacting: await read($, compacting),
      guards: gs,
      guardTargetIdx: targetIdx,
      picker: pkr,
      handoffConfirm: hc,
      now,
      columns: e.props.bodyColumns,
      desktop: desktopNow,
      surface: e.surface,
      rows: e.props.placement === 'dock' ? e.props.scroll?.bodyRows : undefined,
      // The page's room, whatever the placement: its footer stands on it
      bodyRows: e.props.scroll?.bodyRows,
      placement: e.props.placement,
      quality,
      cacheEnd: cacheEndOf(l, options),
      isRunning: seq.isRunning,
      savedTokens: saved,
      agents: agentList,
      focusedAgentId,
      agentGuardTargetIdx: agentTargetIdx,
      agentExpanded: isAgentExpanded,
      agentSpills: focusedAgentId ? spillsForAgent(focusedAgentId) : undefined,
      subagentsFold: foldNow,
    }
    // Started once every read is in, so the figures it writes redraw the pane
    if (!l.snapshot) void measureOnce($, deps).catch(() => undefined)
    // Every surface but the terminal lays the tree out as HTML, and gets the page's own layout
    const draw = data.desktop || e.surface !== 'terminal' ? drawWebPane : drawPane
    return draw(
      ui,
      data,
      {
        compact: () => {
          acceptHint($, 'compact')
          void compact($, compactDepsOf($))
        },
        handoff: () => void handoffPressed($, getLiveOf($), c => update($, handoffConfirm, () => c).then(() => undefined)),
        confirmHandoffFresh: () => {
          void (async () => {
            const pending = await read($, handoffConfirm)
            await update($, handoffConfirm, () => null)
            if (pending) await rotateHandoff($, pending)
          })().catch(() => undefined)
        },
        cancelHandoffConfirm: () => {
          void (async () => {
            const pending = await read($, handoffConfirm)
            await update($, handoffConfirm, () => null)
            $.ui.toast(
              pending?.isTemp ? `Handoff saved to ${pending.path} · /clear, then paste (copied)` : 'Handoff saved · /clear, then paste (copied)',
              { timeoutMs: 10_000 },
            )
          })().catch(() => undefined)
        },
        guard: () => {
          void guardPressed($, getLiveOf($), guardsOf($), quality, targetIdx)
            .then(didGuard => {
              if (!didGuard) return undefined
              acceptHint($, 'guard')
              return update($, guardTargetIdx, () => 0)
            })
            .catch(() => undefined)
        },
        cycleGuard: () => void update($, guardTargetIdx, i => i + 1),
        toggleExpanded: () => void update($, expanded, v => !v),
        toggleStorage: () => {
          void update($, storage, v => !v)
          // The grid is /context's, so it is drawn from /context's own count
          if (!isStorage) void refresh($, deps, 'full').catch(() => undefined)
        },
        exact: () => void refresh($, deps, 'full').catch(() => undefined),
        resume: () => void resumePressed($, deps).catch(() => undefined),
        pick: (id: string) => void pick($, deps, id),
        inspectAgent: (id: string) => void focusAgent($, id, aDeps).catch(() => undefined),
        cycleAgent: () => void cycleAgent($, focusedAgentId, now, isExpanded, aDeps).catch(() => undefined),
        backToMain: () => void focusAgent($, null, aDeps).catch(() => undefined),
        wrapUpAgent: (id: string) => void wrapUpAgent($, id, aDeps).catch(() => undefined),
        guardAgent: () => {
          if (focusedAgentId) void guardAgentEater($, focusedAgentId, guardsOf($), l.scale, agentTargetIdx, aDeps).catch(() => undefined)
        },
        cycleAgentGuard: () => void update($, agentGuardTargetIdx, i => i + 1),
        toggleAgentExpanded: () => void update($, agentExpanded, v => !v),
        toggleSubagentsFold: (currentlyOpen: boolean) => void update($, subagentsFold, () => (currentlyOpen ? 'closed' : 'open')),
      },
    )
  })
}
