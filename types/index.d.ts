export type Kind = 'used' | 'free' | 'buffer' | 'deferred'

export type Row = { name: string; tokens: number; color: string; kind: Kind }

export type Item = { name: string; tokens: number }

// One square of /context's grid, already turned into its glyph
export type Square = { glyph: string; color: string }

// A row beside the grid: its glyph and share of the window, as /context lists it
export type Legend = { name: string; tokens: number; percent: number; color: string; glyph: string }

// A rate-limit window as the last response reported it
export type Limit = { kind: string; percent: number; resetsAt?: string }

export type Snapshot = {
  at: number
  detail: 'summary' | 'full'
  tokens: number
  // The window the context fills: Claude Code's auto-compact window when it
  // set one smaller than the model's (the desktop's 400k default,
  // /autocompact, autoCompactWindow, CLAUDE_CODE_AUTO_COMPACT_WINDOW), the
  // model's otherwise. `percent` is of this window
  window: number
  // The model's own window, as the status line gives it
  modelWindow?: number
  percent: number
  compactAt?: number
  rows: Row[]
  memory: Item[]
  mcp: Item[]
  skills: Item[]
  model: string
  grid: Square[][]
  legend: Legend[]
  // What the breakdown itself counts, which need not equal `tokens`
  counted: number
  measuredAgainst: number
  limits: Limit[]
  cost?: number
}

// Tool results still in the conversation, sized from their text: one call, or
// the same call repeated (`count` times), such as one file read again
export type Eater = { tool: string; target: string; tokens: number; count: number; raw?: string }

export type GuardTool = 'Read' | 'Bash' | 'Grep' | 'WebFetch' | `mcp__${string}__${string}`

// A call the model is asked to narrow next time: a Read of `key` without a
// range, a Bash command `key` without its output trimmed, a Grep without a
// limit, a WebFetch by host, or a heavy MCP tool call.
// `at` when it was set, `lastHit` when it last sent a call back, `hits` how
// often: a local guard idle for 30 days is dropped; a repo guard stays live.
export type Guard = {
  tool: GuardTool
  key: string
  label: string
  tokens: number
  at?: number
  lastHit?: number
  hits?: number
  source?: 'local' | 'repo'
}

// What compactions took out of the transcript: the person's first request,
// and the openings of the summaries they wrote (which read as user messages)
export type Memo = { goal?: string; summaries: string[] }

// The working copy as the engine reports it, for a handoff note and keep-list
export type VcsContext = {
  branch?: string | null
  revision?: string | null
  changes: readonly { path: string; state: string }[]
  diffSummary?: string
}

// Running figures for /side-context stats, counted from launch: the
// transcript keeps no sizes or cache times
export type Stats = { peak: number; compactions: number; colds: number }

// Everything measured about the conversation, in one value so a reading
// lands (and redraws the pane) at once. /clear and /resume start it over.
export type Live = {
  snapshot: Snapshot | null
  // How far the running (or last) turn has grown the context, from `last`:
  // where the context stood as that turn began. Zero as a turn starts
  delta: number
  last: number | null
  // Context after each turn, oldest first
  history: number[]
  eaters: Eater[]
  // When the main thread's last response came back, for the prompt cache
  lastReply: number | null
  warned: { cold: boolean; quality: boolean }
  stats: Stats
  // Exact tokens over estimated ones, from the last exact count: scales the eaters
  scale: number
  // When the last exact count was taken
  exactAt: number | null
  memo: Memo
  // Whether nobody has typed anything in this conversation yet; null until
  // the transcript has been read. Only a fresh conversation offers a resume.
  fresh: boolean | null
  // The main conversation's prompt cache as the engine reports it (2.1.335
  // and newer): when it expires and for how long a request keeps it. Absent
  // on an engine that does not say, where the countdown is worked out
  promptCache?: { expiresAt?: number; ttl: '5m' | '1h' }
  // A resumed conversation's fill as its transcript last reported it: the
  // engine has none until the first response, and its estimate may be taken
  // before the conversation is in place. Dropped once a response reports one.
  seed: number | null
  // Held after a compaction or rewind until the next response of the new window
  // arrives: keeps a stale pre-compact fill (or an un-installed breakdown) from
  // overwriting the updated meter.
  compacted?: {
    id?: number
    kind: 'compact' | 'rewind'
    before?: number
    after?: number
    counted?: boolean
    compactSeen?: boolean
    postSeen?: boolean
    startSeen?: boolean
    cmdSeen?: boolean
    appendSeen?: boolean
    boundarySeen?: boolean
    stepSeen?: boolean
    metricBumped?: boolean
    retries?: number
    at?: number
  }
  // Set after a compaction, rewind, or model switch until the next response
  // arrives: keeps refresh() from restoring the previous window's promptCache.
  cacheStale?: boolean
}

// A past session of this project, as the resume list shows it
export type Recent = { id: string; title: string; at: number }

// The resume list: closed, being read, or showing what it found
export type Picker = { state: 'closed' } | { state: 'loading' } | { state: 'open'; sessions: Recent[] }

// Pending inline confirmation shown inside the pane after saving a handoff note
export type HandoffConfirm = { path: string; resume: string; isTemp: boolean }

export type AgentPhase = 'pending' | 'running' | 'waiting' | 'idle' | 'completed' | 'failed' | 'killed'

// Whether the Subagent runs foot tray is auto-controlled (open while active,
// collapsed when idle) or manually pinned open/closed by the user.
export type SubagentsFold = 'auto' | 'open' | 'closed'

// A subagent or teammate tracked across spawn, turn steps, agent.list(), and agent.report
export type Subagent = {
  id: string
  origin: 'list' | 'spawn' | 'unlisted'
  name: string
  description: string
  type: string
  kind: 'local_agent' | 'in_process_teammate'
  phase: AgentPhase
  taskStatus?: 'pending' | 'running' | 'completed' | 'failed' | 'killed' | 'paused'
  parentId?: string
  label: string
  model?: string
  effort?: string | number
  cwd?: string
  isFork?: boolean
  baseTokens?: number
  tokens: number
  window?: number
  samples: number[]
  stepDelta: number
  startedAt: number
  lastAt?: number
  endedAt?: number
  cacheEnd?: number | null
  cost?: number
  turns: number
  steps: number
  compactions: number
  reportTokens?: number
  reportTo?: string
  hasRow?: boolean
  wrappedUp?: boolean
  eaters?: Eater[]
  eatersAt?: number
  eatersDenied?: boolean
}

declare module 'claude-code' {
  interface PluginState {
    'cc-side-context': {
      live: Live
      expanded: boolean
      storage: boolean
      tick: number
      // A compaction the pane started and has not heard back from yet
      compacting: boolean
      // This project's guards, mirrored from the store so the pane redraws
      guards: Guard[]
      // Which unguarded guardable eater row the pane's ▸ mark targets
      guardTargetIdx: number
      picker: Picker
      // Pending inline handoff rotation confirmation inside the pane
      handoffConfirm: HandoffConfirm | null
      // Whether the pane is open, for the strip above the prompt
      paneOpen: boolean
      // Cumulative estimated tokens saved (spilled outputs + avoided cache rewrites)
      savedTokens: number
      // Retained subagent and teammate context records
      agents: Subagent[]
      // Plugin-selected subagent for inspection (cleared when host view switches)
      selectedAgentId: string | null
      // Which unguarded eater row the Agent Focus View targets with ▸
      agentGuardTargetIdx: number
      // Whether the Agent Focus View shows expanded details
      agentExpanded: boolean
      // Fold state for the Subagent runs foot tray ('auto' = open only while active)
      subagentsFold: SubagentsFold
    }
  }
}
