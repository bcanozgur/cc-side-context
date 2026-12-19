import type { Snapshot } from '../types'
import { fmt, limitName } from './analysis'
import { type Ui, barOf, budgetOf, statusOf } from './pane'
import { meterBox, tickOf } from './pane-web'
import { deriveRunway, deriveTurnZeroAudit, formatResetIn } from './viewmodel'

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
}

export type StripActions = {
  details: () => void
  compact: () => void
  handoff?: () => void
}

// The terminal's bar: the pane's, one row tall, a quarter of the row wide
const cellsOf = (columns: number) => Math.max(16, Math.min(40, Math.round(columns / 4)))
// The page's meter: the pane's, the whole window with the limit marked, and
// room above and below the bar for the lens and the readout beside it.
// The lens is broader and stronger than the pane's: the bar is short
const METER = { BH: 16, H: 32 } as const
const LENS = { zoom: 5, tall: 1.8, width: 72 } as const
// Its width in pixels, from the room the strip has: what the row's words and
// buttons leave of it, in cells some seven pixels wide at the least
const meterWidth = (columns: number, taken: number) => Math.max(84, Math.min(420, columns * 4, (columns - taken) * 7))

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
  const room = budget - snap.tokens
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
  const runway = d.history ? deriveRunway(d.history, budget, snap.tokens) : undefined
  if (runway && runway.turnsLeft !== null && runway.turnsLeft > 0 && runway.turnsLeft <= 8) {
    extras.push({ text: `~${runway.turnsLeft} turns` })
  }
  const extrasText = extras.map(x => ` · ${x.text}`).join('')

  const meter = () => {
    if (isWeb) {
      // The verdict and its share, the figures, the buttons, the gaps between
      const W = meterWidth(
        d.columns,
        status.text.length + 8 + 2 + figures.length + extrasText.length + 1 + (canCompact ? 12 : 0) + (canHandoff ? 11 : 0) + 18,
      )
      return (
        <Box flexShrink={0}>
          {meterBox(ui, {
            slot: 'strip',
            snap,
            delta: d.delta,
            budget,
            W,
            ...METER,
            lens: LENS,
            isFull: false,
            showTicks: false,
            alt: `${share}% of the ${fmt(snap.window)} window in use, limit at ${fmt(budget)}`,
            turn: { isRunning: d.isRunning, now: d.now },
          })}
        </Box>
      )
    }
    const inUse = snap.rows.filter(r => r.kind === 'used')
    const setupTokens = inUse.filter(r => !/^messages/i.test(r.name)).reduce((sum, r) => sum + r.tokens, 0)
    const { runs } = barOf(snap, { setupTokens, change: d.delta, budget, cells: cellsOf(d.columns), mark: '┃', markColor: status.color })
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

  // On the desktop the scale beside the bar gives the window, so the words
  // keep what is left and of which limit, the one its pin marks
  const audit = d.inlineBadges !== false ? deriveTurnZeroAudit(snap, d.fresh ?? null) : null
  const auditNote = audit ? `Setup ${fmt(audit.setupTokens)} (${audit.topName} ${fmt(audit.topTokens)})` : undefined
  const baseFigures =
    room >= 0
      ? isWeb
        ? `${fmt(room)} left of ${tickOf(budget)}`
        : `${fmt(snap.tokens)} of ${fmt(budget)} · ${fmt(room)} left`
      : isWeb
        ? `${fmt(-room)} over ${tickOf(budget)}`
        : `${fmt(-room)} over ${fmt(budget)}`
  const figures = auditNote && (isWeb || d.columns >= 95) ? `${baseFigures} · ${auditNote}` : baseFigures
  // A narrow terminal keeps the verdict and the buttons, and drops the rest first
  const isNarrow = !isWeb && d.columns < 70
  // On the desktop a faint rule parts the verdict, the meter and the room
  // left, so the meter's figures are not read with the words beside them
  const rule = (key: string) =>
    isWeb ? <Box key={key} flexShrink={0} width={0.15} height={1} marginX={1} backgroundColor="#80808059" /> : undefined

  return (
    <Box width="100%" justifyContent="space-between" alignItems="center">
      <Box flexShrink={1} minWidth={0} overflow="hidden" alignItems="center">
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
      <Box flexShrink={0}>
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
