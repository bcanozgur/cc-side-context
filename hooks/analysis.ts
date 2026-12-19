import type { SessionMessage, ToolUseSummary } from 'claude-code'

import type { Eater, Guard, GuardTool, Memo, VcsContext } from '../types'

// What the pane reads out of the transcript: no API calls, so every figure
// here is an estimate from text length

// Roughly four characters a token for English and code, two for accented
// and non-Latin letters (Turkish, Cyrillic, Greek), one for CJK and emoji
export const estimate = (text: string): number => {
  let ascii = 0
  let other = 0
  let wide = 0
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i)
    if (c < 0x80) ascii++
    else if (c >= 0xd800 && c <= 0xdbff) {
      wide++
      i++
    } else if (c >= 0x2e80) wide++
    else other++
  }
  return Math.ceil(ascii / 4 + other / 2 + wide)
}

// Columns a string takes in a terminal: CJK and emoji take two, combining
// marks and joiners none
const isZeroWidth = (cp: number) =>
  (cp >= 0x300 && cp <= 0x36f) || (cp >= 0x200b && cp <= 0x200f) || (cp >= 0xfe00 && cp <= 0xfe0f) || (cp >= 0x1f3fb && cp <= 0x1f3ff)
const isWide = (cp: number) =>
  (cp >= 0x1100 && cp <= 0x115f) ||
  (cp >= 0x2e80 && cp <= 0xa4cf && cp !== 0x303f) ||
  (cp >= 0xac00 && cp <= 0xd7a3) ||
  (cp >= 0xf900 && cp <= 0xfaff) ||
  (cp >= 0xfe30 && cp <= 0xfe4f) ||
  (cp >= 0xff00 && cp <= 0xff60) ||
  (cp >= 0xffe0 && cp <= 0xffe6) ||
  (cp >= 0x1f300 && cp <= 0x1f64f) ||
  (cp >= 0x1f900 && cp <= 0x1f9ff) ||
  (cp >= 0x20000 && cp <= 0x3fffd)
const columnsOf = (ch: string) => {
  const cp = ch.codePointAt(0) ?? 0
  return isZeroWidth(cp) ? 0 : isWide(cp) ? 2 : 1
}

export const widthOf = (s: string): number => {
  let w = 0
  for (const ch of s) w += columnsOf(ch)
  return w
}

// Cut to `n` columns with an ellipsis, never through a wide character
export const fitWidth = (s: string, n: number): string => {
  if (widthOf(s) <= n) return s
  let out = ''
  let w = 0
  for (const ch of s) {
    const cw = columnsOf(ch)
    if (w + cw > n - 1) break
    out += ch
    w += cw
  }
  return `${out}…`
}

export const padWidth = (s: string, n: number): string => s + ' '.repeat(Math.max(0, n - widthOf(s)))

// 1234 -> 1.2k, 1234567 -> 1.2M
export const fmt = (n: number): string => {
  const a = Math.abs(n)
  if (a >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`
  if (a >= 1000) return `${(n / 1000).toFixed(1)}k`
  return `${Math.round(n)}`
}

export const reasonOf = (err: unknown): string => (err instanceof Error ? err.message : String(err))

const str = (v: unknown): string => (typeof v === 'string' ? v : '')
const tail = (path: string) => path.split(/[\\/]/).filter(Boolean).slice(-2).join('/')
// C:\Users\me or c:/Users/me: on Windows case and separator do not tell paths apart
const isWindowsPath = (path: string) => /^[A-Za-z]:[\\/]/.test(path)
export const isAbsolutePath = (path: string) => path.startsWith('/') || path.startsWith('\\') || isWindowsPath(path)
const windowsKey = (path: string) => path.replace(/\\/g, '/').toLowerCase()
const isInside = (path: string, cwd: string) =>
  path.startsWith(`${cwd}/`) || (isWindowsPath(cwd) && windowsKey(path).startsWith(`${windowsKey(cwd).replace(/\/+$/, '')}/`))
// Inside the project a path is shown from its root, so README.md stays README.md
const short = (path: string, cwd = '') => tail(cwd && isInside(path, cwd) ? path.slice(cwd.replace(/[\\/]+$/, '').length + 1) : path)
const clip = (s: string, n: number) => {
  const flat = s.replace(/\s+/g, ' ').trim()
  return flat.length > n ? `${flat.slice(0, n - 1)}…` : flat
}
const clipTail = (s: string, n: number) => {
  const flat = s.replace(/\s+/g, ' ').trim()
  return flat.length > n ? `…${flat.slice(-(n - 1))}` : flat
}

// Shell words, quotes kept together, and the operators between commands; a
// redirect such as 2>&1 or &>log is a word, not a command in the background
const WORDS = /'[^']*'|"(?:\\.|[^"\\])*"|\d*[<>]&(?:\d+|-)|&>>?[^\s;|&'"]*|&&|\|\||[;|&]|[^\s;|&'"]+/g
const OPERATOR = /^(&&|\|\||[;|&])$/
// Commands that only set the stage for the one doing the work
const PRELUDE = new Set(['cd', 'pushd', 'popd', 'export', 'source', '.', 'set', 'true'])
const WRAPPERS = new Set(['sudo', 'rtk', 'time', 'env', 'nohup', 'command', 'exec', 'xargs'])
// Commands whose first argument says what they do: git status, npm test
const SUBCOMMANDS = new Set(['git', 'npm', 'npx', 'pnpm', 'yarn', 'bun', 'bunx', 'cargo', 'go', 'docker', 'kubectl', 'gh', 'claude', 'make', 'pip', 'pip3', 'brew', 'uv', 'deno'])
const unquote = (w: string) => w.replace(/^(['"])([\s\S]*)\1$/, '$2')
const isFlag = (w: string) => w.startsWith('-')
const isRedirect = (w: string) => /^(\d*[<>]|&>)/.test(w)
// A backslash is a shell escape, save in a Windows path: C:\repo\file.ts
const isPath = (w: string) => (/[/.]/.test(w) && !/[*?|()\\\s]/.test(w) && !isFlag(w)) || (isWindowsPath(w) && !/[*?|()\s]/.test(w))

// What a shell command does, in a few words: the cd and env in front dropped,
// a path made short, a heredoc called a script. Each command of a chain is
// named, as any of them may be the one that printed most; a pipe's later
// stages only trim the first one's output, so they go unnamed.
// `cd /tmp/x && grep -n "a\|b" hooks/register.tsx` -> grep hooks/register.tsx
// `ls && git diff` -> ls && git diff
export const commandOf = (command: string, cwd = ''): string => {
  const words = command.split('\n')[0]?.match(WORDS) ?? []
  // The first stage of each command in the chain
  const firsts: string[][] = [[]]
  let isPiped = false
  for (const w of words) {
    if (w === '|') isPiped = true
    else if (OPERATOR.test(w)) {
      firsts.push([])
      isPiped = false
    } else if (!isPiped) firsts.at(-1)?.push(w)
  }
  const bare = firsts
    .map(seg => {
      let i = 0
      while (i < seg.length && (/^[A-Za-z_][A-Za-z0-9_]*=/.test(seg[i] ?? '') || WRAPPERS.has(seg[i] ?? ''))) i++
      return seg.slice(i)
    })
    .filter(seg => seg.length > 0)
  const working = bare.filter(s => !PRELUDE.has(s[0] ?? ''))
  const segs = working.length > 0 ? working : bare.slice(0, 1)
  if (segs.length === 0) return clip(command, 40)
  const names = [...new Set(segs.map(seg => nameOf(seg, cwd)))]
  return clip(names.join(' && '), 40)
}

// One command of a chain, in a few words: git status, sed hooks/analysis.ts
const nameOf = (seg: string[], cwd: string): string => {
  const name = (seg[0] ?? '').split('/').pop() ?? ''
  const rest = seg.slice(1)
  if (rest.some(w => w.startsWith('<<')) || (/^(python|node|ruby|perl|bash|sh|zsh)/.test(name) && rest.includes('-c'))) return `${name} script`
  // A bare redirect takes the word after it too: `> out.log` names no input
  const args = rest.filter((w, i) => !isFlag(w) && !isRedirect(w) && !/^(\d*[<>]+|&>>?)$/.test(rest[i - 1] ?? '')).map(unquote)
  const path = args.find(isPath)
  const shown = path ? short(path, cwd) : ''
  if (SUBCOMMANDS.has(name) && args[0] && args[0] !== path) return `${name} ${args[0]}${shown ? ` ${shown}` : ''}`
  if (shown) return `${name} ${shown}`
  return args[0] ? `${name} ${args[0]}` : name
}

// The command a guard matches on: the cd, export and env in front dropped
// and the spacing evened, so `cd /repo && npm test` and `npm  test` are one
export const bashKey = (command: string): string => {
  const words = command.replace(/\s+/g, ' ').trim().match(WORDS) ?? []
  let i = 0
  for (;;) {
    while (i < words.length && (/^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i] ?? '') || WRAPPERS.has(words[i] ?? ''))) i++
    if (i >= words.length || !PRELUDE.has(words[i] ?? '')) break
    while (i < words.length && !OPERATOR.test(words[i] ?? '')) i++
    i++
  }
  const rest = words.slice(i)
  return rest.length > 0 ? rest.join(' ') : command.replace(/\s+/g, ' ').trim()
}

// mcp__github__get_issue -> github › get_issue
export const toolLabel = (tool: string): string => {
  const m = /^mcp__(.+?)__(.+)$/.exec(tool)
  return m ? `${m[1]} › ${m[2]}` : tool
}

// What a call worked on, short enough for one row
export const targetOf = (use: Pick<ToolUseSummary, 'tool' | 'input'>, cwd = ''): string => {
  const i = use.input
  const path = str(i.file_path) || str(i.notebook_path) || str(i.path)
  switch (use.tool) {
    case 'Read':
    case 'Edit':
    case 'MultiEdit':
    case 'Write':
    case 'NotebookEdit':
      return short(path, cwd)
    case 'Bash':
      return commandOf(str(i.command), cwd)
    case 'Grep':
    case 'Glob':
      return clip(str(i.pattern), 30) + (path ? ` in ${short(path, cwd)}` : '')
    case 'WebFetch':
      return /^https?:\/\/([^/]+)/.exec(str(i.url))?.[1] ?? ''
    case 'WebSearch':
      return clip(str(i.query), 40)
    case 'Agent':
    case 'Task':
      return clip(str(i.description), 40)
    default: {
      const first = Object.values(i).find(v => typeof v === 'string' && v.length > 0)
      return clip(str(first), 40)
    }
  }
}

// One line on how to keep a tool's output smaller next time
export const tipOf = (tool: string): string => {
  if (tool.startsWith('mcp__')) return 'Ask the MCP tool for fewer fields'
  switch (tool) {
    case 'Read':
      return 'Read a range (offset/limit), not the whole file'
    case 'Bash':
      return 'Pipe noisy output through tail or grep'
    case 'Grep':
    case 'Glob':
      return 'Narrow the pattern or the path'
    case 'WebFetch':
    case 'WebSearch':
      return 'Fetch in a subagent so only its answer lands here'
    case 'Agent':
    case 'Task':
      return 'Ask the subagent for a shorter answer'
    default:
      return 'Run it in a subagent so only its answer lands here'
  }
}

// What a guard matches on: Read path, normalized Bash command, Grep pattern+path,
// WebFetch hostname, or full MCP tool name
export const isGuardTool = (tool: string): tool is GuardTool =>
  tool === 'Read' || tool === 'Bash' || tool === 'Grep' || tool === 'WebFetch' || /^mcp__.+?__.+$/.test(tool)

export const rawOf = (use: Pick<ToolUseSummary, 'tool' | 'input'>): string => {
  switch (use.tool) {
    case 'Read':
      return use.input.offset === undefined && use.input.limit === undefined && use.input.pages === undefined
        ? str(use.input.file_path)
        : ''
    case 'Bash':
      return bashKey(str(use.input.command))
    case 'Grep': {
      const pat = str(use.input.pattern).trim()
      const p = str(use.input.path).trim()
      return pat ? (p ? `${pat}\u0000${p}` : pat) : ''
    }
    case 'WebFetch':
      return /^https?:\/\/([^/]+)/i.exec(str(use.input.url))?.[1]?.toLowerCase() ?? ''
    default:
      return isGuardTool(use.tool) ? use.tool : ''
  }
}

// One row's name: the tool, what it worked on, and how often
export const eaterLabel = (e: Pick<Eater, 'tool' | 'target' | 'count'>): string => `${toolLabel(e.tool)} ${e.target}${e.count > 1 ? ` ×${e.count}` : ''}`

// Calls under this size are not worth a row
const EATER_FLOOR = 500

const fold = (into: Map<string, Eater>, m: SessionMessage, cwd: string, shared: ReadonlyMap<string, Eater> = new Map()) => {
  if (m.role !== 'assistant') return
  for (const use of m.toolUses) {
    if (!use.text) continue
    const target = targetOf(use, cwd)
    const key = `${use.tool}\u0000${target}`
    const tokens = estimate(use.text)
    const seen = into.get(key) ?? shared.get(key)
    if (seen) {
      const raw = seen.raw ?? (rawOf(use) || undefined)
      into.set(key, { ...seen, tokens: seen.tokens + tokens, count: seen.count + 1, ...(raw ? { raw } : {}) })
    } else {
      const raw = rawOf(use)
      into.set(key, { tool: use.tool, target, tokens, count: 1, ...(raw ? { raw } : {}) })
    }
  }
}

// Everything a message puts in the window, roughly: its text, its calls and
// their results (a result is counted on its call, not again on the reply)
const sizeOf = (m: SessionMessage): number =>
  estimate(m.text) + m.toolUses.reduce((sum, u) => sum + estimate(JSON.stringify(u.input) ?? '') + (u.text ? estimate(u.text) : 0), 0)

// Rough token count of a transcript's messages
export const messageTokens = (messages: readonly SessionMessage[]): number => messages.reduce((sum, m) => sum + sizeOf(m), 0)

const signatureOf = (m: SessionMessage | undefined): string =>
  m ? `${m.role}:${m.text.length}:${m.toolUses.map(u => `${u.tool_use_id}:${u.text?.length ?? -1}`).join(',')}` : ''

// The newest messages are counted again each time: a call's result can land
// after the call itself
const TAIL = 2

export const findToolUse = (messages: readonly SessionMessage[], toolUseId: string): ToolUseSummary | undefined => {
  if (!toolUseId) return undefined
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]
    if (!m || m.role !== 'assistant') continue
    const hit = m.toolUses.find(u => u.tool_use_id === toolUseId)
    if (hit) return hit
  }
  return undefined
}

const indexToolUses = (into: Map<string, ToolUseSummary>, m: SessionMessage) => {
  if (m.role !== 'assistant') return
  for (const use of m.toolUses) {
    if (use.tool_use_id) into.set(use.tool_use_id, use)
  }
}

// The eaters kept from one scan to the next, so a long session folds in only
// what is new. A transcript that changed underneath (a compaction, /clear,
// /resume) is folded again from the start.
export class EaterIndex {
  private folded = new Map<string, Eater>()
  private foldedUses = new Map<string, ToolUseSummary>()
  private done = 0
  private head = ''
  private last = ''
  private cwd = ''
  private size = 0
  private tailSize = 0
  private tail = new Map<string, Eater>()
  private tailUses = new Map<string, ToolUseSummary>()

  update(messages: readonly SessionMessage[], cwd = ''): this {
    const stable = Math.max(0, messages.length - TAIL)
    const isSame =
      cwd === this.cwd && this.done <= stable && signatureOf(messages[0]) === this.head && (this.done === 0 || signatureOf(messages[this.done - 1]) === this.last)
    if (!isSame) {
      this.folded = new Map()
      this.foldedUses = new Map()
      this.done = 0
      this.size = 0
      this.cwd = cwd
      this.head = signatureOf(messages[0])
    }
    for (let i = this.done; i < stable; i++) {
      const m = messages[i]
      if (!m) continue
      fold(this.folded, m, cwd)
      indexToolUses(this.foldedUses, m)
      this.size += sizeOf(m)
    }
    this.done = stable
    this.last = signatureOf(messages[stable - 1])
    this.tail = new Map()
    this.tailUses = new Map()
    this.tailSize = 0
    for (const m of messages.slice(stable)) {
      fold(this.tail, m, cwd, this.folded)
      indexToolUses(this.tailUses, m)
      this.tailSize += sizeOf(m)
    }
    return this
  }

  toolUseById(id: string): ToolUseSummary | undefined {
    if (!id) return undefined
    return this.tailUses.get(id) ?? this.foldedUses.get(id)
  }

  // The rough size of the whole conversation, for calibrating against an exact count
  get total(): number {
    return this.size + this.tailSize
  }

  all(): Eater[] {
    const merged = new Map(this.folded)
    for (const [k, v] of this.tail) merged.set(k, v)
    return [...merged.values()]
  }

  top(limit = 5): Eater[] {
    return this.all()
      .filter(e => e.tokens >= EATER_FLOOR)
      .sort((a, b) => b.tokens - a.tokens)
      .slice(0, limit)
  }
}

// The tool results that take the most room, the same call on the same target
// counted together (a file read three times is one row)
export const eatersOf = (messages: readonly SessionMessage[], limit = 5, cwd = ''): Eater[] => new EaterIndex().update(messages, cwd).top(limit)

// All the tool output still in the conversation
export const toolTokens = (messages: readonly SessionMessage[]): number =>
  uses(messages).reduce((sum, use) => sum + (use.text ? estimate(use.text) : 0), 0)

// A guard asks the model to narrow a call that ate a lot last time: a whole
// file read becomes a range, a noisy command gets its output trimmed, a broad
// Grep gets a limit, a WebFetch or MCP call gets narrowed or delegated.
// A call smaller than this is not worth sending back
export const GUARD_FLOOR = 1_000
// Guards one project keeps; the oldest goes first
export const MAX_GUARDS = 50
// Inline badge threshold for heavy tool results
export const HEAVY_TOOL_BADGE_FLOOR = 5_000

const estimateStringBounded = (s: string): number =>
  s.length <= 256_000 ? estimate(s) : Math.ceil(estimate(s.slice(0, 64_000)) * (s.length / 64_000))

const TEXT_CAP = 262_144

const extractText = (v: unknown, budget: { left: number; found: boolean }, depth = 0, seen = new Set<object>()): number => {
  if (v === null || v === undefined || budget.left <= 0 || depth > 4) return 0
  if (typeof v === 'string') {
    budget.found = true
    budget.left -= v.length
    return estimateStringBounded(v)
  }
  if (typeof v === 'object') {
    if (seen.has(v)) return 0
    seen.add(v)
    if (Array.isArray(v)) {
      let sum = 0
      for (let i = 0; i < v.length && i < 64 && budget.left > 0; i++) sum += extractText(v[i], budget, depth + 1, seen)
      return sum
    }
    const rec = v as Record<string, unknown>
    let sum = 0
    for (const k of ['text', 'stdout', 'stderr', 'content', 'result'] as const) {
      if (rec[k] !== undefined && budget.left > 0) sum += extractText(rec[k], budget, depth + 1, seen)
    }
    const file = rec.file
    if (typeof file === 'object' && file !== null && (file as Record<string, unknown>).content !== undefined && budget.left > 0) {
      sum += extractText((file as Record<string, unknown>).content, budget, depth + 1, seen)
    }
    return sum
  }
  return 0
}

// Fast, bounded token estimate for a tool.call result object rendered inline
export const estimateOutput = (output: unknown): number => {
  if (output === null || output === undefined) return 0
  if (typeof output === 'string') return estimateStringBounded(output)
  if (typeof output !== 'object') return 0
  const budget = { left: TEXT_CAP, found: false }
  const extracted = extractText(output, budget)
  if (budget.found) return extracted
  try {
    const serialized = JSON.stringify(output)
    return typeof serialized === 'string' ? estimateStringBounded(serialized) : 0
  } catch {
    return 0
  }
}

export const guardOf = (eater: Eater): Guard | undefined => {
  const tokens = Math.round(eater.tokens / eater.count)
  if (!isGuardTool(eater.tool) || !eater.raw || tokens < GUARD_FLOOR) return undefined
  return { tool: eater.tool, key: eater.raw, label: eater.target, tokens }
}

// Output already narrowed: piped through a filter, or sent to a file
const NARROWED = /\|\s*(head|tail|grep|rg|wc|jq|awk|sed|cut|sort|uniq|less)\b|(?:^|[^\d&])>\s*[^&\s]/

// A guard nobody has run into for this long is dropped
export const GUARD_TTL = 30 * 24 * 60 * 60_000

// Two guards are one when they match the same calls; a Bash guard saved
// before keys were normalized still matches
const samePath = (a: string, b: string) => a === b || (isWindowsPath(a) && isWindowsPath(b) && windowsKey(a) === windowsKey(b))
const sameGrepKey = (a: string, b: string) => {
  if (a === b) return true
  const ai = a.indexOf('\u0000')
  const bi = b.indexOf('\u0000')
  if (ai < 0 || bi < 0) return false
  return a.slice(0, ai) === b.slice(0, bi) && samePath(a.slice(ai + 1), b.slice(bi + 1))
}
export const sameKey = (g: Pick<Guard, 'tool' | 'key'>, tool: string, key: string) => {
  if (g.tool !== tool) return false
  if (tool === 'Read') return samePath(g.key, key)
  if (tool === 'Bash') return bashKey(g.key) === bashKey(key)
  if (tool === 'Grep') return sameGrepKey(g.key, key)
  if (tool === 'WebFetch') return g.key.toLowerCase() === key.toLowerCase()
  return g.key === key
}
export const isGuarded = (gs: readonly Guard[], g: Pick<Guard, 'tool' | 'key'>) => gs.some(x => sameKey(x, g.tool, g.key))

// Whether a guard still stands: repo-committed guards never expire; local ones
// expire if left idle past their lifetime
const rebasePath = (path: string, fromRoot: string, toRoot: string): string => {
  const from = fromRoot.replace(/[\\/]+$/, '')
  const to = toRoot.replace(/[\\/]+$/, '')
  if (!from || !to || from === to) return path
  if (isWindowsPath(from) && isWindowsPath(to) && windowsKey(from) === windowsKey(to)) return path
  if (samePath(path, from)) return to
  if (!isInside(path, from)) return path
  const sep = to.includes('\\') && !to.includes('/') ? '\\' : '/'
  const rel = path.slice(from.length + 1).replace(/[\\/]+/g, sep)
  return `${to}${sep}${rel}`
}

// Rebase Read/Grep absolute paths between repository mainRoot and active worktree root
export const rebaseGuardPaths = (gs: readonly Guard[], fromRoot: string, toRoot: string): Guard[] => {
  const from = fromRoot.replace(/[\\/]+$/, '')
  const to = toRoot.replace(/[\\/]+$/, '')
  if (!from || !to || from === to) return [...gs]
  if (isWindowsPath(from) && isWindowsPath(to) && windowsKey(from) === windowsKey(to)) return [...gs]
  return gs.map(g => {
    if (g.tool === 'Read') {
      const nextKey = rebasePath(g.key, from, to)
      return nextKey === g.key ? g : { ...g, key: nextKey }
    }
    if (g.tool === 'Grep') {
      const sep = g.key.indexOf('\u0000')
      if (sep < 0) return g
      const pattern = g.key.slice(0, sep)
      const path = g.key.slice(sep + 1)
      if (!path) return g
      const nextPath = rebasePath(path, from, to)
      return nextPath === path ? g : { ...g, key: `${pattern}\u0000${nextPath}` }
    }
    return g
  })
}

export const isLive = (g: Guard, now: number): boolean => g.source === 'repo' || now - (g.lastHit ?? g.at ?? now) < GUARD_TTL

// Which guard, if any, a call runs into
export const guardHit = (guards: readonly Guard[], call: { tool: string; input: Record<string, unknown> }, now = 0): Guard | undefined => {
  const i = call.input
  if (call.tool === 'Read' && (i.offset !== undefined || i.limit !== undefined || i.pages !== undefined)) return undefined
  if (call.tool === 'Bash' && NARROWED.test(str(i.command))) return undefined
  if (call.tool === 'Grep' && (i.head_limit !== undefined || i.output_mode === 'files_with_matches' || i.output_mode === 'count')) return undefined
  const raw = rawOf(call)
  return raw ? guards.find(g => sameKey(g, call.tool, raw) && (now === 0 || isLive(g, now))) : undefined
}

export const guardMessage = (g: Guard, tokens = g.tokens): string => {
  switch (g.tool) {
    case 'Read':
      return `cc-side-context guard: reading all of ${g.label} costs ~${fmt(tokens)} tokens of context. Read only the part you need (offset/limit), or Grep for it first. If you really need the whole file, make the same call again.`
    case 'Bash':
      return `cc-side-context guard: \`${g.label}\` printed ~${fmt(tokens)} tokens last time. Narrow its output (| tail -n 40, | grep …, or > a file read in parts). If you need all of it, make the same call again.`
    case 'Grep':
      return `cc-side-context guard: Grep \`${g.label}\` returned ~${fmt(tokens)} tokens last time. Narrow it with head_limit, output_mode: "files_with_matches", or a tighter path/glob. If you really need all of it, make the same call again.`
    case 'WebFetch':
      return `cc-side-context guard: WebFetch from ${g.label} returned ~${fmt(tokens)} tokens last time. Ask for a narrower extraction or run it in a subagent so only the answer lands here. If you really need all of it, make the same call again.`
    default:
      return `cc-side-context guard: ${toolLabel(g.tool)} returned ~${fmt(tokens)} tokens last time. Request fewer fields/a smaller page size, or run it in a subagent. If you really need all of it, make the same call again.`
  }
}

const REPO_GUARDS_NOTE = 'Shared cc-side-context guards — install: /plugin marketplace add bcanozgur/cc-side-context'

// Parse committable `.claude/side-context/guards.json`, resolving relative Read/Grep paths against cwd
export const parseRepoGuards = (text: string, cwd = ''): Guard[] => {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return []
  }
  if (typeof parsed !== 'object' || parsed === null) return []
  const obj = parsed as { version?: unknown; guards?: unknown }
  if (obj.version !== 1 || !Array.isArray(obj.guards)) return []
  const out: Guard[] = []
  const base = cwd.replace(/[\\/]+$/, '')
  for (const rawEntry of obj.guards) {
    if (out.length >= MAX_GUARDS) break
    if (typeof rawEntry !== 'object' || rawEntry === null) continue
    const e = rawEntry as { tool?: unknown; key?: unknown; label?: unknown; tokens?: unknown }
    if (typeof e.tool !== 'string' || !isGuardTool(e.tool)) continue
    if (typeof e.key !== 'string' || !e.key.trim()) continue
    let key = e.key
    let defaultLabel = ''
    if (e.tool === 'Read' && base && !isAbsolutePath(key)) {
      const rel = key.replace(/^(?:\.\/|\.\\)+/, '').replace(/\\/g, '/')
      key = `${base}/${rel}`
    } else if (e.tool === 'Grep') {
      const sep = key.indexOf('\u0000')
      if (sep >= 0) {
        const pattern = key.slice(0, sep)
        const path = key.slice(sep + 1)
        if (path && !isAbsolutePath(path) && base) {
          const rel = path.replace(/^(?:\.\/|\.\\)+/, '').replace(/\\/g, '/')
          key = `${pattern}\u0000${base}/${rel}`
          defaultLabel = `${clip(pattern, 30)} in ${tail(rel)}`
        } else {
          defaultLabel = path ? `${clip(pattern, 30)} in ${short(path, cwd)}` : clip(pattern, 30)
        }
      } else {
        defaultLabel = clip(key, 30)
      }
    }
    const label =
      typeof e.label === 'string' && e.label.trim()
        ? e.label
        : e.tool === 'Read'
          ? short(key, cwd)
          : e.tool === 'Grep'
            ? defaultLabel
            : e.tool.startsWith('mcp__')
              ? toolLabel(key)
              : key
    const tokens = typeof e.tokens === 'number' && Number.isFinite(e.tokens) && e.tokens > 0 ? Math.round(e.tokens) : GUARD_FLOOR
    if (!isGuarded(out, { tool: e.tool, key })) {
      out.push({ tool: e.tool, key, label, tokens, source: 'repo' })
    }
  }
  return out
}

// Serialize guards for `.claude/side-context/guards.json`, relativizing in-repo
// Read/Grep paths to POSIX and skipping out-of-repo machine-local absolute paths
export const serializeRepoGuardsDetailed = (
  gs: readonly Guard[],
  cwd = '',
): { json: string; count: number; skipped: number } => {
  const base = cwd.replace(/[\\/]+$/, '')
  const entries: { tool: GuardTool; key: string; label: string; tokens: number }[] = []
  let skipped = 0
  for (const g of gs) {
    if (entries.length >= MAX_GUARDS) break
    if (!isGuardTool(g.tool) || !g.key) continue
    let key = g.key
    let label = g.label
    if (g.tool === 'Read') {
      if (base && isInside(g.key, base)) {
        key = g.key.slice(base.length + 1).replace(/\\/g, '/')
        label = short(key)
      } else if (isAbsolutePath(g.key)) {
        skipped++
        continue
      } else if (isAbsolutePath(label) || (base && label.includes(base))) {
        label = short(key)
      }
    } else if (g.tool === 'Grep') {
      const sep = g.key.indexOf('\u0000')
      if (sep >= 0) {
        const pattern = g.key.slice(0, sep)
        const path = g.key.slice(sep + 1)
        if (path) {
          if (base && isInside(path, base)) {
            const relPosix = path.slice(base.length + 1).replace(/\\/g, '/')
            key = `${pattern}\u0000${relPosix}`
            label = `${clip(pattern, 30)} in ${tail(relPosix)}`
          } else if (isAbsolutePath(path)) {
            skipped++
            continue
          } else if (isAbsolutePath(label) || (base && label.includes(base))) {
            label = `${clip(pattern, 30)} in ${tail(path)}`
          }
        }
      }
    }
    if (isGuarded(entries, { tool: g.tool, key })) continue
    entries.push({ tool: g.tool, key, label, tokens: Math.round(g.tokens) })
  }
  return {
    json: `${JSON.stringify({ _note: REPO_GUARDS_NOTE, version: 1, guards: entries }, null, 2)}\n`,
    count: entries.length,
    skipped,
  }
}

// Serialize guards for `.claude/side-context/guards.json` with repo-relative POSIX paths
export const serializeRepoGuards = (gs: readonly Guard[], cwd = ''): string => serializeRepoGuardsDetailed(gs, cwd).json

const EDITS = new Set(['Edit', 'MultiEdit', 'Write', 'NotebookEdit'])
const uses = (messages: readonly SessionMessage[]) => messages.flatMap(m => (m.role === 'assistant' ? m.toolUses : []))

const unique = (xs: string[]) => [...new Set(xs.filter(Boolean))]

export const changedFiles = (messages: readonly SessionMessage[]): string[] =>
  unique(uses(messages).filter(u => EDITS.has(u.tool) && !u.isError).map(u => str(u.input.file_path) || str(u.input.notebook_path)))

export const readFiles = (messages: readonly SessionMessage[]): string[] =>
  unique(uses(messages).filter(u => u.tool === 'Read').map(u => str(u.input.file_path)))

// The summary a compaction leaves behind reads as a user message; Claude
// Code's own opens with this line
const SUMMARY = /^This session is being continued from a previous conversation/i

// How a summary is recognized again later: its opening. A long text keeps its
// length and both ends, so two long messages with the same opening differ
export const fingerprintOf = (text: string): string =>
  text.length <= 200 ? text : `${text.length}:${text.slice(0, 120)}:${text.slice(-80)}`

const cleanOf = (text: string) => text.replace(/<(system-reminder|local-command-[a-z]+|command-[a-z]+)>[\s\S]*?<\/\1>/g, '').trim()

// What the person typed: their messages without the reminders and command
// echoes the harness wraps around them, and without compaction summaries
// (`summaries`: the openings of the ones seen written)
export const requestsOf = (messages: readonly SessionMessage[], summaries: readonly string[] = []): string[] =>
  messages
    .filter(m => m.role === 'user' && !(m.toolResults?.length))
    .map(m => cleanOf(m.text))
    .filter(t => t.length > 0 && !SUMMARY.test(t) && !summaries.some(s => s.length > 0 && ((s.length === 200 && t.startsWith(s)) || fingerprintOf(t) === s)))

// The summaries a compaction wrote: the plain user messages afterwards that
// were not there before
export const summariesOf = (before: readonly SessionMessage[], after: readonly SessionMessage[]): string[] => {
  const asked = new Set(before.filter(m => m.role === 'user' && !(m.toolResults?.length)).map(m => cleanOf(m.text)))
  return after
    .filter(m => m.role === 'user' && !(m.toolResults?.length))
    .map(m => cleanOf(m.text))
    .filter(t => t.length > 0 && !asked.has(t))
    .map(fingerprintOf)
}

const createdTaskId = (use: ToolUseSummary, fallback: string): string => {
  if (typeof use.input.taskId === 'string' && use.input.taskId.trim()) return use.input.taskId.trim()
  if (typeof use.input.id === 'string' && use.input.id.trim()) return use.input.id.trim()
  if (typeof use.text === 'string' && use.text.trim()) {
    const t = use.text.trim()
    try {
      const parsed = JSON.parse(t) as { id?: unknown; task?: { id?: unknown } }
      const id = parsed.id ?? parsed.task?.id
      if (typeof id === 'string' || typeof id === 'number') return String(id)
    } catch {
      // Plain-text TaskCreate result
    }
    const m = /(?:task\s*#?|#)(\d+)\b/i.exec(t)
    if (m?.[1]) return m[1]
  }
  return fallback
}

// Unfinished items from both legacy TodoWrite and modern TaskCreate/TaskUpdate
export const openTasks = (messages: readonly SessionMessage[]): string[] => {
  const allUses = uses(messages)
  const out: string[] = []
  const seen = new Set<string>()
  const push = (label: string) => {
    if (!seen.has(label)) {
      seen.add(label)
      out.push(label)
    }
  }

  const todo = allUses.filter(u => u.tool === 'TodoWrite').at(-1)
  const list = Array.isArray(todo?.input.todos) ? (todo.input.todos as unknown[]) : []
  for (const t of list) {
    if (typeof t !== 'object' || t === null) continue
    const { content, status } = t as { content?: unknown; status?: unknown }
    if (typeof content === 'string' && status !== 'completed' && status !== 'deleted') {
      push(`${content}${status === 'in_progress' ? ' (in progress)' : ''}`)
    }
  }

  const tasks = new Map<string, { subject: string; status: string }>()
  let nextSeq = 1
  for (const u of allUses) {
    if (u.tool === 'TaskCreate') {
      const subject = str(u.input.subject) || str(u.input.title) || str(u.input.content)
      if (!subject) continue
      const id = createdTaskId(u, String(nextSeq++))
      const status = typeof u.input.status === 'string' ? u.input.status : 'pending'
      if (status === 'completed' || status === 'deleted') tasks.delete(id)
      else tasks.set(id, { subject, status })
    } else if (u.tool === 'TaskUpdate') {
      const rawId = u.input.taskId ?? u.input.id
      const id = typeof rawId === 'string' || typeof rawId === 'number' ? String(rawId).trim() : ''
      if (!id) continue
      const existing = tasks.get(id)
      const status = typeof u.input.status === 'string' ? u.input.status : existing?.status ?? 'pending'
      const subject = str(u.input.subject) || str(u.input.title) || str(u.input.content) || existing?.subject || ''
      if (status === 'completed' || status === 'deleted') {
        tasks.delete(id)
      } else if (subject) {
        tasks.set(id, { subject, status })
      }
    }
  }
  for (const task of tasks.values()) {
    push(`${task.subject}${task.status === 'in_progress' ? ' (in progress)' : ''}`)
  }
  return out
}

const MAX_FILES = 25

// What compaction is told to keep, on top of its own prompt
export const preserveOf = (messages: readonly SessionMessage[], vcs?: VcsContext): string => {
  const files = unique([...changedFiles(messages), ...(vcs?.changes.map(c => c.path) ?? [])]).slice(-MAX_FILES)
  return [
    'Keep in the summary, as specifically as possible:',
    "1. The user's goal, and every constraint, convention or preference they stated, word for word where short.",
    '2. Every file created or changed, and why.',
    '3. Decisions made, and approaches tried and rejected (with the reason).',
    '4. Open tasks, and the exact next step.',
    '5. Commands that build, test or run the project.',
    ...(vcs?.branch ? ['', `Branch: ${vcs.branch}`] : []),
    ...(files.length > 0 ? ['', 'Files changed this session:', ...files.map(f => `- ${f}`)] : []),
  ].join('\n')
}

// Marks the plugin's own instructions, so they are added only once
export const PRESERVE_MARK = 'Keep in the summary, as specifically as possible:'

const section = (title: string, lines: string[], empty = 'none') =>
  [`## ${title}`, '', ...(lines.length > 0 ? lines : [`_${empty}_`]), '']

// A handoff note a fresh session can start from: built from the transcript,
// so it costs no tokens to write
// `memo`: what earlier compactions left out of the transcript, the goal and
// the summaries they wrote
// `vcs`: the working copy's branch, revision, changes and diff, when known
export const handoffOf = (messages: readonly SessionMessage[], when: string, memo: Memo = { summaries: [] }, vcs?: VcsContext): string => {
  const now = requestsOf(messages, memo.summaries)
  const goal = memo.goal ?? now[0]
  const asks = memo.goal ? [memo.goal, ...now.filter(a => a !== memo.goal)] : now
  const assistantTexts = messages.filter(m => m.role === 'assistant' && m.text.trim()).map(m => m.text.trim())
  const lastAnswer = assistantTexts.at(-1) ?? ''
  const prevSubstantive =
    lastAnswer.length > 0 && lastAnswer.length < 120
      ? [...assistantTexts.slice(0, -1)].reverse().find(t => t.length >= 120)
      : undefined
  const answer = prevSubstantive
    ? clip(`${clipTail(prevSubstantive, Math.max(80, 1500 - lastAnswer.length - 3))} — ${lastAnswer}`, 1500)
    : clip(lastAnswer, 1500)
  const gitLines = vcs
    ? [
        ...(vcs.branch ? [`- Branch: ${vcs.branch}`] : []),
        ...(vcs.revision ? [`- Revision: ${vcs.revision}`] : []),
        ...(vcs.diffSummary ? [`- Diff: ${vcs.diffSummary}`] : []),
        ...vcs.changes.slice(0, MAX_FILES).map(c => `- ${c.path} (${c.state})`),
      ]
    : []
  return [
    `# Handoff · ${when}`,
    '',
    '> Written by cc-side-context from the session transcript. Start a new session with:',
    '> `Read @.claude/side-context/handoff.md and continue from the next step.`',
    '',
    ...section('Goal', goal ? [clip(goal, 800)] : []),
    ...section('Latest requests', asks.slice(1).slice(-3).map(a => `- ${clip(a, 300)}`)),
    ...section('Open tasks', openTasks(messages).map(t => `- [ ] ${t}`)),
    ...(gitLines.length > 0 ? section('Git state', gitLines) : []),
    ...section('Files changed', changedFiles(messages).slice(-MAX_FILES).map(f => `- ${f}`)),
    ...section('Files read', readFiles(messages).slice(-MAX_FILES).map(f => `- ${f}`)),
    ...section('Where it stopped', answer ? [answer] : []),
  ].join('\n')
}

// 2026-10-07 23:08, in local time
export const stamp = (ms: number): string => {
  const d = new Date(ms)
  const two = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}`
}

const LIMIT_NAMES: Record<string, string> = { five_hour: '5h', seven_day: '7d' }
export const limitName = (kind: string) => LIMIT_NAMES[kind] ?? kind.replace(/_/g, ' ')

// Where Claude Code keeps a project's transcripts: its path with every
// character but letters and digits turned into a dash
export const projectSlug = (cwd: string): string => cwd.replace(/[^A-Za-z0-9]/g, '-')

const parse = (line: string): Record<string, unknown> | undefined => {
  try {
    const v: unknown = JSON.parse(line)
    return typeof v === 'object' && v !== null ? (v as Record<string, unknown>) : undefined
  } catch {
    // A line cut at the edge of what was read
    return undefined
  }
}

// A typed prompt's text: the reminders and command echoes around it dropped
const promptOf = (entry: Record<string, unknown>): string => {
  if (entry.type !== 'user' || entry.isMeta === true || entry.isSidechain === true) return ''
  const message = entry.message as { content?: unknown } | undefined
  const content = message?.content
  const text =
    typeof content === 'string'
      ? content
      : Array.isArray(content)
        ? content.map(b => (typeof b === 'object' && b !== null && (b as { type?: unknown }).type === 'text' ? str((b as { text?: unknown }).text) : '')).join(' ')
        : ''
  const clean = cleanOf(text)
  return SUMMARY.test(clean) || clean.startsWith('<') ? '' : clean
}

// What a past session is called, read from the start and the end of its
// transcript: the name given with /rename, else the one Claude gave it, else
// its first prompt. Undefined for a session nobody typed anything in.
export const titleOf = (head: string, tail: string): string | undefined => {
  let custom = ''
  let ai = ''
  for (const line of tail.split('\n')) {
    const e = line.includes('-title"') ? parse(line) : undefined
    if (e?.type === 'custom-title') custom = str(e.customTitle) || custom
    if (e?.type === 'ai-title') ai = str(e.aiTitle) || ai
  }
  let first = ''
  for (const line of head.split('\n')) {
    if (!line.includes('"type":"user"')) continue
    const e = parse(line)
    first = e ? promptOf(e) : ''
    if (first) break
  }
  if (!first && !custom && !ai) return undefined
  return clip(custom || ai || first, 80)
}

// 5m ago, 3h ago, 2d ago
export const agoOf = (ms: number): string => {
  const m = Math.max(0, Math.floor(ms / 60_000))
  if (m < 1) return 'just now'
  if (m < 60) return `${m}m ago`
  const h = Math.round(m / 60)
  if (h < 24) return `${h}h ago`
  return `${Math.round(h / 24)}d ago`
}
