import type { Color } from 'claude-code'

import type { AgentPhase, Eater, Guard, HandoffConfirm, Live, Picker, Row, Snapshot, Subagent, SubagentsFold } from '../types'
import { GUARD_FLOOR, fmt, guardOf, isGuarded } from './analysis'

// What each /context row is called, the size past which it is unusually
// large, and what to do about it. Matched on the row's name with
// "(deferred)" stripped.
type Rule = { test: RegExp; label: string; limit?: number; fix?: string }
const RULES: Rule[] = [
  { test: /^system prompt/i, label: 'System prompt', limit: 8_000, fix: 'Long output style or --append-system-prompt' },
  { test: /^system tools/i, label: 'Built-in tools', limit: 40_000, fix: 'Many tool schemas loaded up front' },
  { test: /^mcp tools/i, label: 'MCP tools', limit: 10_000, fix: 'Disable unused servers in /mcp' },
  { test: /^mcp server instructions/i, label: 'MCP instructions', limit: 3_000, fix: 'An MCP server sends long instructions' },
  { test: /^custom agents/i, label: 'Agent defs', limit: 3_000, fix: 'Shorten agent descriptions' },
  { test: /^memory files/i, label: 'Memory (CLAUDE.md, rules)', limit: 8_000, fix: 'Trim large CLAUDE.md / rules files' },
  { test: /^skills/i, label: 'Skills', limit: 8_000, fix: 'Disable unused plugins in /plugin' },
  { test: /^slash commands/i, label: 'Slash commands', limit: 3_000 },
  { test: /^messages/i, label: 'Conversation', fix: 'Press c to compact, or w to hand off and /clear' },
  { test: /^autocompact buffer/i, label: 'Compact reserve' },
  { test: /^free space/i, label: 'Free' },
]

export const ruleOf = (name: string): Rule | undefined => RULES.find(r => r.test.test(name.replace(/\s*\(deferred\)\s*$/i, '')))
export const labelOf = (name: string) => ruleOf(name)?.label ?? name.replace(/\s*\(deferred\)\s*$/i, '')

export type PaneData = {
  live: Live
  expanded: boolean
  storage: boolean
  compacting: boolean
  guards: Guard[]
  // Which unguarded guardable row the pane targets with ▸
  guardTargetIdx?: number
  picker: Picker
  now: number
  columns: number
  // Drawn in the desktop app, whose proportional font runs glyphs wider than a cell
  desktop?: boolean
  // The surface drawing it: every one but the terminal lays the tree out as
  // HTML, and gets the page's own layout (pane-web.tsx)
  surface?: string
  // The rows a docked pane has, so the actions can sit at its foot
  rows?: number
  // The rows any surface gives the body, so the web pane keeps its footer at the bottom
  bodyRows?: number
  quality: number
  // When the prompt cache goes cold, or null before anything was cached
  cacheEnd: number | null
  // Whether a turn of the main thread is running, so the meter holds still
  isRunning?: boolean
  // Cumulative estimated tokens saved (spilled outputs + avoided cache rewrites)
  savedTokens?: number
  // Pending inline confirmation to rotate into a fresh session after handoff
  handoffConfirm?: HandoffConfirm | null
  // Retained subagents & teammates tracked in the session
  agents?: readonly Subagent[]
  // Currently focused subagent id (effective focus = selectedAgentId ?? view.agentId)
  focusedAgentId?: string | null
  // Where the surface seated the pane (for inline / widget compact gating)
  placement?: 'dock' | 'inline' | 'widget' | 'full'
  // Which unguarded eater row the Agent Focus View targets with ▸
  agentGuardTargetIdx?: number
  // Whether Agent Focus View shows expanded details
  agentExpanded?: boolean
  // Spill firewall counts scoped to the focused subagent
  agentSpills?: { count: number; savedTokens: number }
  // Fold state for the Subagent runs foot tray
  subagentsFold?: SubagentsFold
}

// Where the pane starts to worry: auto-compact, or sooner the quality budget,
// past which long conversations tend to lose track of early details
export const budgetOf = (snap: Pick<Snapshot, 'compactAt' | 'window'>, quality: number): number => {
  const compact = snap.compactAt ?? snap.window
  return quality > 0 ? Math.min(compact, quality) : compact
}

// Whether the quality limit comes before the point Claude Code compacts at
export const isQualityMark = (snap: Pick<Snapshot, 'compactAt' | 'window'>, budget: number): boolean => budget < (snap.compactAt ?? snap.window)

// The room Claude Code keeps free at the window's end, so a compaction has
// space to run: past auto-compact's threshold, or with auto-compact off the
// smaller buffer /context still lists (3k)
export const bufferOf = (snap: Pick<Snapshot, 'compactAt' | 'window' | 'rows'>): number => {
  if (snap.compactAt !== undefined && snap.compactAt > 0) return Math.max(0, snap.window - snap.compactAt)
  const listed = snap.rows.filter(r => r.kind === 'buffer').reduce((sum, r) => sum + r.tokens, 0)
  return Math.min(listed, snap.window)
}

// The verdict the page's pane and the strip both lead with
export const statusOf = (snap: Snapshot, quality: number, compacting: boolean): { color: Color; text: string; pressure: number } => {
  const budget = budgetOf(snap, quality)
  const isQualityFirst = isQualityMark(snap, budget)
  const pressure = budget > 0 ? snap.tokens / budget : 0
  if (compacting) return { color: 'claude', text: 'Compacting', pressure }
  // Over is the window's own word: past the quality limit there is still room
  if (snap.tokens >= snap.window) return { color: 'error', text: 'Over', pressure }
  if (pressure >= 0.8) return { color: 'error', text: isQualityFirst || snap.compactAt === undefined ? 'Time to compact' : 'Near auto-compact', pressure }
  if (pressure >= 0.5) return { color: 'warning', text: 'Filling up', pressure }
  return { color: 'success', text: 'Healthy', pressure }
}

// Conversation is "too big" once it holds over half of the budget
export const isHeavy = (r: Row, snap: Snapshot, quality: number): boolean => {
  if (r.kind !== 'used') return false
  if (/^messages/i.test(r.name)) return r.tokens > budgetOf(snap, quality) * 0.5
  const limit = ruleOf(r.name)?.limit
  return limit !== undefined && r.tokens > limit
}

// The eaters at the size the last exact count suggests
export const scaled = (live: Pick<Live, 'eaters' | 'scale'>): Eater[] => live.eaters.map(e => ({ ...e, tokens: Math.round(e.tokens * live.scale) }))

// The eaters worth a row: a hundredth of the budget, and never under what a
// guard takes, so x only ever guards a row in the list
export const shownEaters = (live: Pick<Live, 'eaters' | 'scale' | 'snapshot'>, quality: number): Eater[] => {
  const floor = live.snapshot ? Math.max(GUARD_FLOOR, budgetOf(live.snapshot, quality) * 0.01) : GUARD_FLOOR
  return scaled(live).filter(e => e.tokens >= floor)
}

// All unguarded eaters that can be guarded
export const unguardedGuards = (eaten: readonly Eater[], gs: readonly Guard[]): Guard[] =>
  eaten.map(guardOf).filter((g): g is Guard => g !== undefined && !isGuarded(gs, g))

// The targeted eater that can be guarded and is not yet (0 = biggest)
export const nextGuard = (eaten: readonly Eater[], gs: readonly Guard[], targetIdx = 0): Guard | undefined => {
  const list = unguardedGuards(eaten, gs)
  if (list.length === 0) return undefined
  return list[((targetIdx % list.length) + list.length) % list.length]
}

// How a guard shortens a tool's next call, for the pane's next-step line
const guardActionDetail = (g: Guard | undefined): string => {
  switch (g?.tool) {
    case 'Read':
      return 'read only a range'
    case 'Bash':
      return 'trim it'
    case 'Grep':
      return 'limit its matches'
    case 'WebFetch':
      return 'narrow or delegate it'
    default:
      return g?.tool.startsWith('mcp__') ? 'request fewer fields' : 'trim it'
  }
}

export const PROMPT_HINT_EATER_FLOOR = 10_000
export const COLD_CACHE_HINT_FLOOR = 25_000
export type PromptHintResult = { key: string; tail: string; action: 'open' | 'compact' | 'guard' } | null

// Human-readable time left until a rate-limit window resets (e.g. "22m", "2h 15m", "2d")
export const formatResetIn = (resetsAt: string | undefined, now: number): string => {
  if (!resetsAt || typeof resetsAt !== 'string') return ''
  const raw = resetsAt.trim()
  if (!raw) return ''
  let at: number
  if (/^\d+(?:\.\d+)?$/.test(raw)) {
    const num = Number(raw)
    at = num < 1e12 ? num * 1000 : num
  } else {
    at = Date.parse(raw)
  }
  if (!Number.isFinite(at) || at <= now) return ''
  const mins = Math.max(1, Math.ceil((at - now) / 60_000))
  if (mins < 60) return `${mins}m`
  const hrs = Math.floor(mins / 60)
  const rem = mins % 60
  if (hrs < 24) return rem > 0 ? `${hrs}h ${rem}m` : `${hrs}h`
  return `${Math.round(hrs / 24)}d`
}

export type Runway = { points: number[]; perTurn: number; turnsLeft: number | null }

// Burn-rate trend & turns-left runway derived from post-compaction context history
export const deriveRunway = (history: readonly number[], budget: number, currentTokens: number): Runway => {
  const points = history.slice(-24)
  let segStart = 0
  for (let i = 1; i < history.length; i++) {
    const prev = history[i - 1] ?? 0
    const curr = history[i] ?? 0
    if (prev > 0 && curr < prev * 0.75) segStart = i
  }
  const recent = history.slice(segStart).slice(-7)
  const deltas: number[] = []
  for (let i = 1; i < recent.length; i++) {
    const d = (recent[i] ?? 0) - (recent[i - 1] ?? 0)
    if (d > 0) deltas.push(d)
  }
  if (recent.length >= 3 && deltas.length >= 2) {
    const sorted = [...deltas].sort((a, b) => a - b)
    const perTurn = Math.round(sorted[Math.floor(sorted.length / 2)] ?? 0)
    const turnsLeft =
      currentTokens >= budget ? 0 : perTurn > 0 ? Math.max(1, Math.floor((budget - currentTokens) / perTurn)) : null
    return { points, perTurn, turnsLeft }
  }
  return { points, perTurn: 0, turnsLeft: null }
}

export const RUNWAY_SHOW_TURNS_MAX = 25

export const formatRunwayText = (runway: Runway): string => {
  if (runway.perTurn <= 0) return ''
  const rate = `+${fmt(runway.perTurn)}/turn`
  const suffix =
    runway.turnsLeft === 0
      ? ' · at limit'
      : runway.turnsLeft !== null && runway.turnsLeft <= RUNWAY_SHOW_TURNS_MAX
        ? ` · ~${runway.turnsLeft} turns to limit`
        : ''
  return `${rate}${suffix}`
}

const SPARK_BLOCKS = ['▁', '▂', '▃', '▄', '▅', '▆', '▇', '█'] as const

export const sparklineText = (points: readonly number[], _maxVal: number, width: number): string => {
  if (points.length === 0) return ''
  const w = Math.max(2, width)
  const sampled =
    points.length <= w
      ? [...points]
      : Array.from({ length: w }, (_, i) => points[Math.round((i * (points.length - 1)) / (w - 1))] ?? 0)
  const pMin = Math.min(...sampled)
  const pMax = Math.max(...sampled)
  if (pMax === pMin) {
    return (pMax > 0 ? '▂' : '▁').repeat(sampled.length)
  }
  return sampled
    .map(v => {
      const norm = Math.max(0, Math.min(1, (v - pMin) / (pMax - pMin)))
      const idx = Math.min(SPARK_BLOCKS.length - 1, Math.floor(norm * (SPARK_BLOCKS.length - 1) + 0.001))
      return SPARK_BLOCKS[idx]
    })
    .join('')
}

const MAX_SPARK_CACHE = 32
const sparkSvgCache = new Map<string, string>()

export const sparklineSvg = (points: readonly number[], maxVal: number, budget: number, W: number, H: number): string => {
  const cacheKey = `${points.join(',')}|${maxVal}|${budget}|${W}|${H}`
  const cached = sparkSvgCache.get(cacheKey)
  if (cached !== undefined) return cached
  if (points.length < 2) return ''
  const pMin = Math.min(...points)
  const pMax = Math.max(...points)
  const nearBudget = budget > 0 && pMax >= budget * 0.6
  let yMin: number
  let yMax: number
  if (nearBudget) {
    const span = Math.max(pMax - pMin, budget * 0.15)
    yMin = Math.max(0, pMin - span * 0.25)
    yMax = Math.max(budget * 1.08, pMax * 1.05, yMin + 1)
  } else {
    const span = Math.max(pMax - pMin, Math.max(10_000, pMax * 0.15))
    yMin = Math.max(0, pMin - span * 0.2)
    yMax = Math.max(pMax + span * 0.25, yMin + 1)
  }
  const padX = 2
  const padY = 2
  const innerW = Math.max(1, W - padX * 2)
  const innerH = Math.max(1, H - padY * 2)
  const xOf = (i: number) => padX + (i / (points.length - 1)) * innerW
  const yOf = (v: number) => padY + innerH - Math.max(0, Math.min(1, (v - yMin) / (yMax - yMin))) * innerH
  const last = points[points.length - 1] ?? 0
  const stroke = budget > 0 && last >= budget ? '#d0453a' : budget > 0 && last >= 0.8 * budget ? '#d9a521' : '#3fa877'
  const coords = points.map((v, i) => `${xOf(i).toFixed(1)},${yOf(v).toFixed(1)}`)
  const areaPoints = `${xOf(0).toFixed(1)},${(H - padY).toFixed(1)} ${coords.join(' ')} ${xOf(points.length - 1).toFixed(1)},${(H - padY).toFixed(1)}`
  const budgetLine =
    budget > yMin && budget < yMax
      ? `<line x1="${padX}" y1="${yOf(budget).toFixed(1)}" x2="${W - padX}" y2="${yOf(budget).toFixed(1)}" stroke="#9a9a9a" stroke-opacity="0.55" stroke-dasharray="3,2"/>`
      : ''
  const lx = xOf(points.length - 1).toFixed(1)
  const ly = yOf(last).toFixed(1)
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}">` +
    budgetLine +
    `<polygon points="${areaPoints}" fill="${stroke}" fill-opacity="0.16"/>` +
    `<polyline points="${coords.join(' ')}" fill="none" stroke="${stroke}" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>` +
    `<circle cx="${lx}" cy="${ly}" r="2" fill="${stroke}"/>` +
    `</svg>`
  if (sparkSvgCache.size >= MAX_SPARK_CACHE) {
    const oldest = sparkSvgCache.keys().next().value
    if (oldest !== undefined) sparkSvgCache.delete(oldest)
  }
  sparkSvgCache.set(cacheKey, svg)
  return svg
}

// Contextual 1-line hint appended to PromptHint when setup is heavy, cache is cold, or pane is closed
export const derivePromptHint = (input: {
  live: Live
  guards: readonly Guard[]
  quality: number
  paneOpen: boolean
  guardTargetIdx?: number
  cacheEnd?: number | null
  now?: number
}): PromptHintResult => {
  const snap = input.live.snapshot
  if (!snap) return null
  const audit = deriveTurnZeroAudit(snap, input.live.fresh)
  if (audit) {
    return {
      key: `turn0:${audit.setupTokens}`,
      tail: `Setup ${fmt(audit.setupTokens)} (${audit.topName} ${fmt(audit.topTokens)}) · /side-context`,
      action: 'open',
    }
  }
  if (
    input.cacheEnd !== null &&
    input.cacheEnd !== undefined &&
    input.now !== undefined &&
    input.now >= input.cacheEnd &&
    snap.tokens >= COLD_CACHE_HINT_FLOOR
  ) {
    return {
      key: `cold:${Math.round(snap.tokens / 1000)}`,
      tail: `Cache cold (~${fmt(snap.tokens)} rewrite) · /side-context handoff`,
      action: 'open',
    }
  }
  if (input.paneOpen) return null
  const { pressure } = statusOf(snap, input.quality, false)
  if (pressure >= 0.8) {
    const pct = Math.round((snap.tokens / Math.max(1, snap.window)) * 100)
    return {
      key: `compact:${pct}`,
      tail: `Context ${pct}% of ${fmt(snap.window)} · /side-context compact`,
      action: 'compact',
    }
  }
  const guardTarget = nextGuard(shownEaters(input.live, input.quality), input.guards, input.guardTargetIdx ?? 0)
  if (guardTarget && guardTarget.tokens >= PROMPT_HINT_EATER_FLOOR) {
    return {
      key: `guard:${guardTarget.tool}:${guardTarget.key}`,
      tail: `Big output: ${guardTarget.label} (~${fmt(guardTarget.tokens)}) · /side-context guard`,
      action: 'guard',
    }
  }
  return null
}

// A fresh conversation that already carries a large setup, before the first
// message: the audit names the biggest part of it so the next step can too
export type TurnZeroAudit = { setupTokens: number; topName: string; topTokens: number; label: string }

export const deriveTurnZeroAudit = (snap: Snapshot | null, fresh: boolean | null): TurnZeroAudit | null => {
  if (!snap || fresh !== true) return null
  const setup = snap.rows.filter(r => r.kind === 'used' && !/^messages/i.test(r.name))
  const conversationTokens = snap.rows
    .filter(r => r.kind === 'used' && /^messages/i.test(r.name))
    .reduce((sum, r) => sum + r.tokens, 0)
  const setupTokens = setup.reduce((sum, r) => sum + r.tokens, 0)
  if (setupTokens < 15_000 || conversationTokens >= 2_000) return null
  const top = [...setup].sort((a, b) => b.tokens - a.tokens)[0]
  if (!top) return null
  return { setupTokens, topName: top.name, topTokens: top.tokens, label: labelOf(top.name) }
}

export type NextPress = 'compact' | 'guard' | 'handoff' | 'resume' | 'exact' | 'inspectHotAgent' | 'wrapUp' | 'back'
export type NextStep = { text: string; detail?: string; color?: Color; press?: NextPress }

export type SubagentRowView = {
  id: string
  name: string
  description: string
  type: string
  kind: Subagent['kind']
  phase: AgentPhase
  label: string
  model?: string
  tokens: number
  window?: number
  pct: number | null
  overWindow: boolean
  pressureColor: Color
  forkDelta?: number
  noMetrics: boolean
  depth: 0 | 1
  parentId?: string
  cacheEnd?: number | null
  startedAt: number
  lastAt?: number
  endedAt?: number
  wrappedUp?: boolean
  reportTokens?: number
  reportTo?: string
}

export type SubagentsView = {
  items: SubagentRowView[]
  completedItems: SubagentRowView[]
  hiddenCount: number
  hiddenPeakPct: number | null
  completedCount: number
  failedCount: number
  finishedCount: number
  returnedToMainTokens: number
  activeCount: number
  peakPct: number | null
  hotAgent: SubagentRowView | undefined
  hasFailed: boolean
  isEmpty: boolean
}

export const isSubagentsTrayOpen = (fold: SubagentsFold | undefined, activeCount: number): boolean =>
  fold === 'open' ? true : fold === 'closed' ? false : activeCount > 0

export const formatAgentContextTag = (input: {
  tokens: number
  window?: number
  isFork?: boolean
  baseTokens?: number
  phase?: AgentPhase
  reportTokens?: number
}): string | null => {
  if (input.tokens <= 0) return null
  const parts: string[] = []
  if (input.window && input.window > 0) {
    const pct = Math.min(100, Math.round((input.tokens / input.window) * 100))
    parts.push(`${pct}% · ${fmt(input.tokens)}/${fmt(input.window)}`)
  } else {
    parts.push(`~${fmt(input.tokens)}`)
  }
  const forkDelta = input.isFork && input.baseTokens !== undefined ? Math.max(0, input.tokens - input.baseTokens) : undefined
  if (forkDelta !== undefined && forkDelta > 0) parts.push(`fork +${fmt(forkDelta)}`)
  if (input.phase === 'completed' && input.reportTokens !== undefined && input.reportTokens > 0) {
    parts.push(`→+${fmt(input.reportTokens)}`)
  }
  return parts.join(' · ')
}

const isActiveAgentPhase = (phase: AgentPhase): boolean => phase === 'running' || phase === 'waiting' || phase === 'pending'

const subagentRowOf = (a: Subagent): SubagentRowView => {
  const noMetrics = a.kind === 'in_process_teammate' && !a.model && !a.window && a.tokens === 0
  const pct = !noMetrics && a.window && a.window > 0 ? Math.min(100, Math.round((a.tokens / a.window) * 100)) : null
  const overWindow = !noMetrics && Boolean(a.window && a.window > 0 && a.tokens > a.window)
  const pressureColor: Color =
    a.phase === 'failed' || a.phase === 'killed'
      ? 'error'
      : pct !== null && pct >= 80
        ? 'error'
        : pct !== null && pct >= 50
          ? 'warning'
          : a.phase === 'completed' || a.phase === 'idle'
            ? 'subtle'
            : 'success'
  const forkDelta = a.isFork && a.baseTokens !== undefined ? Math.max(0, a.tokens - a.baseTokens) : undefined
  return {
    id: a.id,
    name: a.name,
    description: a.description,
    type: a.type,
    kind: a.kind,
    phase: a.phase,
    label: a.label,
    model: a.model,
    tokens: a.tokens,
    window: a.window,
    pct,
    overWindow,
    pressureColor,
    forkDelta,
    noMetrics,
    depth: 0,
    parentId: a.parentId,
    cacheEnd: a.cacheEnd,
    startedAt: a.startedAt,
    lastAt: a.lastAt,
    endedAt: a.endedAt,
    wrappedUp: a.wrappedUp,
    reportTokens: a.reportTokens,
    reportTo: a.reportTo,
  }
}

const sortBucketOf = (r: SubagentRowView): number => {
  if (isActiveAgentPhase(r.phase)) return r.pct !== null && r.pct >= 70 ? 0 : 1
  if (r.phase === 'failed' || r.phase === 'killed') return 2
  return 3
}

export const deriveSubagentsView = (agents: readonly Subagent[], now: number, expanded: boolean): SubagentsView => {
  const completedRaw = agents.filter(a => a.phase === 'completed')
  const nonCompletedRaw = agents.filter(a => {
    if (a.phase === 'completed') return false
    // Dwell + materiality gate: hide active local subagents until 5s or tokens arrive
    if (isActiveAgentPhase(a.phase) && a.kind !== 'in_process_teammate' && a.tokens === 0 && now - a.startedAt < 5_000) {
      return false
    }
    return true
  })

  const sorted = nonCompletedRaw.map(subagentRowOf).sort((a, b) => {
    const ba = sortBucketOf(a)
    const bb = sortBucketOf(b)
    if (ba !== bb) return ba - bb
    const pa = a.pct ?? -1
    const pb = b.pct ?? -1
    if (pb !== pa) return pb - pa
    if (ba === 2) {
      const ea = a.endedAt ?? a.lastAt ?? 0
      const eb = b.endedAt ?? b.lastAt ?? 0
      if (eb !== ea) return eb - ea
    }
    if (b.tokens !== a.tokens) return b.tokens - a.tokens
    if (a.startedAt !== b.startedAt) return a.startedAt - b.startedAt
    return a.id.localeCompare(b.id)
  })

  const cap = expanded ? 8 : 3
  const shownRaw = sorted.slice(0, cap)
  const overflow = sorted.slice(cap)
  const hiddenPcts = overflow.map(r => r.pct).filter((p): p is number => p !== null)
  const hiddenPeakPct = hiddenPcts.length > 0 ? Math.max(...hiddenPcts) : null

  const shownMap = new Map(shownRaw.map((r, i) => [r.id, { r, i }]))
  const childrenOf = new Map<string, SubagentRowView[]>()
  const roots: SubagentRowView[] = []
  for (const r of shownRaw) {
    let topAncestor: SubagentRowView | undefined
    let cur = r
    const seen = new Set<string>([r.id])
    while (cur.parentId) {
      if (seen.has(cur.parentId)) break
      seen.add(cur.parentId)
      const p = shownMap.get(cur.parentId)
      if (!p || p.i >= shownMap.get(cur.id)!.i) break
      topAncestor = p.r
      cur = p.r
    }
    if (topAncestor) {
      const kids = childrenOf.get(topAncestor.id) ?? []
      kids.push({ ...r, depth: 1 })
      childrenOf.set(topAncestor.id, kids)
    } else {
      roots.push({ ...r, depth: 0 })
    }
  }
  const items: SubagentRowView[] = []
  for (const root of roots) {
    items.push(root)
    const kids = childrenOf.get(root.id)
    if (kids) items.push(...kids)
  }

  const activeRows = sorted.filter(r => isActiveAgentPhase(r.phase))
  const activePcts = activeRows.map(r => r.pct).filter((p): p is number => p !== null)
  const peakPct = activePcts.length > 0 ? Math.max(...activePcts) : null
  const hotAgent = activeRows.find(r => r.pct !== null && r.pct >= 80)
  const hasFailed = agents.some(a => a.phase === 'failed')
  const failedCount = agents.filter(a => a.phase === 'failed' || a.phase === 'killed').length
  const completedCount = completedRaw.length
  const finishedCount = completedCount + failedCount
  const returnedToMainTokens = completedRaw.reduce(
    (sum, a) => sum + (a.reportTo === undefined || a.reportTo === 'main' ? (a.reportTokens ?? 0) : 0),
    0,
  )
  const completedItems = [...completedRaw]
    .sort((a, b) => (b.endedAt ?? b.lastAt ?? b.startedAt) - (a.endedAt ?? a.lastAt ?? a.startedAt))
    .map(subagentRowOf)

  return {
    items,
    completedItems,
    hiddenCount: overflow.length,
    hiddenPeakPct,
    completedCount,
    failedCount,
    finishedCount,
    returnedToMainTokens,
    activeCount: activeRows.length,
    peakPct,
    hotAgent,
    hasFailed,
    isEmpty: sorted.length === 0 && completedCount === 0,
  }
}

export type AgentFocusView = {
  agent: Subagent
  pct: number | null
  overWindow: boolean
  room: number | null
  status: { color: Color; text: string }
  forkDelta: number | undefined
  inheritedTokens: number
  ownWorkTokens: number
  noMetrics: boolean
  samples: number[]
  ratePerMin: number
  rateText: string
  cacheLeft: number | null
  isCold: boolean
  canWrapUp: boolean
  allEaters: Eater[]
  eaten: Eater[]
  guardTarget: Guard | undefined
  unguardedCount: number
  canGuard: boolean
  nextStep: NextStep | undefined
}

export const deriveAgentFocusView = (agent: Subagent, d: PaneData, mode?: 'web' | 'terminal'): AgentFocusView => {
  const isWeb = mode ? mode === 'web' : d.desktop === true || (d.surface !== undefined && d.surface !== 'terminal')
  const noMetrics = agent.kind === 'in_process_teammate' && !agent.model && !agent.window && agent.tokens === 0
  const pct = !noMetrics && agent.window && agent.window > 0 ? Math.min(100, Math.round((agent.tokens / agent.window) * 100)) : null
  const overWindow = !noMetrics && Boolean(agent.window && agent.window > 0 && agent.tokens > agent.window)
  const room = !noMetrics && agent.window && agent.window > 0 ? agent.window - agent.tokens : null
  const status: { color: Color; text: string } =
    agent.phase === 'failed'
      ? { color: 'error', text: 'Failed' }
      : agent.phase === 'killed'
        ? { color: 'error', text: 'Stopped' }
        : agent.phase === 'completed'
          ? { color: 'subtle', text: 'Done' }
          : pct !== null && pct >= 80
            ? { color: 'error', text: 'Near window limit' }
            : pct !== null && pct >= 50
              ? { color: 'warning', text: 'Filling up' }
              : { color: 'success', text: 'Healthy' }

  const forkDelta = agent.isFork && agent.baseTokens !== undefined ? Math.max(0, agent.tokens - agent.baseTokens) : undefined
  const inheritedTokens = agent.isFork && agent.baseTokens !== undefined ? Math.min(agent.baseTokens, agent.tokens) : 0
  const ownWorkTokens = agent.isFork && agent.baseTokens !== undefined ? Math.max(0, agent.tokens - agent.baseTokens) : agent.tokens

  // Derive rate per minute from the last contiguous post-compaction window of ~5s samples
  const samples = agent.samples.slice(-16)
  let segStart = 0
  for (let i = 1; i < samples.length; i++) {
    const prev = samples[i - 1] ?? 0
    const curr = samples[i] ?? 0
    if (prev > 0 && curr < prev * 0.75) segStart = i
  }
  const seg = samples.slice(segStart)
  let ratePerMin = 0
  if (seg.length >= 2) {
    const delta = (seg[seg.length - 1] ?? 0) - (seg[0] ?? 0)
    const elapsedSec = (seg.length - 1) * 5
    if (delta > 0 && elapsedSec > 0) ratePerMin = Math.round((delta / elapsedSec) * 60)
  }
  const rateText = ratePerMin > 0 ? `+${fmt(ratePerMin)}/min` : ''

  const cacheLeft = agent.cacheEnd !== undefined && agent.cacheEnd !== null ? agent.cacheEnd - d.now : null
  const isCold = cacheLeft !== null && cacheLeft <= 0
  const canWrapUp = agent.phase === 'running' || agent.phase === 'waiting' || agent.phase === 'idle'

  const allEaters = (agent.eaters ?? []).map(e => ({ ...e, tokens: Math.round(e.tokens * d.live.scale) }))
  const floor = agent.window && agent.window > 0 ? Math.max(GUARD_FLOOR, agent.window * 0.01) : GUARD_FLOOR
  const eaten = allEaters.filter(e => e.tokens >= floor)
  const unguarded = unguardedGuards(eaten, d.guards)
  const unguardedCount = unguarded.length
  const guardTarget = unguardedCount === 0 ? undefined : nextGuard(eaten, d.guards, d.agentGuardTargetIdx ?? 0)
  const canGuard = guardTarget !== undefined

  const nextStep: NextStep | undefined =
    pct !== null && pct >= 80 && canWrapUp
      ? {
          text: agent.wrappedUp ? 'Wrap-up requested — waiting for summary' : 'Ask subagent to wrap up',
          detail: agent.wrappedUp ? undefined : isWeb ? 'Sends a wrap-up request to its inbox' : 'u sends a wrap-up request',
          color: 'error',
          press: agent.wrappedUp ? undefined : 'wrapUp',
        }
      : guardTarget !== undefined
        ? {
            text: 'One output takes a lot of room',
            detail: `${isWeb ? 'Guard asks' : 'x asks'} Claude to ${guardActionDetail(guardTarget)} next time`,
            color: 'warning',
            press: 'guard',
          }
        : agent.phase === 'failed'
          ? { text: 'Subagent failed', color: 'error', press: 'back' }
          : isWeb
            ? undefined
            : { text: 'Nothing to do now' }

  return {
    agent,
    pct,
    overWindow,
    room,
    status,
    forkDelta,
    inheritedTokens,
    ownWorkTokens,
    noMetrics,
    samples,
    ratePerMin,
    rateText,
    cacheLeft,
    isCold,
    canWrapUp,
    allEaters,
    eaten,
    guardTarget,
    unguardedCount,
    canGuard,
    nextStep,
  }
}

export const agentSnapshotOf = (
  agent: Subagent,
  fv: Pick<AgentFocusView, 'inheritedTokens' | 'ownWorkTokens'>,
): Snapshot => {
  const window = agent.window && agent.window > 0 ? agent.window : Math.max(agent.tokens, 1)
  const free = Math.max(0, window - agent.tokens)
  const rows: Row[] =
    fv.inheritedTokens > 0
      ? [
          { name: 'Inherited', tokens: fv.inheritedTokens, color: '#b5835a', kind: 'used' },
          { name: 'Own work', tokens: fv.ownWorkTokens, color: '#d97757', kind: 'used' },
          { name: 'Free space', tokens: free, color: 'subtle', kind: 'free' },
        ]
      : [
          { name: 'Own work', tokens: agent.tokens, color: '#d97757', kind: 'used' },
          { name: 'Free space', tokens: free, color: 'subtle', kind: 'free' },
        ]
  return {
    at: agent.lastAt ?? agent.startedAt,
    detail: 'summary',
    tokens: agent.tokens,
    window,
    percent: window > 0 ? Math.min(100, Math.round((agent.tokens / window) * 100)) : 0,
    rows,
    memory: [],
    mcp: [],
    skills: [],
    model: agent.model ?? '',
    grid: [],
    legend: [],
    counted: agent.tokens,
    measuredAgainst: window,
    limits: [],
    cost: agent.cost,
  }
}

export type PaneView = {
  isExact: boolean
  budget: number
  isQualityFirst: boolean
  limitLabel: string
  markLabel: string
  hasMark: boolean
  isMarked: boolean
  pressure: number
  status: { color: Color; text: string; pressure: number }
  inWindow: Row[]
  inUse: Row[]
  deferred: Row[]
  conversation: Row | undefined
  setup: Row[]
  setupTokens: number
  inContext: number
  buffer: number
  flagged: Row[]
  allEaters: Eater[]
  eaten: Eater[]
  guardTarget: Guard | undefined
  unguardedCount: number
  canGuard: boolean
  canResume: boolean
  picker: Picker
  room: number
  windowShare: number
  percent: number
  cache: { end: number | null; left: number; isCold: boolean }
  runway: Runway
  turnZeroAudit: TurnZeroAudit | null
  subagents: SubagentsView
  nextStep: NextStep | undefined
}

export const derivePaneView = (d: PaneData, mode?: 'web' | 'terminal'): PaneView => {
  const snap = d.live.snapshot
  if (!snap) throw new Error('derivePaneView needs a snapshot')
  // HTML surfaces draw through pane-web.tsx, whose wording is its own
  const isWeb = mode ? mode === 'web' : d.desktop === true || (d.surface !== undefined && d.surface !== 'terminal')
  const isExact = snap.detail === 'full'
  const budget = budgetOf(snap, d.quality)
  const isQualityFirst = isQualityMark(snap, budget)
  const limitLabel = isQualityFirst ? 'quality limit' : snap.compactAt !== undefined ? 'auto-compact' : 'window'
  const markLabel = isQualityFirst ? 'quality limit' : 'auto-compact'
  const hasMark = budget < snap.window
  const isMarked = budget < Math.max(snap.window, snap.tokens, 1)
  const status = statusOf(snap, d.quality, d.compacting)
  const pressure = status.pressure

  const inWindow = snap.rows.filter(r => r.kind !== 'deferred')
  const deferred = snap.rows.filter(r => r.kind === 'deferred')
  const inUse = inWindow.filter(r => r.kind === 'used')
  const conversation = inUse.find(r => /^messages/i.test(r.name))
  const setup = inUse.filter(r => r !== conversation).sort((a, b) => b.tokens - a.tokens)
  const setupTokens = setup.reduce((sum, r) => sum + r.tokens, 0)
  const inContext = inUse.reduce((sum, r) => sum + r.tokens, 0)
  const buffer = bufferOf(snap)
  const flagged = inWindow.filter(r => isHeavy(r, snap, d.quality))

  const allEaters = scaled(d.live)
  const eaten = shownEaters(d.live, d.quality)
  const unguarded = !isWeb && d.storage ? [] : unguardedGuards(eaten, d.guards)
  const unguardedCount = unguarded.length
  const guardTarget = unguardedCount === 0 ? undefined : nextGuard(eaten, d.guards, d.guardTargetIdx ?? 0)
  const canGuard = guardTarget !== undefined

  const canResume = d.live.fresh === true
  const picker: Picker = canResume ? d.picker : ({ state: 'closed' } as Picker)

  // Room and share are the window's, as /context counts them; the limit is
  // only a mark on the meter, named beside it
  const room = snap.window - snap.tokens
  const windowShare = Math.round((snap.tokens / Math.max(1, snap.window)) * 100)
  const percent = Math.round((snap.tokens / (snap.window || 1)) * 100)

  const end = d.cacheEnd
  const left = end === null ? 0 : end - d.now
  const isCold = end !== null && left <= 0

  const subagents = deriveSubagentsView(d.agents ?? [], d.now, d.expanded)
  const hot = subagents.hotAgent

  const nextStep: NextStep | undefined = d.compacting
    ? { text: 'Keeping your goal, rules and decisions…', color: 'claude' }
    : canResume && picker.state === 'closed'
      ? { text: 'Pick up a past session?', press: 'resume' }
      : pressure >= 0.8
        ? {
            text: 'Compact before answers slip',
            detail: isWeb ? 'Keeps your goal, rules and decisions' : 'keeps your goal, rules and decisions',
            color: 'error',
            press: 'compact',
          }
        : hot !== undefined && hot.pct !== null && hot.window !== undefined
          ? {
              text: `Subagent ${hot.name} at ${hot.pct}% of ${fmt(hot.window)}`,
              detail: isWeb ? 'Open to wrap up or guard its outputs' : 'a opens to wrap up or guard',
              color: 'warning',
              press: 'inspectHotAgent',
            }
          : !isWeb && flagged.length > 0 && !isExact
            ? { text: '~ rows may be large: count exactly', color: 'warning', press: 'exact' }
            : pressure >= 0.5 && canGuard
              ? {
                  text: 'One output takes a lot of room',
                  detail: `${isWeb ? 'Guard asks' : 'x asks'} Claude to ${guardActionDetail(guardTarget)} next time`,
                  color: 'warning',
                  press: 'guard',
                }
              : pressure >= 0.5
                ? {
                    text: 'Hand off before it gets tight',
                    detail: isWeb ? 'Writes a note a fresh session starts from' : 'writes a note a fresh session starts from',
                    color: 'warning',
                    press: 'handoff',
                  }
                : isWeb
                  ? undefined
                  : { text: 'Nothing to do now' }

  return {
    isExact,
    budget,
    isQualityFirst,
    limitLabel,
    markLabel,
    hasMark,
    isMarked,
    pressure,
    status,
    inWindow,
    inUse,
    deferred,
    conversation,
    setup,
    setupTokens,
    inContext,
    buffer,
    flagged,
    allEaters,
    eaten,
    guardTarget,
    unguardedCount,
    canGuard,
    canResume,
    picker,
    room,
    windowShare,
    percent,
    cache: { end, left, isCold },
    runway: deriveRunway(d.live.history, snap.compactAt ?? snap.window, snap.tokens),
    turnZeroAudit: deriveTurnZeroAudit(snap, d.live.fresh),
    subagents,
    nextStep,
  }
}
