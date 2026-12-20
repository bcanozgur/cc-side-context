import type { EngineInterface } from 'claude-code'

import { estimate, fmt, projectSlug } from './analysis'
import { redactSafe } from './caps'
import { HANDOFF_IGNORE, IGNORE_CONTENT } from './handoff'
import { bumpMetric } from './metrics'

export const DEFAULT_SPILL_THRESHOLD = 20_000
export const SPILL_DIR = '.claude/side-context/spills'
export const SPILL_TTL_MS = 24 * 60 * 60_000
export const SPILL_MAX_BYTES = 50 * 1024 * 1024

const PREVIEW_HEAD_LINES = 30
const PREVIEW_TAIL_LINES = 30
const PREVIEW_MAX_MATCHES = 25
const PREVIEW_MAX_CHARS = 6_000
const MAX_SPILLED_RECORDS = 200
const MAX_PERSISTED_READ_BYTES = 4 * 1024 * 1024

const ERROR_LINE = /(?:error|fail(?:ed|ure)?|exception|traceback|panic|fatal|assert|✗|✘|ERR!|warn(?:ing)?)/i

export type SpillRecord = {
  toolUseId: string
  tool: string
  origTokens: number
  keptTokens: number
  savedTokens: number
  path: string
  agentId?: string
}

const spilledByToolUseId = new Map<string, SpillRecord>()
let allowNextFull = false

export const getSpillRecord = (toolUseId: string): SpillRecord | undefined =>
  toolUseId ? spilledByToolUseId.get(toolUseId) : undefined

export function spillsForAgent(agentId: string): { count: number; savedTokens: number } {
  if (!agentId) return { count: 0, savedTokens: 0 }
  let count = 0
  let savedTokens = 0
  for (const rec of spilledByToolUseId.values()) {
    if (rec.agentId === agentId) {
      count++
      savedTokens += rec.savedTokens
    }
  }
  return { count, savedTokens }
}

export const isAllowNextFullArmed = (): boolean => allowNextFull

export function armAllowNextFull(): void {
  allowNextFull = true
}

export const resetSpillState = (): void => {
  spilledByToolUseId.clear()
  allowNextFull = false
}

const recordSpill = (rec: SpillRecord): void => {
  if (!rec.toolUseId) return
  if (spilledByToolUseId.has(rec.toolUseId)) spilledByToolUseId.delete(rec.toolUseId)
  else if (spilledByToolUseId.size >= MAX_SPILLED_RECORDS) {
    const oldest = spilledByToolUseId.keys().next().value
    if (oldest !== undefined) spilledByToolUseId.delete(oldest)
  }
  spilledByToolUseId.set(rec.toolUseId, rec)
}

const clipLines = (lines: readonly string[], budget: number): string[] => {
  if (budget <= 0 || lines.length === 0) return []
  const out: string[] = []
  let used = 0
  for (const line of lines) {
    const cost = line.length + (out.length > 0 ? 1 : 0)
    if (used + cost <= budget) {
      out.push(line)
      used += cost
      continue
    }
    const left = budget - used - (out.length > 0 ? 1 : 0)
    if (left >= 16) out.push(`${line.slice(0, left - 1)}…`)
    break
  }
  return out
}

const clipTailLines = (lines: readonly string[], budget: number): string[] => {
  if (budget <= 0 || lines.length === 0) return []
  const out: string[] = []
  let used = 0
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i] ?? ''
    const cost = line.length + (out.length > 0 ? 1 : 0)
    if (used + cost <= budget) {
      out.push(line)
      used += cost
      continue
    }
    const left = budget - used - (out.length > 0 ? 1 : 0)
    if (left >= 16) out.push(`…${line.slice(-(left - 1))}`)
    break
  }
  return out.reverse()
}

// Deterministic smart preview: zero LLM calls, keeps head, matched error/warning
// lines from the middle with 1-based line numbers, and tail, clipped cleanly
// while preserving header and footer.
export function buildSpillPreview(raw: string, spillPath: string, origTokens: number): string {
  const lines = raw.split(/\r?\n/)
  const header = `[cc-side-context spilled ~${fmt(origTokens)} tokens (${lines.length} lines) → ${spillPath}]`
  const footer = `Full output saved at ${spillPath}. Use Read with offset/limit or Grep on that file to inspect specific sections.`

  const head = lines.slice(0, PREVIEW_HEAD_LINES)
  const midStart = PREVIEW_HEAD_LINES
  const midEnd = Math.max(PREVIEW_HEAD_LINES, lines.length - PREVIEW_TAIL_LINES)
  const seen = new Set<string>()
  const matches: string[] = []
  for (let i = midStart; i < midEnd && matches.length < PREVIEW_MAX_MATCHES; i++) {
    const line = lines[i] ?? ''
    if (!ERROR_LINE.test(line)) continue
    const key = line.trim()
    if (!key || seen.has(key)) continue
    seen.add(key)
    matches.push(`L${i + 1}: ${line}`)
  }
  const tail = lines.length > PREVIEW_HEAD_LINES ? lines.slice(midEnd) : []

  const sections: { label: string; lines: string[] }[] = [
    { label: '--- head ---', lines: head },
    ...(matches.length > 0 ? [{ label: '--- matched errors/warnings ---', lines: matches }] : []),
    ...(tail.length > 0 ? [{ label: '--- tail ---', lines: tail }] : []),
  ]

  const joinFull = (secs: { label: string; lines: string[] }[]) =>
    [header, ...secs.flatMap(s => [s.label, ...s.lines]), footer].join('\n')

  const full = joinFull(sections)
  if (full.length <= PREVIEW_MAX_CHARS) return full

  const labelsCost = sections.reduce((sum, s) => sum + s.label.length + 1, 0)
  const bodyBudget = Math.max(0, PREVIEW_MAX_CHARS - header.length - footer.length - labelsCost - 4)
  if (bodyBudget <= 0) {
    return `${header}\n${footer}`.slice(0, PREVIEW_MAX_CHARS)
  }

  // Allocate budget fairly so head, matched errors, and tail all survive
  const hasMatches = matches.length > 0
  const hasTail = tail.length > 0
  const headBudget = Math.floor(bodyBudget * (hasMatches ? 0.35 : hasTail ? 0.5 : 1))
  const matchBudget = hasMatches ? Math.floor(bodyBudget * (hasTail ? 0.35 : 0.65)) : 0
  const tailBudget = Math.max(0, bodyBudget - headBudget - matchBudget)

  const clipped: { label: string; lines: string[] }[] = [
    { label: '--- head ---', lines: clipLines(head, headBudget) },
    ...(hasMatches ? [{ label: '--- matched errors/warnings ---', lines: clipLines(matches, matchBudget) }] : []),
    ...(hasTail ? [{ label: '--- tail ---', lines: clipTailLines(tail, tailBudget) }] : []),
  ]

  const candidate = joinFull(clipped)
  if (candidate.length <= PREVIEW_MAX_CHARS) return candidate
  const room = Math.max(0, PREVIEW_MAX_CHARS - header.length - footer.length - 16)
  const body = clipped
    .flatMap(s => [s.label, ...s.lines])
    .join('\n')
    .slice(0, room)
  return `${header}\n${body}\n…\n${footer}`
}

async function tempSpillDir($: EngineInterface): Promise<string> {
  const tmpRaw =
    (await $.env.get('TMPDIR').catch(() => undefined)) ||
    (await $.env.get('TEMP').catch(() => undefined)) ||
    '/tmp'
  const tmpBase = tmpRaw.replace(/[\\/]+$/, '')
  const cwd = await $.session.cwd().catch(() => '')
  const slug = (cwd ? projectSlug(cwd) : 'default').slice(-32)
  return `${tmpBase}/cc-side-context-spills-${slug}`
}

export async function writeSpillFile($: EngineInterface, toolUseId: string, rawText: string): Promise<string> {
  const safeId = toolUseId.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 48) || String(await $.clock.now())
  const safe = await redactSafe($, rawText)
  const ignoreExists = await $.fs.exists(HANDOFF_IGNORE).catch(() => true)
  let targetPath = `${SPILL_DIR}/${safeId}.txt`
  if (ignoreExists === false) {
    const ignored = await $.fs
      .write(HANDOFF_IGNORE, IGNORE_CONTENT)
      .then(() => true)
      .catch(() => false)
    if (!ignored) {
      targetPath = `${await tempSpillDir($)}/${safeId}.txt`
    }
  }
  await $.fs.write(targetPath, safe)
  if (!/^[A-Za-z]:[\\/]/.test(targetPath)) {
    await $.process
      .run(['chmod', '600', targetPath])
      .then(() => undefined)
      .catch(() => undefined)
  }
  return targetPath
}

export async function pruneSpills($: EngineInterface): Promise<void> {
  try {
    const [entries, now] = await Promise.all([
      $.fs.list(SPILL_DIR).catch(() => []),
      $.clock.now(),
    ])
    const files = entries.filter(f => f.kind === 'file')
    const kept: typeof files = []
    for (const f of files) {
      if (now - f.mtimeMs > SPILL_TTL_MS) {
        await $.fs.remove(`${SPILL_DIR}/${f.name}`).catch(() => undefined)
      } else {
        kept.push(f)
      }
    }
    let total = kept.reduce((sum, f) => sum + f.size, 0)
    if (total > SPILL_MAX_BYTES) {
      const oldestFirst = [...kept].sort((a, b) => a.mtimeMs - b.mtimeMs)
      for (const f of oldestFirst) {
        if (total <= SPILL_MAX_BYTES) break
        await $.fs.remove(`${SPILL_DIR}/${f.name}`).catch(() => undefined)
        total -= f.size
      }
    }
  } catch {
    // Fail-open: never break session start if spill pruning fails
  }
}

export async function spillDirSummary($: EngineInterface): Promise<{ count: number; bytes: number }> {
  try {
    const files = (await $.fs.list(SPILL_DIR).catch(() => [])).filter(f => f.kind === 'file')
    return { count: files.length, bytes: files.reduce((sum, f) => sum + f.size, 0) }
  } catch {
    return { count: 0, bytes: 0 }
  }
}

type ToolRunOutput = {
  deny?: unknown
  isError?: boolean
  result?: unknown
  content?: unknown
  [k: string]: unknown
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

const extractRawText = (tool: string, out: ToolRunOutput): string | undefined => {
  if (tool === 'Bash') {
    if (!isRecord(out.result)) return undefined
    if (out.result.isImage === true) return undefined
    const stdout = typeof out.result.stdout === 'string' ? out.result.stdout : ''
    const stderr = typeof out.result.stderr === 'string' ? out.result.stderr : ''
    if (!stdout && !stderr) return undefined
    return [stdout, stderr].filter(Boolean).join('\n')
  }
  if (tool === 'WebFetch') {
    if (!isRecord(out.result) || typeof out.result.result !== 'string') return undefined
    return out.result.result
  }
  if (tool === 'Grep') {
    if (typeof out.result === 'string') return out.result
    if (isRecord(out.result) && typeof out.result.content === 'string') return out.result.content
    return undefined
  }
  if (tool.startsWith('mcp__')) {
    if (Array.isArray(out.content)) {
      const joined = out.content
        .map(b => (isRecord(b) && b.type === 'text' && typeof b.text === 'string' ? b.text : ''))
        .join('')
      return joined || undefined
    }
    if (typeof out.result === 'string') return out.result
    if (out.result !== undefined) {
      try {
        return JSON.stringify(out.result)
      } catch {
        return undefined
      }
    }
    return undefined
  }
  return undefined
}

const replaceWithPreview = <T extends ToolRunOutput>(tool: string, out: T, preview: string): T => {
  if (tool === 'Bash') {
    return { ...out, result: { ...(out.result as Record<string, unknown>), stdout: preview, stderr: '' } }
  }
  if (tool === 'WebFetch') {
    return { ...out, result: { ...(out.result as Record<string, unknown>), result: preview } }
  }
  if (tool === 'Grep') {
    return {
      ...out,
      result: typeof out.result === 'string' ? preview : { ...(out.result as Record<string, unknown>), content: preview },
    }
  }
  if (tool.startsWith('mcp__')) {
    if (Array.isArray(out.content)) {
      const nonText = out.content.filter(b => !(isRecord(b) && b.type === 'text'))
      return { ...out, content: [{ type: 'text' as const, text: preview }, ...nonText] }
    }
    return { ...out, content: [{ type: 'text' as const, text: preview }] }
  }
  return out
}

const persistedPathOf = (tool: string, rec: ToolRunOutput): { path: string; size?: number } | undefined => {
  if (tool !== 'Bash') return undefined
  if (!isRecord(rec.result) || rec.result.isImage === true) return undefined
  const path =
    typeof rec.result.persistedOutputPath === 'string' && rec.result.persistedOutputPath
      ? rec.result.persistedOutputPath
      : typeof rec.result.rawOutputPath === 'string' && rec.result.rawOutputPath
        ? rec.result.rawOutputPath
        : undefined
  if (!path) return undefined
  const size =
    typeof rec.result.persistedOutputSize === 'number' && Number.isFinite(rec.result.persistedOutputSize) && rec.result.persistedOutputSize >= 0
      ? rec.result.persistedOutputSize
      : undefined
  return { path, ...(size !== undefined ? { size } : {}) }
}

export async function maybeSpillResult<T>(
  $: EngineInterface,
  toolName: string,
  e: { tool_use_id?: string; tool?: string; agentId?: string },
  out: T,
  threshold: number,
  onSaved?: (savedTokens: number) => void | Promise<void>,
): Promise<T> {
  if (threshold <= 0 || !isRecord(out)) return out
  const rec = out as ToolRunOutput
  if ('deny' in rec && rec.deny !== undefined) return out
  if (rec.isError === true) return out
  if (!rec.result && !rec.content) return out

  const tool = toolName || e.tool || ''
  const persisted = persistedPathOf(tool, rec)
  if (persisted) {
    const inlineText = extractRawText('Bash', rec) ?? ''
    const inlineTokens = estimate(inlineText)
    const persistedSize = persisted.size ?? (await $.fs.stat(persisted.path).catch(() => undefined))?.size
    const persistedTokens = persistedSize !== undefined ? Math.ceil(persistedSize / 4) : 0
    const canReadPersisted = persistedSize !== undefined && persistedSize <= MAX_PERSISTED_READ_BYTES
    if (canReadPersisted && Math.max(inlineTokens, persistedTokens) >= threshold) {
      if (allowNextFull) {
        allowNextFull = false
        $.ui.toast('Allowed full output (one-shot)', { timeoutMs: 5_000 })
        return out
      }
      const fullText = await $.fs.read(persisted.path).catch(() => undefined)
      if (typeof fullText === 'string' && fullText.length > 0 && fullText.length <= MAX_PERSISTED_READ_BYTES) {
        try {
          const fullTokens = estimate(fullText)
          const toolUseId = typeof e.tool_use_id === 'string' && e.tool_use_id ? e.tool_use_id : String(await $.clock.now())
          const path = await writeSpillFile($, toolUseId, fullText)
          const preview = buildSpillPreview(fullText, path, fullTokens)
          const keptTokens = estimate(preview)
          const savedTokens = Math.max(0, inlineTokens - keptTokens)
          if (typeof e.tool_use_id === 'string' && e.tool_use_id) {
            recordSpill({
              toolUseId: e.tool_use_id,
              tool,
              origTokens: fullTokens,
              keptTokens,
              savedTokens,
              path,
              ...(typeof e.agentId === 'string' && e.agentId ? { agentId: e.agentId } : {}),
            })
          }
          await bumpMetric($, 'spillsCount', 1)
          await bumpMetric($, 'spilledTokensSaved', savedTokens)
          if (savedTokens > 0) await onSaved?.(savedTokens)
          const nextResult = { ...(rec.result as Record<string, unknown>) }
          delete nextResult.persistedOutputPath
          delete nextResult.persistedOutputSize
          nextResult.stdout = preview
          nextResult.stderr = ''
          return { ...rec, result: nextResult } as T
        } catch {
          return out
        }
      }
    }
    if (inlineTokens < threshold) return out
  }

  const rawText = extractRawText(tool, rec)
  if (!rawText) return out

  const origTokens = estimate(rawText)
  if (origTokens < threshold) return out

  if (allowNextFull) {
    allowNextFull = false
    $.ui.toast('Allowed full output (one-shot)', { timeoutMs: 5_000 })
    return out
  }

  try {
    const toolUseId = typeof e.tool_use_id === 'string' && e.tool_use_id ? e.tool_use_id : String(await $.clock.now())
    const path = await writeSpillFile($, toolUseId, rawText)
    const preview = buildSpillPreview(rawText, path, origTokens)
    const keptTokens = estimate(preview)
    const savedTokens = Math.max(0, origTokens - keptTokens)
    if (typeof e.tool_use_id === 'string' && e.tool_use_id) {
      recordSpill({
        toolUseId: e.tool_use_id,
        tool,
        origTokens,
        keptTokens,
        savedTokens,
        path,
        ...(typeof e.agentId === 'string' && e.agentId ? { agentId: e.agentId } : {}),
      })
    }
    await bumpMetric($, 'spillsCount', 1)
    await bumpMetric($, 'spilledTokensSaved', savedTokens)
    await onSaved?.(savedTokens)
    return replaceWithPreview(tool, rec, preview) as T
  } catch {
    return out
  }
}
