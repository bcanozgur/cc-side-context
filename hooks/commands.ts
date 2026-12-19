import type { EngineInterface } from 'claude-code'

import { fmt, reasonOf, toolLabel } from './analysis'
import { doctorReport, getCapReasons, getCaps, markCap, redactSafe } from './caps'
import { type CompactDeps, compact } from './compact'
import { type GuardsState, REPO_GUARDS, exportGuards, guardByIndex, guardToastOf, saveGuards, unguard } from './guards'
import { HANDOFF_IGNORE, handoff, handoffPressed } from './handoff'
import { readMetrics } from './metrics'
import { type SessionDeps, hide, paneOf, refresh, show, statsOf } from './session'
import { armAllowNextFull, spillDirSummary } from './spill'
import { nextGuard, shownEaters } from './viewmodel'

export type CommandOptions = {
  quality?: number
  getGuardTargetIdx?: () => Promise<number>
  resetGuardTargetIdx?: () => Promise<void>
  onAction?: (action: 'open' | 'compact' | 'guard') => void
}

// /side-context: one command, a few words each. The hook stays in
// register.tsx; the branching lives here, beside the modules it calls.
export async function runCommand(
  $: EngineInterface,
  rawArg: string,
  deps: SessionDeps,
  compactDeps: CompactDeps,
  guards: GuardsState,
  opts: CommandOptions = {},
) {
  const arg = rawArg.trim().toLowerCase().replace(/\s+/g, ' ')
  const quality = opts.quality ?? 400_000

  // A command holds the turn it runs in and compacting under it is refused,
  // so the compaction starts once the command has answered
  if (arg === 'compact') {
    opts.onAction?.('compact')
    $.clock.after(250, () => void compact($, compactDeps))
    return { text: 'Compacting with the keep-list (goal, rules, changed files, decisions, next step)…' }
  }
  if (arg === 'handoff rotate') {
    $.clock.after(250, () => void handoffPressed($, deps.getLive))
    return { text: 'Writing handoff and starting a fresh session…' }
  }
  if (arg === 'handoff') {
    try {
      return { text: (await handoff($, deps.getLive)).message }
    } catch (err) {
      return { text: `Could not write the handoff: ${reasonOf(err)}` }
    }
  }
  if (arg === 'stats') {
    const text = await statsOf($, deps)
    await $.ui.copy({ text }).catch(() => undefined)
    return { text: `${text}\n\n(copied)` }
  }
  const guardMatch = /^guard(?: (\d+))?$/.exec(arg)
  if (guardMatch) {
    if (guardMatch[1] !== undefined) {
      const idx = Number.parseInt(guardMatch[1], 10)
      const res = await guardByIndex($, idx, deps.getLive, guards, quality)
      if (res.added) {
        opts.onAction?.('guard')
        await opts.resetGuardTargetIdx?.()
      }
      return { text: res.text }
    }
    const targetIdx = (await opts.getGuardTargetIdx?.()) ?? 0
    const g = nextGuard(shownEaters(await deps.getLive(), quality), await guards.read(), targetIdx)
    if (!g) return { text: 'Nothing to guard yet: a guard takes a large Read, Bash, Grep, WebFetch or MCP output.' }
    const at = await $.clock.now()
    await saveGuards($, guards, gs => [...gs, { ...g, at, hits: 0, source: 'local' }])
    opts.onAction?.('guard')
    await opts.resetGuardTargetIdx?.()
    return { text: guardToastOf(g) }
  }
  const unguardMatch = /^unguard(?:\s+([\s\S]*))?$/i.exec(rawArg.trim())
  if (unguardMatch) {
    return { text: await unguard($, unguardMatch[1] ?? '', guards) }
  }
  if (arg === 'guards export') {
    try {
      return { text: await exportGuards($, guards) }
    } catch (err) {
      return { text: `Could not export guards: ${reasonOf(err)}` }
    }
  }
  if (arg === 'guards clear') {
    const repoCount = (await guards.read()).filter(g => g.source === 'repo').length
    await saveGuards($, guards, gs => gs.filter(g => g.source === 'repo'))
    return {
      text:
        repoCount > 0
          ? `Local guards cleared for this project. ${repoCount} repo guard${repoCount === 1 ? '' : 's'} remain${repoCount === 1 ? 's' : ''} in ${REPO_GUARDS}.`
          : 'Guards cleared for this project.',
    }
  }
  if (arg === 'guards') {
    const gs = await guards.read()
    return {
      text:
        gs.length === 0
          ? 'No guards in this project. Press x in the pane (or run /side-context guard) to guard a context eater.'
          : [
              'Guards in this project:',
              ...gs.map(
                (g, i) =>
                  `${i + 1}. ${toolLabel(g.tool)} ${g.label} (~${fmt(g.tokens)})${g.hits ? ` · sent back ${g.hits}×` : ''}${g.source === 'repo' ? ' (repo)' : ''}`,
              ),
              '',
              'Local guards unused for 30 days are dropped. /side-context unguard <n|name> removes one; guards clear removes all local; guards export saves to git.',
            ].join('\n'),
    }
  }
  if (arg === 'spill allow-next' || arg === 'unspill') {
    armAllowNextFull()
    return { text: 'Next oversized tool output will pass through in full (one-shot).' }
  }
  if (arg === 'doctor') {
    if (getCaps().redact === 'unknown') await redactSafe($, 'ok')
    if (getCaps().vcs === 'unknown') {
      try {
        await $.vcs.detect({ path: '.' })
        markCap('vcs', 'ok')
      } catch (err) {
        markCap('vcs', 'unavailable', reasonOf(err))
      }
    }
    let gitignoreStatus: 'present' | 'missing' | 'unknown' = 'unknown'
    try {
      gitignoreStatus = (await $.fs.exists(HANDOFF_IGNORE)) ? 'present' : 'missing'
    } catch {
      // No readable project folder: report the status as unknown
    }
    const [gs, metrics, spillsDir] = await Promise.all([guards.read(), readMetrics($), spillDirSummary($)])
    return {
      text: doctorReport({
        caps: getCaps(),
        capReasons: getCapReasons(),
        gitignoreStatus,
        localGuardCount: gs.filter(g => g.source !== 'repo').length,
        repoGuardCount: gs.filter(g => g.source === 'repo').length,
        metrics,
        spillsDir,
      }),
    }
  }
  if (arg === 'help' || arg === '?') {
    return {
      text: [
        '/side-context                toggle the pane',
        '/side-context on|off         show or hide it',
        '/side-context full           show it with an exact count (token-count API)',
        '/side-context compact        compact, keeping goal, rules, files, decisions, next step',
        '/side-context handoff [rotate]  write .claude/side-context/handoff.md (or rotate to a fresh session)',
        '/side-context stats          a shareable summary of this session (copied)',
        '/side-context guard [1-5]    guard the targeted eater (or row 1–5)',
        '/side-context unguard <n|name> remove one local guard by number or name',
        '/side-context guards         list guards; "guards clear" clears local; "guards export" saves to repo',
        '/side-context unspill        allow the next oversized tool output in full (alias: spill allow-next)',
        '/side-context doctor         what this engine can do, where the store stands, and this project\'s guards',
      ].join('\n'),
    }
  }

  const known = ['', 'on', 'show', 'off', 'hide', 'full']
  if (!known.includes(arg)) return { text: `Unknown option "${arg}". /side-context help lists them.` }

  const shown = (await paneOf($))?.isShown === true
  if (arg === 'off' || arg === 'hide' || (arg === '' && shown)) {
    await hide($, deps)
    return { text: 'Context pane hidden. /side-context brings it back.' }
  }
  opts.onAction?.('open')
  await show($, deps)
  if (arg === 'full') await refresh($, deps, 'full')

  return { text: 'Context pane shown.' }
}
