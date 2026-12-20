import type {
  AgentInfo,
  AgentReportInput,
  AgentSpawnInput,
  AgentSpawnResult,
  EngineInterface,
  TurnStepResult,
} from 'claude-code'

import type { Subagent, SubagentsFold } from '../types'
import { EaterIndex, GUARD_FLOOR, estimate, reasonOf } from './analysis'
import { type GuardsState, guardSpecific } from './guards'
import { deriveSubagentsView, nextGuard } from './viewmodel'

export const MAX_AGENTS = 50
export const FLUSH_DEBOUNCE_MS = 300
export const MAX_AGENT_SAMPLES = 16
export const MAX_EATER_INDICES = 8
export const EATER_THROTTLE_MS = 5_000

const WRAP_UP_PROMPT =
  'Your context window is getting full — please stop further exploration and return a concise summary of your findings, changed files, and next steps now.'

export type AgentsDeps = {
  after: (ms: number, fn: () => void) => { cancel: () => void }
  getAgents: () => Promise<Subagent[]>
  setAgents: (next: Subagent[]) => Promise<void>
  getSelectedAgentId: () => Promise<string | null>
  setSelectedAgentId: (id: string | null) => Promise<void>
  setAgentGuardTargetIdx: (fn: (i: number) => number) => Promise<void>
  setAgentExpanded: (v: boolean) => Promise<void>
  setSubagentsFold?: (fn: (v: SubagentsFold) => SubagentsFold) => Promise<void>
  onFocusedComplete?: (agentId: string) => void
}

const records = new Map<string, Subagent>()
const eaterIndices = new Map<string, EaterIndex>()
const eaterScanAt = new Map<string, number>()
const scanningEaters = new Set<string>()

let flushTimer: { cancel: () => void } | null = null
let lastFlushedFingerprint = ''
let lastViewAgentId: string | undefined
let lastFocusedAgentId: string | null = null
let generation = 0
let lastSyncAt = -Infinity

export const getAgentRecord = (agentId: string): Subagent | undefined => records.get(agentId)

export const hasActiveAgents = (): boolean => {
  for (const a of records.values()) {
    if (a.phase === 'pending' || a.phase === 'running' || a.phase === 'waiting' || a.phase === 'idle') return true
  }
  return false
}

const isFinishedPhase = (phase: Subagent['phase']): boolean =>
  phase === 'completed' || phase === 'failed' || phase === 'killed'

const maybeAutoOpenOnActive = (wasActive: boolean, deps: AgentsDeps) => {
  if (!wasActive && hasActiveAgents()) {
    void deps.setSubagentsFold?.(v => (v === 'closed' ? 'auto' : v)).catch(() => undefined)
  }
}

const evictIfNeeded = () => {
  while (records.size > MAX_AGENTS) {
    let victimId: string | undefined
    let victimTime = Infinity
    // Prefer evicting oldest finished record first, keeping currently focused agent if possible
    for (const [id, a] of records) {
      if (!isFinishedPhase(a.phase) || id === lastFocusedAgentId) continue
      const t = a.endedAt ?? a.lastAt ?? a.startedAt
      if (t < victimTime) {
        victimTime = t
        victimId = id
      }
    }
    if (victimId === undefined) {
      for (const [id, a] of records) {
        if (id === lastFocusedAgentId) continue
        if (a.startedAt < victimTime) {
          victimTime = a.startedAt
          victimId = id
        }
      }
    }
    if (victimId === undefined) {
      victimId = records.keys().next().value
    }
    if (victimId === undefined) break
    records.delete(victimId)
    eaterIndices.delete(victimId)
    eaterScanAt.delete(victimId)
  }
}

const snapshotRecords = (): Subagent[] => [...records.values()]

const flushNow = async (deps: AgentsDeps) => {
  if (flushTimer) {
    flushTimer.cancel()
    flushTimer = null
  }
  const list = snapshotRecords()
  const fp = JSON.stringify(list)
  if (fp === lastFlushedFingerprint) return
  lastFlushedFingerprint = fp
  await deps.setAgents(list)
}

const scheduleFlush = (deps: AgentsDeps) => {
  if (flushTimer) return
  const gen = generation
  flushTimer = deps.after(FLUSH_DEBOUNCE_MS, () => {
    flushTimer = null
    if (gen !== generation) return
    void flushNow(deps).catch(() => undefined)
  })
}

const unlistedDefault = (agentId: string, now: number): Subagent => ({
  id: agentId,
  origin: 'unlisted',
  name: agentId,
  description: '',
  type: 'subagent',
  kind: 'local_agent',
  phase: 'running',
  label: agentId,
  tokens: 0,
  samples: [],
  stepDelta: 0,
  startedAt: now,
  lastAt: now,
  turns: 0,
  steps: 0,
  compactions: 0,
})

export function onAgentSpawn(
  $: EngineInterface,
  e: AgentSpawnInput,
  result: AgentSpawnResult,
  mainTokens: number,
  deps: AgentsDeps,
  now?: number,
) {
  const agentId = result.agentId
  if (!agentId) return
  const at = now ?? Date.now()
  const existing = records.get(agentId)
  const parent = e.parentAgentId ? records.get(e.parentAgentId) : undefined
  const name = e.name || e.description || e.subagentType || agentId
  const kind: Subagent['kind'] = e.isTeammate ? 'in_process_teammate' : 'local_agent'
  const isFork = e.fork === true
  const baseTokens = isFork ? (parent?.tokens ?? mainTokens) : existing?.baseTokens
  const model = result.model ?? e.model ?? existing?.model

  const next: Subagent = {
    ...(existing ?? {}),
    id: agentId,
    origin: 'spawn',
    name,
    description: e.description ?? existing?.description ?? '',
    type: e.subagentType || existing?.type || 'subagent',
    kind,
    phase: 'running',
    ...(e.parentAgentId ? { parentId: e.parentAgentId } : existing?.parentId ? { parentId: existing.parentId } : {}),
    label: existing?.label || e.description || name,
    ...(model ? { model } : {}),
    ...(e.cwd ? { cwd: e.cwd } : existing?.cwd ? { cwd: existing.cwd } : {}),
    ...(isFork ? { isFork: true, baseTokens } : {}),
    tokens: existing?.tokens ?? 0,
    ...(existing?.window !== undefined ? { window: existing.window } : {}),
    samples: existing?.samples ?? [],
    stepDelta: 0,
    startedAt: existing?.startedAt ?? at,
    lastAt: at,
    endedAt: undefined,
    wrappedUp: false,
    turns: existing?.turns ?? 0,
    steps: existing?.steps ?? 0,
    compactions: existing?.compactions ?? 0,
  }
  const wasActive = hasActiveAgents()
  records.set(agentId, next)
  evictIfNeeded()
  maybeAutoOpenOnActive(wasActive, deps)
  scheduleFlush(deps)
  void $
}

export function onAgentTurnStart(agentId: string, now: number, deps: AgentsDeps) {
  if (!agentId) return
  const prev = records.get(agentId)
  const wasActive = hasActiveAgents()
  if (!prev) {
    records.set(agentId, { ...unlistedDefault(agentId, now), turns: 1 })
  } else {
    records.set(agentId, {
      ...prev,
      phase: 'running',
      turns: prev.turns + 1,
      lastAt: now,
      endedAt: undefined,
    })
  }
  evictIfNeeded()
  maybeAutoOpenOnActive(wasActive, deps)
  scheduleFlush(deps)
}

export function onAgentTurnStep(agentId: string, result: TurnStepResult, now: number, deps: AgentsDeps) {
  if (!agentId) return
  const prev = records.get(agentId) ?? unlistedDefault(agentId, now)
  const u = result.usage
  let next: Subagent = {
    ...prev,
    phase: prev.phase === 'pending' || prev.phase === 'idle' || prev.phase === 'waiting' ? 'running' : prev.phase,
    lastAt: now,
  }
  if (u) {
    const fill = u.input_tokens + u.cache_read_input_tokens + u.cache_creation_input_tokens + u.output_tokens
    const stepDelta = prev.tokens > 0 ? fill - prev.tokens : 0
    next = {
      ...next,
      tokens: fill,
      stepDelta,
      model: u.model || prev.model,
      samples: [...prev.samples, fill].slice(-MAX_AGENT_SAMPLES),
      steps: prev.steps + 1,
    }
  }
  if (result.stopReason === 'compaction') {
    next = { ...next, compactions: next.compactions + 1 }
  }
  const wasActive = hasActiveAgents()
  records.set(agentId, next)
  evictIfNeeded()
  maybeAutoOpenOnActive(wasActive, deps)
  scheduleFlush(deps)
}

export function onAgentTurnComplete(agentId: string, now: number, deps: AgentsDeps) {
  if (!agentId) return
  const prev = records.get(agentId)
  if (!prev) return
  const keepTerminal = prev.phase === 'failed' || prev.phase === 'killed'
  const phase: Subagent['phase'] = keepTerminal ? prev.phase : prev.kind === 'in_process_teammate' ? 'idle' : 'completed'
  records.set(agentId, {
    ...prev,
    phase,
    lastAt: now,
    ...(prev.kind !== 'in_process_teammate' ? { endedAt: prev.endedAt ?? now } : {}),
  })
  scheduleFlush(deps)
  if (lastFocusedAgentId === agentId) {
    deps.onFocusedComplete?.(agentId)
  }
}

export function onAgentReport(e: AgentReportInput, now: number, deps: AgentsDeps) {
  const prev = records.get(e.agentId) ?? {
    ...unlistedDefault(e.agentId, now),
    name: e.subagentType || e.agentId,
    type: e.subagentType || 'subagent',
    ...(e.parentAgentId ? { parentId: e.parentAgentId } : {}),
  }
  const phase: Subagent['phase'] = e.status === 'stopped' ? 'killed' : e.status
  records.set(e.agentId, {
    ...prev,
    phase,
    reportTokens: estimate(e.text),
    reportTo: e.parentAgentId ?? 'main',
    endedAt: now,
    lastAt: now,
  })
  evictIfNeeded()
  scheduleFlush(deps)
}

export function onAgentCompact(agentId: string, tokensAfter: number | undefined, now: number, deps: AgentsDeps) {
  if (!agentId) return
  const prev = records.get(agentId)
  if (!prev) return
  records.set(agentId, {
    ...prev,
    compactions: prev.compactions + 1,
    ...(tokensAfter !== undefined ? { tokens: tokensAfter, stepDelta: 0, lastAt: now } : {}),
  })
  scheduleFlush(deps)
}

export function onMainPromptSubmit(deps: AgentsDeps) {
  // Retain finished subagents for the whole session (bounded by MAX_AGENTS) so
  // users can expand the collapsible tray later; reset fold to 'auto' so the
  // tray collapses cleanly when no agents are active.
  void deps.setSubagentsFold?.(() => 'auto').catch(() => undefined)
}

export async function resetAgentsState($: EngineInterface, deps: AgentsDeps) {
  generation++
  if (flushTimer) {
    flushTimer.cancel()
    flushTimer = null
  }
  records.clear()
  eaterIndices.clear()
  eaterScanAt.clear()
  scanningEaters.clear()
  lastFlushedFingerprint = '[]'
  lastViewAgentId = undefined
  lastFocusedAgentId = null
  lastSyncAt = -Infinity
  await Promise.all([
    deps.setAgents([]),
    deps.setSelectedAgentId(null),
    deps.setAgentGuardTargetIdx(() => 0),
    deps.setAgentExpanded(false),
    ...(deps.setSubagentsFold ? [deps.setSubagentsFold(() => 'auto')] : []),
  ])
  void $
}

const cacheEndFromInfo = (info: AgentInfo): number | null | undefined => {
  if (!info.lastRequest?.cacheTtl) return undefined
  return info.lastRequest.at + (info.lastRequest.cacheTtl === '1h' ? 3_600_000 : 300_000)
}

export async function syncAgentList($: EngineInterface, deps: AgentsDeps, force = true) {
  const gen = generation
  const nowCheck = await $.clock.now().catch(() => Date.now())
  if (!force && nowCheck - lastSyncAt < 2_000) return
  lastSyncAt = nowCheck
  const list = await $.agent.list().catch(() => [] as AgentInfo[])
  if (gen !== generation) return
  if (list.length === 0 && records.size === 0) return

  const now = await $.clock.now().catch(() => Date.now())
  if (gen !== generation) return

  const wasActive = hasActiveAgents()
  for (const info of list) {
    const prev = records.get(info.id)
    const reqAt = info.lastRequest?.at
    // Preserve step-measured tokens when info.tokenCount is 0 or older than the latest step
    const keepPrevTokens =
      prev !== undefined &&
      prev.tokens > 0 &&
      (info.tokenCount === 0 || (reqAt !== undefined && prev.lastAt !== undefined && reqAt < prev.lastAt))
    const tokens = keepPrevTokens ? prev.tokens : info.tokenCount
    const samples = info.tokenSamples.length > 0 ? info.tokenSamples.slice(-MAX_AGENT_SAMPLES) : (prev?.samples ?? [])
    const cacheEnd = cacheEndFromInfo(info) ?? prev?.cacheEnd ?? null
    const finished = isFinishedPhase(info.status)

    records.set(info.id, {
      id: info.id,
      origin: prev?.origin ?? 'list',
      name: info.name || prev?.name || info.description || info.type || info.id,
      description: info.description || prev?.description || '',
      type: info.type || prev?.type || 'subagent',
      kind: info.kind,
      phase: info.status,
      taskStatus: info.taskStatus,
      ...((info.parentId ?? prev?.parentId) ? { parentId: info.parentId ?? prev?.parentId } : {}),
      label: info.label || prev?.label || info.description || info.name || info.id,
      ...((info.model ?? prev?.model) ? { model: info.model ?? prev?.model } : {}),
      ...((info.effort ?? prev?.effort) !== undefined ? { effort: info.effort ?? prev?.effort } : {}),
      ...((info.cwd || prev?.cwd) ? { cwd: info.cwd || prev?.cwd } : {}),
      ...(prev?.isFork !== undefined ? { isFork: prev.isFork } : {}),
      ...(prev?.baseTokens !== undefined ? { baseTokens: prev.baseTokens } : {}),
      tokens,
      ...((info.contextWindowSize ?? prev?.window) !== undefined ? { window: info.contextWindowSize ?? prev?.window } : {}),
      samples,
      stepDelta: prev?.stepDelta ?? 0,
      startedAt: prev?.startedAt ?? info.startTime,
      lastAt: Math.max(prev?.lastAt ?? 0, reqAt ?? 0) || prev?.lastAt,
      ...(finished ? { endedAt: prev?.endedAt ?? reqAt ?? now } : {}),
      cacheEnd,
      ...((info.cost?.usd ?? prev?.cost) !== undefined ? { cost: info.cost?.usd ?? prev?.cost } : {}),
      turns: prev?.turns ?? 0,
      steps: prev?.steps ?? 0,
      compactions: prev?.compactions ?? 0,
      ...(prev?.reportTokens !== undefined ? { reportTokens: prev.reportTokens } : {}),
      ...(prev?.reportTo !== undefined ? { reportTo: prev.reportTo } : {}),
      hasRow: info.hasRow,
      ...(prev?.wrappedUp !== undefined ? { wrappedUp: prev.wrappedUp } : {}),
      ...(prev?.eaters !== undefined ? { eaters: prev.eaters } : {}),
      ...(prev?.eatersAt !== undefined ? { eatersAt: prev.eatersAt } : {}),
      ...(prev?.eatersDenied !== undefined ? { eatersDenied: prev.eatersDenied } : {}),
    })
  }
  evictIfNeeded()
  maybeAutoOpenOnActive(wasActive, deps)
  await flushNow(deps)
}

const getOrCreateEaterIndex = (agentId: string): EaterIndex => {
  const existing = eaterIndices.get(agentId)
  if (existing) {
    // Refresh LRU order
    eaterIndices.delete(agentId)
    eaterIndices.set(agentId, existing)
    return existing
  }
  if (eaterIndices.size >= MAX_EATER_INDICES) {
    const oldest = eaterIndices.keys().next().value
    if (oldest !== undefined) eaterIndices.delete(oldest)
  }
  const fresh = new EaterIndex()
  eaterIndices.set(agentId, fresh)
  return fresh
}

export async function scanAgentEaters($: EngineInterface, agentId: string, deps: AgentsDeps, force = false) {
  if (!agentId || lastFocusedAgentId !== agentId) return
  if (scanningEaters.has(agentId)) return
  const now = await $.clock.now().catch(() => Date.now())
  const lastAt = eaterScanAt.get(agentId)
  if (!force && lastAt !== undefined && now - lastAt < EATER_THROTTLE_MS) return

  const gen = generation
  scanningEaters.add(agentId)
  try {
    const res = await $.session.messages({ agentId, last: 40 }).catch(() => ({ deny: 'unavailable' }))
    if (gen !== generation) return
    eaterScanAt.set(agentId, now)
    const prev = records.get(agentId)
    if (!prev) return
    if (!Array.isArray(res)) {
      records.set(agentId, { ...prev, eatersAt: now, eatersDenied: true })
    } else {
      const cwd = prev.cwd ?? (await $.session.cwd().catch(() => ''))
      if (gen !== generation) return
      const idx = getOrCreateEaterIndex(agentId)
      idx.update(res, cwd)
      records.set(agentId, {
        ...prev,
        eaters: idx.top(5),
        eatersAt: now,
        eatersDenied: false,
      })
    }
    await flushNow(deps)
  } finally {
    scanningEaters.delete(agentId)
  }
}

export function resolveEffectiveFocus(
  selectedAgentId: string | null,
  viewAgentId: string | undefined,
): { effectiveId: string | null; shouldClearSelected: boolean } {
  let shouldClearSelected = false
  let effectiveSelected = selectedAgentId
  if (viewAgentId !== lastViewAgentId) {
    lastViewAgentId = viewAgentId
    if (selectedAgentId !== null) {
      shouldClearSelected = true
      effectiveSelected = null
    }
  }
  const effectiveId = effectiveSelected ?? viewAgentId ?? null
  lastFocusedAgentId = effectiveId
  return { effectiveId, shouldClearSelected }
}

export async function focusAgent($: EngineInterface, agentId: string | null, deps: AgentsDeps) {
  await Promise.all([deps.setAgentGuardTargetIdx(() => 0), deps.setAgentExpanded(false)])
  if (agentId !== null) {
    await $.ui.view({ agentId }).catch(() => ({ deny: 'unavailable' }))
    lastFocusedAgentId = agentId
    await deps.setSelectedAgentId(agentId)
    void scanAgentEaters($, agentId, deps).catch(() => undefined)
  } else {
    await $.ui.view({}).catch(() => undefined)
    lastFocusedAgentId = null
    await deps.setSelectedAgentId(null)
  }
}

export async function cycleAgent(
  $: EngineInterface,
  currentFocusedId: string | null,
  now: number,
  expanded: boolean,
  deps: AgentsDeps,
) {
  const view = deriveSubagentsView(snapshotRecords(), now, expanded)
  const seen = new Set<string>()
  const candidates = [...view.items, ...view.completedItems].filter(c => {
    if (seen.has(c.id)) return false
    seen.add(c.id)
    return true
  })
  if (candidates.length === 0) return
  const targetId =
    currentFocusedId === null
      ? (view.hotAgent?.id ?? candidates[0]!.id)
      : (() => {
          const idx = candidates.findIndex(c => c.id === currentFocusedId)
          return candidates[(idx + 1) % candidates.length]!.id
        })()
  if (targetId && targetId !== currentFocusedId) {
    await focusAgent($, targetId, deps)
  }
}

export async function wrapUpAgent($: EngineInterface, agentId: string, deps: AgentsDeps): Promise<boolean> {
  const rec = records.get(agentId) ?? (await deps.getAgents()).find(a => a.id === agentId)
  if (!rec) return false
  if (rec.phase === 'completed' || rec.phase === 'failed' || rec.phase === 'killed') {
    $.ui.toast('Subagent already finished', { timeoutMs: 5_000 })
    return false
  }
  if (rec.phase === 'pending') {
    $.ui.toast('Subagent has not started yet', { timeoutMs: 5_000 })
    return false
  }
  try {
    const res = await $.session.send({ to: { agentId }, text: WRAP_UP_PROMPT })
    if (res && res.isDelivered === false) {
      $.ui.toast(`Could not reach ${rec.name}${res.reason ? `: ${res.reason}` : ''}`, { timeoutMs: 6_000 })
      return false
    }
    const existing = records.get(agentId) ?? rec
    records.set(agentId, { ...existing, wrappedUp: true })
    await flushNow(deps)
    $.ui.toast(`Asked ${rec.name} to wrap up`, { timeoutMs: 6_000 })
    return true
  } catch (err) {
    $.ui.toast(`Could not reach ${rec.name}: ${reasonOf(err)}`, { timeoutMs: 6_000 })
    return false
  }
}

export async function guardAgentEater(
  $: EngineInterface,
  agentId: string,
  guardsState: GuardsState,
  scale: number,
  targetIdx: number,
  deps: AgentsDeps,
): Promise<boolean> {
  const rec = records.get(agentId) ?? (await deps.getAgents()).find(a => a.id === agentId)
  if (!rec) return false
  const scaledEaters = (rec.eaters ?? []).map(e => ({ ...e, tokens: Math.round(e.tokens * scale) }))
  const floor = rec.window && rec.window > 0 ? Math.max(GUARD_FLOOR, rec.window * 0.01) : GUARD_FLOOR
  const eaten = scaledEaters.filter(e => e.tokens >= floor)
  const g = nextGuard(eaten, await guardsState.read(), targetIdx)
  if (!g) {
    $.ui.toast('Nothing to guard yet: a guard takes a large Read, Bash, Grep, WebFetch or MCP output', { timeoutMs: 5_000 })
    return false
  }
  const ok = await guardSpecific($, g, guardsState)
  if (ok) await deps.setAgentGuardTargetIdx(() => 0)
  return ok
}
