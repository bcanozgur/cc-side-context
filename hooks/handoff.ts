import type { EngineInterface } from 'claude-code'

import type { HandoffConfirm, Live, VcsContext } from '../types'
import { handoffOf, projectSlug, reasonOf, stamp } from './analysis'
import { markCap, redactSafe } from './caps'
import { memoOf } from './compact'
import { bumpMetric } from './metrics'

export type { VcsContext } from '../types'

export const HANDOFF = '.claude/side-context/handoff.md'
export const HANDOFF_PREV = '.claude/side-context/handoff.prev.md'
export const HANDOFF_IGNORE = '.claude/side-context/.gitignore'
export const RESUME = `Read @${HANDOFF} and continue from the next step.`
export const IGNORE_CONTENT = `# Written by cc-side-context: handoff notes hold your prompts, so they stay out of git
*
!guards.json
`

// The working copy as the engine reports it, fail-open: an engine without
// VCS calls, or a folder with no VCS, leaves the note as the transcript alone
export async function readVcsContext($: EngineInterface): Promise<VcsContext | undefined> {
  try {
    const copy = await $.vcs.detect({ path: '.' })
    if (!copy) {
      markCap('vcs', 'ok')
      return undefined
    }
    markCap('vcs', 'ok')
    const [status, diff] = await Promise.all([
      $.vcs.status({ path: copy.root, vcs: copy.vcs }).catch(() => undefined),
      $.vcs.diff({ path: copy.root, vcs: copy.vcs, base: 'head', isStatOnly: true }).catch(() => undefined),
    ])
    const changes = status && status.unknown === undefined ? status.changes.slice(0, 25) : []
    let diffSummary: string | undefined
    if (diff && diff.unknown === undefined && diff.files.length > 0) {
      const added = diff.files.reduce((sum, f) => sum + f.added, 0)
      const removed = diff.files.reduce((sum, f) => sum + f.removed, 0)
      diffSummary = `+${added}/-${removed} lines across ${diff.files.length} file${diff.files.length === 1 ? '' : 's'}`
    }
    return {
      branch: copy.branch,
      revision: copy.revision ? copy.revision.slice(0, 12) : null,
      changes,
      ...(diffSummary ? { diffSummary } : {}),
    }
  } catch (err) {
    markCap('vcs', 'unavailable', reasonOf(err))
    return undefined
  }
}

// A note a fresh session starts from, with where git stood, kept out of git.
// If .gitignore cannot be written the note goes to the OS temp folder rather
// than landing un-gitignored inside the repository.
export type HandoffResult = { path: string; resume: string; message: string; isTemp: boolean }

export const safeBranchSlug = (branch: string): string =>
  branch
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^[.-]+|[.-]+$/g, '')
    .slice(0, 64)
    .replace(/[.-]+$/g, '') || 'branch'

async function tempHandoffPath($: EngineInterface): Promise<string> {
  const tmpDir = (await $.env.get('TMPDIR').catch(() => undefined)) || (await $.env.get('TEMP').catch(() => undefined)) || '/tmp'
  let cwd = ''
  try {
    cwd = await $.session.cwd()
  } catch {
    cwd = ''
  }
  const slug = cwd ? projectSlug(cwd).slice(-40) : 'default'
  return `${tmpDir.replace(/[\\/]+$/, '')}/cc-side-context-handoff-${slug}.md`
}

async function restrictToOwner($: EngineInterface, path: string): Promise<void> {
  if (/^[A-Za-z]:[\\/]/.test(path)) return
  await $.process
    .run(['chmod', '600', path])
    .then(() => undefined)
    .catch(() => undefined)
}

export async function handoff($: EngineInterface, getLive: () => Promise<Live>): Promise<HandoffResult> {
  const messages = await $.session.messages()
  const vcs = await readVcsContext($)
  const note = handoffOf(messages, stamp(await $.clock.now()), await memoOf($, getLive), vcs)
  const safe = await redactSafe($, note)
  const ignoreExists = await $.fs.exists(HANDOFF_IGNORE).catch(() => true)
  let path = HANDOFF
  let isTemp = false
  if (ignoreExists === false) {
    const ignored = await $.fs
      .write(HANDOFF_IGNORE, IGNORE_CONTENT)
      .then(() => true)
      .catch(() => false)
    if (!ignored) {
      path = await tempHandoffPath($)
      isTemp = true
    }
  }
  const resume = `Read @${path} and continue from the next step.`
  if (isTemp) {
    await $.fs.write(path, safe)
  } else {
    const prev = await $.fs.read(HANDOFF).catch(() => undefined)
    await $.fs.write(HANDOFF, safe)
    if (typeof prev === 'string' && prev.trim() && prev !== safe) {
      await $.fs.write(HANDOFF_PREV, prev).catch(() => undefined)
      await restrictToOwner($, HANDOFF_PREV)
    }
    if (vcs?.branch) {
      const branchPath = `.claude/side-context/handoffs/${safeBranchSlug(vcs.branch)}.md`
      await $.fs.write(branchPath, safe).catch(() => undefined)
      await restrictToOwner($, branchPath)
    }
  }
  await restrictToOwner($, path)
  await bumpMetric($, 'handoffsRun')
  await $.ui.copy({ text: resume }).catch(() => undefined)
  return {
    path,
    resume,
    isTemp,
    message: isTemp
      ? `Handoff written to ${path} (could not create .gitignore in the project). Run /clear, then paste (copied): ${resume}`
      : `Handoff written to ${HANDOFF}. Run /clear, then paste (copied): ${resume}`,
  }
}

// Rotate into a fresh session with the resume prompt pre-filled. Returns true
// on rotation, false on refusal/failure (leaving the /clear + paste fallback).
export async function rotateHandoff($: EngineInterface, target: HandoffConfirm): Promise<boolean> {
  const keepMessage = target.isTemp ? `Handoff saved to ${target.path} · /clear, then paste (copied)` : 'Handoff saved · /clear, then paste (copied)'
  try {
    const loaded = await $.session.load({ messages: [] })
    if (loaded && 'skip' in loaded && loaded.skip !== undefined) {
      markCap('sessionLoad', 'unavailable', loaded.skip)
      $.ui.toast(keepMessage, { timeoutMs: 10_000 })
      return false
    }
    markCap('sessionLoad', 'ok')
  } catch (err) {
    markCap('sessionLoad', 'unavailable', reasonOf(err))
    $.ui.toast(keepMessage, { timeoutMs: 10_000 })
    return false
  }
  let filled = false
  try {
    const draft = await $.prompt.fill({ text: target.resume, mode: 'replace' })
    markCap('promptFill', 'ok')
    filled = draft?.isFilled !== false
  } catch (err) {
    markCap('promptFill', 'unavailable', reasonOf(err))
  }
  await bumpMetric($, 'handoffsRotated')
  $.ui.toast(filled ? 'Fresh session ready — press Enter to continue from handoff' : 'Fresh session ready — paste the copied resume prompt', {
    timeoutMs: 10_000,
  })
  return true
}

// Writes the handoff note and copies the resume prompt. When `setConfirm` is
// supplied (pane / strip button), shows an inline confirmation inside the pane
// instead of calling $.ui.ask (which injects an AskUserQuestion card and can
// spin indefinitely on Desktop). When omitted (direct `/side-context handoff
// rotate`), rotates immediately.
export async function handoffPressed(
  $: EngineInterface,
  getLive: () => Promise<Live>,
  setConfirm?: (c: HandoffConfirm | null) => Promise<void>,
): Promise<HandoffResult | undefined> {
  try {
    const res = await handoff($, getLive)
    if (setConfirm) {
      await setConfirm({ path: res.path, resume: res.resume, isTemp: res.isTemp })
      $.ui.toast('Handoff saved (copied) — confirm in the pane to start a fresh session', { timeoutMs: 6_000 })
      return res
    }
    await rotateHandoff($, res)
    return res
  } catch (err) {
    $.ui.toast(`Could not write the handoff: ${reasonOf(err)}`, { timeoutMs: 10_000 })
    return undefined
  }
}
