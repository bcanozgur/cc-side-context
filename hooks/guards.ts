import type { EngineInterface } from 'claude-code'

import type { Guard, Live } from '../types'
import {
  GUARD_FLOOR,
  MAX_GUARDS,
  bashKey,
  eaterLabel,
  estimate,
  fmt,
  guardHit,
  guardMessage,
  guardOf,
  isAbsolutePath,
  isGuardTool,
  isGuarded,
  isLive,
  parseRepoGuards,
  rebaseGuardPaths,
  serializeRepoGuardsDetailed,
  toolLabel,
} from './analysis'
import { HANDOFF_IGNORE, IGNORE_CONTENT } from './handoff'
import { bumpMetric } from './metrics'
import { nextGuard, shownEaters } from './viewmodel'

export { MAX_GUARDS }

// Committable team-shared guards file
export const REPO_GUARDS = '.claude/side-context/guards.json'
// A guarded call asked again within this long goes through
export const RETRY_WINDOW = 10 * 60_000
// Above this a file is sized by its bytes alone, not read through
export const READ_TO_SIZE = 4 * 1024 * 1024

type GuardRoots = { key: string; mainRoot: string; activeRoot: string; cwd: string }

// Guards last across sessions, one list per repository (shared across git worktrees)
export async function guardRoots($: EngineInterface): Promise<GuardRoots> {
  const cwd = await $.session.cwd().catch(() => '')
  let mainRoot = ''
  let activeRoot = ''
  try {
    const copy = await $.vcs.detect({ path: cwd || '.' })
    mainRoot = copy?.mainRoot ?? ''
    activeRoot = copy?.root ?? ''
  } catch {
    mainRoot = ''
    activeRoot = ''
  }
  const resolvedActive = activeRoot && isAbsolutePath(activeRoot) ? activeRoot : cwd
  const canonicalMain = (mainRoot && isAbsolutePath(mainRoot) ? mainRoot : '') || resolvedActive || cwd
  return {
    key: `guards:${canonicalMain}`,
    mainRoot: canonicalMain,
    activeRoot: resolvedActive || canonicalMain,
    cwd,
  }
}

export async function guardKey($: EngineInterface) {
  return (await guardRoots($)).key
}

export const isGuard = (v: unknown): v is Guard =>
  typeof v === 'object' && v !== null && typeof (v as Guard).tool === 'string' && isGuardTool((v as Guard).tool) && typeof (v as Guard).key === 'string'

export const mergeGuards = (local: readonly Guard[], repo: readonly Guard[]): Guard[] => {
  const taggedLocal = local.map(g => ({ ...g, source: 'local' as const }))
  const addedRepo = repo.filter(r => !isGuarded(taggedLocal, r)).map(r => ({ ...r, source: 'repo' as const }))
  return [...taggedLocal, ...addedRepo]
}

export async function saveGuards($: EngineInterface, guards: GuardsState, fn: (gs: Guard[]) => Guard[]) {
  await guards.update(gs => {
    const next = fn(gs)
    const repo = next.filter(g => g.source === 'repo').slice(-MAX_GUARDS)
    const local = next.filter(g => g.source !== 'repo').slice(-MAX_GUARDS)
    return [...local, ...repo]
  })
  const local = (await guards.read()).filter(g => g.source !== 'repo')
  const roots = await guardRoots($)
  const canonical = rebaseGuardPaths(local, roots.activeRoot, roots.mainRoot).map(g => ({ ...g, source: 'local' as const }))
  await (canonical.length > 0 ? $.store.set(roots.key, canonical) : $.store.delete(roots.key))
}

export type GuardsState = {
  read: () => Promise<Guard[]>
  update: (fn: (gs: Guard[]) => Guard[]) => Promise<void>
}

// Guards left idle past their lifetime are dropped as they load; legacy
// guards:${cwd} entries migrate into guards:${mainRoot}; Read/Grep paths are
// rebased between mainRoot and the active worktree; repo guards merge on top
export async function loadGuards($: EngineInterface, guards: GuardsState) {
  const roots = await guardRoots($)
  const legacyKey = roots.cwd && roots.cwd !== roots.mainRoot ? `guards:${roots.cwd}` : undefined
  const [stored, legacyStored, now, rawRepo] = await Promise.all([
    $.store.get(roots.key),
    legacyKey ? $.store.get(legacyKey) : Promise.resolve(undefined),
    $.clock.now(),
    $.fs.read(REPO_GUARDS).catch(() => undefined),
  ])
  const all = Array.isArray(stored) ? stored.filter(isGuard) : []
  const keptCanonical = all.map(g => (g.at === undefined ? { ...g, at: now } : g)).filter(g => isLive({ ...g, source: 'local' }, now))
  const legacyAll = Array.isArray(legacyStored) ? legacyStored.filter(isGuard) : []
  let migrated = false
  if (legacyAll.length > 0) {
    const liveLegacy = legacyAll
      .map(g => (g.at === undefined ? { ...g, at: now } : g))
      .filter(g => isLive({ ...g, source: 'local' }, now))
    const rebasedLegacy = rebaseGuardPaths(liveLegacy, roots.activeRoot, roots.mainRoot)
    for (const g of rebasedLegacy) {
      if (!isGuarded(keptCanonical, g)) {
        keptCanonical.push({ ...g, source: 'local' })
      }
    }
    migrated = true
  }
  const cappedCanonical = keptCanonical.slice(-MAX_GUARDS).map(g => ({ ...g, source: 'local' as const }))
  const runtimeLocal = rebaseGuardPaths(cappedCanonical, roots.mainRoot, roots.activeRoot)
  const repo = typeof rawRepo === 'string' ? parseRepoGuards(rawRepo, roots.activeRoot) : []
  const merged = mergeGuards(runtimeLocal, repo)
  await guards.update(() => merged)
  if (migrated && legacyKey) await $.store.delete(legacyKey)
  if (migrated || keptCanonical.length !== all.length || all.some(g => g.at === undefined)) {
    await (cappedCanonical.length > 0 ? $.store.set(roots.key, cappedCanonical) : $.store.delete(roots.key))
  }
}

export const guardToastOf = (g: Guard): string => {
  switch (g.tool) {
    case 'Read':
      return `Guarded: a whole read of ${g.label} now asks for a range first (this project)`
    case 'Bash':
      return `Guarded: \`${g.label}\` now asks for its output trimmed first (this project)`
    case 'Grep':
      return `Guarded: Grep \`${g.label}\` now asks for a limit or files_with_matches first (this project)`
    case 'WebFetch':
      return `Guarded: WebFetch from ${g.label} now asks for a narrower fetch or subagent (this project)`
    default:
      return `Guarded: ${toolLabel(g.tool)} now asks for fewer fields or a subagent (this project)`
  }
}

export async function guardPressed(
  $: EngineInterface,
  getLive: () => Promise<Live>,
  guards: GuardsState,
  quality: number,
  targetIdx = 0,
): Promise<boolean> {
  const g = nextGuard(shownEaters(await getLive(), quality), await guards.read(), targetIdx)
  // The button stays drawn, dim, when there is nothing to guard
  if (!g) {
    $.ui.toast('Nothing to guard yet: a guard takes a large Read, Bash, Grep, WebFetch or MCP output', { timeoutMs: 5_000 })
    return false
  }
  const at = await $.clock.now()
  await saveGuards($, guards, gs => [...gs, { ...g, at, hits: 0, source: 'local' }])
  $.ui.toast(guardToastOf(g), { timeoutMs: 8_000 })
  return true
}

export async function guardByIndex(
  $: EngineInterface,
  index1Based: number,
  getLive: () => Promise<Live>,
  guards: GuardsState,
  quality: number,
): Promise<{ text: string; added: boolean }> {
  const eaten = shownEaters(await getLive(), quality)
  if (eaten.length === 0) return { text: 'No large outputs to guard yet.', added: false }
  if (!Number.isInteger(index1Based) || index1Based < 1 || index1Based > eaten.length) {
    return { text: `Row ${index1Based} is out of range (1–${eaten.length} shown).`, added: false }
  }
  const eater = eaten[index1Based - 1]!
  const g = guardOf(eater)
  if (!g) {
    return {
      text: `Row ${index1Based} (${eaterLabel(eater)}) cannot be guarded (needs Read, Bash, Grep, WebFetch, or MCP >= ${fmt(GUARD_FLOOR)} tokens).`,
      added: false,
    }
  }
  const gs = await guards.read()
  if (isGuarded(gs, g)) return { text: `Already guarded: ${toolLabel(g.tool)} ${g.label}.`, added: false }
  const at = await $.clock.now()
  await saveGuards($, guards, cur => [...cur, { ...g, at, hits: 0, source: 'local' }])
  return { text: guardToastOf(g), added: true }
}

export async function guardSpecific($: EngineInterface, g: Guard, state: GuardsState): Promise<boolean> {
  const gs = await state.read()
  if (isGuarded(gs, g)) return false
  const at = await $.clock.now()
  await saveGuards($, state, cur => [...cur, { ...g, at, hits: 0, source: 'local' }])
  $.ui.toast(guardToastOf(g), { timeoutMs: 8_000 })
  return true
}

export async function unguard($: EngineInterface, query: string, state: GuardsState): Promise<string> {
  const q = query.trim()
  if (!q) return 'Usage: /side-context unguard <n|name> (run /side-context guards to list numbers).'
  const gs = await state.read()
  if (gs.length === 0) return 'No guards in this project.'

  let target: Guard | undefined
  if (/^\d+$/.test(q)) {
    const idx = Number.parseInt(q, 10)
    if (idx < 1 || idx > gs.length) {
      return `Guard ${idx} is out of range (1–${gs.length}). Run /side-context guards to see numbers.`
    }
    target = gs[idx - 1]
  } else {
    const lower = q.toLowerCase()
    const matches = gs.map((g, i) => ({ g, n: i + 1 })).filter(({ g }) =>
      g.label.toLowerCase().includes(lower) ||
      g.tool.toLowerCase().includes(lower) ||
      toolLabel(g.tool).toLowerCase().includes(lower) ||
      g.key.toLowerCase().includes(lower),
    )
    if (matches.length === 0) return `No guard matching "${q}". Run /side-context guards to list active guards.`
    if (matches.length > 1) {
      const list = matches.map(({ g, n }) => `${n}. ${toolLabel(g.tool)} ${g.label}`).join(', ')
      return `Multiple guards match "${q}": ${list}. Specify a number with /side-context unguard <n>.`
    }
    target = matches[0]!.g
  }

  if (!target) return `No guard matching "${q}".`
  if (target.source === 'repo') {
    return `Cannot remove repo guard "${toolLabel(target.tool)} ${target.label}" — it comes from ${REPO_GUARDS}. Edit or remove it in that file.`
  }
  await saveGuards($, state, cur => cur.filter(g => !(g.source !== 'repo' && g.tool === target.tool && g.key === target.key)))
  return `Removed guard: ${toolLabel(target.tool)} ${target.label}.`
}

export async function exportGuards($: EngineInterface, guards: GuardsState): Promise<string> {
  const gs = await guards.read()
  if (gs.length === 0) return 'No active guards to export.'
  const roots = await guardRoots($)
  const { json, count, skipped } = serializeRepoGuardsDetailed(gs, roots.activeRoot || roots.cwd)
  if (count === 0) {
    return skipped > 0
      ? `No repo-safe guards eligible to export (${skipped} out-of-repo local path${skipped === 1 ? '' : 's'} skipped to avoid leaking machine paths).`
      : 'No active guards to export.'
  }
  await $.fs.write(REPO_GUARDS, json)
  const ignore = await $.fs.read(HANDOFF_IGNORE).catch(() => undefined)
  if (typeof ignore !== 'string') {
    await $.fs.write(HANDOFF_IGNORE, IGNORE_CONTENT).catch(() => undefined)
  } else if (!ignore.split(/\r?\n/).some(line => line.trim() === '!guards.json')) {
    const base = ignore.endsWith('\n') ? ignore : `${ignore}\n`
    await $.fs.write(HANDOFF_IGNORE, `${base}!guards.json\n`).catch(() => undefined)
  }
  const skippedNote = skipped > 0 ? ` (${skipped} out-of-repo local path${skipped === 1 ? '' : 's'} skipped)` : ''
  return `Exported ${count} guard${count === 1 ? '' : 's'} to ${REPO_GUARDS}${skippedNote}. Commit it to share with your team.`
}

// The calls sent back, and when: one asked again unchanged goes through, as
// the model asked twice. Each call has its own entry, so parallel calls and
// calls in between do not use up another's retry.
export const denied = new Map<string, number>()

// A file's size in tokens as it reads now: its text estimated as an eater's
// is, or its bytes at four a token when it is too large to read or unreadable
export async function sizeOf($: EngineInterface, path: string): Promise<number | undefined> {
  const bytes = await $.fs
    .stat(path)
    .then(s => s.size)
    .catch(() => undefined)
  if (bytes === undefined) return undefined
  if (bytes > READ_TO_SIZE) return Math.ceil(bytes / 4)
  const text = await $.fs.read(path).catch(() => undefined)
  return typeof text === 'string' ? estimate(text) : Math.ceil(bytes / 4)
}

export async function guardCall(
  $: EngineInterface,
  call: { tool: string; input: Record<string, unknown>; agentId?: string },
  guards: GuardsState,
) {
  const now = await $.clock.now()
  const hit = guardHit(await guards.read(), call, now)
  if (!hit) return undefined
  for (const [k, at] of denied) if (now - at > RETRY_WINDOW) denied.delete(k)
  const idKey = hit.tool === 'Bash' ? bashKey(hit.key) : hit.tool === 'WebFetch' ? hit.key.toLowerCase() : hit.key
  const id = `${call.agentId ?? 'main'}\u0000${hit.tool}\u0000${idKey}`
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
  await saveGuards($, guards, gs => gs.map(g => (g.tool === hit.tool && g.key === hit.key ? { ...g, lastHit: now, hits: (g.hits ?? 0) + 1 } : g))).catch(() => undefined)
  await bumpMetric($, 'guardHits')
  return guardMessage(hit, tokens)
}
