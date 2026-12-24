import type { Snapshot, Subagent } from '../types'
import { fmt, limitName } from './analysis'
import { type Ui, barOf, budgetOf, statusOf } from './pane'
import { meterBox, tickOf } from './pane-web'
import {
  agentSnapshotOf,
  deriveAgentFocusView,
  deriveRunway,
  isQualityMark,
  deriveSubagentsView,
  deriveTurnZeroAudit,
  formatResetIn,
} from './viewmodel'

// The strip above the prompt: one row with the verdict, the fill and the room
// left, so the context can be watched without the pane taking a column. The
// pane stays one press away for the breakdown.

export type StripData = {
  snapshot: Snapshot | null
  // Tokens the latest turn added, a lighter stretch on the meter
  delta: number
  compacting: boolean
  // Whether the pane is open, so the button can close it again
  paneOpen: boolean
  quality: number
  columns: number
  surface: string
  // Whether a turn of the main thread is running, so the meter holds still
  isRunning: boolean
  now: number
  // Whether this conversation is fresh (for Turn-0 setup audit)
  fresh?: boolean | null
  // Whether inline bloat badges & Turn-0 audit hints are enabled
  inlineBadges?: boolean
  // When the prompt cache goes cold, or null before anything was cached
  cacheEnd?: number | null
  // Effective prompt-cache lifetime in ms (so 5m API caches only warn near expiry)
  cacheTtlMs?: number
  // Context history for short-runway warning pill
  history?: readonly number[]
  // Tracked subagents and focused subagent id (when user inspects an agent transcript)
  agents?: readonly Subagent[]
  focusedAgentId?: string | null
}

export type StripActions = {
  details: () => void
  compact: () => void
  handoff?: () => void
  backToMain?: () => void
  wrapUpAgent?: (id: string) => void
}

// The terminal's bar: fills the free columns between the verdict, figures and buttons
const terminalCells = (columns: number, taken: number) => Math.max(16, Math.min(80, columns - taken))
// The page's meter: the pane's, the whole window with the limit marked, and
// room above and below the bar for the lens and the readout beside it.
// The lens is broader and stronger than the pane's: the bar is short
const METER = { BH: 16, H: 32 } as const
const LENS = { zoom: 5, tall: 1.8, width: 72 } as const
// Target SVG width in pixels, slightly >= the flex-grown bar width so the
// hover lens spans the full bar cleanly; quantized in 32px steps so minor
// figure changes mid-turn keep steadyMeter's cached frame stable.
const meterWidth = (columns: number, usedPx: number) =>
  Math.max(104, Math.min(800, Math.ceil((columns * 10 - usedPx) / 32) * 32))

export const drawStrip = (ui: Ui, d: StripData, actions: StripActions) => {
  const { Box, Text, Button } = ui
  const isWeb = d.surface !== 'terminal'
  const snap = d.snapshot
  // The terminal draws a bracketed button in the accent colour; there the
  // strip's buttons are quiet text, so the prompt under it stays the focus
  const details = (
    <Box key="details" flexShrink={0} marginLeft={isWeb ? 1 : 2}>
      {isWeb ? (
        <Button key="details" label={d.paneOpen ? 'Hide details' : 'Details'} variant="secondary" onPress={actions.details} />
      ) : (
        <Button key="details" label={d.paneOpen ? 'hide details' : 'details'} plain dimColor onPress={actions.details} />
      )}
    </Box>
  )

  const focusedAgent = d.focusedAgentId ? (d.agents ?? []).find(a => a.id === d.focusedAgentId) : undefined
  if (focusedAgent) {
    const fv = deriveAgentFocusView(
      focusedAgent,
      {
        live: { snapshot: snap, delta: d.delta, last: null, history: [], eaters: [], lastReply: null, warned: { cold: false, quality: false }, stats: { peak: 0, compactions: 0, colds: 0 }, scale: 1, exactAt: null, memo: { summaries: [] }, fresh: d.fresh ?? null, seed: null },
        expanded: false,
        storage: false,
        compacting: d.compacting,
        guards: [],
        picker: { state: 'closed' },
        now: d.now,
        columns: d.columns,
        surface: d.surface,
        quality: d.quality,
        cacheEnd: null,
      },
      isWeb ? 'web' : 'terminal',
    )
    const agentSnap = agentSnapshotOf(focusedAgent, fv)
    const canWrapUpBtn = fv.pct !== null && fv.pct >= 80 && fv.canWrapUp && actions.wrapUpAgent !== undefined
    const agentFigures = fv.noMetrics
      ? 'external pane · no metrics'
      : fv.room !== null && focusedAgent.window
        ? fv.room >= 0
          ? `${fmt(fv.room)} left of ${isWeb ? tickOf(focusedAgent.window) : fmt(focusedAgent.window)} own`
          : `${fmt(-fv.room)} over ${isWeb ? tickOf(focusedAgent.window) : fmt(focusedAgent.window)} own`
        : `${fmt(focusedAgent.tokens)} used`
    const isNarrowAgent = !isWeb && d.columns < 70
    const rule = (key: string) =>
      isWeb ? <Box key={key} flexShrink={0} width={0.15} height={1} marginX={1} backgroundColor="#80808059" /> : undefined

    const agentMeter = () => {
      if (fv.noMetrics || !focusedAgent.window || focusedAgent.window <= 0) return undefined
      if (isWeb) {
        const usedPx =
          80 +
          focusedAgent.name.length * 6.5 +
          agentFigures.length * 6.5 +
          (canWrapUpBtn ? 76 : 0) +
          (actions.backToMain ? 68 : 0) +
          (d.paneOpen ? 105 : 72)
        const W = meterWidth(d.columns, usedPx)
        return (
          <Box key="meter" width={0} flexGrow={1} flexShrink={1} minWidth={10} overflow="hidden">
            {meterBox(ui, {
              slot: 'strip',
              snap: agentSnap,
              delta: Math.max(0, focusedAgent.stepDelta),
              budget: focusedAgent.window,
              W,
              ...METER,
              lens: LENS,
              isFull: true,
              showTicks: false,
              alt: `${fv.pct ?? 0}% of ${fmt(focusedAgent.window)} own window`,
              turn: { isRunning: focusedAgent.phase === 'running' || focusedAgent.phase === 'waiting', now: d.now },
            })}
          </Box>
        )
      }
      const taken =
        4 +
        focusedAgent.name.length +
        4 +
        agentFigures.length +
        (canWrapUpBtn ? 9 : 0) +
        (actions.backToMain ? 6 : 0) +
        (d.paneOpen ? 14 : 9)
      const { runs } = barOf(agentSnap, {
        setupTokens: fv.inheritedTokens,
        change: Math.max(0, focusedAgent.stepDelta),
        budget: focusedAgent.window,
        cells: terminalCells(d.columns, taken),
        mark: '',
        markColor: fv.status.color,
      })
      return (
        <Box key="meter" flexShrink={0} marginX={1}>
          <Text wrap="truncate">
            {runs.map(r => (
              <Text color={r.color}>{r.glyph.repeat(r.count)}</Text>
            ))}
          </Text>
        </Box>
      )
    }

    return (
      <Box width="100%" justifyContent="space-between" alignItems="center">
        <Box flexGrow={1} flexShrink={1} minWidth={0} overflow="hidden" alignItems="center">
          <Text color={fv.status.color}>{'◆ '}</Text>
          <Box flexShrink={isWeb ? 0 : 1} minWidth={0}>
            <Text bold wrap="truncate-end">
              {focusedAgent.name}
            </Text>
          </Box>
          {fv.pct !== null && (
            <Box flexShrink={0} marginLeft={1}>
              <Text bold color={fv.pct >= 80 ? 'error' : fv.pct >= 50 ? 'warning' : undefined}>
                {`${fv.pct}%`}
              </Text>
            </Box>
          )}
          {!isNarrowAgent && !fv.noMetrics && focusedAgent.window && focusedAgent.window > 0 && rule('rule-meter')}
          {!isNarrowAgent && agentMeter()}
          {!isNarrowAgent && rule('rule-room')}
          {!isNarrowAgent && (
            <Box flexShrink={1} minWidth={0} overflow="hidden">
              <Text dimColor wrap="truncate-end">
                {agentFigures}
              </Text>
            </Box>
          )}
        </Box>
        <Box flexShrink={0} marginLeft={isWeb ? 1 : 0}>
          {canWrapUpBtn && (
            <Box key="wrap-up" marginLeft={1}>
              {isWeb ? (
                <Button key="wrap-up" label="Wrap up" variant="primary" onPress={() => actions.wrapUpAgent!(focusedAgent.id)} />
              ) : (
                <Button key="wrap-up" label="wrap up" plain onPress={() => actions.wrapUpAgent!(focusedAgent.id)} />
              )}
            </Box>
          )}
          {actions.backToMain && (
            <Box key="back-main" marginLeft={1}>
              {isWeb ? (
                <Button key="back-main" label="← Main" variant="secondary" onPress={actions.backToMain} />
              ) : (
                <Button key="back-main" label="main" plain dimColor onPress={actions.backToMain} />
              )}
            </Box>
          )}
          {details}
        </Box>
      </Box>
    )
  }

  if (!snap) {
    return (
      <Box width="100%" justifyContent="space-between" alignItems="center">
        <Text dimColor>Measuring context…</Text>
        {details}
      </Box>
    )
  }

  const budget = budgetOf(snap, d.quality)
  const status = statusOf(snap, d.quality, d.compacting)
  const share = Math.round((snap.tokens / Math.max(1, snap.window)) * 100)
  // Of the window, as the share beside it: two scales in one row read as a bug
  const room = snap.window - snap.tokens
  const canCompact = status.pressure >= 0.8 && !d.compacting

  const extras: { text: string; color?: 'warning' | 'error' }[] = []
  const warnMs = d.cacheTtlMs !== undefined && d.cacheTtlMs < 15 * 60_000 ? 90_000 : 5 * 60_000
  const hasCache = d.cacheEnd !== null && d.cacheEnd !== undefined && snap.tokens >= 20_000 && !d.isRunning
  const isCold = hasCache && d.now >= (d.cacheEnd as number)
  if (hasCache) {
    if (isCold) {
      extras.push({ text: isWeb ? 'cache cold' : 'cache cold · w handoff', color: 'warning' })
    } else if ((d.cacheEnd as number) - d.now <= warnMs) {
      extras.push({ text: `cache ${Math.max(1, Math.ceil(((d.cacheEnd as number) - d.now) / 60_000))}m`, color: 'warning' })
    }
  }
  const canHandoff = isCold && !d.compacting && actions.handoff !== undefined
  const hot = snap.limits.find(l => l.percent >= 80)
  if (hot) {
    const reset = formatResetIn(hot.resetsAt, d.now)
    extras.push({
      text: `${limitName(hot.kind)} ${Math.round(hot.percent)}%${reset ? ` · ${reset}` : ''}`,
      color: hot.percent >= 100 ? 'error' : 'warning',
    })
  }
  const runway = d.history ? deriveRunway(d.history, snap.compactAt ?? snap.window, snap.tokens) : undefined
  if (runway && runway.turnsLeft !== null && runway.turnsLeft > 0 && runway.turnsLeft <= 8) {
    extras.push({ text: `~${runway.turnsLeft} turns` })
  }
  const subagents = d.agents && d.agents.length > 0 ? deriveSubagentsView(d.agents, d.now, false) : undefined
  if (subagents?.hotAgent) {
    const n = subagents.activeCount
    extras.push({
      text: n > 1 ? `${n} agents · max ${subagents.hotAgent.pct}% own` : `1 agent · ${subagents.hotAgent.pct}% own`,
      color: subagents.hasFailed || (subagents.hotAgent.pct ?? 0) >= 100 ? 'error' : 'warning',
    })
  } else if (subagents?.hasFailed) {
    extras.push({
      text: subagents.activeCount > 0 ? `${subagents.activeCount} agents · failed` : 'agent failed',
      color: 'error',
    })
  }
  const extrasText = extras.map(x => ` · ${x.text}`).join('')

  const meter = () => {
    if (isWeb) {
      const usedPx =
        80 +
        status.text.length * 6.5 +
        (figures.length + extrasText.length) * 6.5 +
        (canCompact ? 76 : 0) +
        (canHandoff ? 76 : 0) +
        (d.paneOpen ? 105 : 72)
      const W = meterWidth(d.columns, usedPx)
      return (
        <Box key="meter" width={0} flexGrow={1} flexShrink={1} minWidth={10} overflow="hidden">
          {meterBox(ui, {
            slot: 'strip',
            snap,
            delta: d.delta,
            budget,
            W,
            ...METER,
            lens: LENS,
            isFull: true,
            showTicks: false,
            alt: `${share}% of the ${fmt(snap.window)} window in use${budget < snap.window ? `, ${isQualityMark(snap, budget) ? 'quality limit' : 'auto-compact'} at ${fmt(budget)}` : ''}`,
            turn: { isRunning: d.isRunning, now: d.now },
          })}
        </Box>
      )
    }
    const inUse = snap.rows.filter(r => r.kind === 'used')
    const setupTokens = inUse.filter(r => !/^messages/i.test(r.name)).reduce((sum, r) => sum + r.tokens, 0)
    const taken =
      2 +
      status.text.length +
      1 +
      `${share}%`.length +
      2 +
      figures.length +
      extrasText.length +
      (canCompact ? 8 : 0) +
      (canHandoff ? 8 : 0) +
      (d.paneOpen ? 14 : 9) +
      2
    const { runs } = barOf(snap, {
      setupTokens,
      change: d.delta,
      budget,
      cells: terminalCells(d.columns, taken),
      mark: '┃',
      markColor: status.color,
    })
    return (
      <Box key="meter" flexShrink={0} marginX={1}>
        <Text wrap="truncate">
          {runs.map(r => (
            <Text color={r.color}>{r.glyph.repeat(r.count)}</Text>
          ))}
        </Text>
      </Box>
    )
  }

  // What is left and of which window: 1M where it is 1M, 400k where
  // auto-compact runs on 400k
  const audit = d.inlineBadges !== false ? deriveTurnZeroAudit(snap, d.fresh ?? null) : null
  const auditNote = audit ? `Setup ${fmt(audit.setupTokens)} (${audit.topName} ${fmt(audit.topTokens)})` : undefined
  const baseFigures =
    room >= 0
      ? isWeb
        ? `${fmt(room)} left of ${tickOf(snap.window)}`
        : `${fmt(snap.tokens)} of ${fmt(snap.window)} · ${fmt(room)} left`
      : isWeb
        ? `${fmt(-room)} over ${tickOf(snap.window)}`
        : `${fmt(-room)} over ${fmt(snap.window)}`
  const figures = auditNote && (isWeb || d.columns >= 95) ? `${baseFigures} · ${auditNote}` : baseFigures
  // A narrow terminal keeps the verdict and the buttons, and drops the rest first
  const isNarrow = !isWeb && d.columns < 70
  // On the desktop a faint rule parts the verdict, the meter and the room
  // left, so the meter's figures are not read with the words beside them
  const rule = (key: string) =>
    isWeb ? <Box key={key} flexShrink={0} width={0.15} height={1} marginX={1} backgroundColor="#80808059" /> : undefined

  return (
    <Box width="100%" justifyContent="space-between" alignItems="center">
      <Box flexGrow={1} flexShrink={1} minWidth={0} overflow="hidden" alignItems="center">
        <Text color={status.color}>{'● '}</Text>
        <Box flexShrink={isWeb ? 0 : 1} minWidth={0}>
          <Text bold wrap="truncate-end">
            {status.text}
          </Text>
        </Box>
        <Box flexShrink={0} marginLeft={1}>
          <Text bold>{`${share}%`}</Text>
        </Box>
        {!isNarrow && rule('rule-meter')}
        {!isNarrow && meter()}
        {!isNarrow && rule('rule-room')}
        {!isNarrow && (
          <Box flexShrink={1} minWidth={0} overflow="hidden">
            {extras.length === 0 ? (
              <Text dimColor wrap="truncate-end">
                {figures}
              </Text>
            ) : (
              <Text dimColor wrap="truncate-end">
                {figures}
                {extras.map(x => (
                  <Text color={x.color} dimColor={x.color === undefined}>{` · ${x.text}`}</Text>
                ))}
              </Text>
            )}
          </Box>
        )}
      </Box>
      <Box flexShrink={0} marginLeft={isWeb ? 1 : 0}>
        {canCompact && (
          <Box key="compact" marginLeft={1}>
            {isWeb ? (
              <Button key="compact" label="Compact" variant="primary" onPress={actions.compact} />
            ) : (
              <Button key="compact" label="compact" plain onPress={actions.compact} />
            )}
          </Box>
        )}
        {canHandoff && (
          <Box key="handoff" marginLeft={1}>
            {isWeb ? (
              <Button key="handoff" label="Handoff" variant="secondary" onPress={actions.handoff!} />
            ) : (
              <Button key="handoff" label="handoff" plain dimColor onPress={actions.handoff!} />
            )}
          </Box>
        )}
        {details}
      </Box>
    </Box>
  )
}
