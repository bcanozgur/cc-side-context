import { expect, mock, test } from 'claude-code/testing'
import type { AgentInfo, On, SessionMessage, SessionUsage, UiPane } from 'claude-code'
import type { TestBody } from 'claude-code/testing'

import {
  EaterIndex,
  GUARD_TTL,
  HEAVY_TOOL_BADGE_FLOOR,
  PRESERVE_MARK,
  agoOf,
  bashKey,
  commandOf,
  eatersOf,
  estimate,
  estimateOutput,
  fingerprintOf,
  fitWidth,
  guardHit,
  handoffOf,
  isLive,
  openTasks,
  parseRepoGuards,
  preserveOf,
  projectSlug,
  rawOf,
  rebaseGuardPaths,
  requestsOf,
  serializeRepoGuards,
  serializeRepoGuardsDetailed,
  targetOf,
  titleOf,
  widthOf,
} from '../hooks/analysis'
import {
  CACHE_ALARM_FLOOR,
  CACHE_NOTIFY_KEY,
  LEAD_1H_MS,
  LEAD_5M_MS,
  alarmEnabledFor,
  cancelCacheAlarm,
  checkCacheAlarmOnTick,
  effectiveTtlMs,
  resetCacheAlarm,
  scheduleCacheAlarm,
} from '../hooks/cache'
import { getCapReasons, getCaps, redactSafe, resetCaps } from '../hooks/caps'
import { REPO_GUARDS, guardRoots } from '../hooks/guards'
import { HANDOFF, HANDOFF_IGNORE, RESUME, handoffPressed, safeBranchSlug } from '../hooks/handoff'
import { EMPTY_METRICS, bumpMetric, readMetrics } from '../hooks/metrics'
import { wrapUpAgent } from '../hooks/agents'
import { type CompactDeps, compact, recordCompaction } from '../hooks/compact'
import { shownEaters } from '../hooks/pane'
import { drawPane } from '../hooks/pane'
import { drawWebPane, meterSource, unfollowOffset } from '../hooks/pane-web'
import { register } from '../hooks/register'
import { autoCompactNote, cacheEndOf, isStaleBreakdown, pinOf, setupOf, toSnapshot, wholeOf, windowOf } from '../hooks/register'
import { SPILL_DIR, SPILL_MAX_BYTES, SPILL_TTL_MS, buildSpillPreview, maybeSpillResult, pruneSpills, resetSpillState, spillsForAgent } from '../hooks/spill'
import { drawStrip } from '../hooks/strip'
import {
  type PaneData,
  RUNWAY_SHOW_TURNS_MAX,
  deriveAgentFocusView,
  derivePaneView,
  derivePromptHint,
  deriveRunway,
  deriveSubagentsView,
  deriveTurnZeroAudit,
  formatAgentContextTag,
  formatResetIn,
  formatRunwayText,
  isSubagentsTrayOpen,
  sparklineSvg,
  sparklineText,
  statusOf,
} from '../hooks/viewmodel'
import type { Live, Snapshot, Subagent } from '../types'

const PANE = 'side-context'
const START = { cwd: '/tmp', surface: 'terminal', isInteractive: true } as const

const usage: SessionUsage = {
  startedAt: 0,
  rateLimits: [],
  context: {
    tokens: 84_000,
    window: 200_000,
    percent: 42,
    breakdown: {
      categories: [
        { name: 'System prompt', tokens: 4_000, color: 'promptBorder', isDeferred: false, kind: 'used' },
        { name: 'Skills', tokens: 9_700, color: 'warning', isDeferred: false, kind: 'used' },
        { name: 'MCP tools (deferred)', tokens: 55_800, color: 'inactive', isDeferred: true, kind: 'deferred' },
        { name: 'Messages', tokens: 70_300, color: 'claude', isDeferred: false, kind: 'used' },
        { name: 'Free space', tokens: 83_000, color: 'inactive', isDeferred: false, kind: 'free' },
        { name: 'Autocompact buffer', tokens: 33_000, color: 'inactive', isDeferred: false, kind: 'buffer' },
      ],
      totalTokens: 84_000,
      maxTokens: 200_000,
      rawMaxTokens: 200_000,
      autocompactSource: 'model-default',
      percentage: 42,
      gridRows: [
        [
          { color: 'promptBorder', isFilled: true, categoryName: 'System prompt', tokens: 4_000, percentage: 2, squareFullness: 1 },
          { color: 'warning', isFilled: true, categoryName: 'Skills', tokens: 9_700, percentage: 5, squareFullness: 0.4 },
          { color: 'inactive', isFilled: false, categoryName: 'Free space', tokens: 83_000, percentage: 41, squareFullness: 0 },
          { color: 'inactive', isFilled: true, categoryName: 'Autocompact buffer', tokens: 33_000, percentage: 16, squareFullness: 1 },
        ],
      ],
      model: 'claude-opus-5-5',
      memoryFiles: [{ path: '/Users/me/.claude/CLAUDE.md', type: 'User', tokens: 1_200 }],
      mcpTools: [],
      agents: [],
      isAutoCompactEnabled: true,
      autoCompactThreshold: 167_000,
      apiUsage: null,
    },
  },
}

// A session that read one big file twice, ran a test command and edited a file
const transcript: SessionMessage[] = [
  { role: 'user', text: '<system-reminder>ignore me</system-reminder>Add retries to the fetch client', toolUses: [] },
  {
    role: 'assistant',
    text: '',
    toolUses: [
      { tool_use_id: 't1', tool: 'Read', input: { file_path: '/repo/src/big.ts' }, text: 'x'.repeat(40_000) },
      { tool_use_id: 't2', tool: 'Bash', input: { command: 'npm test' }, text: 'y'.repeat(8_000) },
      { tool_use_id: 't3', tool: 'Read', input: { file_path: '/repo/src/big.ts' }, text: 'x'.repeat(40_000) },
      { tool_use_id: 't4', tool: 'Edit', input: { file_path: '/repo/src/fetch.ts' }, text: 'ok' },
      { tool_use_id: 't5', tool: 'TodoWrite', input: { todos: [{ content: 'Add backoff', status: 'completed' }, { content: 'Write tests', status: 'pending' }] }, text: 'ok' },
    ],
  },
  { role: 'assistant', text: 'Retries are in; tests are next.', toolUses: [] },
]

// The engine beneath the plugin: a pane list it keeps, and the usage above
const engine = (
  on: On,
  current: SessionUsage = usage,
  messages: () => SessionMessage[] = () => transcript,
  readUsage?: () => SessionUsage,
  cwd: string = START.cwd,
) => {
  const panes: UiPane[] = []
  const toasts: string[] = []
  const breakdowns: (string | undefined)[] = []
  const clock = mock.clock(on, { now: 1_000_000 })
  on('session.start', (_$, e) => ({ cwd: e.cwd }))
  on('session.cwd', () => ({ value: cwd }))
  on('session.measure', (_$, e) => ({ changed: e.changed }))
  on('session.end', (_$, e) => ({ sessionId: e.sessionId }))
  on('turn.complete', (_$, e) => ({ text: e.answer, usage: e.usage }))
  on('turn.start', (_$, e) => ({ turnId: e.turnId }))
  // A model request that asked for a tool, answered at once
  on('turn.step', async function* (_$, e) {
    const reply = { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, model: 'claude-opus-5-5' }
    return { turnId: e.turnId, index: e.index, answer: '', toolUses: [], stopReason: 'tool_use' as const, usage: reply }
  })
  on('command.register', () => ({ value: { command: 'side-context' } }))
  on('session.usage', (_$, e) => {
    breakdowns.push((e as { breakdown?: string } | undefined)?.breakdown)
    return { value: readUsage ? readUsage() : current }
  })
  on('session.messages', () => ({ value: messages() }))
  on('ui.toast', (_$, e) => {
    toasts.push(e.text)
    return { value: undefined }
  })
  on('ui.panes', () => ({ value: panes }))
  on('ui.open', (_$, e) => {
    if (!panes.some(p => p.id === e.id)) {
      panes.push({ id: e.id, title: e.title ?? e.id, isShown: true, isFocused: false, isPlaced: true })
    }
    return { value: { isPlaced: true } }
  })
  on('ui.close', (_$, e) => {
    const i = panes.findIndex(p => p.id === e.id)
    if (i >= 0) panes.splice(i, 1)
    return { value: undefined }
  })
  return { panes, toasts, clock, breakdowns }
}

const run = (args: string) => ({
  command: 'side-context',
  args,
  origin: { kind: 'composer' },
  presentation: { isFullscreen: true, columns: 160 },
} as const)

test('opens on every session start', async ($, on) => {
  const { panes } = engine(on)
  await $.session.start(START)
  expect(panes.map(p => p.id)).toEqual([PANE])
})

test('/side-context toggles the pane; on, off and full are explicit', async ($, on) => {
  const { panes } = engine(on)
  await $.session.start(START)

  await $.command.run(run(''))
  expect(panes).toEqual([])
  await $.command.run(run(''))
  expect(panes.map(p => p.id)).toEqual([PANE])

  await $.command.run(run('on'))
  expect(panes.map(p => p.id)).toEqual([PANE])
  await $.command.run(run('off'))
  expect(panes).toEqual([])
  await $.command.run(run('full'))
  expect(panes.map(p => p.id)).toEqual([PANE])
})

test('draws the breakdown on every surface', async ($, on) => {
  const { panes } = engine(on)
  await $.session.start(START)
  await $.command.run(run('on'))

  for (const surface of ['terminal', 'desktop'] as const) {
    const pane = await $.ui.mount({
      plugin: 'cc-side-context',
      surface,
      component: 'Pane',
      requestId: PANE,
      props: {
        title: 'Context',
        isFocused: false,
        bodyColumns: 40,
        placement: 'dock',
      } as never,
    })
    const drawn = JSON.stringify(await pane.drawn())
    expect(drawn).toContain('84.0k')
    expect(drawn).toContain('116.0k left')
    expect(drawn).toContain('Conversation')
    expect(drawn).toContain('Skills')
    expect(drawn).not.toContain('(deferred) (deferred)')
    if (surface === 'terminal') {
      expect(drawn).not.toContain('Exact count')
      // the bar is the whole window, with auto-compact a mark on it and the room before it
      expect(drawn).toContain(' / 200.0k window')
      expect(drawn).toContain(' 42%')
      expect(drawn).toContain('auto-compact 167.0k')
      expect(drawn).toContain('┃')
      // its key, in the colours of the In context rows
      expect(drawn).toContain('["setup"]')
      expect(drawn).toContain('["conversation"]')
      expect(drawn).not.toContain('["turn"]')
      // full labels, not clipped; an estimate only raises the question
      expect(drawn).toContain('System prompt')
      expect(drawn).toContain('~ rows may be large')
      expect(drawn).not.toContain('? 9.7k')
      expect(drawn).toContain('Disable unused plugins in /plugin')
    } else {
      // laid out by the page at the slot's width, never in counted cells
      expect(drawn).toContain('"width":"100%"')
      expect(drawn).toContain('"minWidth":0')
      // the verdict, a meter over the whole window with the limit marked on it
      expect(drawn).toContain('Filling up')
      // led by its share of the window, as the strip and /context count it
      expect(drawn).toContain('["42%"]')
      expect(drawn).toContain('[" of 200k"]')
      expect(drawn).toContain('"type":"Svg"')
      expect(drawn).toContain('42% of the 200.0k window in use, auto-compact marked at 167.0k')
      expect(drawn).toContain('84.0k used')
      expect(drawn).toContain(' of the 200k window · auto-compact at 167k')
      // every part in a colour of its own, the same on its dot and its stretch of the meter
      expect(drawn).toContain('#3fa877')
      expect(drawn).toContain('#d9a521')
      expect(drawn).toContain('#9a72d8')
      expect(drawn).not.toContain('"suggestion"')
      // one fact per row, with its share of what is in context
      expect(drawn).toContain('System prompt')
      expect(drawn).toContain('["84%"]')
      // on an estimate, a heavy setup row gets an amber `~` warning and dim fix
      // hint — never red `error` (exact count owns red `error`)
      expect(drawn).toContain('~9.7k')
      expect(drawn).not.toContain('? 9.7k')
      expect(drawn).toContain('Amber ~ values are estimates — run Exact count to verify')
      expect(drawn).toContain('"color":"warning"')
      expect(drawn).toContain('Disable unused plugins in /plugin')
      expect(drawn).not.toContain('"color":"error"')
      expect(drawn).not.toContain('Sizes are estimates')
      expect(drawn.match(/"variant":"primary"/g)?.length).toBe(1)
      expect(drawn).toContain('"label":"Exact count","hotkey":"r","variant":"secondary"')
      // the conversation, then the setup under its sum with its parts beneath
      expect(drawn.indexOf('Conversation')).toBeLessThan(drawn.indexOf('loaded at start'))
      expect(drawn.indexOf('loaded at start')).toBeLessThan(drawn.lastIndexOf('System prompt'))
      // on a narrow pane a row's dim detail gives way before its name
      expect(drawn).toContain('"flexShrink":1000')
      // one "Show all" at the foot for every group
      expect(drawn.match(/"hotkey":"e"/g)?.length).toBe(1)
      expect(drawn).toContain('"label":"Show all"')
      // Setup's square is striped with its parts' colours, and the parts hang
      // from a line
      expect(drawn).toContain('"width":1,"height":0.45')
      expect(drawn).toContain('"backgroundColor":"#80808066"')
      // the guard's target carries a mark, not a long note
      expect(drawn).not.toContain('Guard sends it back')
    }
    await pane.unmount()
  }
})

test('on the page the exact count flags a row, its fix under the pointer', async ($, on) => {
  engine(on)
  await $.session.start(START)
  await $.command.run(run('full'))
  const pane = await $.ui.mount({
    plugin: 'cc-side-context',
    surface: 'desktop',
    component: 'Pane',
    requestId: PANE,
    props: { title: 'Context', isFocused: false, bodyColumns: 40, placement: 'dock' } as never,
  })
  const drawn = JSON.stringify(await pane.drawn())
  expect(drawn).toContain('Disable unused plugins in /plugin')
  expect(drawn).toContain('"display":"none"')
  expect(drawn).not.toContain('Amber ~ values are estimates')
  expect(drawn).not.toContain('Exact count')
})

const mount = ($: Parameters<TestBody>[0]) =>
  $.ui.mount({
    plugin: 'cc-side-context',
    surface: 'terminal',
    component: 'Pane',
    requestId: PANE,
    props: { title: 'Context', isFocused: false, bodyColumns: 52, placement: 'dock' } as never,
  })

test('the exact count is the one that flags a row as too large', async ($, on) => {
  engine(on)
  await $.session.start(START)
  await $.command.run(run('full'))

  const drawn = JSON.stringify(await (await mount($)).drawn())
  expect(drawn).toContain('Exact count')
  expect(drawn).not.toContain('may be large')
  expect(drawn).toContain('Exact count')
})

test('a pane whose tab the person shut without the engine hearing opens again from Details and /side-context', async ($, on) => {
  const { panes, clock } = engine(on)
  await $.session.start({ ...START, surface: 'desktop' })
  const band = await strip($, 'desktop')
  await clock.settle()

  await band.press({ key: 'details' })
  await clock.settle()
  expect(panes.map(p => p.id)).toEqual([PANE])

  // the desktop drops the tab from view; the engine still lists the pane,
  // which Details closes and opens again rather than hiding
  panes[0] = { ...panes[0]!, isShown: false }
  await band.press({ key: 'details' })
  await clock.settle()
  expect(panes.map(p => [p.id, p.isShown])).toEqual([[PANE, true]])

  panes[0] = { ...panes[0]!, isShown: false }
  expect((await $.command.run(run(''))).text).toBe('Context pane shown.')
  expect(panes.map(p => [p.id, p.isShown])).toEqual([[PANE, true]])
})

test('storage draws /context grid and its rows, and list goes back', async ($, on) => {
  engine(on)
  await $.session.start(START)
  await $.command.run(run('on'))

  const pane = await mount($)
  // the grid sits behind "more"
  await pane.press({ key: 'details' })
  await pane.press({ key: 'storage' })
  const grid = JSON.stringify(await pane.drawn())
  expect(grid).toContain('Context Usage')
  expect(grid).toContain('claude-opus-5-5')
  expect(grid).toContain('⛁')
  expect(grid).toContain('⛀')
  expect(grid).toContain('⛶')
  expect(grid).toContain('⛝')
  expect(grid).toContain('Skills: ')
  expect(grid).toContain('9.7k tokens (4.9%)')
  // the free row has no "tokens", and the deferred row is not listed
  expect(grid).toContain('Free space: ')
  expect(grid).not.toContain('MCP tools (deferred)')
  expect(grid).toContain('Exact count')

  await pane.press({ key: 'storage' })
  const back = JSON.stringify(await pane.drawn())
  expect(back).not.toContain('Context Usage')
  expect(back).toContain('Conversation')
})

const turn = {
  answer: '',
  durationMs: 1,
  isAborted: false,
  turnId: 'turn',
  reason: 'answer' as const,
}

test('lists the tool results eating the most context, a repeated read as one row', async ($, on) => {
  engine(on)
  await $.session.start(START)
  await $.command.run(run('on'))

  const drawn = JSON.stringify(await (await mount($)).drawn())
  expect(drawn).toContain('Biggest outputs')
  // the tool, then what it ran on, dim
  expect(drawn).toContain('["Read"]')
  expect(drawn).toContain('[" src/big.ts ×2"]')
  expect(drawn).toContain('~20.0k')
  expect(drawn).toContain('[" npm test"]')
  // each row says how much of the conversation it is
  expect(drawn).toContain('of conversation')
  expect(drawn).toContain('~20.0k  28%')
  expect(drawn).toContain('~2.0k   3%')
  // the row x would guard is marked, with no long note under it
  expect(drawn).toContain('▸ ')
  expect(drawn).not.toContain('x guards ▸')
  // a tiny edit result is not worth a row
  expect(drawn).not.toContain('Edit src/fetch.ts')
  // the conversation leads the breakdown; what was loaded at the start follows under its sum
  expect(drawn.indexOf('Conversation')).toBeLessThan(drawn.indexOf('loaded at start'))
  expect(drawn).toContain('[" loaded at start"]')
  // each part hangs from a line under Setup, the last one closing it
  expect(drawn).toContain('├─ ')
  expect(drawn).toContain('└─ ')
  expect(drawn.indexOf('Skills')).toBeLessThan(drawn.indexOf('System prompt'))
})

test('compaction is told to keep decisions and the files changed', async ($, on) => {
  const { toasts, clock } = engine(on)
  const told: (string | undefined)[] = []
  on('session.compact', (_$, e) => {
    told.push(e.instructions)
    return { messages: [{ role: 'user' as const, text: 'Summary', toolUses: [] }], tokensBefore: 150_000, tokensAfter: 20_000 }
  })
  await $.session.start(START)

  await $.command.run(run('on'))
  const result = await $.command.run(run('compact'))
  expect(result.text).toContain('Compacting')
  await clock.advance(300)
  expect(toasts).toContain('Compacted 150.0k → 20.0k; decisions and changed files kept')
  expect(told[0]).toContain('Keep in the summary')
  expect(told[0]).toContain('/repo/src/fetch.ts')

  // a /compact with its own instructions keeps them, and gets ours once
  await $.session.compact({ trigger: 'manual', instructions: 'Focus on the API', messages: transcript })
  expect(told[1]).toContain('Focus on the API')
  expect(told[1]?.split('Keep in the summary').length).toBe(2)
})

// On Windows the test host hands the paths over with backslashes
const slashed = (p: string) => p.replace(/\\/g, '/')

test('handoff writes a note a fresh session can start from', async ($, on) => {
  engine(on)
  const written: { path: string; text: string }[] = []
  const copied: string[] = []
  on('fs.write', (_$, e) => {
    written.push(e)
    return { value: undefined }
  })
  on('ui.copy', (_$, e) => {
    copied.push(e.text)
    return { value: { isCopied: true } }
  })
  await $.session.start(START)

  const result = await $.command.run(run('handoff'))
  expect(result.text).toContain('.claude/side-context/handoff.md')
  expect(slashed(written[0]?.path ?? '').endsWith('.claude/side-context/handoff.md')).toBe(true)
  const note = written[0]?.text ?? ''
  expect(note).toContain('## Goal')
  expect(note).toContain('Add retries to the fetch client')
  expect(note).not.toContain('ignore me')
  expect(note).toContain('- [ ] Write tests')
  expect(note).not.toContain('Add backoff')
  expect(note).toContain('/repo/src/fetch.ts')
  expect(note).toContain('Retries are in; tests are next.')
  expect(copied[0]).toContain('@.claude/side-context/handoff.md')
})

test('counts down the prompt cache, and warns once when it goes cold', async ($, on) => {
  const { toasts, clock } = engine(on)
  await $.session.start(START)
  await $.command.run(run('on'))
  await $.turn.complete(turn)

  const pane = await mount($)
  const warm = JSON.stringify(await pane.drawn())
  // an API key session (no rate limits) has the five-minute cache
  expect(warm).toContain('cache 5m')

  await clock.advance(6 * 60_000)
  expect(JSON.stringify(await pane.drawn())).toContain('cache cold')
  expect(toasts.filter(t => t.includes('Prompt cache expired')).length).toBe(1)
  await clock.advance(5 * 60_000)
  expect(toasts.filter(t => t.includes('Prompt cache expired')).length).toBe(1)
})

test("the cache countdown follows Claude Code's own TTL setting and env", async ($, on) => {
  const { clock } = engine(on)
  // CLAUDE_CODE_PROMPT_CACHE_TTL=1h on an API key session, which would be five minutes
  on('env.get', (_$, e) => ({ value: e.name === 'CLAUDE_CODE_PROMPT_CACHE_TTL' ? '1h' : undefined }))
  await $.session.start(START)
  await $.command.run(run('on'))
  await $.turn.complete(turn)
  const pane = await mount($)
  expect(JSON.stringify(await pane.drawn())).toContain('cache 60m')
  await clock.advance(6 * 60_000)
  expect(JSON.stringify(await pane.drawn())).not.toContain('cache cold')
})

test('pinOf takes Claude Code’s order: force 5m, the env var, the setting, then enable 1h', () => {
  const env = (vars: Record<string, string>) => (k: string) => vars[k]
  expect(pinOf(env({}), {})).toBeUndefined()
  expect(pinOf(env({ ENABLE_PROMPT_CACHING_1H: '1' }), {})).toBe('1h')
  expect(pinOf(env({ ENABLE_PROMPT_CACHING_1H: '1' }), { promptCacheTtl: '5m' })).toBe('5m')
  expect(pinOf(env({ CLAUDE_CODE_PROMPT_CACHE_TTL: '1h' }), { promptCacheTtl: '5m' })).toBe('1h')
  expect(pinOf(env({ FORCE_PROMPT_CACHING_5M: 'true', CLAUDE_CODE_PROMPT_CACHE_TTL: '1h' }), {})).toBe('5m')
  expect(pinOf(env({ CLAUDE_CODE_PROMPT_CACHE_TTL: '30m' }), {})).toBeUndefined()
})

test('a promptCacheTtl in a settings file, or its env block, sets the countdown', async ($, on) => {
  engine(on)
  on('settings.read', () => ({ value: { env: { ENABLE_PROMPT_CACHING_1H: '1' } } }))
  await $.session.start(START)
  await $.command.run(run('on'))
  await $.turn.complete(turn)
  expect(JSON.stringify(await (await mount($)).drawn())).toContain('cache 60m')
})

test('a subscription past its plan limit is on credits, and back to the five-minute cache', async ($, on) => {
  const within: SessionUsage = { ...usage, rateLimits: [{ kind: 'five_hour', percentUsed: 40 }] }
  const over: SessionUsage = { ...usage, rateLimits: [{ kind: 'five_hour', percentUsed: 100 }] }
  engine(on, within)
  await $.session.start(START)
  await $.command.run(run('on'))
  await $.turn.complete(turn)
  const pane = await mount($)
  expect(JSON.stringify(await pane.drawn())).toContain('cache 60m')
  await $.session.measure({ context: usage.context, rateLimits: over.rateLimits, changed: ['rateLimits'] })
  expect(JSON.stringify(await pane.drawn())).toContain('cache 5m')
})

// One model request of a turn, read to its end as the engine reads it
const step = async ($: Parameters<TestBody>[0], index: number, agentId?: string) => {
  const stream = $.turn.step({ turnId: 'turn', index, model: 'claude-opus-5-5', messageCount: index + 1, ...(agentId ? { agentId } : {}) })
  for await (const _ of stream);
  return stream.result
}

test('a turn of many tool calls moves the pane with each response, not only at its end', async ($, on) => {
  const current: SessionUsage = { ...usage, context: { ...usage.context } }
  const { clock, breakdowns } = engine(on, current)
  await $.session.start(START)
  await $.command.run(run('on'))
  await clock.settle()
  const pane = await mount($)
  await $.turn.start({ text: 'Add retries', turnId: 'turn' })

  // session.measure stays quiet until the turn ends; each response moves the
  // figure and reads the breakdown again
  const read = breakdowns.length
  for (const [i, tokens] of [96_000, 118_000].entries()) {
    current.context = { ...usage.context, tokens }
    await step($, i)
    await clock.settle()
  }
  let drawn = JSON.stringify(await pane.drawn())
  expect(drawn).toContain('118.0k')
  // grown since the turn began, not since the response before, and drawn
  // as the bar's end
  expect(drawn).toContain('+34.0k')
  expect(drawn).toContain('["turn"]')
  expect(breakdowns.slice(read)).toContain('summary')

  // a subagent's requests fill its own window, not this one
  current.context = { ...usage.context, tokens: 150_000 }
  await step($, 0, 'agent-1')
  await clock.settle()
  expect(JSON.stringify(await pane.drawn())).not.toContain('150.0k')

  // a rate-limit window moving mid-turn does not restart the count
  current.context = { ...usage.context, tokens: 119_000 }
  await $.session.measure({ context: { ...current.context, breakdown: undefined }, rateLimits: [], changed: ['context', 'rateLimits'] })
  // and the turn's end keeps the whole turn's growth
  current.context = { ...usage.context, tokens: 120_000 }
  await $.session.measure({ context: { ...current.context, breakdown: undefined }, rateLimits: [], changed: ['context'] })
  drawn = JSON.stringify(await pane.drawn())
  expect(drawn).toContain('120.0k')
  expect(drawn).toContain('+36.0k')

  // the next turn counts from there, and has added nothing until it answers
  await $.turn.start({ text: 'Now the tests', turnId: 'turn-2' })
  drawn = JSON.stringify(await pane.drawn())
  expect(drawn).not.toContain('+36.0k')
  expect(drawn).not.toContain('["turn"]')
  current.context = { ...usage.context, tokens: 125_000 }
  await step($, 0)
  await clock.settle()
  expect(JSON.stringify(await pane.drawn())).toContain('+5.0k')
})

test('on a 1M window the bar is the whole window, the quality limit a mark on it', async ($, on) => {
  const b = usage.context.breakdown
  const categories = [
    { name: 'System prompt', tokens: 4_700, color: 'promptBorder', isDeferred: false, kind: 'used' as const },
    { name: 'System tools', tokens: 27_600, color: 'inactive', isDeferred: false, kind: 'used' as const },
    { name: 'Skills', tokens: 6_000, color: 'warning', isDeferred: false, kind: 'used' as const },
    { name: 'Messages', tokens: 94_300, color: 'claude', isDeferred: false, kind: 'used' as const },
  ]
  const at = (tokens: number): SessionUsage => ({
    ...usage,
    context: { tokens, window: 1_000_000, percent: Math.round(tokens / 10_000), breakdown: b && { ...b, categories, maxTokens: 1_000_000, rawMaxTokens: 1_000_000, autoCompactThreshold: 967_000 } },
  })
  const current = at(207_900)
  const { clock } = engine(on, current)
  await $.session.start(START)
  await $.command.run(run('on'))
  await clock.settle()
  await $.turn.start({ text: 'Add retries', turnId: 'turn' })
  current.context = at(212_600).context
  await step($, 0)
  await clock.settle()

  const drawn = JSON.stringify(await (await mount($)).drawn())
  // the window is the bar's end; past half the quality limit the status says so
  expect(drawn).toContain(' / 1.0M window')
  expect(drawn).toContain(' 21%')
  expect(drawn).toContain('● Filling')
  expect(drawn).toContain('quality limit 400.0k')
  expect(drawn).toContain('787.4k left')
  // every part the key names has a cell, small as it is on this scale
  for (const part of ['setup', 'conversation', 'turn']) expect(drawn).toContain(`["${part}"]`)
  expect(drawn).toContain('+4.7k')
})

test('on the page a 1M window fills the whole bar, the quality limit marked on it', async ($, on) => {
  engine(on, { ...big, context: { ...big.context, tokens: 64_000, percent: 6 } })
  await $.session.start(START)
  await $.command.run(run('on'))
  const pane = await $.ui.mount({
    plugin: 'cc-side-context',
    surface: 'desktop',
    component: 'Pane',
    requestId: PANE,
    props: { title: 'Context', isFocused: false, bodyColumns: 40, placement: 'dock' } as never,
  })
  const drawn = JSON.stringify(await pane.drawn())
  expect(drawn).toContain('["6%"]')
  expect(drawn).toContain('[" of 1M"]')
  // under it the room left first, then what the session has used
  expect(drawn).toContain('["936.0k left"]')
  expect(drawn).toContain('[" of the 1M window · quality limit at 400k"]')
  expect(drawn).toContain('["64.0k used"]')
  expect(drawn).toContain('6% of the 1.0M window in use, quality limit marked at 400.0k')
  // the mark sits 40% of the way along, on the lens's bar and the page's
  expect(drawn).toContain('x=\\"142.0\\" width=\\"4\\"')
  expect(drawn).toContain('"flexGrow":336,"minWidth":0,"height":"100%","backgroundColor":"#80808033"}}')
  expect(drawn).toContain('{"type":"Box","props":{"width":0,"flexGrow":400,"minWidth":0}},{"type":"Box","props":{"flexShrink":0,"width":0.35')
  // past the limit the track a shade fainter, then the buffer at the end
  expect(drawn).toContain('{"type":"Box","props":{"width":0,"flexGrow":33,"minWidth":0.35,"height":"100%","backgroundColor":"#5f6b7a"}}')
  expect(drawn).toContain('"flexGrow":567,"minWidth":0,"height":"100%","backgroundColor":"#8080801a"')
  // a bar a line tall, its height the page's own, not a share of a drawing
  expect(drawn).toContain('"width":"100%","height":1,"overflow":"hidden"')
  // either side of it its scale in the page's own type, read as a number
  // line: 0 and the window
  const figure = (text: string) => `{"type":"Box","props":{"flexShrink":0},"children":[{"type":"Text","props":{"dimColor":true},"children":["${text}"]}]}`
  expect(drawn).toContain(`"alignItems":"center"},"children":[${figure('0')}`)
  expect(drawn).toContain(`${figure('1M')}]}`)
})

test('on the page a part thinner than a column is still named under the pointer', async ($, on) => {
  // On a 400-wide bar of 1M, Skills is 1.5 wide and under no column's middle
  const b = big.context.breakdown
  const categories = [
    { name: 'System tools', tokens: 20_000, color: 'inactive', isDeferred: false, kind: 'used' as const },
    { name: 'Skills', tokens: 3_750, color: 'warning', isDeferred: false, kind: 'used' as const },
    { name: 'Messages', tokens: 40_250, color: 'claude', isDeferred: false, kind: 'used' as const },
  ]
  engine(on, { ...big, context: { ...big.context, tokens: 64_000, percent: 6, breakdown: b && { ...b, categories } } })
  await $.session.start(START)
  await $.command.run(run('on'))
  const pane = await $.ui.mount({
    plugin: 'cc-side-context',
    surface: 'desktop',
    component: 'Pane',
    requestId: PANE,
    props: { title: 'Context', isFocused: false, bodyColumns: 40, placement: 'dock' } as never,
  })
  const drawn = JSON.stringify(await pane.drawn())
  expect(drawn).toContain('font-weight=\\"600\\">Skills</tspan>')
  expect(drawn).toContain('font-weight=\\"600\\">Conversation</tspan>')
})

test('with auto-compact off the bar counts towards the window', async ($, on) => {
  const b = usage.context.breakdown
  engine(on, { ...usage, context: { ...usage.context, breakdown: b && { ...b, isAutoCompactEnabled: false } } })
  await $.session.start(START)
  await $.command.run(run('on'))

  const drawn = JSON.stringify(await (await mount($)).drawn())
  expect(drawn).toContain(' / 200.0k window')
  expect(drawn).toContain(' 42%')
  expect(drawn).toContain('116.0k left')
  expect(drawn).toContain('auto-compact off')
  // no limit before the window's end, so no mark
  expect(drawn).not.toContain('┃')
  expect(drawn).not.toContain('░')
})

test('a turn that runs past the cache lifetime keeps the cache warm', async ($, on) => {
  const { toasts, clock } = engine(on)
  await $.session.start(START)
  await $.command.run(run('on'))
  await $.turn.complete(turn)
  await $.turn.start({ text: 'Add retries', turnId: 'turn' })

  // an API key's five minutes, crossed by a turn that keeps sending requests
  for (let i = 0; i < 4; i++) {
    await clock.advance(2 * 60_000)
    await step($, i)
    await clock.settle()
  }
  expect(toasts.filter(t => t.includes('Prompt cache expired'))).toEqual([])
  expect(JSON.stringify(await (await mount($)).drawn())).not.toContain('cache cold')
})

const big: SessionUsage = {
  ...usage,
  rateLimits: [{ kind: 'five_hour', percentUsed: 34 }],
  cost: { usd: 1.5 },
  context: {
    ...usage.context,
    tokens: 300_000,
    window: 1_000_000,
    percent: 30,
    breakdown: usage.context.breakdown && { ...usage.context.breakdown, maxTokens: 1_000_000, rawMaxTokens: 1_000_000, autoCompactThreshold: 967_000 },
  },
}

test('a 1M window warns at the quality budget, long before auto-compact', async ($, on) => {
  const long: SessionUsage = { ...big, context: { ...big.context, tokens: 450_000, percent: 45 } }
  const { toasts } = engine(on, long)
  await $.session.start(START)
  await $.command.run(run('on'))
  for (const tokens of [120_000, 450_000]) {
    await $.session.measure({ context: { ...long.context, tokens, breakdown: undefined }, rateLimits: big.rateLimits, cost: big.cost, changed: ['context'] })
  }

  expect(toasts.filter(t => t.includes('Context passed 400.0k')).length).toBe(1)
  const pane = await mount($)
  const drawn = JSON.stringify(await pane.drawn())
  await pane.unmount()
  expect(drawn).toContain('Time to compact')
  // the bar is the whole 1M window; the quality limit is a mark on it, and the
  // line beside the mark says how far past it the context is
  expect(drawn).toContain(' / 1.0M window')
  expect(drawn).toContain(' 45%')
  expect(drawn).toContain('quality limit 400.0k')
  expect(drawn).toContain('550.0k left')
  expect(drawn).toContain('░')
  // the plan's limits are bars at the foot, blue while under half
  expect(drawn).toContain('["Plan "]')
  expect(drawn).toContain('"color":"#2c84db"')
  expect(drawn).toContain('━')
  expect(drawn).toContain('  34%')
  expect(drawn).toContain('$1.50')
  // a subscription's cache lasts an hour
  await $.turn.complete(turn)
  expect(JSON.stringify(await (await mount($)).drawn())).toContain('cache 60m')
})

test('a /compact from the chat redraws the pane without waiting for a reply', async ($, on) => {
  const current: SessionUsage = { ...big, context: { ...big.context, tokens: 350_000, percent: 35 } }
  const { clock } = engine(on, current)
  on('session.compact', () => ({ messages: [{ role: 'user' as const, text: 'Summary', toolUses: [] }], tokensBefore: 350_000, tokensAfter: 30_000 }))
  await $.session.start(START)
  await $.command.run(run('on'))
  await $.session.measure({ context: { ...current.context, breakdown: undefined }, rateLimits: big.rateLimits, cost: big.cost, changed: ['context'] })
  const pane = await mount($)
  expect(JSON.stringify(await pane.drawn())).toContain('Time to compact')

  // core still reports the old fill while the hook chain runs
  await $.session.compact({ trigger: 'manual', messages: transcript })
  let drawn = JSON.stringify(await pane.drawn())
  expect(drawn).not.toContain('Time to compact')
  expect(drawn).toContain('970.0k left')

  // once installed, the fill is unreported until the next response
  current.context = { ...big.context, tokens: undefined, percent: undefined }
  await clock.advance(600)
  drawn = JSON.stringify(await pane.drawn())
  expect(drawn).not.toContain('Time to compact')
})

test('the pane presses compact and shows it running', async ($, on) => {
  const { toasts, clock } = engine(on)
  let release = () => {}
  on('session.compact', async () => {
    await new Promise<void>(r => (release = r))
    return { messages: [{ role: 'user' as const, text: 'Summary', toolUses: [] }], tokensBefore: 90_000, tokensAfter: 9_000 }
  })
  await $.session.start(START)
  await $.command.run(run('on'))

  const pane = await mount($)
  await pane.press({ key: 'compact' })
  await clock.settle()
  expect(JSON.stringify(await pane.drawn())).toContain('Compacting')
  release()
  await clock.settle()
  // the 9k it reports is the conversation alone: the 13.7k setup is put back
  expect(toasts).toContain('Compacted 90.0k → 22.7k; decisions and changed files kept')
  expect(JSON.stringify(await pane.drawn())).not.toContain('Compacting')
})

test('a resumed or cleared conversation is measured again at once', async ($, on) => {
  const { clock } = engine(on)
  await $.session.start(START)
  await $.command.run(run('on'))
  await $.session.end({ reason: 'resume', sessionId: 'old', resume: { sessionId: 'old' } as never })

  const pane = await mount($)
  await clock.settle()
  const drawn = JSON.stringify(await pane.drawn())
  expect(drawn).not.toContain('Measuring')
  expect(drawn).toContain('84.0k')
})

test('a /resume shows the resumed fill, not an estimate taken before it was in place', async ($, on) => {
  // The engine has no fill until the first response, and its first estimate
  // is of the empty conversation the resume replaces
  const current: SessionUsage = {
    ...usage,
    context: { window: 1_000_000, breakdown: { ...usage.context.breakdown!, totalTokens: 39_800, rawMaxTokens: 1_000_000 } },
  }
  let messages: SessionMessage[] = []
  const { clock } = engine(on, current, () => messages)
  on('classic.SessionStart', () => ({}))
  await $.session.start(START)
  await $.command.run(run('on'))
  const pane = await mount($)
  await clock.settle()

  await $.session.end({ reason: 'resume', sessionId: 'old', resume: { sessionId: 'old' } as never })
  messages = transcript
  await $.classic.SessionStart({ source: 'resume', context_tokens: 540_000, seconds_since_last_response: 60 })
  await clock.settle()
  const resumed = JSON.stringify(await pane.drawn())
  expect(resumed).toContain('540.0k')
  expect(resumed).not.toContain('39.8k')
  expect(resumed).not.toContain('pick up a past one')

  // The first turn grows it from the resumed fill, not from the empty one
  await $.turn.start({ turnId: 't1' } as never)
  current.context = { ...current.context, tokens: 553_600, percent: 55 }
  await $.session.measure({ context: { ...current.context, breakdown: undefined }, rateLimits: [], changed: ['context'] })
  await clock.settle()
  const after = JSON.stringify(await pane.drawn())
  expect(after).toContain('+13.6k')
  expect(after).not.toContain('+513')
})

test('a Bash row says what the command did, not how it was spelled', async () => {
  expect(commandOf('cd /private/tmp/x && grep -n "drawn\\|mount(" /repo/hooks/register.tsx', '/repo')).toBe('grep hooks/register.tsx')
  expect(commandOf("python3 - <<'EOF'\nprint(1)\nEOF")).toBe('python3 script')
  expect(commandOf('sed -n 1,62p hooks/analysis.ts; sed -n 70,90p hooks/analysis.ts')).toBe('sed hooks/analysis.ts')
  expect(commandOf('FOO=1 rtk git status')).toBe('git status')
  expect(commandOf('npm test 2>&1 | tail -20')).toBe('npm test')
  expect(commandOf('ls')).toBe('ls')
  // every command of a chain is named, as any may be the one that printed most
  expect(commandOf('cd /repo && ls && git diff', '/repo')).toBe('ls && git diff')
  expect(commandOf('git status --short && git diff --stat | head -5')).toBe('git status && git diff')
  expect(commandOf('npm test &> out.log')).toBe('npm test')
  expect(commandOf('make build > build.log 2>&1 && ./run.sh')).toBe('make build && run.sh')
  expect(commandOf('cd /repo && ls && git diff && git log && cat hooks/register.tsx', '/repo').length).toBeLessThanOrEqual(40)
})

test('Windows paths are shown short, and a guard matches them whatever their case or slashes', async () => {
  const cwd = 'C:\\repo'
  expect(targetOf({ tool: 'Read', input: { file_path: 'C:\\repo\\hooks\\register.tsx' } }, cwd)).toBe('hooks/register.tsx')
  expect(targetOf({ tool: 'Read', input: { file_path: 'c:/repo/README.md' } }, cwd)).toBe('README.md')
  expect(targetOf({ tool: 'Read', input: { file_path: 'D:\\other\\deep\\dir\\file.ts' } }, cwd)).toBe('dir/file.ts')
  expect(commandOf('cat C:\\repo\\hooks\\analysis.ts', cwd)).toBe('cat hooks/analysis.ts')
  // a backslash elsewhere is still a shell escape, as on macOS and Linux
  expect(commandOf('grep -n "a\\|b" hooks/register.tsx')).toBe('grep hooks/register.tsx')

  const guard = { tool: 'Read' as const, key: 'C:\\repo\\src\\big.ts', label: 'src/big.ts', tokens: 5_000 }
  expect(guardHit([guard], { tool: 'Read', input: { file_path: 'c:/repo/src/big.ts' } })).toBe(guard)
  expect(guardHit([guard], { tool: 'Read', input: { file_path: 'C:\\repo\\src\\other.ts' } })).toBeUndefined()
  // on macOS a path still matches only as written
  expect(guardHit([{ ...guard, key: '/repo/src/big.ts' }], { tool: 'Read', input: { file_path: '/Repo/src/big.ts' } })).toBeUndefined()
})

test('an eater needs a hundredth of the budget for a row, so x never guards a hidden one', async () => {
  const eater = (tokens: number) => ({ tool: 'Bash', target: `cmd ${tokens}`, tokens, count: 1, raw: `cmd ${tokens}` })
  const live = { eaters: [eater(4_000), eater(1_200)], scale: 1, snapshot: { compactAt: 967_000, window: 1_000_000 } }
  // the 400k quality budget: 4k and up
  expect(shownEaters(live as never, 400_000).map(e => e.tokens)).toEqual([4_000])
  // never under a guard's floor, however small the budget
  expect(shownEaters({ ...live, snapshot: { compactAt: 50_000, window: 64_000 } } as never, 0).map(e => e.tokens)).toEqual([4_000, 1_200])
  expect(shownEaters({ ...live, eaters: [eater(800)] } as never, 400_000)).toEqual([])
})

test('x guards the biggest eater: the next whole read is sent back once', async ($, on) => {
  engine(on)
  mock.store(on)
  const read: string[] = []
  on('tool.call', (_$, e) => {
    read.push(e.tool)
    return { result: { text: 'ok' } } as never
  })
  await $.session.start(START)
  await $.command.run(run('on'))

  const pane = await mount($)
  await pane.press({ key: 'guard' })
  const guarded = JSON.stringify(await pane.drawn())
  expect(guarded).toContain('✓ ')
  expect(guarded).toContain(' · guarded')
  // the mark moves on to the next row x would guard
  expect(guarded).toContain('▸ ')

  const first = await $.tool.call({ tool: 'Read', file_path: '/repo/src/big.ts' } as never)
  expect(JSON.stringify(first)).toContain('offset/limit')
  expect(read.length).toBe(0)
  // a range goes through, and so does the same whole read asked again
  await $.tool.call({ tool: 'Read', file_path: '/repo/src/big.ts', offset: 1, limit: 50 } as never)
  await $.tool.call({ tool: 'Read', file_path: '/repo/src/big.ts' } as never)
  expect(read.length).toBe(2)

  expect((await $.command.run(run('guards'))).text).toContain('Read src/big.ts')
  await $.command.run(run('guards clear'))
  expect((await $.command.run(run('guards'))).text).toContain('No guards')
})

test('a guarded file is sized as it reads now: CJK text is not counted at a quarter of its bytes', async ($, on) => {
  engine(on)
  mock.store(on)
  const passed: string[] = []
  on('tool.call', (_$, e) => {
    passed.push(e.tool)
    return { result: { text: 'ok' } } as never
  })
  // 3,300 bytes of English: some 825 tokens, below the guard's floor
  let text = 'a'.repeat(3_300)
  on('fs.stat', () => ({ value: { kind: 'file', size: 3_300, mtimeMs: 0 } }) as never)
  on('fs.read', () => ({ value: text }) as never)
  await $.session.start(START)
  await $.command.run(run('on'))
  await (await mount($)).press({ key: 'guard' })

  const small = await $.tool.call({ tool: 'Read', file_path: '/repo/src/big.ts' } as never)
  expect(JSON.stringify(small)).not.toContain('offset/limit')
  expect(passed).toEqual(['Read'])

  // the same 3,300 bytes as 1,100 CJK characters are some 1,100 tokens: sent back
  text = '漢'.repeat(1_100)
  const denied = await $.tool.call({ tool: 'Read', file_path: '/repo/src/big.ts' } as never)
  expect(JSON.stringify(denied)).toContain('offset/limit')
  expect(passed).toEqual(['Read'])
})

test('/side-context stats sums up the session and copies it', async ($, on) => {
  engine(on)
  const copied: string[] = []
  on('ui.copy', (_$, e) => {
    copied.push(e.text)
    return { value: { isCopied: true } }
  })
  await $.session.start(START)
  await $.command.run(run('on'))
  await $.turn.complete(turn)

  const { text } = await $.command.run(run('stats'))
  expect(text).toContain('84.0k / 200.0k')
  // turns come from the transcript, so a resumed session counts them all
  expect(text).toContain('Turns        1')
  expect(text).toContain('Since launch peak 84.0k')
  expect(text).toContain('Read src/big.ts ×2')
  expect(text).toContain('the top 2 took 100%')
  expect(copied[0]).toContain('Session stats')
})

test('after a compaction the handoff keeps the first request as the goal, not the summary', async ($, on) => {
  let messages = transcript
  const { clock } = engine(on, usage, () => messages)
  mock.store(on)
  on('session.id', () => ({ value: 'session-1' }))
  const summary = 'This session is being continued from a previous conversation. Summary: retries were added.'
  on('session.compact', () => ({ messages: [{ role: 'user' as const, text: summary, toolUses: [] }], tokensBefore: 90_000, tokensAfter: 9_000 }))
  const written: { path: string; text: string }[] = []
  on('fs.write', (_$, e) => {
    written.push(e)
    return { value: undefined }
  })
  await $.session.start(START)
  await $.command.run(run('compact'))
  await clock.advance(300)

  messages = [
    { role: 'user', text: summary, toolUses: [] },
    { role: 'user', text: 'Now add jitter to the backoff', toolUses: [] },
    { role: 'assistant', text: 'Jitter is in.', toolUses: [] },
  ]
  await $.command.run(run('handoff'))
  const note = written.find(w => w.path.endsWith('handoff.md'))?.text ?? ''
  expect(note).toContain('## Goal\n\nAdd retries to the fetch client')
  expect(note).toContain('- Now add jitter to the backoff')
  expect(note).not.toContain('Summary: retries were added')

  const { text } = await $.command.run(run('stats'))
  expect(text).toContain('Turns        1 since the last compaction')
})

test('a resumed session still knows the goal from before its compaction', async ($, on) => {
  engine(on, usage, () => [
    { role: 'user', text: 'Summary of the earlier work', toolUses: [] },
    { role: 'user', text: 'Ship it', toolUses: [] },
  ])
  mock.store(on, { 'memo:session-1': { goal: 'Port the CLI to Rust', summaries: ['Summary of the earlier work'] } })
  on('session.id', () => ({ value: 'session-1' }))
  const written: { path: string; text: string }[] = []
  on('fs.write', (_$, e) => {
    written.push(e)
    return { value: undefined }
  })
  await $.session.start(START)
  await $.command.run(run('handoff'))
  const note = written.find(w => w.path.endsWith('handoff.md'))?.text ?? ''
  expect(note).toContain('## Goal\n\nPort the CLI to Rust')
  expect(note).toContain('- Ship it')
  expect(note).not.toContain('Summary of the earlier work')
})

test('the handoff keeps itself out of git and keeps the note before it', async ($, on) => {
  engine(on)
  const written: { path: string; text: string }[] = []
  on('fs.write', (_$, e) => {
    written.push(e)
    return { value: undefined }
  })
  on('fs.read', () => ({ value: '# Handoff · earlier' }) as never)
  on('fs.exists', () => ({ value: false }))
  await $.session.start(START)
  await $.command.run(run('handoff'))
  const paths = written.map(w => slashed(w.path))
  expect(paths.some(p => p.endsWith('.claude/side-context/handoff.md'))).toBe(true)
  expect(written.find(w => slashed(w.path).endsWith('handoff.prev.md'))?.text).toBe('# Handoff · earlier')
  expect(written.find(w => slashed(w.path).endsWith('.claude/side-context/.gitignore'))?.text).toContain('*')
})

const NOW = 1_000_000
const stored = (guards: object[]) => ({ 'guards:/tmp': guards })

test('guards send each call back once, parallel calls and a reworded command alike', async ($, on) => {
  engine(on)
  mock.store(
    on,
    stored([
      { tool: 'Read', key: '/repo/a.ts', label: 'a.ts', tokens: 9_000, at: NOW },
      { tool: 'Read', key: '/repo/b.ts', label: 'b.ts', tokens: 9_000, at: NOW },
      { tool: 'Bash', key: 'npm test', label: 'npm test', tokens: 5_000, at: NOW },
    ]),
  )
  const ran: string[] = []
  on('tool.call', (_$, e) => {
    ran.push(`${e.tool} ${JSON.stringify(e)}`)
    return { result: { text: 'ok' } } as never
  })
  await $.session.start(START)
  const isDenied = (r: unknown) => JSON.stringify(r).includes('cc-side-context guard')

  // two whole reads in one turn are each sent back, and each goes through when asked again
  expect(isDenied(await $.tool.call({ tool: 'Read', file_path: '/repo/a.ts' } as never))).toBe(true)
  expect(isDenied(await $.tool.call({ tool: 'Read', file_path: '/repo/b.ts' } as never))).toBe(true)
  expect(isDenied(await $.tool.call({ tool: 'Read', file_path: '/repo/a.ts' } as never))).toBe(false)
  expect(isDenied(await $.tool.call({ tool: 'Read', file_path: '/repo/b.ts' } as never))).toBe(false)

  // the cd in front and the spacing do not hide a guarded command; a trimmed one goes through
  expect(isDenied(await $.tool.call({ tool: 'Bash', command: 'cd /repo &&  npm test' } as never))).toBe(true)
  expect(isDenied(await $.tool.call({ tool: 'Bash', command: 'npm test 2>&1 | tail -20' } as never))).toBe(false)
  expect(isDenied(await $.tool.call({ tool: 'Bash', command: 'npm test' } as never))).toBe(false)
  expect(ran.length).toBe(4)

  expect((await $.command.run(run('guards'))).text).toContain('sent back 1×')
})

test('a guard left unused for 30 days is dropped', async ($, on) => {
  engine(on)
  mock.store(
    on,
    stored([
      { tool: 'Read', key: '/repo/old.ts', label: 'old.ts', tokens: 9_000, at: NOW - GUARD_TTL - 1 },
      { tool: 'Read', key: '/repo/new.ts', label: 'new.ts', tokens: 9_000, at: NOW - GUARD_TTL - 1, lastHit: NOW - 1_000 },
    ]),
  )
  await $.session.start(START)
  const { text } = await $.command.run(run('guards'))
  expect(text).not.toContain('old.ts')
  expect(text).toContain('new.ts')
})

test('the grid view recounts exactly at most once a minute', async ($, on) => {
  const { clock, breakdowns } = engine(on)
  await $.session.start(START)
  await $.command.run(run('on'))
  const pane = await mount($)
  await pane.press({ key: 'details' })
  await pane.press({ key: 'storage' })
  await clock.settle()
  const exact = () => breakdowns.filter(b => b === 'full').length
  const before = exact()
  const measure = () => $.session.measure({ context: { ...usage.context, breakdown: undefined }, rateLimits: [], changed: ['context'] })
  await measure()
  await measure()
  await clock.settle()
  expect(exact()).toBe(before)
  await clock.advance(61_000)
  await measure()
  await clock.settle()
  expect(exact()).toBe(before + 1)
})

test('an unknown option says so instead of toggling the pane', async ($, on) => {
  const { panes } = engine(on)
  await $.session.start(START)
  expect((await $.command.run(run('compcat'))).text).toContain('Unknown option')
  expect(panes.map(p => p.id)).toEqual([PANE])
  expect((await $.command.run(run('help'))).text).toContain('/side-context handoff')
})

test('sizes and widths count non-English text and wide characters', async () => {
  expect(estimate('x'.repeat(400))).toBe(100)
  expect(estimate('ğ'.repeat(100))).toBe(50)
  expect(estimate('漢'.repeat(10))).toBe(10)
  expect(widthOf('漢字ab')).toBe(6)
  expect(widthOf('é')).toBe(1)
  expect(fitWidth('漢字漢字', 5)).toBe('漢字…')
  expect(widthOf(fitWidth('漢字漢字', 5))).toBe(5)
  expect(fitWidth('short', 10)).toBe('short')
  expect(bashKey('cd /repo && FOO=1 rtk npm   test')).toBe('npm test')
  expect(bashKey('ls -la')).toBe('ls -la')
})

test('the eater index folds in only new messages, and starts over when the transcript is replaced', async () => {
  const index = new EaterIndex()
  index.update(transcript, '/repo')
  const more: SessionMessage[] = [
    ...transcript,
    { role: 'user', text: 'and the docs', toolUses: [] },
    { role: 'assistant', text: '', toolUses: [{ tool_use_id: 't9', tool: 'Read', input: { file_path: '/repo/src/big.ts' }, text: 'x'.repeat(40_000) }] },
    { role: 'assistant', text: 'Done.', toolUses: [] },
  ]
  expect(index.update(more, '/repo').top()).toEqual(eatersOf(more, 5, '/repo'))
  expect(index.top()[0]?.count).toBe(3)

  const compacted: SessionMessage[] = [{ role: 'user', text: 'Summary', toolUses: [] }, ...more.slice(-2)]
  expect(index.update(compacted, '/repo').top()).toEqual(eatersOf(compacted, 5, '/repo'))
  expect(index.top()[0]?.count).toBe(1)
})

const line = (v: object) => JSON.stringify(v)
const PROJECT = `/home/me/.claude/projects/${projectSlug(START.cwd)}`
const past: Record<string, { text: string; mtimeMs: number }> = {
  'login.jsonl': {
    mtimeMs: NOW - 3 * 60 * 60_000,
    text: [
      line({ type: 'mode', mode: 'normal' }),
      line({ type: 'user', message: { role: 'user', content: 'Fix the login bug' } }),
      line({ type: 'ai-title', aiTitle: 'Login bug fix' }),
    ].join('\n'),
  },
  'dark.jsonl': {
    mtimeMs: NOW - 2 * 24 * 60 * 60_000,
    text: line({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: '<command-name>/x</command-name>Add dark mode' }] } }),
  },
  'empty.jsonl': { mtimeMs: NOW - 60_000, text: line({ type: 'mode', mode: 'normal' }) },
  'current.jsonl': { mtimeMs: NOW, text: line({ type: 'user', message: { role: 'user', content: 'this one' } }) },
}

// A fresh session in a project with past transcripts
const freshSession = (on: On, env: Record<string, string> = { HOME: '/home/me' }) => {
  const { clock } = engine(on, usage, () => [])
  mock.env(on, env)
  on('session.id', () => ({ value: 'current' }))
  on('fs.exists', () => ({ value: true }))
  const listed: string[] = []
  on('fs.list', (_$, e) => {
    listed.push((e as { path: string }).path)
    return {
      value: Object.entries(past).map(([name, f]) => ({ name, kind: 'file' as const, size: f.text.length, mtimeMs: f.mtimeMs, isLink: false })),
    } as never
  })
  on('fs.read', (_$, e) => ({ value: past[(e as { path: string }).path.split(/[\\/]/).pop() ?? '']?.text ?? '' }) as never)
  const resumed: string[] = []
  on('command.run', { command: 'resume' }, (_$, e) => {
    resumed.push(e.args)
    return { text: '' }
  })
  return { clock, resumed, listed }
}

test('a fresh session offers its project\'s past sessions, and a number resumes one', async ($, on) => {
  const { clock, resumed } = freshSession(on)
  await $.session.start(START)
  const pane = await mount($)
  await clock.settle()
  expect(JSON.stringify(await pane.drawn())).toContain('"key":"resume"')

  await pane.press({ key: 'resume' })
  await clock.settle()
  const list = JSON.stringify(await pane.drawn())
  expect(list).toContain('Resume a session')
  expect(list).toContain('1 Login bug fix')
  expect(list).toContain('3h ago')
  expect(list).toContain('2 Add dark mode')
  expect(list).toContain('2d ago')
  // nobody typed in it, or it is this very session
  expect(list).not.toContain('this one')
  expect(list).not.toContain('3 ')

  await pane.press({ key: 'resume-1' })
  await clock.settle()
  expect(resumed).toEqual(['login'])
  expect(JSON.stringify(await pane.drawn())).not.toContain('Resume a session')
})

test('once the conversation starts, resume is gone', async ($, on) => {
  const { clock } = freshSession(on)
  on('prompt.submit', (_$, e) => ({ text: e.text }))
  await $.session.start(START)
  const pane = await mount($)
  await clock.settle()
  await pane.press({ key: 'resume' })
  await clock.settle()
  expect(JSON.stringify(await pane.drawn())).toContain('Resume a session')

  await $.prompt.submit({ text: 'Hello', wait: false, origin: { kind: 'user' } } as never)
  await clock.settle()
  const drawn = JSON.stringify(await pane.drawn())
  expect(drawn).not.toContain('Resume a session')
  expect(drawn).not.toContain('"key":"resume"')
})

test('on Windows the past sessions are found from USERPROFILE, with no HOME set', async ($, on) => {
  const { clock, listed } = freshSession(on, { USERPROFILE: 'C:\\Users\\me' })
  await $.session.start(START)
  const pane = await mount($)
  await clock.settle()
  await pane.press({ key: 'resume' })
  await clock.settle()
  expect(JSON.stringify(await pane.drawn())).toContain('1 Login bug fix')
  // off Windows the test host takes C:\ for a relative path and puts the cwd in front
  expect(listed.some(p => slashed(p).endsWith(`C:/Users/me/.claude/projects/${projectSlug(START.cwd)}`))).toBe(true)
})

test('on Windows the past sessions are found next to a backslashed transcript path', async ($, on) => {
  // Neither HOME nor USERPROFILE: only the path Claude Code gave at the start can find them
  const { clock, listed } = freshSession(on, {})
  on('classic.SessionStart', () => ({}))
  await $.session.start(START)
  await $.classic.SessionStart({ source: 'startup', transcript_path: 'C:\\Users\\me\\.claude\\projects\\C--repo\\current.jsonl' } as never)
  const pane = await mount($)
  await clock.settle()
  await pane.press({ key: 'resume' })
  await clock.settle()
  expect(JSON.stringify(await pane.drawn())).toContain('1 Login bug fix')
  expect(listed.some(p => slashed(p).endsWith('C:/Users/me/.claude/projects/C--repo'))).toBe(true)
})

test('a session already under way does not offer resume', async ($, on) => {
  const { clock } = engine(on)
  await $.session.start(START)
  const pane = await mount($)
  await clock.settle()
  expect(JSON.stringify(await pane.drawn())).not.toContain('"key":"resume"')
})

test('a past session is named by /rename, then by Claude, then by its first prompt', async () => {
  const user = line({ type: 'user', message: { role: 'user', content: 'Refactor the parser' } })
  const ai = line({ type: 'ai-title', aiTitle: 'Parser refactor' })
  const custom = line({ type: 'custom-title', customTitle: 'parser-v2' })
  expect(titleOf(user, `${ai}\n${custom}`)).toBe('parser-v2')
  expect(titleOf(user, ai)).toBe('Parser refactor')
  expect(titleOf(`{"type":"user","message":{"cut`, '')).toBeUndefined()
  expect(titleOf(`${line({ type: 'user', isMeta: true, message: { content: 'meta' } })}\n${user}`, '')).toBe('Refactor the parser')
  expect(titleOf(line({ type: 'mode' }), '')).toBeUndefined()
  expect(projectSlug('/Users/me/my_app.v2')).toBe('-Users-me-my-app-v2')
  expect(agoOf(30_000)).toBe('just now')
  expect(agoOf(5 * 60_000)).toBe('5m ago')
})

const strip = ($: Parameters<TestBody>[0], surface: 'terminal' | 'desktop', bodyColumns = 100) =>
  $.ui.mount({
    plugin: 'cc-side-context',
    surface,
    component: 'AbovePrompt',
    props: { hasSurvey: false, isWorking: false, maxRows: 6, bodyColumns } as never,
  })

test('off the terminal the strip shows the context and opens the pane on demand', async ($, on) => {
  const { panes, clock } = engine(on)
  await $.session.start({ ...START, surface: 'desktop' })
  expect(panes).toEqual([])

  const band = await strip($, 'desktop')
  await clock.settle()
  let drawn = JSON.stringify(await band.drawn())
  expect(drawn).toContain('Filling up')
  expect(drawn).toContain('42%')
  // the scale gives the window, so the words keep the room left and of which
  // limit, parted from the meter by a faint rule
  expect(drawn).toContain('["116.0k left of 200k"]')
  expect(drawn).toContain('"key":"rule-room"')
  expect(drawn).toContain('"type":"Svg"')
  // the pane's meter, smaller: each part in its colour, the lens under the
  // pointer naming the part and its size
  expect(drawn).toContain('"isInteractive":true')
  expect(drawn).toContain('id=\\"lens\\"')
  expect(drawn).toContain('#3fa877')
  expect(drawn).toContain('#d9a521')
  expect(drawn).toContain('#9a72d8')
  expect(drawn).toContain('>Conversation</tspan>')
  expect(drawn).toContain('>Skills</tspan>')
  // the whole window, the room left in it named under the lens too
  expect(drawn).toContain('42% of the 200.0k window in use, auto-compact at 167.0k')
  expect(drawn).toContain('>Free</tspan>')
  // Strip omits axis ticks (0 / 200k) to avoid clipping on narrow panes
  const figure = (text: string) => `{"type":"Box","props":{"flexShrink":0},"children":[{"type":"Text","props":{"dimColor":true},"children":["${text}"]}]}`
  expect(drawn).not.toContain(`"alignItems":"center"},"children":[${figure('0')}`)
  expect(drawn).not.toContain(`${figure('200k')}]}`)
  expect(drawn).toContain('"label":"Details"')
  expect(drawn).not.toContain('"key":"compact"')

  await band.press({ key: 'details' })
  await clock.settle()
  expect(panes.map(p => p.id)).toEqual([PANE])
  drawn = JSON.stringify(await band.drawn())
  expect(drawn).toContain('"label":"Hide details"')

  await band.press({ key: 'details' })
  await clock.settle()
  expect(panes).toEqual([])
  expect(JSON.stringify(await band.drawn())).toContain('"label":"Details"')
})

test('on the terminal the strip steps aside for the docked pane, and draws its bar once it closes', async ($, on) => {
  const { panes, clock } = engine(on)
  // what the band shows with no plugin drawing in it
  on('ui.render', { component: 'AbovePrompt' }, () => ({ type: 'Box', props: {}, children: [] }) as never)
  await $.session.start(START)
  expect(panes.map(p => p.id)).toEqual([PANE])

  const band = await strip($, 'terminal')
  await clock.settle()
  expect(JSON.stringify(await band.drawn())).not.toContain('Healthy')

  await $.command.run(run('off'))
  const drawn = JSON.stringify(await band.drawn())
  // the pane's own bar: setup and conversation in their colours, the
  // auto-compact mark, the track before it and the buffer past it
  expect(drawn).toContain('"color":"suggestion"},"children":["█')
  expect(drawn).toContain('"color":"claude"},"children":["█')
  expect(drawn).toContain('┃')
  expect(drawn).toContain('"color":"subtle"},"children":["▒')
  expect(drawn).not.toContain('"type":"Svg"')
  expect(drawn).toContain('84.0k of 200.0k · 116.0k left')
  // a quiet button, not the accent bracket
  expect(drawn).toContain('"label":"details","plain":true,"dimColor":true')

  await band.press({ key: 'details' })
  await clock.settle()
  expect(panes.map(p => p.id)).toEqual([PANE])
  expect(JSON.stringify(await band.drawn())).not.toContain('Healthy')
})

test('the strip bar moves with each step, its lens frame shown only under the pointer and held while a turn runs', async ($, on) => {
  const current: SessionUsage = { ...usage, context: { ...usage.context } }
  const { clock } = engine(on, current)
  await $.session.start({ ...START, surface: 'desktop' })
  const band = await strip($, 'desktop')
  await clock.settle()
  const svgOf = async () => [...JSON.stringify(await band.drawn()).matchAll(/"source":"(.*?)","alt"/g)].map(m => m[1]).find(s => s?.includes('lens'))
  const before = await svgOf()
  expect(before).toBeDefined()
  // the page's own boxes draw the bar; the frame waits, hidden, for the pointer
  let drawn = JSON.stringify(await band.drawn())
  expect(drawn).toContain('"display":"none"},"hover":{"scope":"side-context-meter-strip","display":"flex"}')
  const bar = drawn.match(/"flexGrow":[\d.]+/g)?.join()

  // a step of a few hundred tokens moves the figures, not the meter
  await $.turn.start({ text: 'Add retries', turnId: 'turn' })
  current.context = { ...usage.context, tokens: 84_600 }
  await step($, 0)
  await clock.settle()
  drawn = JSON.stringify(await band.drawn())
  expect(drawn).toContain('115.4k left')
  expect(drawn.match(/"flexGrow":[\d.]+/g)?.join()).not.toBe(bar)
  expect(await svgOf()).toBe(before)

  // the turn's end draws it afresh
  await $.turn.complete(turn)
  await clock.settle()
  expect(await svgOf()).not.toBe(before)
})

test('the strip offers Compact once the context nears the limit', async ($, on) => {
  const full: SessionUsage = { ...usage, context: { ...usage.context, tokens: 150_000, percent: 75 } }
  const { clock } = engine(on, full)
  await $.session.start({ ...START, surface: 'desktop' })
  const band = await strip($, 'desktop')
  await clock.settle()
  const drawn = JSON.stringify(await band.drawn())
  expect(drawn).toContain('Near auto-compact')
  expect(drawn).toContain('"label":"Compact","variant":"primary"')
})

test('with the pane closed the strip still reads the breakdown as the context grows', async ($, on) => {
  const current: SessionUsage = { ...usage }
  const { panes, clock } = engine(on, current)
  await $.session.start({ ...START, surface: 'desktop' })
  // a strip wide enough that the lens names each part with its size
  const band = await strip($, 'desktop', 120)
  await clock.settle()
  expect(panes).toEqual([])

  // the conversation grew to 150.3k: read again, Skills stays 9.7k; left at
  // the old breakdown, every part would be scaled up with the total
  const breakdown = usage.context.breakdown!
  current.context = {
    ...usage.context,
    tokens: 164_000,
    breakdown: {
      ...breakdown,
      totalTokens: 164_000,
      categories: breakdown.categories.map(c => (c.name === 'Messages' ? { ...c, tokens: 150_300 } : c)),
    },
  }
  await $.session.measure({ context: { ...current.context, breakdown: undefined }, rateLimits: [], changed: ['context'] })
  await clock.settle()
  const drawn = JSON.stringify(await band.drawn())
  expect(drawn).toContain('>Skills</tspan><tspan fill-opacity=\\".72\\">  9.7k')
  expect(drawn).not.toContain('18.9k')
})

test('a slow wheel up from the bottom of the pane lets go of the end', () => {
  const person = { kind: 'person' } as const
  const site = { bodyRows: 20, contentRows: 70 }
  // The page's bottom row a row past the engine's last (50): one tick up lands
  // on 50, which would keep following the end, so it lands on 49
  expect(unfollowOffset({ ...site, offset: 50, by: -1, origin: person })).toBe(49)
  expect(unfollowOffset({ ...site, offset: 49, by: -1, origin: person })).toBe(49)
  expect(unfollowOffset({ ...site, offset: 30, by: -1, origin: person })).toBe(30)
  // Down, a plugin's move, and a tree that fits are left alone
  expect(unfollowOffset({ ...site, offset: 50, by: 1, origin: person })).toBe(50)
  expect(unfollowOffset({ ...site, offset: 50, by: -1, origin: { kind: 'plugin' } })).toBe(50)
  expect(unfollowOffset({ bodyRows: 20, contentRows: 15, offset: 0, by: -1, origin: person })).toBe(0)
})

// A 1M model whose auto-compact window is 400k, as the desktop app sets it by
// default: auto-compact runs near 367k, so that is the window the meter spans
const compactWindow = (tokens: number): SessionUsage => ({
  ...big,
  context: {
    tokens,
    window: 1_000_000,
    percent: Math.round(tokens / 10_000),
    breakdown: usage.context.breakdown && {
      ...usage.context.breakdown,
      totalTokens: tokens,
      maxTokens: 400_000,
      rawMaxTokens: 400_000,
      autocompactSource: 'model-default',
      autoCompactThreshold: 367_000,
    },
  },
})

test('windowOf takes the auto-compact window when it is smaller than the model', () => {
  expect(windowOf(1_000_000, 400_000)).toBe(400_000)
  expect(windowOf(1_000_000, 1_000_000)).toBe(1_000_000)
  expect(windowOf(1_000_000, undefined)).toBe(1_000_000)
  expect(windowOf(1_000_000, 0)).toBe(1_000_000)
  expect(windowOf(200_000, 400_000)).toBe(200_000)
})

test('on a 400k auto-compact window the bar spans 400k, auto-compact marked, no quality limit', async ($, on) => {
  const current = compactWindow(300_000)
  const { toasts, clock } = engine(on, current)
  await $.session.start(START)
  await $.command.run(run('on'))
  await clock.settle()
  // the status line's percent is of the model's 1M; the pane's is of the 400k
  for (const tokens of [300_000, 380_000]) {
    current.context = compactWindow(tokens).context
    await $.session.measure({ context: { ...current.context, breakdown: undefined }, rateLimits: big.rateLimits, cost: big.cost, changed: ['context'] })
  }
  await clock.settle()

  const drawn = JSON.stringify(await (await mount($)).drawn())
  expect(drawn).toContain(' / 400.0k window')
  expect(drawn).toContain(' 95%')
  expect(drawn).toContain('auto-compact 367.0k')
  expect(drawn).toContain('20.0k left')
  expect(drawn).not.toContain('quality limit')
  // the quality limit lies past auto-compact here: nothing to warn of
  expect(toasts.filter(t => t.includes('Context passed'))).toEqual([])

  const band = JSON.stringify(await (await strip($, 'desktop')).drawn())
  expect(band).toContain('95% of the 400.0k window in use, auto-compact at 367.0k')
  expect(band).toContain('["20.0k left of 400k"]')
  expect(band).not.toContain('quality')
})

test('an auto-compaction says where it ran and on which window', async ($, on) => {
  const current = compactWindow(366_500)
  const { toasts, clock } = engine(on, current)
  on('session.compact', () => ({ messages: [{ role: 'user' as const, text: 'Summary', toolUses: [] }], tokensBefore: 366_500, tokensAfter: 23_400 }))
  await $.session.start(START)
  await $.command.run(run('on'))
  await clock.settle()

  await $.session.compact({ trigger: 'auto', messages: transcript })
  expect(toasts).toContain('Auto-compacted at 366.5k (400.0k auto-compact window) · now 23.4k · decisions and changed files kept')
  // a /compact the person typed is no surprise: no toast for it
  await $.session.compact({ trigger: 'manual', messages: transcript })
  expect(toasts.filter(t => t.startsWith('Auto-compacted')).length).toBe(1)
  expect(autoCompactNote({ snapshot: null }, undefined, undefined, false)).toBe('Auto-compacted')

  const stats = (await $.command.run(run('stats'))) as { text: string }
  expect(stats.text).toContain('/ 400.0k (auto-compact window; model 1.0M)')
})

test("the cache countdown follows the expiry the engine reports, not a guess", async ($, on) => {
  // No rate limits reported: the guess would be five minutes. The engine
  // says its last write was given an hour
  const current = { ...usage, promptCache: { isWarm: true, ttl: '1h', expiresAt: 1_000_000 + 60 * 60_000 } } as SessionUsage
  const { toasts, clock } = engine(on, current)
  await $.session.start(START)
  await $.command.run(run('on'))
  await $.turn.complete(turn)
  await clock.settle()

  const pane = await mount($)
  expect(JSON.stringify(await pane.drawn())).toContain('cache 60m')
  // 13 minutes on, as in the desktop session that read cold
  await clock.advance(13 * 60_000)
  expect(JSON.stringify(await pane.drawn())).toContain('cache 47m')
  expect(toasts.filter(t => t.includes('Prompt cache expired'))).toEqual([])

  // a new reading moves the expiry, as each request does
  await $.session.measure({ context: usage.context, rateLimits: [], promptCache: { isWarm: true, ttl: '1h', expiresAt: 1_000_000 + 90 * 60_000 }, changed: ['promptCache'] } as never)
  await clock.advance(50 * 60_000)
  expect(toasts.filter(t => t.includes('Prompt cache expired'))).toEqual([])
  expect(JSON.stringify(await pane.drawn())).toContain('cache 27m')
  await clock.advance(30 * 60_000)
  expect(JSON.stringify(await pane.drawn())).toContain('cache cold')
  expect(toasts.filter(t => t.includes('Prompt cache expired')).length).toBe(1)

  // the plugin's own option still wins
  expect(cacheEndOf({ lastReply: 0, snapshot: null, promptCache: { ttl: '1h', expiresAt: 3_600_000 } }, { cacheTtl: '5m' })).toBe(300_000)
  expect(cacheEndOf({ lastReply: 0, snapshot: null, promptCache: { ttl: '1h' } }, {})).toBe(3_600_000)
  expect(cacheEndOf({ lastReply: null, snapshot: null }, {})).toBeNull()
})

test('the buffer kept free past auto-compact is painted, named under the lens and listed apart', async ($, on) => {
  engine(on, compactWindow(255_500))
  await $.session.start(START)
  await $.command.run(run('on'))
  const page = JSON.stringify(
    await (
      await $.ui.mount({
        plugin: 'cc-side-context',
        surface: 'desktop',
        component: 'Pane',
        requestId: PANE,
        props: { title: 'Context', isFocused: false, bodyColumns: 40, placement: 'dock' } as never,
      })
    ).drawn(),
  )
  // the last 33k of the 400k bar in the buffer's colour
  expect(page).toContain('"flexGrow":82.5,"minWidth":0.35,"height":"100%","backgroundColor":"#5f6b7a"')
  // the lens names it, and says what it is for
  expect(page).toContain('font-weight=\\"600\\">Autocompact buffer</tspan>')
  expect(page).toMatch(/kept free for compaction|· reserved/)
  // In context lists it last, apart from setup, with no share of the context
  expect(page).toContain('["Buffer"]')
  expect(page).toContain('kept free for auto-compact')
  expect(page).toContain('auto-compact at 367.0k has room to run')

  const terminal = JSON.stringify(await (await mount($)).drawn())
  expect(terminal).toContain('▒')
  expect(terminal).toContain('Buffer')
  expect(terminal).toContain('33.0k')
})

// autoCompactEnabled: false, as Claude Code 2.1.355 reports it: the model's own
// 1M window, no threshold, and a 3k "Compact buffer" row
const compactOff = (tokens: number): SessionUsage => ({
  ...big,
  context: {
    tokens,
    window: 1_000_000,
    percent: Math.round(tokens / 10_000),
    breakdown: usage.context.breakdown && {
      ...usage.context.breakdown,
      categories: [
        { name: 'Skills', tokens: 9_700, color: 'warning', isDeferred: false, kind: 'used' as const },
        { name: 'Messages', tokens: tokens - 9_700, color: 'claude', isDeferred: false, kind: 'used' as const },
        { name: 'Free space', tokens: 997_000 - tokens, color: 'inactive', isDeferred: false, kind: 'free' as const },
        { name: 'Compact buffer', tokens: 3_000, color: 'inactive', isDeferred: false, kind: 'buffer' as const },
      ],
      totalTokens: tokens,
      maxTokens: 1_000_000,
      rawMaxTokens: 1_000_000,
      isAutoCompactEnabled: false,
      autoCompactThreshold: undefined,
    },
  },
})

test('with auto-compact off on 1M the strip counts of 1M and still draws the buffer', async ($, on) => {
  const current = compactOff(79_800)
  const { clock } = engine(on, current)
  await $.session.start({ ...START, surface: 'desktop' })
  const band = await strip($, 'desktop')
  await clock.settle()
  let drawn = JSON.stringify(await band.drawn())
  expect(drawn).toContain('["8%"]')
  expect(drawn).toContain('["920.2k left of 1M"]')
  expect(drawn).toContain('8% of the 1.0M window in use, quality limit at 400.0k')
  // 3k of 1M is under a pixel: the buffer keeps a sliver of its own
  expect(drawn).toContain('"flexGrow":3,"minWidth":0.35,"height":"100%","backgroundColor":"#5f6b7a"')
  expect(drawn).toContain('>Compact buffer</tspan>')

  const at = async (tokens: number) => {
    current.context = compactOff(tokens).context
    await $.session.measure({ context: current.context, rateLimits: big.rateLimits, cost: big.cost, changed: ['context'] })
    await clock.settle()
    return JSON.stringify(await band.drawn())
  }
  // past the quality limit there is room left: it asks to compact, not "Over"
  drawn = await at(894_100)
  expect(drawn).toContain('["89%"]')
  expect(drawn).toContain('["105.9k left of 1M"]')
  expect(drawn).toContain('["Time to compact"]')
  expect(drawn).not.toContain('["Over"]')
  expect(drawn).toContain('"label":"Compact","variant":"primary"')
  // over only past the window itself
  drawn = await at(1_010_000)
  expect(drawn).toContain('["Over"]')
  expect(drawn).toContain('["10.0k over 1M"]')
})

test('with auto-compact off nothing warns of an auto-compact', () => {
  const off = viewSnapshot({ tokens: 180_000, compactAt: undefined })
  expect(statusOf(off, 400_000, false).text).toBe('Time to compact')
  expect(statusOf(viewSnapshot({ tokens: 160_000 }), 400_000, false).text).toBe('Near auto-compact')
})

test('with auto-compact off the pane names the buffer for /compact and says auto-compact is off', async ($, on) => {
  engine(on, compactOff(79_800))
  await $.session.start(START)
  await $.command.run(run('on'))
  const page = JSON.stringify(
    await (
      await $.ui.mount({
        plugin: 'cc-side-context',
        surface: 'desktop',
        component: 'Pane',
        requestId: PANE,
        props: { title: 'Context', isFocused: false, bodyColumns: 40, placement: 'dock' } as never,
      })
    ).drawn(),
  )
  const terminal = JSON.stringify(await (await mount($)).drawn())
  for (const drawn of [page, terminal]) {
    expect(drawn).toContain('kept free for /compact')
    expect(drawn).not.toContain('kept free for auto-compact')
    expect(drawn).toContain('auto-compact off')
    expect(drawn).toContain('920.2k left')
  }
})

test('a compacted conversation forked or resumed counts its setup before its first reply', async ($, on) => {
  // After a compaction the transcript's last figure is the conversation
  // alone (20.6k); every request also carries the setup, 108k here
  const b = usage.context.breakdown!
  const categories = [
    { name: 'System prompt', tokens: 8_000, color: 'promptBorder', isDeferred: false, kind: 'used' as const },
    { name: 'System tools', tokens: 50_000, color: 'inactive', isDeferred: false, kind: 'used' as const },
    { name: 'Memory files', tokens: 50_000, color: 'warning', isDeferred: false, kind: 'used' as const },
    { name: 'Messages', tokens: 21_000, color: 'claude', isDeferred: false, kind: 'used' as const },
    { name: 'Free space', tokens: 238_000, color: 'inactive', isDeferred: false, kind: 'free' as const },
    { name: 'Autocompact buffer', tokens: 33_000, color: 'inactive', isDeferred: false, kind: 'buffer' as const },
  ]
  const current: SessionUsage = {
    ...usage,
    context: { window: 1_000_000, breakdown: { ...b, categories, totalTokens: 129_000, maxTokens: 400_000, rawMaxTokens: 400_000, autoCompactThreshold: 367_000 } },
  }
  const { clock } = engine(on, current)
  on('classic.SessionStart', () => ({}))
  await $.session.start(START)
  await $.command.run(run('on'))
  await $.classic.SessionStart({ source: 'fork', context_tokens: 20_600, seconds_since_last_response: 60 })
  await clock.settle()
  await clock.advance(600)

  const pane = await mount($)
  let drawn = JSON.stringify(await pane.drawn())
  // 20.6k + 108k, 32% of the 400k window: not 20.6k, 5%
  expect(drawn).toContain('128.6k')
  expect(drawn).toContain(' 32%')

  // the first reply reports 131k: a step of 2.4k, not a jump of 110k
  await $.turn.start({ text: 'go on', turnId: 'turn' })
  current.context = { ...current.context, tokens: 131_000, percent: 13 }
  await step($, 0)
  await clock.settle()
  drawn = JSON.stringify(await pane.drawn())
  expect(drawn).toContain('131.0k')
  expect(drawn).toContain('+2.4k')

  expect(wholeOf(20_600, 108_000)).toBe(128_600)
  expect(wholeOf(131_000, 108_000)).toBe(131_000)
  expect(setupOf(null)).toBe(0)
})

test('on the desktop the strip refreshes after /compact even when usage stays stale until the next reply', async ($, on) => {
  const current = compactWindow(184_000)
  // Desktop may keep reporting the pre-compact apiUsage until the next reply
  const staleUsage = { input_tokens: 184_000, output_tokens: 500, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }
  current.context.breakdown = { ...current.context.breakdown!, apiUsage: staleUsage }
  const { clock } = engine(on, current)
  let release = () => {}
  on('session.compact', async () => {
    await new Promise<void>(r => (release = r))
    // Even without tokensAfter, the compacted messages give the new size
    return { messages: [{ role: 'user' as const, text: 'Summary of the session', toolUses: [] }], tokensBefore: 185_100 }
  })

  await $.session.start({ ...START, surface: 'desktop' })
  const band = await strip($, 'desktop')
  await clock.settle()
  let drawn = JSON.stringify(await band.drawn())
  expect(drawn).toContain('Filling up')
  expect(drawn).toContain('46%')
  expect(drawn).toContain('216.0k left of 400k')

  // While /compact from the chat runs, the strip shows Compacting…
  const compacting = $.session.compact({ trigger: 'manual', messages: transcript })
  await clock.settle()
  expect(JSON.stringify(await band.drawn())).toContain('Compacting')

  release()
  await compacting
  await clock.settle()
  drawn = JSON.stringify(await band.drawn())
  expect(drawn).not.toContain('Compacting')
  expect(drawn).toContain('Healthy')
  expect(drawn).not.toContain('46%')
  expect(drawn).not.toContain('216.0k left')

  // 500ms later remeasure runs while the engine still reports stale pre-compact tokens and apiUsage
  await clock.advance(600)
  drawn = JSON.stringify(await band.drawn())
  expect(drawn).toContain('Healthy')
  expect(drawn).not.toContain('46%')

  // A stale session.measure carrying the pre-compact fill does not overwrite it either
  await $.session.measure({ context: { tokens: 184_000, window: 1_000_000, percent: 18 }, rateLimits: [], changed: ['context'] })
  await clock.settle()
  drawn = JSON.stringify(await band.drawn())
  expect(drawn).toContain('Healthy')
  expect(drawn).not.toContain('46%')

  // Once the user sends a new message and a response returns, the real fill takes over
  await $.turn.start({ text: 'continue', turnId: 'post-compact' })
  current.context = compactWindow(60_000).context
  await step($, 0)
  await clock.settle()
  drawn = JSON.stringify(await band.drawn())
  expect(drawn).toContain('15%')
  expect(drawn).toContain('340.0k left of 400k')
})

test('on the desktop classic.PostCompact and SessionStart(compact) refresh the strip even without session.compact', async ($, on) => {
  const current = compactWindow(184_000)
  const staleUsage = { input_tokens: 184_000, output_tokens: 500, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }
  current.context.breakdown = { ...current.context.breakdown!, apiUsage: staleUsage }
  const { clock } = engine(on, current)
  on('classic.PostCompact', () => ({}))
  on('classic.SessionStart', () => ({}))

  await $.session.start({ ...START, surface: 'desktop' })
  const band = await strip($, 'desktop')
  await clock.settle()
  expect(JSON.stringify(await band.drawn())).toContain('46%')

  await $.classic.PostCompact({ trigger: 'manual', compact_summary: 'Short summary of the work so far.' })
  await $.classic.SessionStart({ source: 'compact' })
  await clock.advance(600)

  const drawn = JSON.stringify(await band.drawn())
  expect(drawn).toContain('Healthy')
  expect(drawn).not.toContain('46%')
  expect(drawn).not.toContain('216.0k left')
})

test('a model switch refreshes the window and clears the previous model cache countdown', async ($, on) => {
  const current: SessionUsage = { ...usage, context: { ...usage.context } }
  const { clock } = engine(on, current)
  on('classic.PostModelSwitch', () => ({}))
  await $.session.start(START)
  await $.command.run(run('on'))
  await $.turn.complete(turn)
  const pane = await mount($)
  expect(JSON.stringify(await pane.drawn())).toContain('cache 5m')

  // Switch to a 400k auto-compact window model
  current.context = compactWindow(84_000).context
  await $.classic.PostModelSwitch({
    from_model: 'claude-sonnet-4-6',
    to_model: 'claude-opus-4-6',
    requested_model: 'opus',
    source: 'command',
    context_tokens: 84_000,
    prompt_cache_warm: false,
    cache_ttl: '5m',
    estimated_cache_write_usd: 0,
    pricing: 'default',
  })
  await clock.settle()
  const drawn = JSON.stringify(await pane.drawn())
  expect(drawn).toContain('400.0k window')
  expect(drawn).not.toContain('cache 5m')
})

test('a config change or rewind interrupt refreshes the strip right away', async ($, on) => {
  const current = compactWindow(240_000)
  const { clock } = engine(on, current)
  on('classic.ConfigChange', () => ({}))
  on('classic.Interrupt', () => ({}))

  await $.session.start({ ...START, surface: 'desktop' })
  const band = await strip($, 'desktop')
  await clock.settle()
  expect(JSON.stringify(await band.drawn())).toContain('60%')

  // Rewind drops the transcript to a smaller size
  current.context = compactWindow(80_000).context
  await $.classic.Interrupt({ source: 'user', reason: 'rewind' })
  await clock.settle()
  expect(JSON.stringify(await band.drawn())).toContain('20%')

  // Config change updates the window / threshold immediately
  current.context = usage.context
  await $.classic.ConfigChange({ source: 'user_settings' })
  await clock.settle()
  expect(JSON.stringify(await band.drawn())).toContain('42%')
})

test('closing the pane tab without ui.close switches the strip button back to Details', async ($, on) => {
  const { panes, clock } = engine(on)
  await $.session.start({ ...START, surface: 'desktop' })
  const band = await strip($, 'desktop')
  await clock.settle()

  await band.press({ key: 'details' })
  await clock.settle()
  expect(JSON.stringify(await band.drawn())).toContain('"label":"Hide details"')

  // The host hides the tab without firing ui.close
  panes[0]!.isShown = false
  await $.session.measure({ context: { tokens: 85_000, window: 200_000, percent: 43 }, rateLimits: [], changed: ['context'] })
  await clock.settle()
  expect(JSON.stringify(await band.drawn())).toContain('"label":"Details"')
})

test('compaction clears the pre-compact cache timer so onTick does not warn of an expired cache', async ($, on) => {
  const current = compactWindow(184_000)
  const { clock, toasts } = engine(on, current)
  on('session.compact', () => ({ messages: [{ role: 'user' as const, text: 'Summary', toolUses: [] }], tokensBefore: 184_000, tokensAfter: 40_000 }))
  await $.session.start({ ...START, surface: 'desktop' })
  await $.turn.complete(turn)
  await $.session.compact({ trigger: 'manual', messages: transcript })
  await clock.advance(10 * 60_000)
  expect(toasts.filter(t => t.includes('Prompt cache expired'))).toEqual([])
})

test('a failed initial usage read retries after two seconds instead of waiting for the 30s tick', async ($, on) => {
  let calls = 0
  const { clock } = engine(on, usage, () => transcript, () => {
    calls++
    if (calls <= 2) throw new Error('session binding')
    return usage
  })
  await $.session.start({ ...START, surface: 'desktop' })
  const band = await strip($, 'desktop')
  await clock.settle()
  expect(JSON.stringify(await band.drawn())).toContain('Measuring context')

  await clock.advance(2_100)
  expect(JSON.stringify(await band.drawn())).toContain('Filling up')
})

test('nested PostCompact and SessionStart inside session.compact do not double-count compactions', async ($, on) => {
  const current = compactWindow(184_000)
  const { clock, toasts } = engine(on, current)
  on('classic.PostCompact', () => ({}))
  on('classic.SessionStart', () => ({}))
  on('session.compact', async () => {
    // Classic hooks fire while session.compact is still awaiting next()
    await $.classic.PostCompact({ trigger: 'manual', compact_summary: 'Short summary' })
    await $.classic.SessionStart({ source: 'compact' })
    return { messages: [{ role: 'user' as const, text: 'Summary', toolUses: [] }], tokensBefore: 184_000, tokensAfter: 40_000 }
  })

  await $.session.start({ ...START, surface: 'desktop' })
  await clock.settle()
  await $.session.compact({ trigger: 'manual', messages: transcript })
  await clock.settle()

  const stats = await $.command.run(run('stats'))
  expect(stats.text).toContain('compactions 1')
})

test('SessionStart(compact) before PostCompact still counts the compaction once', async ($, on) => {
  const current = compactWindow(184_000)
  const { clock } = engine(on, current)
  on('classic.PostCompact', () => ({}))
  on('classic.SessionStart', () => ({}))

  await $.session.start({ ...START, surface: 'desktop' })
  await clock.settle()
  await $.classic.SessionStart({ source: 'compact' })
  await $.classic.PostCompact({ trigger: 'manual', compact_summary: 'Short summary' })
  await clock.settle()

  const stats = await $.command.run(run('stats'))
  expect(stats.text).toContain('compactions 1')
})

test('refresh after compaction or model switch does not resurrect a stale promptCache countdown', async ($, on) => {
  const current = {
    ...compactWindow(184_000),
    promptCache: { isWarm: true, expiresAt: 1_000_000 + 10 * 60_000, ttl: '1h' as const },
  } as SessionUsage
  const { clock } = engine(on, current)
  on('session.compact', () => ({ messages: [{ role: 'user' as const, text: 'Summary', toolUses: [] }], tokensBefore: 184_000, tokensAfter: 40_000 }))
  on('classic.PostModelSwitch', () => ({}))

  await $.session.start(START)
  await $.command.run(run('on'))
  await $.turn.complete(turn)
  await $.session.measure({ context: current.context, rateLimits: [], changed: ['promptCache'], promptCache: current.promptCache } as never)
  const pane = await mount($)
  expect(JSON.stringify(await pane.drawn())).toContain('cache 10m')

  // Compaction clears the countdown; 500ms later refresh still sees stale usage.promptCache
  await $.session.compact({ trigger: 'manual', messages: transcript })
  await clock.advance(600)
  expect(JSON.stringify(await pane.drawn())).not.toContain('cache 10m')

  // Next response restores a fresh countdown
  current.promptCache = { isWarm: true, expiresAt: 1_000_600 + 5 * 60_000, ttl: '5m' }
  current.context = compactWindow(60_000).context
  await step($, 0)
  await clock.settle()
  expect(JSON.stringify(await pane.drawn())).toContain('cache 5m')

  // Model switch also keeps stale promptCache out after refresh
  await $.classic.PostModelSwitch({
    from_model: 'claude-sonnet-4-6',
    to_model: 'claude-opus-4-6',
    requested_model: 'opus',
    source: 'command',
    context_tokens: 60_000,
    prompt_cache_warm: false,
    cache_ttl: '5m',
    estimated_cache_write_usd: 0,
    pricing: 'default',
  })
  await clock.settle()
  expect(JSON.stringify(await pane.drawn())).not.toContain('cache 5m')
})

test('a stale session.measure after compaction does not fire a false quality-limit toast', async ($, on) => {
  const current: SessionUsage = { ...big, context: { ...big.context, tokens: 450_000, percent: 45 } }
  const { clock, toasts } = engine(on, current)
  on('session.compact', () => ({ messages: [{ role: 'user' as const, text: 'Summary', toolUses: [] }], tokensBefore: 450_000, tokensAfter: 40_000 }))

  await $.session.start({ ...START, surface: 'desktop' })
  await $.session.measure({ context: { ...current.context, breakdown: undefined }, rateLimits: big.rateLimits, cost: big.cost, changed: ['context'] })
  expect(toasts.filter(t => t.includes('Context passed 400.0k')).length).toBe(1)

  await $.session.compact({ trigger: 'manual', messages: transcript })
  await clock.settle()

  // Stale pre-compact measure arrives (both while idle and after starting a turn)
  await $.session.measure({ context: { ...current.context, tokens: 450_000, breakdown: undefined }, rateLimits: big.rateLimits, cost: big.cost, changed: ['context'] })
  await $.turn.start({ text: 'next', turnId: 'after-compact' })
  await $.session.measure({ context: { ...current.context, tokens: 450_000, breakdown: undefined }, rateLimits: big.rateLimits, cost: big.cost, changed: ['context'] })
  expect(toasts.filter(t => t.includes('Context passed 400.0k')).length).toBe(1)
})

test('isStaleBreakdown rejects non-null apiUsage after compaction but accepts a dropped apiUsage breakdown after rewind', () => {
  const rewound = compactWindow(80_000).context.breakdown!
  const withApiUsage = {
    ...rewound,
    apiUsage: { input_tokens: 80_000, output_tokens: 200, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
  }
  // Compaction: non-null apiUsage is still stale until the first reply of the new window
  expect(isStaleBreakdown(withApiUsage, { kind: 'compact', before: 240_000, after: 40_000 })).toBe(true)
  expect(isStaleBreakdown(rewound, { kind: 'compact', before: 240_000, after: 40_000 })).toBe(false)
  // Rewind: non-null apiUsage from an earlier turn is valid once totalTokens dropped
  expect(isStaleBreakdown(withApiUsage, { kind: 'rewind', before: 240_000, after: 80_000 })).toBe(false)
  // Rewind: still stale if totalTokens has not dropped yet
  const preRewind = { ...compactWindow(240_000).context.breakdown!, apiUsage: withApiUsage.apiUsage }
  expect(isStaleBreakdown(preRewind, { kind: 'rewind', before: 240_000, after: 80_000 })).toBe(true)
})

test('meterSource escapes XML characters in category names and renders a fill when rows are empty', () => {
  const base = {
    at: 0,
    detail: 'summary' as const,
    tokens: 50_000,
    window: 200_000,
    percent: 25,
    rows: [{ name: 'Rules & <Custom>', tokens: 50_000, color: 'claude', kind: 'used' as const }],
    memory: [],
    mcp: [],
    skills: [],
    model: 'claude',
    grid: [],
    legend: [],
    counted: 50_000,
    measuredAgainst: 200_000,
    limits: [],
  }
  const escaped = meterSource({ snap: base, delta: 0, budget: 167_000, W: 240, BH: 20, H: 40 })
  expect(escaped).toContain('Rules &amp; &lt;Custom&gt;')
  expect(escaped).not.toContain('Rules & <Custom>')

  const noRows = meterSource({ snap: { ...base, rows: [] }, delta: 0, budget: 167_000, W: 240, BH: 20, H: 40 })
  expect(noRows).toContain('Conversation')
  expect(noRows).toContain('#3fa877')
})

test('redactSafe records capability status and fails open with the original text', async () => {
  resetCaps()
  expect(new Set(Object.values(getCaps()))).toEqual(new Set(['unknown']))
  let redact = async (text: string) => text.replace('secret', '[REDACTED]')
  const fake = { session: { redact: (text: string) => redact(text) } } as never

  expect(await redactSafe(fake, 'my secret note')).toBe('my [REDACTED] note')
  expect(getCaps().redact).toBe('ok')

  resetCaps()
  expect(getCaps().redact).toBe('unknown')
  redact = async () => {
    throw new Error('redaction unsupported')
  }
  expect(await redactSafe(fake, 'my secret note')).toBe('my secret note')
  expect(getCaps().redact).toBe('unavailable')
  expect(getCapReasons().redact).toBe('redaction unsupported')
  resetCaps()
})

test('redactSafe chunks large inputs at <=64k on line boundaries and preserves partial redactions on chunk error', async () => {
  resetCaps()
  const seenChunks: string[] = []
  let failChunk = -1
  const fake = {
    session: {
      redact: async (text: string) => {
        seenChunks.push(text)
        if (seenChunks.length - 1 === failChunk) throw new Error('chunk rejected')
        return text.replaceAll('TOP_SECRET', '[REDACTED]')
      },
    },
  } as never

  // 1. Multi-line >64k with a newline right at index 64,000: every chunk <= 64,000 and newlines preserved
  const line = `${'a'.repeat(99)}\n`
  const exactBoundary = `${line.repeat(639)}${'b'.repeat(100)}\n${'c'.repeat(50)}TOP_SECRET\n`
  expect(exactBoundary[64_000]).toBe('\n')
  const multiOut = await redactSafe(fake, exactBoundary)
  expect(seenChunks.length).toBeGreaterThanOrEqual(2)
  expect(seenChunks.every(c => c.length <= 64_000)).toBe(true)
  expect(multiOut).toBe(exactBoundary.replaceAll('TOP_SECRET', '[REDACTED]'))
  expect(multiOut.split('\n').length).toBe(exactBoundary.split('\n').length)
  expect(getCaps().redact).toBe('ok')

  // 2. Single line >64k with no newlines: splits cleanly without looping infinitely
  seenChunks.length = 0
  const oneLine = `${'x'.repeat(70_000)}TOP_SECRET`
  const oneLineOut = await redactSafe(fake, oneLine)
  expect(seenChunks.length).toBe(2)
  expect(seenChunks.every(c => c.length <= 64_000)).toBe(true)
  expect(oneLineOut).toBe(`${'x'.repeat(70_000)}[REDACTED]`)

  // 3. Partial chunk failure: chunk 1 redaction is preserved, chunk 2 fails open, reason is recorded
  resetCaps()
  seenChunks.length = 0
  failChunk = 1
  const partialInput = `TOP_SECRET ${'m'.repeat(63_990)}\nTOP_SECRET tail\n`
  const partialOut = await redactSafe(fake, partialInput)
  expect(partialOut.startsWith('[REDACTED] ')).toBe(true)
  expect(partialOut.endsWith('TOP_SECRET tail\n')).toBe(true)
  expect(getCaps().redact).toBe('unavailable')
  expect(getCapReasons().redact).toBe('chunk rejected')
  resetCaps()
})

test('metrics read and bump fail open over a missing, partial or broken store', async () => {
  let data: unknown = undefined
  const writes: string[] = []
  const store = {
    get: async () => data,
    set: async (key: string, value: unknown) => {
      writes.push(key)
      data = value
    },
  }
  const fake = { store } as never
  expect(await readMetrics(fake)).toEqual(EMPTY_METRICS)
  await bumpMetric(fake, 'guardHits')
  await bumpMetric(fake, 'guardHits', 2)
  await bumpMetric(fake, 'handoffsRun')
  expect(writes.every(key => key === 'metrics')).toBe(true)
  expect(await readMetrics(fake)).toEqual({ ...EMPTY_METRICS, guardHits: 3, handoffsRun: 1 })

  data = { guardHits: 4, badgesShown: 'many', handoffsRun: -1, compactionsAuto: 2, extra: 9 }
  expect(await readMetrics(fake)).toEqual({ ...EMPTY_METRICS, guardHits: 4, compactionsAuto: 2 })
  data = ['bad']
  expect(await readMetrics(fake)).toEqual(EMPTY_METRICS)

  const broken = {
    store: {
      get: async () => {
        throw new Error('no store')
      },
      set: async () => {
        throw new Error('no store')
      },
    },
  } as never
  expect(await readMetrics(broken)).toEqual(EMPTY_METRICS)
  await bumpMetric(broken, 'guardHits')
})

test('metrics sanitize partial and non-numeric stored values', async () => {
  const fake = {
    store: {
      get: async () => ({ guardHits: 2, hintsAccepted: 'two', unknown: 9 }),
      set: async () => undefined,
    },
  } as never
  expect(await readMetrics(fake)).toEqual({ ...EMPTY_METRICS, guardHits: 2 })
  const bad = { store: { get: async () => ({ guardHits: Infinity, hintsShown: NaN, handoffsRun: 1 }) } } as never
  expect(await readMetrics(bad)).toEqual({ ...EMPTY_METRICS, handoffsRun: 1 })
})

test('fingerprintOf keeps both ends of a long summary, and requestsOf matches legacy and new memos', () => {
  const prefix = 'P'.repeat(250)
  const first = `${prefix} ending A`
  const second = `${prefix} ending B`
  expect(fingerprintOf('short')).toBe('short')
  expect(fingerprintOf(first)).toBe(`${first.length}:${first.slice(0, 120)}:${first.slice(-80)}`)
  expect(fingerprintOf(first)).not.toBe(fingerprintOf(second))

  const legacySummary = `${'Q'.repeat(210)} legacy ending`
  const messages = [
    { role: 'user', text: legacySummary, toolUses: [] },
    { role: 'user', text: first, toolUses: [] },
    { role: 'user', text: second, toolUses: [] },
    { role: 'user', text: 'the actual request', toolUses: [] },
  ] as SessionMessage[]
  expect(requestsOf(messages, [legacySummary.slice(0, 200), fingerprintOf(first)])).toEqual([second, 'the actual request'])
})

// Figures for the shared pane view: terminal and desktop read the same state
const viewSnapshot = (overrides: Partial<Snapshot> = {}): Snapshot => ({
  at: 1_000_000,
  detail: 'full',
  tokens: 84_000,
  window: 200_000,
  percent: 42,
  compactAt: 167_000,
  rows: [
    { name: 'System prompt', tokens: 4_000, color: 'promptBorder', kind: 'used' },
    { name: 'Skills', tokens: 9_700, color: 'warning', kind: 'used' },
    { name: 'Messages', tokens: 70_300, color: 'claude', kind: 'used' },
    { name: 'MCP tools (deferred)', tokens: 55_800, color: 'inactive', kind: 'deferred' },
    { name: 'Free space', tokens: 83_000, color: 'inactive', kind: 'free' },
    { name: 'Autocompact buffer', tokens: 33_000, color: 'inactive', kind: 'buffer' },
  ],
  memory: [],
  mcp: [],
  skills: [],
  model: 'claude',
  grid: [],
  legend: [],
  counted: 84_000,
  measuredAgainst: 200_000,
  limits: [],
  ...overrides,
})

const viewLive = (snapshot: Snapshot, overrides: Partial<Live> = {}): Live => ({
  snapshot,
  delta: 0,
  last: null,
  history: [],
  eaters: [{ tool: 'Read', target: 'src/big.ts', tokens: 20_000, count: 1, raw: '/repo/src/big.ts' }],
  lastReply: null,
  warned: { cold: false, quality: false },
  stats: { peak: 0, compactions: 0, colds: 0 },
  scale: 1,
  exactAt: null,
  memo: { summaries: [] },
  fresh: false,
  seed: null,
  ...overrides,
})

const viewData = (live: Live, overrides: Partial<PaneData> = {}): PaneData => ({
  live,
  expanded: false,
  storage: false,
  compacting: false,
  guards: [],
  picker: { state: 'closed' },
  now: 1_000_000,
  columns: 80,
  quality: 400_000,
  cacheEnd: 1_300_000,
  desktop: false,
  surface: 'terminal',
  ...overrides,
})

test('derivePaneView computes the shared terminal and desktop figures', () => {
  const live = viewLive(viewSnapshot())
  const terminal = derivePaneView(viewData(live))
  expect(terminal.isExact).toBe(true)
  expect(terminal.budget).toBe(167_000)
  expect(terminal.isQualityFirst).toBe(false)
  expect(terminal.limitLabel).toBe('auto-compact')
  expect(terminal.markLabel).toBe('auto-compact')
  expect(terminal.hasMark).toBe(true)
  expect(terminal.isMarked).toBe(true)
  expect(terminal.pressure).toBe(84_000 / 167_000)
  expect(terminal.status).toMatchObject({ color: 'warning', text: 'Filling up' })
  expect(terminal.inWindow).toHaveLength(5)
  expect(terminal.deferred.map(r => r.name)).toEqual(['MCP tools (deferred)'])
  expect(terminal.conversation?.name).toBe('Messages')
  expect(terminal.setupTokens).toBe(13_700)
  expect(terminal.inContext).toBe(84_000)
  expect(terminal.buffer).toBe(33_000)
  expect(terminal.flagged.map(r => r.name)).toEqual(['Skills'])
  expect(terminal.allEaters[0]?.tokens).toBe(20_000)
  expect(terminal.guardTarget).toMatchObject({ tool: 'Read', key: '/repo/src/big.ts', label: 'src/big.ts' })
  expect(terminal.canGuard).toBe(true)
  expect(terminal.canResume).toBe(false)
  expect(terminal.room).toBe(116_000)
  expect(terminal.windowShare).toBe(42)
  expect(terminal.percent).toBe(42)
  expect(terminal.cache).toEqual({ end: 1_300_000, left: 300_000, isCold: false })
  expect(terminal.nextStep).toEqual({
    text: 'One output takes a lot of room',
    detail: 'x asks Claude to read only a range next time',
    color: 'warning',
    press: 'guard',
  })
  expect(terminal.turnZeroAudit).toBeNull()

  const desktop = derivePaneView(viewData(live, { desktop: true, surface: 'desktop' }))
  expect(desktop.guardTarget).toMatchObject({ tool: 'Read', key: '/repo/src/big.ts' })
  expect(desktop.nextStep).toEqual({
    text: 'One output takes a lot of room',
    detail: 'Guard asks Claude to read only a range next time',
    color: 'warning',
    press: 'guard',
  })
  // the page shows nothing when there is nothing to do, and its words differ from the terminal's
  const idle = derivePaneView(viewData(viewLive(viewSnapshot({ tokens: 10_000, percent: 5 })), { desktop: true }))
  expect(idle.nextStep).toBeUndefined()
  const compacting = derivePaneView(viewData(live, { desktop: false, compacting: true }))
  expect(compacting.nextStep).toMatchObject({ text: 'Keeping your goal, rules and decisions…', color: 'claude' })
  const resume = derivePaneView(viewData(viewLive(viewSnapshot(), { fresh: true })))
  expect(resume.canResume).toBe(true)
  expect(resume.nextStep).toEqual({ text: 'Pick up a past session?', press: 'resume' })
  // the terminal grid view keeps x off while /context's count is shown
  const grid = derivePaneView(viewData(live, { storage: true }))
  expect(grid.guardTarget).toBeUndefined()
  expect(grid.nextStep).toMatchObject({ text: 'Hand off before it gets tight', press: 'handoff' })
})

test('deriveTurnZeroAudit names the setup loaded before a fresh conversation', () => {
  const snap = viewSnapshot({
    tokens: 16_500,
    rows: [
      { name: 'System prompt', tokens: 10_000, color: 'promptBorder', kind: 'used' },
      { name: 'Skills', tokens: 6_000, color: 'warning', kind: 'used' },
      { name: 'Messages', tokens: 500, color: 'claude', kind: 'used' },
      { name: 'Free space', tokens: 183_500, color: 'inactive', kind: 'free' },
    ],
  })
  expect(deriveTurnZeroAudit(null, true)).toBeNull()
  expect(deriveTurnZeroAudit(snap, false)).toBeNull()
  expect(deriveTurnZeroAudit(snap, null)).toBeNull()
  expect(deriveTurnZeroAudit(snap, true)).toEqual({
    setupTokens: 16_000,
    topName: 'System prompt',
    topTokens: 10_000,
    label: 'System prompt',
  })
  const live = viewLive(snap, { fresh: true })
  expect(derivePaneView(viewData(live)).turnZeroAudit?.topName).toBe('System prompt')
  const busy = viewSnapshot({
    rows: [
      { name: 'System prompt', tokens: 16_000, color: 'promptBorder', kind: 'used' },
      { name: 'Messages', tokens: 2_000, color: 'claude', kind: 'used' },
    ],
  })
  expect(deriveTurnZeroAudit(busy, true)).toBeNull()
  const small = viewSnapshot({
    rows: [
      { name: 'System prompt', tokens: 10_000, color: 'promptBorder', kind: 'used' },
      { name: 'Skills', tokens: 4_999, color: 'warning', kind: 'used' },
    ],
  })
  expect(deriveTurnZeroAudit(small, true)).toBeNull()
})

test('/side-context doctor reports capabilities, gitignore, guards and metrics', async ($, on) => {
  resetCaps()
  engine(on)
  mock.store(on, {
    'guards:/tmp': [{ tool: 'Read', key: '/repo/a.ts', label: 'a.ts', tokens: 9_000, at: 1_000_000 }],
    metrics: { guardHits: 3, handoffsRun: 1 },
  })
  on('session.redact', (_$, e) => ({ value: e.text }))
  on('ui.copy', () => ({ value: { isCopied: true } }))
  let mode: 'missing' | 'present' | 'throw' = 'missing'
  on('fs.exists', () => {
    if (mode === 'throw') throw new Error('unreadable')
    return { value: mode === 'present' }
  })
  await $.session.start(START)
  // A stats report passes through the plugin's redaction capability first
  await $.command.run(run('stats'))

  const missing = (await $.command.run(run('doctor'))) as { text: string }
  expect(missing.text).toContain('Side-context doctor')
  expect(missing.text).toContain('redact ok')
  expect(missing.text).toContain('promptCache untested')
  expect(missing.text).not.toContain('uiAsk')
  expect(missing.text).toContain('missing (.claude/side-context/.gitignore)')
  expect(missing.text).toContain('1 local · 0 repo')
  expect(missing.text).toContain('handoffs 1 (0 rotated)')
  expect(missing.text).toContain('guard hits 3')

  mode = 'present'
  expect(((await $.command.run(run('doctor'))) as { text: string }).text).toContain('present (.claude/side-context/.gitignore)')
  mode = 'throw'
  expect(((await $.command.run(run('doctor'))) as { text: string }).text).toContain('unknown (.claude/side-context/.gitignore)')
  resetCaps()
})

test('handoff and stats pass their text through session.redact before writing or copying', async ($, on) => {
  const secretTranscript: SessionMessage[] = [
    { role: 'user', text: 'Fix the secret-token handling', toolUses: [] },
    {
      role: 'assistant',
      text: '',
      toolUses: [{ tool_use_id: 's1', tool: 'Read', input: { file_path: '/repo/secret-token.ts' }, text: 'x'.repeat(40_000) }],
    },
    { role: 'assistant', text: 'done', toolUses: [] },
  ]
  engine(on, usage, () => secretTranscript)
  mock.store(on)
  const redacted: string[] = []
  on('session.redact', (_$, e) => {
    redacted.push(e.text)
    return { value: e.text.replaceAll('secret-token', '[REDACTED]') }
  })
  const written: { path: string; text: string }[] = []
  const copied: string[] = []
  on('fs.write', (_$, e) => {
    written.push(e)
    return { value: undefined }
  })
  on('ui.copy', (_$, e) => {
    copied.push(e.text)
    return { value: { isCopied: true } }
  })
  await $.session.start(START)

  await $.command.run(run('handoff'))
  const note = written.find(w => slashed(w.path).endsWith('.claude/side-context/handoff.md'))?.text ?? ''
  expect(note).toContain('[REDACTED]')
  expect(note).not.toContain('secret-token')
  expect(((await $.command.run(run('doctor'))) as { text: string }).text).toContain('handoffs 1 (0 rotated)')

  await $.command.run(run('stats'))
  expect(copied.at(-1)).toContain('Session stats')
  expect(copied.at(-1)).toContain('[REDACTED].ts')
  expect(copied.at(-1)).not.toContain('secret-token')
  expect(redacted.length).toBeGreaterThanOrEqual(2)
})

test('compaction metrics count auto, manual and pane-started compactions once', async ($, on) => {
  const { clock } = engine(on)
  mock.store(on)
  on('session.compact', () => ({ messages: [{ role: 'user' as const, text: 'Summary', toolUses: [] }], tokensBefore: 150_000, tokensAfter: 30_000 }))
  await $.session.start({ ...START, surface: 'desktop' })

  await $.session.compact({ trigger: 'auto', messages: transcript })
  await $.session.compact({ trigger: 'manual', messages: transcript })
  let report = ((await $.command.run(run('doctor'))) as { text: string }).text
  expect(report).toContain('compactions 1 auto, 1 manual')

  await $.command.run(run('compact'))
  await clock.advance(300)
  await clock.settle()
  report = ((await $.command.run(run('doctor'))) as { text: string }).text
  expect(report).toContain('compactions 1 auto, 2 manual')
})

test('session.compact with PRESERVE_MARK does not double-count compactionsManual', async ($, on) => {
  engine(on)
  mock.store(on)
  on('session.compact', () => ({ messages: [{ role: 'user' as const, text: 'Summary', toolUses: [] }], tokensBefore: 150_000, tokensAfter: 30_000 }))
  await $.session.start({ ...START, surface: 'desktop' })

  await $.session.compact({ trigger: 'manual', instructions: `${PRESERVE_MARK}\nKeep details`, messages: transcript })
  const report = ((await $.command.run(run('doctor'))) as { text: string }).text
  expect(report).toContain('compactions 0 auto, 0 manual')
  expect(typeof toSnapshot).toBe('function')
})

test('F4: git-enriched handoff and preserveOf include branch, revision, dirty files and diff summary', async ($, on) => {
  resetCaps()
  engine(on)
  mock.store(on)
  const written: { path: string; text: string }[] = []
  on('fs.write', (_$, e) => {
    written.push(e)
    return { value: undefined }
  })
  on('ui.copy', () => ({ value: { isCopied: true } }))
  on('vcs.detect', (_$, e) => ({ vcs: 'git', root: e.path, mainRoot: e.path, branch: 'feat/handoff-v2', revision: '0123456789abcdef1234', defaultBranch: 'main', remote: null }))
  on('vcs.status', () => ({
    changes: [
      { path: 'scripts/gen.ts', state: 'modified' },
      { path: 'src/new.ts', state: 'untracked' },
    ],
    unpublished: 1,
  }))
  on('vcs.diff', () => ({
    base: 'head',
    files: [
      { path: 'scripts/gen.ts', renamedFrom: null, added: 12, removed: 3, isBinary: false, isUntracked: false },
      { path: 'src/fetch.ts', renamedFrom: null, added: 4, removed: 1, isBinary: false, isUntracked: false },
    ],
  }))

  let compactInstructions = ''
  on('session.compact', (_$, e) => {
    compactInstructions = e.instructions ?? ''
    return { messages: [{ role: 'user' as const, text: 'Summary', toolUses: [] }], tokensBefore: 120_000, tokensAfter: 20_000 }
  })

  await $.session.start(START)
  await $.command.run(run('handoff'))
  const note = written.find(w => slashed(w.path).endsWith(HANDOFF))?.text ?? ''
  expect(note).toContain('## Git state')
  expect(note).toContain('- Branch: feat/handoff-v2')
  expect(note).toContain('- Revision: 0123456789ab')
  expect(note).toContain('- Diff: +16/-4 lines across 2 files')
  expect(note).toContain('- scripts/gen.ts (modified)')
  expect(note).toContain('- src/new.ts (untracked)')
  expect(((await $.command.run(run('doctor'))) as { text: string }).text).toContain('vcs ok')

  await $.session.compact({ trigger: 'manual', messages: transcript })
  expect(compactInstructions).toContain('Branch: feat/handoff-v2')
  expect(compactInstructions).toContain('scripts/gen.ts')
  expect(compactInstructions).toContain('/repo/src/fetch.ts')

  // Without VCS, handoffOf output keeps no Git state section
  const plain = handoffOf(transcript, '2026-12-19 14:00')
  expect(plain).not.toContain('## Git state')
  expect(preserveOf(transcript, { branch: 'main', revision: 'abc', changes: [{ path: 'a.ts', state: 'modified' }] })).toContain('- a.ts')
  resetCaps()
})

test('F4: non-git and unavailable VCS degrade cleanly without failing handoff', async ($, on) => {
  resetCaps()
  engine(on)
  mock.store(on)
  const written: { path: string; text: string }[] = []
  on('fs.write', (_$, e) => {
    written.push(e)
    return { value: undefined }
  })
  on('ui.copy', () => ({ value: { isCopied: true } }))

  // Non-git folder (detect returns null) -> vcs ok, no Git state section
  let vcsMode: 'none' | 'throw' | 'unknown' = 'none'
  on('vcs.detect', (_$, e) => {
    if (vcsMode === 'throw') throw new Error('vcs unsupported')
    if (vcsMode === 'none') return null
    return { vcs: 'git', root: e.path, mainRoot: e.path, branch: 'main', revision: 'abcdef123456', defaultBranch: 'main', remote: null }
  })
  on('vcs.status', () => ({ unknown: 'untrusted' }))
  on('vcs.diff', () => ({ unknown: null }))
  await $.session.start(START)
  await $.command.run(run('handoff'))
  expect(written.at(-1)?.text).not.toContain('## Git state')
  expect(((await $.command.run(run('doctor'))) as { text: string }).text).toContain('vcs ok')

  // Throwing VCS -> vcs unavailable, still writes handoff cleanly
  vcsMode = 'throw'
  await $.command.run(run('handoff'))
  expect(written.at(-1)?.text).not.toContain('## Git state')
  expect(((await $.command.run(run('doctor'))) as { text: string }).text).toContain('vcs unavailable')

  // Unknown status/diff ({ unknown: null }) -> does not throw
  vcsMode = 'unknown'
  await $.command.run(run('handoff'))
  expect(written.at(-1)?.text).toContain('## Git state')
  expect(written.at(-1)?.text).toContain('- Branch: main')
  expect(written.at(-1)?.text).not.toContain('Diff:')
  resetCaps()
})

test('F4: .gitignore keeps guards.json committable, and failed .gitignore write falls back to TMPDIR', async ($, on) => {
  engine(on)
  mock.store(on)
  mock.env(on, { TMPDIR: '/var/tmp/sc-test/' })
  const written: { path: string; text: string }[] = []
  const copied: string[] = []
  const ran: string[][] = []
  let failIgnore = false
  on('fs.exists', () => ({ value: false }))
  on('fs.write', (_$, e) => {
    if (failIgnore && slashed(e.path).endsWith(HANDOFF_IGNORE)) throw new Error('read-only repo')
    written.push(e)
    return { value: undefined }
  })
  on('ui.copy', (_$, e) => {
    copied.push(e.text)
    return { value: { isCopied: true } }
  })
  on('process.run', (_$, e) => {
    ran.push([...e.argv])
    return { value: { exitCode: 0, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })

  await $.session.start(START)
  await $.command.run(run('handoff'))
  const ignore = written.find(w => slashed(w.path).endsWith(HANDOFF_IGNORE))?.text ?? ''
  expect(ignore).toContain('*')
  expect(ignore).toContain('!guards.json')
  expect(ran.some(argv => argv[0] === 'chmod' && argv[1] === '600' && slashed(argv[2] ?? '').endsWith(HANDOFF))).toBe(true)

  // Now fail .gitignore write -> must NOT write handoff.md inside the repo
  written.length = 0
  copied.length = 0
  failIgnore = true
  const res = (await $.command.run(run('handoff'))) as { text: string }
  expect(written.some(w => slashed(w.path).endsWith(HANDOFF))).toBe(false)
  const tmpWrite = written.find(w => slashed(w.path).endsWith('/var/tmp/sc-test/cc-side-context-handoff--tmp.md'))
  expect(tmpWrite?.text).toContain('## Goal')
  expect(copied[0]).toBe('Read @/var/tmp/sc-test/cc-side-context-handoff--tmp.md and continue from the next step.')
  expect(res.text).toContain('/var/tmp/sc-test/cc-side-context-handoff--tmp.md')
  expect(res.text).toContain('.gitignore')
})

test('F4: pressing w shows inline pane confirm without AskUserQuestion and falls back cleanly on decline or failure', async ($, on) => {
  resetCaps()
  const { clock, toasts } = engine(on)
  mock.store(on)
  const loaded: object[] = []
  const filled: { text: string; mode?: string }[] = []
  let askCalled = false
  let failLoad = false

  on('fs.write', () => ({ value: undefined }))
  on('ui.copy', () => ({ value: { isCopied: true } }))
  on('prompt.submit', (_$, e) => ({ text: e.text }))
  on('tool.call', { tool: 'AskUserQuestion' }, () => {
    askCalled = true
    throw new Error('AskUserQuestion must not be called')
  })
  on('session.load', (_$, e, next) => {
    if (failLoad) return { skip: 'load unsupported' }
    loaded.push(e)
    return next(e)
  })
  on('prompt.fill', (_$, e) => {
    filled.push({ text: e.text, mode: e.mode })
    return { isFilled: true, text: e.text, cursor: e.text.length }
  })

  await $.session.start(START)
  await $.command.run(run('on'))
  const pane = await mount($)
  await clock.settle()

  // Press w -> inline confirmation appears inside the pane (no AskUserQuestion!)
  await pane.press({ key: 'handoff' })
  await clock.settle()
  expect(askCalled).toBe(false)
  expect(toasts.at(-1)).toBe('Handoff saved (copied) — confirm in the pane to start a fresh session')
  let drawn = JSON.stringify(await pane.drawn())
  expect(drawn).toContain('Handoff saved (copied). Start fresh?')
  expect(drawn).toContain('handoff-fresh')
  expect(drawn).toContain('handoff-keep')

  // Pressing handoff-keep dismisses the confirmation cleanly without rotating
  await pane.press({ key: 'handoff-keep' })
  await clock.settle()
  expect(loaded.length).toBe(0)
  expect(toasts.at(-1)).toBe('Handoff saved · /clear, then paste (copied)')
  expect(JSON.stringify(await pane.drawn())).not.toContain('handoff-fresh')

  // Pressing handoff -> handoff-fresh calls session.load({ messages: [] })
  await pane.press({ key: 'handoff' })
  await clock.settle()
  await pane.press({ key: 'handoff-fresh' })
  await clock.settle()
  expect(loaded).toEqual([{ messages: [] }])
  expect(toasts.at(-1)).toBe('Handoff saved · /clear, then paste (copied)')
  let doctor = ((await $.command.run(run('doctor'))) as { text: string }).text
  expect(doctor).not.toContain('uiAsk')
  expect(doctor).toContain('sessionLoad unavailable')
  expect(doctor).toContain('handoffs 2 (0 rotated)')

  // session.load returns { skip } -> does not increment handoffsRotated, fallback toast, records reason
  failLoad = true
  await pane.press({ key: 'handoff' })
  await clock.settle()
  await pane.press({ key: 'handoff-fresh' })
  await clock.settle()
  expect(toasts.at(-1)).toBe('Handoff saved · /clear, then paste (copied)')
  doctor = ((await $.command.run(run('doctor'))) as { text: string }).text
  expect(doctor).toContain('sessionLoad unavailable (load unsupported)')
  expect(doctor).toContain('handoffs 3 (0 rotated)')
  expect(askCalled).toBe(false)

  // Direct rotation (omitting setConfirm, as /side-context handoff rotate does) -> session.load + prompt.fill + handoffsRotated++
  resetCaps()
  const rotLoaded: object[] = []
  const rotFilled: object[] = []
  const rotToasts: string[] = []
  const rotStore = new Map<string, unknown>()
  const rotEngine = {
    session: {
      messages: async () => transcript,
      id: async () => 's1',
      redact: async (t: string) => t,
      load: async (args: object) => {
        rotLoaded.push(args)
        return { id: 'fresh-1' }
      },
    },
    vcs: { detect: async () => null },
    clock: { now: async () => 1_000_000 },
    fs: {
      exists: async () => true,
      read: async () => '',
      write: async () => undefined,
    },
    process: { run: async () => ({ exitCode: 0, stdout: '', stderr: '' }) },
    store: {
      get: async (k: string) => rotStore.get(k),
      set: async (k: string, v: unknown) => {
        rotStore.set(k, v)
      },
    },
    ui: {
      copy: async () => ({ isCopied: true }),
      ask: async () => {
        throw new Error('ui.ask must never be called')
      },
      toast: (text: string) => {
        rotToasts.push(text)
      },
    },
    prompt: {
      fill: async (args: object) => {
        rotFilled.push(args)
        return { isFilled: true }
      },
    },
  } as never
  await handoffPressed(rotEngine, async () => viewLive(viewSnapshot()))
  expect(rotLoaded).toEqual([{ messages: [] }])
  expect(rotFilled).toEqual([{ text: RESUME, mode: 'replace' }])
  expect(rotToasts).toEqual(['Fresh session ready — press Enter to continue from handoff'])
  expect(getCaps().sessionLoad).toBe('ok')
  expect(getCaps().promptFill).toBe('ok')
  expect(await readMetrics(rotEngine)).toMatchObject({ handoffsRun: 1, handoffsRotated: 1 })
  resetCaps()
})

test('F3: terminal 1h cache alarm waits until T-3m, fires once, and counts saved on prompt.submit', async ($, on) => {
  resetCaps()
  resetCacheAlarm()
  const { clock } = engine(on, big)
  mock.store(on)
  const notices: { text: string; key?: string; delayMs?: number; untilBack?: boolean; title?: string }[] = []
  on('ui.notify', (_$, e) => {
    notices.push({ text: e.text, key: e.key, delayMs: e.delayMs, untilBack: e.untilBack, title: e.title })
    return { value: { isSent: true, channel: 'iterm2' } }
  })
  on('prompt.submit', (_$, e) => ({ text: e.text }))

  await $.session.start(START)
  await clock.settle()
  await $.turn.complete(turn)
  await clock.settle()

  // Must NEVER fire immediately on terminal
  expect(notices).toEqual([])

  // 56m elapsed: still before T-3m (57m)
  await clock.advance(56 * 60_000)
  expect(notices).toEqual([])

  // 57m elapsed: fires ONCE with cached token count
  await clock.advance(1 * 60_000)
  expect(notices.length).toBe(1)
  expect(notices[0]?.text).toContain('Prompt cache expires in 3m')
  expect(notices[0]?.text).toContain('300.0k tokens cached')
  expect(notices[0]?.text).toContain('full ~300.0k rewrite')
  expect(notices[0]?.key).toBe(`${CACHE_NOTIFY_KEY}:-tmp:default`)
  expect(notices[0]?.delayMs).toBeUndefined()
  expect(((await $.command.run(run('doctor'))) as { text: string }).text).toContain('notify ok')

  // Advancing another minute does not fire again
  await clock.advance(60_000)
  expect(notices.length).toBe(1)

  // Replying at 58m (before 60m expiry) counts as saved
  await $.prompt.submit({ text: 'keep warm', wait: false, origin: { kind: 'user' } } as never)
  const doctor = ((await $.command.run(run('doctor'))) as { text: string }).text
  expect(doctor).toContain('cache alarms 1 (1 saved)')
  resetCacheAlarm()
  resetCaps()
})

test('F3: cache alarm cancels before T-3m, skips below 25k tokens, and gates 5m API-key sessions', async ($, on) => {
  resetCaps()
  resetCacheAlarm()
  const current: SessionUsage = { ...big }
  const { clock } = engine(on, current)
  mock.store(on)
  const notices: { text: string; key?: string; delayMs?: number; untilBack?: boolean }[] = []
  on('ui.notify', (_$, e) => {
    notices.push({ text: e.text, key: e.key, delayMs: e.delayMs, untilBack: e.untilBack })
    return { value: { isSent: true, channel: 'iterm2' } }
  })
  on('prompt.submit', (_$, e) => ({ text: e.text }))
  on('session.compact', () => ({ messages: [{ role: 'user' as const, text: 'Summary', toolUses: [] }], tokensBefore: 300_000, tokensAfter: 40_000 }))

  await $.session.start(START)
  await clock.settle()

  // Cancelled by prompt.submit before T-3m
  await $.turn.complete(turn)
  await clock.advance(30 * 60_000)
  await $.prompt.submit({ text: 'early reply', wait: false, origin: { kind: 'user' } } as never)
  await clock.advance(35 * 60_000)
  expect(notices).toEqual([])

  // Cancelled by turn.start before T-3m
  await $.turn.complete(turn)
  await clock.advance(20 * 60_000)
  await $.turn.start({ text: 'next', turnId: 't2' })
  await clock.advance(45 * 60_000)
  expect(notices).toEqual([])

  // Cancelled by compaction before T-3m
  await $.turn.complete(turn)
  await clock.advance(10 * 60_000)
  await $.session.compact({ trigger: 'manual', messages: transcript })
  await clock.advance(55 * 60_000)
  expect(notices).toEqual([])

  // Skipped below 25k tokens
  current.context = { ...big.context, tokens: CACHE_ALARM_FLOOR - 1 }
  await $.session.measure({ context: current.context, rateLimits: big.rateLimits, changed: ['context'] })
  await $.turn.complete(turn)
  await clock.advance(60 * 60_000)
  expect(notices).toEqual([])

  // 5m API-key session skipped by default
  expect(alarmEnabledFor(60 * 60_000, {})).toEqual({ enabled: true, leadMs: LEAD_1H_MS })
  expect(alarmEnabledFor(60 * 60_000, { cacheNotify: false })).toEqual({ enabled: false, leadMs: LEAD_1H_MS })
  expect(alarmEnabledFor(5 * 60_000, {})).toEqual({ enabled: false, leadMs: LEAD_5M_MS })
  expect(alarmEnabledFor(5 * 60_000, { cacheNotify5m: true })).toEqual({ enabled: true, leadMs: LEAD_5M_MS })

  // 5m API-key session fires at T-90s when cacheNotify5m: true
  let fakeNow = 1_000_000
  const timers: { at: number; fn: () => void }[] = []
  const fakeNotices: string[] = []
  const fakeStore = new Map<string, unknown>()
  const fakeEngine = {
    clock: {
      now: async () => fakeNow,
      after: (ms: number, fn: () => void) => {
        timers.push({ at: fakeNow + ms, fn })
      },
    },
    ui: {
      notify: async (text: string) => {
        fakeNotices.push(text)
        return { isSent: true, channel: 'iterm2' }
      },
      cancelNotify: async () => ({ isSent: true }),
    },
    store: {
      get: async (k: string) => fakeStore.get(k),
      set: async (k: string, v: unknown) => {
        fakeStore.set(k, v)
      },
    },
  } as never
  const apiLive = viewLive(viewSnapshot({ tokens: 80_000, limits: [] }), { lastReply: fakeNow })
  expect(effectiveTtlMs(apiLive, {})).toBe(5 * 60_000)
  await scheduleCacheAlarm(fakeEngine, apiLive, { cacheNotify5m: true }, fakeNow, false)
  fakeNow += 3 * 60_000
  await checkCacheAlarmOnTick(fakeEngine, fakeNow)
  expect(fakeNotices).toEqual([])
  fakeNow += 30_000
  for (const t of timers.filter(t => t.at <= fakeNow)) t.fn()
  await checkCacheAlarmOnTick(fakeEngine, fakeNow)
  expect(fakeNotices.length).toBe(1)
  expect(fakeNotices[0]).toContain('Prompt cache expires in 90s')
  expect(fakeNotices[0]).toContain('80.0k tokens cached')
  await cancelCacheAlarm(fakeEngine)
  resetCacheAlarm()
  resetCaps()
})

test('F3: desktop surface schedules ui.notify with delayMs and untilBack and cancels on prompt.submit', async ($, on) => {
  resetCaps()
  resetCacheAlarm()
  const { clock } = engine(on, big)
  mock.store(on)
  const notices: { text: string; key?: string; delayMs?: number; untilBack?: boolean }[] = []
  const cancelled: string[] = []
  on('ui.notify', (_$, e) => {
    notices.push({ text: e.text, key: e.key, delayMs: e.delayMs, untilBack: e.untilBack })
    return { value: { isSent: true, channel: 'client' } }
  })
  on('ui.cancelNotify', (_$, e) => {
    cancelled.push(e.key)
    return { value: { isSent: true } }
  })
  on('prompt.submit', (_$, e) => ({ text: e.text }))

  await $.session.start({ ...START, surface: 'desktop' })
  await clock.settle()
  await $.turn.complete(turn)
  await clock.settle()

  expect(notices.length).toBe(1)
  expect(notices[0]?.key).toBe(`${CACHE_NOTIFY_KEY}:-tmp:default`)
  expect(notices[0]?.untilBack).toBe(true)
  expect(notices[0]?.delayMs).toBe(57 * 60_000)
  expect(((await $.command.run(run('doctor'))) as { text: string }).text).toContain('notify ok')

  await $.prompt.submit({ text: 'back now', wait: false, origin: { kind: 'user' } } as never)
  expect(cancelled).toEqual([`${CACHE_NOTIFY_KEY}:-tmp:default`])
  expect(((await $.command.run(run('doctor'))) as { text: string }).text).toContain('cancelNotify ok')
  resetCacheAlarm()
  resetCaps()
})

test('Stage 2 fix: PostCompact, session.load({id}), and pane compact() cancel armed cache alarm', async ($, on) => {
  resetCaps()
  resetCacheAlarm()
  const { clock } = engine(on, big)
  mock.store(on)
  const notices: string[] = []
  on('ui.notify', (_$, e) => {
    notices.push(e.text)
    return { value: { isSent: true, channel: 'iterm2' } }
  })
  on('classic.PostCompact', () => ({}))
  on('session.compact', () => ({ messages: [{ role: 'user' as const, text: 'Summary', toolUses: [] }], tokensBefore: 300_000, tokensAfter: 40_000 }))

  await $.session.start(START)
  await clock.settle()

  // 1) classic.PostCompact cancels armed alarm
  await $.turn.complete(turn)
  await clock.settle()
  await $.classic.PostCompact({ trigger: 'manual', compact_summary: 'Summary' } as never)
  await clock.advance(60 * 60_000)
  expect(notices).toEqual([])

  // 2) pane-initiated compact() cancels armed alarm even before headless /compact fallback
  await $.turn.complete(turn)
  await clock.settle()
  const pane = await mount($)
  await pane.press({ key: 'compact' })
  await clock.settle()
  await clock.advance(60 * 60_000)
  expect(notices).toEqual([])

  // 3) session.load({ id }) without messages cancels armed alarm (and { skip } leaves it armed)
  const loadHandlers: ((d: unknown, e: unknown, next: (x: unknown) => Promise<unknown>) => Promise<unknown>)[] = []
  const fakeOn = (event: string, ...rest: unknown[]) => {
    if (event === 'session.load') loadHandlers.push(rest.at(-1) as never)
    return { catch: () => undefined }
  }
  register(fakeOn as never, {})
  const loadHandler = loadHandlers.at(-1)!
  const cancelledKeys: string[] = []
  const loadEngine = {
    clock: { now: async () => 1_000_000, after: () => undefined },
    ui: {
      notify: async () => ({ isSent: true, channel: 'client' }),
      cancelNotify: async (key: string) => {
        cancelledKeys.push(key)
        return { isSent: true }
      },
    },
    store: { get: async () => undefined, set: async () => undefined },
  } as never
  const bigLive = viewLive(viewSnapshot({ tokens: 100_000, limits: [{ kind: 'five_hour', percent: 10 }] }), { lastReply: 1_000_000 })
  await scheduleCacheAlarm(loadEngine, bigLive, {}, 1_000_000, true)
  await loadHandler(loadEngine, { id: 'resumed-1' }, async () => ({ skip: 'blocked' }))
  expect(cancelledKeys).toEqual([])
  await loadHandler(loadEngine, { id: 'resumed-1' }, async () => ({ id: 'resumed-1' }))
  expect(cancelledKeys).toEqual([CACHE_NOTIFY_KEY])
  resetCacheAlarm()
  resetCaps()
})

test('Stage 2 fix: desktop in-flight cancel retracts via cancelNotify and failed notify does not re-fire on tick', async () => {
  resetCaps()
  resetCacheAlarm()
  let now = 1_000_000
  const cancelled: string[] = []
  const sentCalls: string[] = []
  let resolveNotify: ((v: { isSent: boolean; channel: string }) => void) | undefined
  // Start desktop notify, wait until ui.notify is actually in flight, then cancel BEFORE it resolves
  let markStarted: (() => void) | undefined
  const started = new Promise<void>(res => {
    markStarted = res
  })
  const inFlightEngine = {
    clock: { now: async () => now, after: () => undefined },
    ui: {
      notify: (text: string) => {
        sentCalls.push(text)
        markStarted?.()
        return new Promise<{ isSent: boolean; channel: string }>(res => {
          resolveNotify = res
        })
      },
      cancelNotify: async (key: string) => {
        cancelled.push(key)
        return { isSent: true }
      },
    },
    store: { get: async () => undefined, set: async () => undefined },
  } as never
  const bigLive = viewLive(viewSnapshot({ tokens: 100_000, limits: [{ kind: 'five_hour', percent: 10 }] }), { lastReply: now })

  const scheduling = scheduleCacheAlarm(inFlightEngine, bigLive, {}, now, true)
  await started
  await cancelCacheAlarm(inFlightEngine)
  expect(cancelled).toEqual([])
  resolveNotify?.({ isSent: true, channel: 'client' })
  await scheduling
  expect(cancelled).toEqual([CACHE_NOTIFY_KEY])

  // Failed desktop notify (isSent: false) -> must NOT fire again on onTick
  sentCalls.length = 0
  const failEngine = {
    clock: { now: async () => now, after: () => undefined },
    ui: {
      notify: async (text: string) => {
        sentCalls.push(text)
        return { isSent: false, channel: 'client' }
      },
      cancelNotify: async () => ({ isSent: true }),
    },
    store: { get: async () => undefined, set: async () => undefined },
  } as never
  await scheduleCacheAlarm(failEngine, bigLive, {}, now, true)
  expect(sentCalls.length).toBe(1)
  now += 58 * 60_000
  await checkCacheAlarmOnTick(failEngine, now)
  expect(sentCalls.length).toBe(1)

  // Throwing desktop notify -> must NOT fire again on onTick
  sentCalls.length = 0
  const throwEngine = {
    clock: { now: async () => now, after: () => undefined },
    ui: {
      notify: async (text: string) => {
        sentCalls.push(text)
        throw new Error('notify unavailable')
      },
      cancelNotify: async () => ({ isSent: true }),
    },
    store: { get: async () => undefined, set: async () => undefined },
  } as never
  const bigLive2 = viewLive(viewSnapshot({ tokens: 100_000, limits: [{ kind: 'five_hour', percent: 10 }] }), { lastReply: now })
  await scheduleCacheAlarm(throwEngine, bigLive2, {}, now, true)
  expect(sentCalls.length).toBe(1)
  now += 58 * 60_000
  await checkCacheAlarmOnTick(throwEngine, now)
  expect(sentCalls.length).toBe(1)
  resetCacheAlarm()
  resetCaps()
})

test('F8: Grep, WebFetch and mcp__* guards deny once, allow retry, and Grep honors narrowing', async ($, on) => {
  const heavyTranscript: SessionMessage[] = [
    { role: 'user', text: 'Search and fetch', toolUses: [] },
    {
      role: 'assistant',
      text: '',
      toolUses: [
        { tool_use_id: 'g1', tool: 'Grep', input: { pattern: 'TODO', path: '/repo/src' }, text: 'x'.repeat(60_000) },
        { tool_use_id: 'w1', tool: 'WebFetch', input: { url: 'https://Docs.Example.com/api/ref' }, text: 'y'.repeat(50_000) },
        { tool_use_id: 'm1', tool: 'mcp__github__list_issues', input: { repo: 'acme/app' }, text: 'z'.repeat(40_000) },
      ],
    },
    { role: 'assistant', text: 'done', toolUses: [] },
  ]
  const { clock } = engine(on, usage, () => heavyTranscript)
  mock.store(on)
  on('tool.call', { tool: 'Grep' }, () => ({ result: { mode: 'content', content: 'ok', numFiles: 0, filenames: [] } }) as never)
  on('tool.call', { tool: 'WebFetch' }, () => ({ result: { result: 'ok', code: 200, codeText: 'OK', bytes: 2, durationMs: 1, url: 'https://docs.example.com' } }) as never)
  on('tool.call', { tool: /^mcp__/ }, () => ({ result: { content: [] } }) as never)

  await $.session.start(START)
  await clock.settle()

  // Guard all three via /side-context guard 1, 2, 3 (each time row 1/2/3 in shownEaters)
  const g1 = (await $.command.run(run('guard 1'))) as { text: string }
  expect(g1.text).toContain('Grep')
  const g2 = (await $.command.run(run('guard 2'))) as { text: string }
  expect(g2.text).toContain('WebFetch')
  const g3 = (await $.command.run(run('guard 3'))) as { text: string }
  expect(g3.text).toContain('github › list_issues')

  // Grep: narrowed calls bypass
  expect(await $.tool.call({ tool: 'Grep', pattern: 'TODO', path: '/repo/src', head_limit: 20 } as never)).not.toHaveProperty('deny')
  expect(await $.tool.call({ tool: 'Grep', pattern: 'TODO', path: '/repo/src', output_mode: 'files_with_matches' } as never)).not.toHaveProperty('deny')
  // Grep: unnarrowed denied once, retry allowed
  const grepDeny = (await $.tool.call({ tool: 'Grep', pattern: 'TODO', path: '/repo/src' } as never)) as { deny?: string }
  expect(grepDeny.deny).toContain('head_limit')
  expect(await $.tool.call({ tool: 'Grep', pattern: 'TODO', path: '/repo/src' } as never)).not.toHaveProperty('deny')

  // WebFetch: hostname matched case-insensitively, denied once, retry allowed
  const webDeny = (await $.tool.call({ tool: 'WebFetch', url: 'https://docs.example.com/other' } as never)) as { deny?: string }
  expect(webDeny.deny?.toLowerCase()).toContain('docs.example.com')
  expect(await $.tool.call({ tool: 'WebFetch', url: 'https://docs.example.com/other' } as never)).not.toHaveProperty('deny')

  // mcp__*: denied once, retry allowed
  const mcpDeny = (await $.tool.call({ tool: 'mcp__github__list_issues', repo: 'acme/other' } as never)) as { deny?: string }
  expect(mcpDeny.deny).toContain('github › list_issues')
  expect(await $.tool.call({ tool: 'mcp__github__list_issues', repo: 'acme/other' } as never)).not.toHaveProperty('deny')
})

test('F8: pane ] / cycleGuard moves the ▸ target across guardable rows and x guards that row', async ($, on) => {
  const twoEaters: SessionMessage[] = [
    { role: 'user', text: 'Read two files', toolUses: [] },
    {
      role: 'assistant',
      text: '',
      toolUses: [
        { tool_use_id: 'r1', tool: 'Read', input: { file_path: '/repo/first.ts' }, text: 'a'.repeat(40_000) },
        { tool_use_id: 'r2', tool: 'Read', input: { file_path: '/repo/second.ts' }, text: 'b'.repeat(24_000) },
      ],
    },
    { role: 'assistant', text: 'done', toolUses: [] },
  ]
  const { clock, toasts } = engine(on, usage, () => twoEaters)
  mock.store(on)
  await $.session.start(START)
  const pane = await mount($)
  await clock.settle()

  let drawn = JSON.stringify(await pane.drawn())
  expect(drawn).toContain('"key":"cycleGuard"')
  expect(drawn).toContain('"hotkey":"]"')

  // Cycle from row 1 (first.ts) to row 2 (second.ts), then press x
  await pane.press({ key: 'cycleGuard' })
  await clock.settle()
  await pane.press({ key: 'guard' })
  await clock.settle()
  expect(toasts.at(-1)).toContain('second.ts')
  drawn = JSON.stringify(await pane.drawn())
  expect(drawn).toContain('second.ts · guarded')
  // Only 1 unguarded target remains, so cycleGuard hides
  expect(drawn).not.toContain('"key":"cycleGuard"')
})

test('F8: repo guards.json merges without expiring, exports repo-relative POSIX paths, and survives guards clear', async ($, on) => {
  // Unit checks for parseRepoGuards / serializeRepoGuards / isLive
  const exported = serializeRepoGuards(
    [
      { tool: 'Read', key: '/Users/alice/repo/src/big.ts', label: 'src/big.ts', tokens: 12_000, at: 100, hits: 4, source: 'local' },
      { tool: 'Read', key: '/Users/alice/other/ext.ts', label: 'ext.ts', tokens: 8_000, source: 'local' },
      { tool: 'Bash', key: 'npm test', label: 'npm test', tokens: 5_000, lastHit: 200, hits: 2 },
    ],
    '/Users/alice/repo',
  )
  expect(exported).toContain('"key": "src/big.ts"')
  expect(exported).not.toContain('/Users/alice')
  expect(exported).not.toContain('"hits"')
  expect(exported).not.toContain('"at"')
  const parsed = parseRepoGuards(exported, '/Users/bob/repo')
  expect(parsed[0]).toMatchObject({ tool: 'Read', key: '/Users/bob/repo/src/big.ts', source: 'repo' })
  expect(isLive({ ...parsed[0]!, at: 0 }, 365 * 24 * 60 * 60_000)).toBe(true)

  // Integration check
  const files = new Map<string, string>([
    [
      REPO_GUARDS,
      JSON.stringify({
        version: 1,
        guards: [{ tool: 'Read', key: 'src/shared.ts', label: 'src/shared.ts', tokens: 15_000 }],
      }),
    ],
    [HANDOFF_IGNORE, '*\n'],
  ])
  engine(on)
  mock.store(on, {
    'guards:/tmp': [{ tool: 'Bash', key: 'cat huge.log', label: 'cat huge.log', tokens: 9_000, at: NOW }],
  })
  on('fs.read', (_$, e) => {
    const key = slashed(e.path).endsWith(REPO_GUARDS) ? REPO_GUARDS : slashed(e.path).endsWith(HANDOFF_IGNORE) ? HANDOFF_IGNORE : e.path
    if (!files.has(key)) throw new Error('ENOENT')
    return { value: files.get(key)! }
  })
  on('fs.write', (_$, e) => {
    const key = slashed(e.path).endsWith(REPO_GUARDS) ? REPO_GUARDS : slashed(e.path).endsWith(HANDOFF_IGNORE) ? HANDOFF_IGNORE : e.path
    files.set(key, e.text)
    return { value: undefined }
  })
  on('fs.exists', () => ({ value: true }))

  await $.session.start(START)
  const list = (await $.command.run(run('guards'))) as { text: string }
  expect(list.text).toContain('src/shared.ts')
  expect(list.text).toContain('(repo)')
  expect(list.text).toContain('cat huge.log')

  let doctor = ((await $.command.run(run('doctor'))) as { text: string }).text
  expect(doctor).toContain('1 local · 1 repo')

  const exp = (await $.command.run(run('guards export'))) as { text: string }
  expect(exp.text).toContain('Exported 2 guards')
  expect(files.get(HANDOFF_IGNORE)).toContain('!guards.json')
  expect(files.get(HANDOFF_IGNORE)).toContain('*\n')
  expect(files.get(REPO_GUARDS)).toContain('"src/shared.ts"')

  const cleared = (await $.command.run(run('guards clear'))) as { text: string }
  expect(cleared.text).toContain('1 repo guard remains')
  doctor = ((await $.command.run(run('doctor'))) as { text: string }).text
  expect(doctor).toContain('0 local · 1 repo')
})

test('F10: ToolResult badge skips small/errored/expanded outputs, respects inlineBadges: false, and dedupes metrics', async ($, on) => {
  expect(estimateOutput('a'.repeat(20_000))).toBe(HEAVY_TOOL_BADGE_FLOOR)
  expect(estimateOutput({ stdout: 'b'.repeat(28_000), stderr: '' })).toBe(7_000)

  const { clock } = engine(on)
  mock.store(on)
  on('ui.render', { component: 'ToolResult' }, () => ({ type: 'Text', props: {}, children: ['RESULT'] }) as never)
  await $.session.start(START)
  await clock.settle()

  const small = await $.ui.mount({
    plugin: 'cc-side-context',
    surface: 'terminal',
    component: 'ToolResult',
    viewport: { columns: 100, rows: 30 },
    props: { tool_use_id: 'tr-small', tool: 'Read', output: 'short', isErrored: false },
  } as never)
  expect(JSON.stringify(await small.drawn())).not.toContain('tok')

  const errored = await $.ui.mount({
    plugin: 'cc-side-context',
    surface: 'terminal',
    component: 'ToolResult',
    viewport: { columns: 100, rows: 30 },
    props: { tool_use_id: 'tr-err', tool: 'Read', output: 'x'.repeat(24_000), isErrored: true },
  } as never)
  expect(JSON.stringify(await errored.drawn())).not.toContain('tok')

  const expanded = await $.ui.mount({
    plugin: 'cc-side-context',
    surface: 'terminal',
    component: 'ToolResult',
    viewport: { columns: 100, rows: 30 },
    props: { tool_use_id: 'tr-exp', tool: 'Read', output: 'x'.repeat(24_000), isErrored: false, isExpanded: true },
  } as never)
  expect(JSON.stringify(await expanded.drawn())).not.toContain('tok')

  const heavy = await $.ui.mount({
    plugin: 'cc-side-context',
    surface: 'terminal',
    component: 'ToolResult',
    viewport: { columns: 100, rows: 30 },
    props: { tool_use_id: 'tr-big', tool: 'Bash', output: { stdout: 'x'.repeat(24_000), stderr: '' }, isErrored: false },
  } as never)
  const heavyDrawn = JSON.stringify(await heavy.drawn())
  expect(heavyDrawn).toContain('~6.0k tok')
  expect(heavyDrawn).toContain('of conversation')
  expect(heavyDrawn).not.toContain('/side-context guard')

  // Remounting same tool_use_id must not double-count badgesShown
  await $.ui.mount({
    plugin: 'cc-side-context',
    surface: 'terminal',
    component: 'ToolResult',
    viewport: { columns: 100, rows: 30 },
    props: { tool_use_id: 'tr-big', tool: 'Bash', output: { stdout: 'x'.repeat(24_000), stderr: '' }, isErrored: false },
  } as never)
  await clock.settle()
  expect(((await $.command.run(run('doctor'))) as { text: string }).text).toContain('badges 1')
})

test('F10: ToolResult and PromptHint respect inlineBadges: false', { options: { inlineBadges: false } }, async ($, on) => {
  const { clock } = engine(on, usage, () => [])
  mock.store(on)
  const seenTails: (string | undefined)[] = []
  on('ui.render', { component: 'ToolResult' }, () => ({ type: 'Text', props: {}, children: ['RESULT'] }) as never)
  on('ui.render', { component: 'PromptHint' }, (_$, e) => {
    seenTails.push((e.props as { tail?: string }).tail)
    return { type: 'Text', props: {}, children: ['HINT'] } as never
  })
  await $.session.start(START)
  await clock.settle()

  const heavy = await $.ui.mount({
    plugin: 'cc-side-context',
    surface: 'terminal',
    component: 'ToolResult',
    viewport: { columns: 100, rows: 30 },
    props: { tool_use_id: 'tr-off', tool: 'Read', output: 'x'.repeat(24_000), isErrored: false },
  } as never)
  expect(JSON.stringify(await heavy.drawn())).not.toContain('tok')

  await $.ui.mount({
    plugin: 'cc-side-context',
    surface: 'terminal',
    component: 'PromptHint',
    viewport: { columns: 100, rows: 30 },
    props: { isDraft: false, isWorking: false, hint: '? for shortcuts' },
  } as never)
  expect(seenTails.at(-1)).toBeUndefined()
})

test('F10: PromptHint and AbovePrompt strip show Turn-0 setup audit on a fresh heavy session', async ($, on) => {
  // Unit tests for derivePromptHint priority
  const heavySetup = viewSnapshot({
    rows: [
      { name: 'MCP tools', tokens: 18_000, color: 'suggestion', kind: 'used' },
      { name: 'Messages', tokens: 500, color: 'claude', kind: 'used' },
    ],
  })
  expect(derivePromptHint({ live: viewLive(heavySetup, { fresh: true }), guards: [], quality: 400_000, paneOpen: true })?.action).toBe('open')
  expect(
    derivePromptHint({
      live: viewLive(viewSnapshot({ tokens: 150_000, compactAt: 167_000 }), { fresh: false }),
      guards: [],
      quality: 400_000,
      paneOpen: false,
    })?.action,
  ).toBe('compact')
  expect(
    derivePromptHint({
      live: viewLive(viewSnapshot({ tokens: 60_000, compactAt: 167_000 }), {
        fresh: false,
        eaters: [{ tool: 'Read', target: 'huge.ts', raw: '/repo/huge.ts', tokens: 12_000, count: 1 }],
      }),
      guards: [],
      quality: 400_000,
      paneOpen: false,
    })?.action,
  ).toBe('guard')

  // Integration: fresh session with heavy setup (>=15k, messages <2k)
  const heavySetupUsage: SessionUsage = {
    startedAt: 0,
    rateLimits: [],
    context: {
      tokens: 18_500,
      window: 200_000,
      percent: 9,
      breakdown: {
        ...usage.context.breakdown!,
        categories: [
          { name: 'MCP tools', tokens: 18_000, color: 'suggestion', isDeferred: false, kind: 'used' },
          { name: 'Messages', tokens: 500, color: 'claude', isDeferred: false, kind: 'used' },
          { name: 'Free space', tokens: 181_500, color: 'subtle', isDeferred: false, kind: 'free' },
        ],
        totalTokens: 18_500,
        maxTokens: 200_000,
        rawMaxTokens: 200_000,
        percentage: 9,
        apiUsage: null,
        gridRows: [],
      },
    },
  }
  const { clock } = engine(on, heavySetupUsage, () => [])
  mock.store(on)
  const tails: (string | undefined)[] = []
  on('ui.render', { component: 'PromptHint' }, (_$, e) => {
    tails.push((e.props as { tail?: string }).tail)
    return { type: 'Text', props: {}, children: ['HINT'] } as never
  })
  on('ui.render', { component: 'AbovePrompt' }, () => ({ type: 'Box', props: {}, children: [] }) as never)

  await $.session.start({ ...START, surface: 'desktop' })
  await clock.settle()

  // Ignored while drafting or working
  await $.ui.mount({
    plugin: 'cc-side-context',
    surface: 'terminal',
    component: 'PromptHint',
    viewport: { columns: 100, rows: 30 },
    props: { isDraft: true, isWorking: false, hint: 'x' },
  } as never)
  await $.ui.mount({
    plugin: 'cc-side-context',
    surface: 'terminal',
    component: 'PromptHint',
    viewport: { columns: 100, rows: 30 },
    props: { isDraft: false, isWorking: true, hint: 'x' },
  } as never)
  expect(tails).toEqual([undefined, undefined])

  // Shown when idle
  await $.ui.mount({
    plugin: 'cc-side-context',
    surface: 'terminal',
    component: 'PromptHint',
    viewport: { columns: 100, rows: 30 },
    props: { isDraft: false, isWorking: false, hint: '? for shortcuts' },
  } as never)
  expect(tails.at(-1)).toContain('Setup 18.0k (MCP tools 18.0k)')

  // Shown in AbovePrompt desktop strip too
  const band = await strip($, 'desktop')
  await clock.settle()
  expect(JSON.stringify(await band.drawn())).toContain('Setup 18.0k (MCP tools 18.0k)')
})

test('Stage 4 fix: Grep repo guard export/import avoids path leakage and all-skipped export writes nothing', async ($, on) => {
  const detailed = serializeRepoGuardsDetailed(
    [
      {
        tool: 'Grep',
        key: 'TODO\u0000/Users/alice/repo/src/sub/app.ts',
        label: 'TODO in /Users/alice/repo/src/sub/app.ts',
        tokens: 6_000,
        source: 'local',
      },
      {
        tool: 'Grep',
        key: 'FIXME\u0000/Users/alice/other/secret.ts',
        label: 'FIXME in /Users/alice/other/secret.ts',
        tokens: 4_000,
        source: 'local',
      },
      {
        tool: 'Read',
        key: '/Users/alice/repo/a/b/c.ts',
        label: '/Users/alice/repo/a/b/c.ts',
        tokens: 7_000,
        source: 'local',
      },
    ],
    '/Users/alice/repo',
  )
  expect(detailed.count).toBe(2)
  expect(detailed.skipped).toBe(1)
  expect(detailed.json).not.toContain('/Users/alice')
  expect(detailed.json).toContain('"key": "TODO\\u0000src/sub/app.ts"')
  expect(detailed.json).toContain('"label": "TODO in sub/app.ts"')
  expect(detailed.json).toContain('"key": "a/b/c.ts"')
  expect(detailed.json).toContain('"label": "b/c.ts"')

  const imported = parseRepoGuards(detailed.json, '/Users/bob/repo')
  expect(imported[0]).toMatchObject({
    tool: 'Grep',
    key: 'TODO\u0000/Users/bob/repo/src/sub/app.ts',
    label: 'TODO in sub/app.ts',
    source: 'repo',
  })
  expect(imported[1]).toMatchObject({
    tool: 'Read',
    key: '/Users/bob/repo/a/b/c.ts',
    label: 'b/c.ts',
    source: 'repo',
  })

  // Malformed / invalid repo guards.json entries are ignored cleanly
  expect(parseRepoGuards('{not json', '/repo')).toEqual([])
  expect(parseRepoGuards(JSON.stringify({ version: 2, guards: [] }), '/repo')).toEqual([])
  expect(
    parseRepoGuards(
      JSON.stringify({
        version: 1,
        guards: [
          { tool: 'Edit', key: 'src/a.ts', tokens: 2_000 },
          { tool: 'Read', key: '   ', tokens: 2_000 },
          null,
        ],
      }),
      '/repo',
    ),
  ).toEqual([])

  // Export when ALL active guards are out-of-repo local paths: must NOT write guards.json
  const writes: { path: string; text: string }[] = []
  engine(on)
  mock.store(on, {
    'guards:/tmp': [
      { tool: 'Read', key: '/Users/alice/outside/notes.md', label: 'notes.md', tokens: 9_000, at: NOW },
      { tool: 'Grep', key: 'secret\u0000/Users/alice/outside/dir', label: 'secret in dir', tokens: 6_000, at: NOW },
    ],
  })
  on('fs.read', () => {
    throw new Error('ENOENT')
  })
  on('fs.write', (_$, e) => {
    writes.push(e)
    return { value: undefined }
  })

  await $.session.start(START)
  const exp = (await $.command.run(run('guards export'))) as { text: string }
  expect(exp.text).toContain('No repo-safe guards eligible to export')
  expect(exp.text).toContain('2 out-of-repo local paths skipped')
  expect(writes).toEqual([])
})

test('Stage 4 fix: estimateOutput handles cyclic objects and WebFetch result fast-path', () => {
  expect(estimateOutput({ result: 'r'.repeat(24_000), code: 200, url: 'https://example.com' })).toBe(6_000)

  const cyclic: { text: string; self?: unknown; children?: unknown[] } = { text: 'a'.repeat(4_000) }
  cyclic.self = cyclic
  cyclic.children = [cyclic]
  expect(estimateOutput(cyclic)).toBe(1_000)

  const cyclicNoText: { self?: unknown; count: number } = { count: 1 }
  cyclicNoText.self = cyclicNoText
  expect(estimateOutput(cyclicNoText)).toBe(0)
})

test('Stage 4 fix: failed /side-context guard 99 and empty guard do not bump hintsAccepted', async ($, on) => {
  const bigEater: SessionMessage[] = [
    { role: 'user', text: 'Read huge file', toolUses: [] },
    {
      role: 'assistant',
      text: '',
      toolUses: [{ tool_use_id: 'r1', tool: 'Read', input: { file_path: '/repo/huge.ts' }, text: 'x'.repeat(60_000) }],
    },
    { role: 'assistant', text: 'done', toolUses: [] },
  ]
  const { clock } = engine(on, { ...usage, context: { ...usage.context, tokens: 60_000, percent: 30 } }, () => bigEater)
  mock.store(on)
  on('ui.render', { component: 'PromptHint' }, () => ({ type: 'Text', props: {}, children: ['HINT'] }) as never)

  await $.session.start({ ...START, surface: 'desktop' })
  await clock.settle()
  // Trigger a guard PromptHint so lastHintAction is 'guard'
  await $.ui.mount({
    plugin: 'cc-side-context',
    surface: 'terminal',
    component: 'PromptHint',
    viewport: { columns: 100, rows: 30 },
    props: { isDraft: false, isWorking: false, hint: '? for shortcuts' },
  } as never)
  await clock.settle()

  // Out-of-range guard index must NOT count as hint accepted
  const bad = (await $.command.run(run('guard 99'))) as { text: string }
  expect(bad.text).toContain('out of range')
  let doctor = ((await $.command.run(run('doctor'))) as { text: string }).text
  expect(doctor).toContain('0 accepted')

  // Valid guard MUST count as hint accepted
  const good = (await $.command.run(run('guard 1'))) as { text: string }
  expect(good.text).toContain('Guarded:')
  await clock.settle()
  doctor = ((await $.command.run(run('doctor'))) as { text: string }).text
  expect(doctor).toContain('1 accepted')

  // Re-trigger with nothing left to guard -> guard must NOT bump hintsAccepted
  const none = (await $.command.run(run('guard'))) as { text: string }
  expect(none.text).toContain('Nothing to guard yet')
  doctor = ((await $.command.run(run('doctor'))) as { text: string }).text
  expect(doctor).toContain('1 accepted')
})

test('U5: ToolResult badge on terminal and desktop omits bogus guards and binds Guard to exact call', async ($, on) => {
  const customTranscript: SessionMessage[] = [
    { role: 'user', text: 'Investigate', toolUses: [] },
    {
      role: 'assistant',
      text: '',
      toolUses: [
        { tool_use_id: 'read-big', tool: 'Read', input: { file_path: '/repo/src/huge.ts' }, text: 'x'.repeat(60_000) },
        { tool_use_id: 'read-ranged', tool: 'Read', input: { file_path: '/repo/src/ranged.ts', offset: 1, limit: 100 }, text: 'r'.repeat(24_000) },
        { tool_use_id: 'bash-noisy', tool: 'Bash', input: { command: 'npm test' }, text: 'y'.repeat(24_000) },
        { tool_use_id: 'bash-piped', tool: 'Bash', input: { command: 'npm test | tail -n 50' }, text: 'p'.repeat(24_000) },
        { tool_use_id: 'agent-call', tool: 'Agent', input: { description: 'Research' }, text: 'z'.repeat(24_000) },
      ],
    },
  ]
  const { clock } = engine(on, usage, () => customTranscript)
  mock.store(on)
  on('ui.render', { component: 'ToolResult' }, () => ({ type: 'Text', props: {}, children: ['RESULT'] }) as never)
  // rawOf must not treat narrowed Read calls as whole-file guard targets
  expect(rawOf({ tool: 'Read', input: { file_path: '/repo/src/ranged.ts', offset: 1, limit: 100 } })).toBe('')
  expect(rawOf({ tool: 'Read', input: { file_path: '/repo/src/ranged.ts', pages: '1-5' } })).toBe('')
  expect(rawOf({ tool: 'Read', input: { file_path: '/repo/src/huge.ts' } })).toBe('/repo/src/huge.ts')

  await $.session.start(START)
  await clock.settle()

  for (const surface of ['terminal', 'desktop'] as const) {
    // Unguardable tool (Agent): shows token count + % of conversation, NO Guard button, NO bogus text
    const agent = await $.ui.mount({
      plugin: 'cc-side-context',
      surface,
      component: 'ToolResult',
      viewport: { columns: 100, rows: 30 },
      props: { tool_use_id: 'agent-call', tool: 'Agent', output: 'z'.repeat(24_000), isErrored: false },
    } as never)
    const agentDrawn = JSON.stringify(await agent.drawn())
    expect(agentDrawn).toContain('~6.0k tok (9% of conversation)')
    expect(agentDrawn).not.toContain('"label":"Guard"')
    expect(agentDrawn).not.toContain('/side-context guard')
    await agent.unmount()

    // Ranged Read: unguardable, no Guard button
    const ranged = await $.ui.mount({
      plugin: 'cc-side-context',
      surface,
      component: 'ToolResult',
      viewport: { columns: 100, rows: 30 },
      props: { tool_use_id: 'read-ranged', tool: 'Read', output: 'r'.repeat(24_000), isErrored: false },
    } as never)
    const rangedDrawn = JSON.stringify(await ranged.drawn())
    expect(rangedDrawn).toContain('~6.0k tok (9% of conversation)')
    expect(rangedDrawn).not.toContain('"label":"Guard"')
    await ranged.unmount()

    // Already-narrowed Bash pipe: no Guard button
    const piped = await $.ui.mount({
      plugin: 'cc-side-context',
      surface,
      component: 'ToolResult',
      viewport: { columns: 100, rows: 30 },
      props: { tool_use_id: 'bash-piped', tool: 'Bash', output: { stdout: 'p'.repeat(24_000), stderr: '' }, isErrored: false },
    } as never)
    const pipedDrawn = JSON.stringify(await piped.drawn())
    expect(pipedDrawn).not.toContain('"label":"Guard"')
    await piped.unmount()
  }

  // Click Guard on Bash (NOT row #1 which is Read huge.ts!) on desktop, then verify terminal renders ✓ guarded
  const bashDesktop = await $.ui.mount({
    plugin: 'cc-side-context',
    surface: 'desktop',
    component: 'ToolResult',
    viewport: { columns: 100, rows: 30 },
    props: { tool_use_id: 'bash-noisy', tool: 'Bash', output: { stdout: 'y'.repeat(24_000), stderr: '' }, isErrored: false },
  } as never)
  const bashDesktopDrawn = JSON.stringify(await bashDesktop.drawn())
  expect(bashDesktopDrawn).toContain('"label":"Guard"')
  expect(bashDesktopDrawn).toContain('"variant":"secondary"')
  await bashDesktop.press({ key: 'guard-tr-bash-noisy' })
  await clock.settle()
  const bashDesktopAfter = JSON.stringify(await bashDesktop.drawn())
  expect(bashDesktopAfter).toContain('✓ guarded')
  expect(bashDesktopAfter).not.toContain('"label":"Guard"')
  await bashDesktop.unmount()

  // Verify the guarded target is Bash npm test, NOT Read src/huge.ts
  const list = ((await $.command.run(run('guards'))) as { text: string }).text
  expect(list).toContain('1. Bash npm test')
  expect(list).not.toContain('huge.ts')

  // Terminal surface shows ✓ guarded for bash-noisy and plain Guard button for read-big
  const bashTerm = await $.ui.mount({
    plugin: 'cc-side-context',
    surface: 'terminal',
    component: 'ToolResult',
    viewport: { columns: 100, rows: 30 },
    props: { tool_use_id: 'bash-noisy', tool: 'Bash', output: { stdout: 'y'.repeat(24_000), stderr: '' }, isErrored: false },
  } as never)
  expect(JSON.stringify(await bashTerm.drawn())).toContain('✓ guarded')
  await bashTerm.unmount()

  const readTerm = await $.ui.mount({
    plugin: 'cc-side-context',
    surface: 'terminal',
    component: 'ToolResult',
    viewport: { columns: 100, rows: 30 },
    props: { tool_use_id: 'read-big', tool: 'Read', output: 'x'.repeat(60_000), isErrored: false },
  } as never)
  const readTermDrawn = JSON.stringify(await readTerm.drawn())
  expect(readTermDrawn).toContain('"label":"Guard"')
  expect(readTermDrawn).toContain('"plain":true')
  await readTerm.press({ key: 'guard-tr-read-big' })
  await clock.settle()
  expect(JSON.stringify(await readTerm.drawn())).toContain('✓ guarded')
  await readTerm.unmount()
})

test('U5: /side-context guards numbers rows and unguard removes local guards while preserving repo guards', async ($, on) => {
  const { clock } = engine(on)
  mock.store(on, {
    'guards:/tmp': [
      { tool: 'Read', key: '/repo/src/a.ts', label: 'src/a.ts', tokens: 9_000, at: 1_000_000 },
      { tool: 'Bash', key: 'npm test', label: 'npm test', tokens: 6_000, at: 1_000_000 },
    ],
  })
  on('fs.read', (_$, e) =>
    slashed(e.path).endsWith(REPO_GUARDS)
      ? {
          value: JSON.stringify({
            version: 1,
            guards: [{ tool: 'Read', key: 'src/shared.ts', label: 'src/shared.ts', tokens: 12_000 }],
          }),
        }
      : { value: '' },
  )
  await $.session.start(START)
  await clock.settle()

  const listed = ((await $.command.run(run('guards'))) as { text: string }).text
  expect(listed).toContain('1. Read src/a.ts')
  expect(listed).toContain('2. Bash npm test')
  expect(listed).toContain('3. Read src/shared.ts')
  expect(listed).toContain('(repo)')

  // Removing repo guard must fail cleanly without deleting it
  const repoTry = ((await $.command.run(run('unguard 3'))) as { text: string }).text
  expect(repoTry).toContain('Cannot remove repo guard')
  expect(repoTry).toContain(REPO_GUARDS)

  // Ambiguous substring reports matching indices
  const ambig = ((await $.command.run(run('unguard Read'))) as { text: string }).text
  expect(ambig).toContain('Multiple guards match')

  // Remove by case-insensitive substring
  const rmName = ((await $.command.run(run('unguard NPM TEST'))) as { text: string }).text
  expect(rmName).toContain('Removed guard: Bash npm test.')

  // Remove by 1-based index
  const rmIdx = ((await $.command.run(run('unguard 1'))) as { text: string }).text
  expect(rmIdx).toContain('Removed guard: Read src/a.ts.')

  const after = ((await $.command.run(run('guards'))) as { text: string }).text
  expect(after).toContain('1. Read src/shared.ts')
  expect(after).not.toContain('src/a.ts')
  expect(after).not.toContain('npm test')
  expect(((await $.command.run(run('help'))) as { text: string }).text).toContain('unguard <n|name>')
})

test('U5: worktree mainRoot shares local guards, cache notify scopes key/title/savings, and stats/doctor show honest ledger', async ($, on) => {
  resetCaps()
  resetCacheAlarm()
  const { clock } = engine(on, big)
  mock.store(on, {
    'guards:/repo-main': [{ tool: 'Read', key: '/repo-main/big.ts', label: 'big.ts', tokens: 12_000, at: 1_000_000 }],
    metrics: { hintsDismissed: 99, spillsCount: 2, spilledTokensSaved: 46_600, cacheRewriteTokensSaved: -5 },
  })
  on('session.id', () => ({ value: 'abcdef12-3456-7890' }))
  on('vcs.detect', (_$, e) => ({ vcs: 'git', root: e.path, mainRoot: '/repo-main', branch: 'feat/u5', revision: 'deadbeef1234', defaultBranch: 'main', remote: null }))
  on('vcs.status', () => ({ changes: [], unpublished: 0 }))
  on('vcs.diff', () => ({ base: 'head', files: [] }))
  on('ui.copy', () => ({ value: { isCopied: true } }))
  const notices: { text: string; key?: string; title?: string }[] = []
  on('ui.notify', (_$, e) => {
    notices.push({ text: e.text, key: e.key, title: e.title })
    return { value: { isSent: true, channel: 'iterm2' } }
  })
  on('prompt.submit', (_$, e) => ({ text: e.text }))

  await $.session.start(START)
  await clock.settle()

  // Worktree shares local guards from mainRoot
  expect(((await $.command.run(run('guards'))) as { text: string }).text).toContain('1. Read big.ts')

  // Cache notify uses session/project-scoped key & project+branch title & honest rewrite math
  await $.turn.complete(turn)
  await clock.advance(57 * 60_000)
  expect(notices.length).toBe(1)
  expect(notices[0]?.key).toBe(`${CACHE_NOTIFY_KEY}:-tmp:abcdef12`)
  expect(notices[0]?.title).toBe('cc-side-context · tmp (feat/u5)')
  expect(notices[0]?.text).toContain('full ~300.0k rewrite')

  // Replying before expiry records cacheRewriteTokensSaved
  await $.prompt.submit({ text: 'keep warm', wait: false, origin: { kind: 'user' } } as never)
  await clock.settle()

  // Doctor drops dead hintsDismissed, sanitizes negative cacheRewriteTokensSaved, and shows saved ledger
  const doctor = ((await $.command.run(run('doctor'))) as { text: string }).text
  expect(doctor).not.toContain('dismissed')
  expect(doctor).toContain('spills 2')
  expect(doctor).toContain('~300.0k cache')
  expect(doctor).toContain('~46.6k spilled')

  // Stats shows honest Saved (est.) line
  const stats = ((await $.command.run(run('stats'))) as { text: string }).text
  expect(stats).toContain('Saved (est.)')
  expect(stats).toContain('~300.0k cache rewrites avoided')
  expect(stats).toContain('~46.6k spilled')
  resetCacheAlarm()
  resetCaps()
})

test('U5: branch-scoped handoff copy, handoff rotate, modern TaskCreate/TaskUpdate openTasks, and short closing answer context', async ($, on) => {
  const { clock } = engine(on)
  mock.store(on)
  const written: { path: string; text: string }[] = []
  let askCalled = false
  const rotLoaded: object[] = []
  on('fs.exists', () => ({ value: true }))
  on('fs.read', () => ({ value: '' }))
  on('fs.write', (_$, e) => {
    written.push(e)
    return { value: undefined }
  })
  on('ui.copy', () => ({ value: { isCopied: true } }))
  on('vcs.detect', (_$, e) => ({ vcs: 'git', root: e.path, mainRoot: e.path, branch: 'feat/my branch', revision: '1234567890ab', defaultBranch: 'main', remote: null }))
  on('vcs.status', () => ({ changes: [], unpublished: 0 }))
  on('vcs.diff', () => ({ base: 'head', files: [] }))
  on('session.load', (_$, e) => {
    rotLoaded.push(e)
    return { skip: 'load unsupported' }
  })
  on('tool.call', { tool: 'AskUserQuestion' }, () => {
    askCalled = true
    throw new Error('AskUserQuestion must not be called')
  })

  expect(safeBranchSlug('feat/my branch')).toBe('feat-my-branch')

  // Modern TaskCreate/TaskUpdate extraction
  const taskMsgs: SessionMessage[] = [
    { role: 'user', text: 'Ship v0.14', toolUses: [] },
    {
      role: 'assistant',
      text: '',
      toolUses: [
        { tool_use_id: 'c1', tool: 'TaskCreate', input: { subject: 'Fix badges' }, text: 'Task #1 created' },
        { tool_use_id: 'c2', tool: 'TaskCreate', input: { subject: 'Add unguard' }, text: 'Task #2 created' },
        { tool_use_id: 'c3', tool: 'TaskCreate', input: { subject: 'Old task' }, text: 'Task #3 created' },
        { tool_use_id: 'u1', tool: 'TaskUpdate', input: { taskId: '1', status: 'completed' }, text: 'ok' },
        { tool_use_id: 'u2', tool: 'TaskUpdate', input: { taskId: '2', status: 'in_progress' }, text: 'ok' },
        { tool_use_id: 'u3', tool: 'TaskUpdate', input: { taskId: '3', status: 'deleted' }, text: 'ok' },
      ],
    },
  ]
  expect(openTasks(taskMsgs)).toEqual(['Add unguard (in progress)'])

  // Short closing assistant text preserves previous substantive assistant message tail
  const longPrev = `Implemented the cache ledger carefully. ${'Detail '.repeat(40)}Ready for verification.`
  const handoffText = handoffOf(
    [
      { role: 'user', text: 'Finish Stage A', toolUses: [] },
      { role: 'assistant', text: longPrev, toolUses: [] },
      { role: 'assistant', text: 'Tests pass.', toolUses: [] },
    ],
    '2026-12-19 15:45',
  )
  expect(handoffText).toContain('Ready for verification.')
  expect(handoffText).toContain('Tests pass.')

  // Branch-scoped handoff copy written alongside handoff.md
  await $.session.start(START)
  await $.command.run(run('handoff'))
  expect(written.some(w => slashed(w.path).endsWith(HANDOFF))).toBe(true)
  expect(written.some(w => slashed(w.path).endsWith('.claude/side-context/handoffs/feat-my-branch.md'))).toBe(true)

  // /side-context handoff rotate schedules direct rotation after 250ms (no AskUserQuestion)
  const rotRes = ((await $.command.run(run('handoff rotate'))) as { text: string }).text
  expect(rotRes).toContain('Writing handoff')
  expect(rotLoaded.length).toBe(0)
  await clock.advance(300)
  await clock.settle()
  expect(rotLoaded).toEqual([{ messages: [] }])
  expect(askCalled).toBe(false)
})

test('U5: metrics sanitize drops legacy hintsDismissed and initializes honest savings fields', async () => {
  const mem = new Map<string, unknown>([
    ['metrics', { hintsDismissed: 12, badgesShown: 3, spillsCount: 'bad', spilledTokensSaved: -10, cacheRewriteTokensSaved: 1500 }],
  ])
  const fake = {
    store: {
      get: async (k: string) => mem.get(k),
      set: async (k: string, v: unknown) => {
        mem.set(k, v)
      },
    },
  } as never
  const m = await readMetrics(fake)
  expect('hintsDismissed' in (m as Record<string, unknown>)).toBe(false)
  expect(m.badgesShown).toBe(3)
  expect(m.spillsCount).toBe(0)
  expect(m.spilledTokensSaved).toBe(0)
  expect(m.cacheRewriteTokensSaved).toBe(1500)
  await bumpMetric(fake, 'spillsCount', 1)
  await bumpMetric(fake, 'spilledTokensSaved', 4000)
  expect(await readMetrics(fake)).toMatchObject({ spillsCount: 1, spilledTokensSaved: 4000, cacheRewriteTokensSaved: 1500 })
})

test('Stage A fixes: alarm cancel race, worktree guard migration/rebasing, EaterIndex raw promotion, and safeBranchSlug', async ($, on) => {
  resetCaps()
  resetCacheAlarm()

  // 1. safeBranchSlug strips leading/trailing dots and dashes
  expect(safeBranchSlug('.')).toBe('branch')
  expect(safeBranchSlug('..')).toBe('branch')
  expect(safeBranchSlug('---')).toBe('branch')
  expect(safeBranchSlug('.feat/x.')).toBe('feat-x')
  expect(safeBranchSlug('a'.repeat(63) + '..z')).toBe('a'.repeat(63))

  // 2. EaterIndex: narrowed Read followed by whole-file Read promotes raw only on the whole-file call
  const idx = new EaterIndex()
  const narrowedMsg: SessionMessage = {
    role: 'assistant',
    text: '',
    toolUses: [{ tool_use_id: 'r1', tool: 'Read', input: { file_path: '/repo/src/big.ts', offset: 1, limit: 50 }, text: 'a'.repeat(6_000) }],
  }
  idx.update([narrowedMsg], '/repo')
  expect(idx.top(5)[0]?.raw).toBeUndefined()
  const wholeMsg: SessionMessage = {
    role: 'assistant',
    text: '',
    toolUses: [{ tool_use_id: 'r2', tool: 'Read', input: { file_path: '/repo/src/big.ts' }, text: 'b'.repeat(6_000) }],
  }
  idx.update([narrowedMsg, wholeMsg], '/repo')
  expect(idx.top(5)[0]?.raw).toBe('/repo/src/big.ts')

  // 3. rebaseGuardPaths rebases Read and Grep paths cleanly without mutating unrelated keys
  const rebased = rebaseGuardPaths(
    [
      { tool: 'Read', key: '/repo-main/big.ts', label: 'big.ts', tokens: 12_000 },
      { tool: 'Grep', key: 'needle\u0000/repo-main/src', label: 'needle in src', tokens: 8_000 },
      { tool: 'Read', key: '/repo-main-2/other.ts', label: 'other.ts', tokens: 9_000 },
      { tool: 'Bash', key: 'npm test', label: 'npm test', tokens: 7_000 },
    ],
    '/repo-main',
    '/worktree',
  )
  expect(rebased.map(g => g.key)).toEqual(['/worktree/big.ts', 'needle\u0000/worktree/src', '/repo-main-2/other.ts', 'npm test'])

  // 4. scheduleCacheAlarm cancelled while vcs.detect is still pending schedules nothing
  let releaseVcs!: () => void
  const vcsGate = new Promise<void>(resolve => {
    releaseVcs = resolve
  })
  const notices: string[] = []
  const fakeAlarmEngine = {
    session: {
      cwd: async () => '/worktree',
      id: async () => 'sess-12345678',
    },
    vcs: {
      detect: async () => {
        await vcsGate
        return { vcs: 'git', root: '/worktree', mainRoot: '/repo-main', branch: 'feat/race', revision: 'abc', defaultBranch: 'main', remote: null }
      },
    },
    clock: {
      now: async () => 1_000_000,
      after: () => {
        notices.push('after')
      },
    },
    ui: {
      notify: async (msg: string) => {
        notices.push(msg)
        return { isSent: true, channel: 'desktop' }
      },
      cancelNotify: async () => ({ isSent: true }),
    },
    store: { get: async () => undefined, set: async () => undefined },
  } as never
  const alarmLive: Live = {
    snapshot: toSnapshot(big.context, 'summary', 1_000_000, big),
    delta: 0,
    last: 300_000,
    history: [300_000],
    eaters: [],
    lastReply: 1_000_000,
    warned: { cold: false, quality: false },
    stats: { peak: 300_000, compactions: 0, colds: 0 },
    scale: 1,
    exactAt: null,
    memo: { summaries: [] },
    fresh: false,
    seed: null,
  }
  const scheduling = scheduleCacheAlarm(fakeAlarmEngine, alarmLive, {}, 1_000_000, true)
  await Promise.resolve()
  await cancelCacheAlarm(fakeAlarmEngine)
  releaseVcs()
  await scheduling
  expect(notices).toEqual([])
  resetCacheAlarm()

  // 5. Worktree mainRoot migrates legacy guards:${cwd}, denies Read on /worktree/big.ts, and exports as in-repo
  const { clock } = engine(on, big, () => transcript, undefined, '/worktree')
  const storeMem = new Map<string, unknown>([
    ['guards:/repo-main', [{ tool: 'Read', key: '/repo-main/big.ts', label: 'big.ts', tokens: 12_000, at: 1_000_000 }]],
    ['guards:/worktree', [{ tool: 'Bash', key: 'npm test', label: 'npm test', tokens: 7_000, at: 1_000_000 }]],
  ])
  on('store.get', (_$, e) => ({ value: storeMem.get(e.key) }))
  on('store.set', (_$, e) => {
    storeMem.set(e.key, e.value)
    return { value: undefined }
  })
  on('store.delete', (_$, e) => {
    storeMem.delete(e.key)
    return { value: undefined }
  })
  on('vcs.detect', () => ({ vcs: 'git', root: '/worktree', mainRoot: '/repo-main', branch: 'feat/wt', revision: 'abc', defaultBranch: 'main', remote: null }))
  on('fs.stat', () => ({ value: { kind: 'file', size: 60_000, mtimeMs: 0, isLink: false } }))
  on('fs.read', () => ({ value: 'x'.repeat(60_000) }))
  let exportedJson = ''
  on('fs.write', (_$, e) => {
    if (slashed(e.path).endsWith(REPO_GUARDS)) exportedJson = e.text
    return { value: undefined }
  })
  let readToolCalls = 0
  on('tool.call', { tool: 'Read' }, () => {
    readToolCalls++
    return { result: { content: 'FILE' } } as never
  })

  await $.session.start({ ...START, cwd: '/worktree' })
  await clock.settle()

  // Legacy guards:/worktree migrated into guards:/repo-main and deleted
  expect(storeMem.has('guards:/worktree')).toBe(false)
  const canonical = (storeMem.get('guards:/repo-main') as { tool: string; key: string }[]) ?? []
  expect(canonical.some(g => g.tool === 'Read' && g.key === '/repo-main/big.ts')).toBe(true)
  expect(canonical.some(g => g.tool === 'Bash' && g.key === 'npm test')).toBe(true)

  // Read on /worktree/big.ts is actually denied using the rebased mainRoot guard
  const deniedRes = await $.tool.call({ tool: 'Read', file_path: '/worktree/big.ts' } as never)
  expect(JSON.stringify(deniedRes)).toContain('big.ts')
  expect(JSON.stringify(deniedRes)).toContain('offset/limit')
  expect(readToolCalls).toBe(0)

  // /side-context guards export recognizes /worktree/big.ts as in-repo
  const expText = ((await $.command.run(run('guards export'))) as { text: string }).text
  expect(expText).toContain('Exported 2 guards')
  expect(exportedJson).toContain('"key": "big.ts"')
})

test('U4: formatResetIn, deriveRunway, sparklineText, and sparklineSvg helpers', () => {
  const now = 1_800_000_000_000
  expect(formatResetIn(undefined, now)).toBe('')
  expect(formatResetIn('', now)).toBe('')
  expect(formatResetIn('not-a-date', now)).toBe('')
  expect(formatResetIn(new Date(now - 5_000).toISOString(), now)).toBe('')
  expect(formatResetIn(new Date(now + 22 * 60_000).toISOString(), now)).toBe('22m')
  expect(formatResetIn(String(Math.floor((now + 22 * 60_000) / 1000)), now)).toBe('22m')
  expect(formatResetIn(String(now + 22 * 60_000), now)).toBe('22m')
  expect(formatResetIn(new Date(now + 120 * 60_000).toISOString(), now)).toBe('2h')
  expect(formatResetIn(new Date(now + 135 * 60_000).toISOString(), now)).toBe('2h 15m')
  expect(formatResetIn(new Date(now + 48 * 3600_000).toISOString(), now)).toBe('2d')

  // Insufficient points -> no noisy runway estimate
  expect(deriveRunway([50_000, 60_000], 200_000, 60_000)).toEqual({ points: [50_000, 60_000], perTurn: 0, turnsLeft: null })

  // Compaction drop is preserved in sparkline points, ignored for slope calculation
  const withDrop = deriveRunway([100_000, 200_000, 300_000, 40_000, 50_000, 65_000, 75_000], 125_000, 75_000)
  expect(withDrop.points).toEqual([100_000, 200_000, 300_000, 40_000, 50_000, 65_000, 75_000])
  expect(withDrop.perTurn).toBe(10_000) // sorted deltas: [10k, 10k, 15k] -> median 10k
  expect(withDrop.turnsLeft).toBe(5)

  // At limit returns 0 turns left
  expect(deriveRunway([150_000, 180_000, 210_000], 200_000, 210_000).turnsLeft).toBe(0)

  // Sparkline text and SVG
  const text = sparklineText([20_000, 60_000, 120_000, 200_000], 200_000, 10)
  expect(text.length).toBe(4)
  expect(text[3]).toBe('█')
  expect(text[0]).toBe('▁')

  const svg1 = sparklineSvg([40_000, 80_000, 120_000], 200_000, 167_000, 112, 18)
  const svg2 = sparklineSvg([40_000, 80_000, 120_000], 200_000, 167_000, 112, 18)
  expect(svg1).toBe(svg2)
  expect(svg1).toContain('<polyline')
  expect(svg1).toContain('stroke-dasharray="3,2"')
  expect(svg1).toContain('#3fa877')
  expect(sparklineSvg([40_000, 140_000, 190_000], 200_000, 167_000, 112, 18)).toContain('#d0453a')
})

test('U4: terminal and desktop panes render sparkline, runway, and plan quota reset clock', async ($, on) => {
  const baseNow = 1_000_000
  const quotaUsage: SessionUsage = {
    ...usage,
    rateLimits: [
      { kind: 'five_hour', percentUsed: 84, resetsAt: new Date(baseNow + 22 * 60_000).toISOString() },
      { kind: 'seven_day', percentUsed: 61, resetsAt: new Date(baseNow + 48 * 3600_000).toISOString() },
    ],
    context: { ...usage.context, tokens: 80_000, percent: 40 },
  }
  const { clock } = engine(on, quotaUsage, () => transcript)
  await $.session.start(START)
  await clock.settle()

  // Feed 4 turns of growth: 80k -> 90k -> 100k -> 110k (budget 167k, ~10k/turn -> ~5 turns left)
  for (const tokens of [90_000, 100_000, 110_000]) {
    quotaUsage.context = { ...quotaUsage.context, tokens, percent: Math.round((tokens / 200_000) * 100) }
    await $.session.measure({
      context: { ...quotaUsage.context, breakdown: undefined },
      rateLimits: quotaUsage.rateLimits,
      changed: ['context', 'rateLimits'],
    })
  }
  await clock.settle()

  for (const surface of ['terminal', 'desktop'] as const) {
    const pane = await $.ui.mount({
      plugin: 'cc-side-context',
      surface,
      component: 'Pane',
      requestId: PANE,
      props: { placement: 'dock', bodyColumns: 52, scroll: { bodyRows: 40 } },
    } as never)
    const drawn = JSON.stringify(await pane.drawn())
    expect(drawn).toContain('+10.0k/turn')
    expect(drawn).toContain('~5 turns to limit')
    expect(drawn).toContain('Context growth')
    expect(drawn).toContain(' · 22m')
    expect(drawn).toContain(' · 2d')
    if (surface === 'terminal') {
      expect(drawn).toMatch(/[▁▂▃▄▅▆▇█]{4}/)
    } else {
      expect(drawn).not.toContain('Context trend over')
      expect(drawn).toContain('<polyline')
    }
    await pane.unmount()
  }
})

test('U4: AbovePrompt strip parity & cold-cache PromptHint on both terminal and desktop', async ($, on) => {
  const baseNow = 1_000_000
  const hotQuotaUsage: SessionUsage = {
    ...usage,
    rateLimits: [{ kind: 'five_hour', percentUsed: 86, resetsAt: new Date(baseNow + 79 * 60_000).toISOString() }],
    context: { ...usage.context, tokens: 80_000, percent: 40 },
  }
  const { clock } = engine(on, hotQuotaUsage, () => transcript)
  on('ui.render', { component: 'AbovePrompt' }, () => ({ type: 'Box', props: {}, children: [] }) as never)
  on('ui.render', { component: 'PromptHint' }, (_$, e) => ({ type: 'Text', props: {}, children: [e.props.tail ?? ''] }) as never)

  await $.session.start({ ...START, surface: 'desktop' })
  await clock.settle()

  // Feed 4 turns of growth: 80k -> 95k -> 110k -> 125k (budget 167k, ~15k/turn -> ~2 turns left)
  for (const tokens of [95_000, 110_000, 125_000]) {
    hotQuotaUsage.context = { ...hotQuotaUsage.context, tokens, percent: Math.round((tokens / 200_000) * 100) }
    await $.session.measure({
      context: { ...hotQuotaUsage.context, breakdown: undefined },
      rateLimits: hotQuotaUsage.rateLimits,
      changed: ['context', 'rateLimits'],
    })
  }
  // Finish a turn so prompt cache starts counting down (1h subscription TTL)
  await $.turn.complete(turn)
  await clock.settle()

  const desktopBand = await strip($, 'desktop', 140)
  const termBand = await strip($, 'terminal', 140)
  await clock.settle()

  // Advance to 3 minutes before 1h cache expires -> expiring pill updates live while pane is closed!
  await clock.advance(57 * 60_000)
  await clock.settle()
  for (const band of [desktopBand, termBand]) {
    const drawn = JSON.stringify(await band.drawn())
    expect(drawn).toContain('cache 3m')
    expect(drawn).toContain('5h 86% · 22m')
    expect(drawn).toContain('~2 turns')
  }

  // Advance past cache expiry -> cold cache pill & PromptHint warning
  await clock.advance(4 * 60_000)
  await clock.settle()
  const coldDesktop = JSON.stringify(await desktopBand.drawn())
  expect(coldDesktop).toContain('cache cold')
  expect(coldDesktop).not.toContain('w handoff')
  expect(coldDesktop).toContain('Handoff')
  const coldTerm = JSON.stringify(await termBand.drawn())
  expect(coldTerm).toContain('cache cold · w handoff')
  expect(coldTerm).toContain('handoff')

  // PromptHint cold-cache pre-submit warning (non-blocking)
  for (const surface of ['terminal', 'desktop'] as const) {
    const hint = await $.ui.mount({
      plugin: 'cc-side-context',
      surface,
      component: 'PromptHint',
      props: { isDraft: false, isWorking: false, tail: '' },
    } as never)
    expect(JSON.stringify(await hint.drawn())).toContain('Cache cold (~125.0k rewrite) · /side-context handoff')
    await hint.unmount()
  }

  // Priority check: cold cache hint runs after Turn-0 audit and even when paneOpen is true
  const baseSnap = toSnapshot(usage.context, 'summary', baseNow, usage)
  const coldLive = { ...viewLive(baseSnap, { fresh: false }), snapshot: { ...baseSnap, tokens: 50_000 } }
  expect(
    derivePromptHint({
      live: coldLive,
      guards: [],
      quality: 400_000,
      paneOpen: true,
      cacheEnd: baseNow - 1_000,
      now: baseNow,
    })?.tail,
  ).toContain('Cache cold (~50.0k rewrite)')

  await desktopBand.unmount()
  await termBand.unmount()
})

test('Stage B fixes: subdirectory legacy guard migration, relative mainRoot fallback, and backslash rebase normalization', async ($, on) => {
  // Single set of mocks switched via mutable refs (test harness forbids re-registering after first $ call)
  let activeStore = new Map<string, unknown>([
    ['guards:/repo/packages/app', [{ tool: 'Read', key: '/repo/packages/app/src/big.ts', label: 'src/big.ts', tokens: 12_000, at: 1_000_000 }]],
  ])
  let activeVcs = { vcs: 'git' as const, root: '/repo', mainRoot: '/repo', branch: 'main', revision: 'abc', defaultBranch: 'main', remote: null }
  let activeCwd = '/repo/packages/app'
  const { clock } = engine(on, usage, () => transcript, undefined, '/repo/packages/app')
  on('store.get', (_$, e) => ({ value: activeStore.get(e.key) }))
  on('store.set', (_$, e) => {
    activeStore.set(e.key, e.value)
    return { value: undefined }
  })
  on('store.delete', (_$, e) => {
    activeStore.delete(e.key)
    return { value: undefined }
  })
  on('vcs.detect', () => activeVcs)
  // Override session.cwd only via engine's dynamic closure? Use separate tests below for distinct cwds.
  await $.session.start({ ...START, cwd: activeCwd })
  await clock.settle()
  expect(activeStore.has('guards:/repo/packages/app')).toBe(false)
  const subMigrated = (activeStore.get('guards:/repo') as { tool: string; key: string }[]) ?? []
  expect(subMigrated.some(g => g.tool === 'Read' && g.key === '/repo/packages/app/src/big.ts')).toBe(true)

  // rebaseGuardPaths normalizes Windows backslash relative separators onto POSIX toRoot
  const rebased = rebaseGuardPaths(
    [{ tool: 'Read', key: 'C:\\repo\\packages\\app\\src\\big.ts', label: 'big.ts', tokens: 5_000 }],
    'C:\\repo',
    '/posix/main',
  )
  expect(rebased[0]?.key).toBe('/posix/main/packages/app/src/big.ts')
})

test('Stage B fixes: worktree subdirectory migration and relative mainRoot fallback', async ($, on) => {
  const storeWt = new Map<string, unknown>([
    ['guards:/worktree/packages/app', [{ tool: 'Read', key: '/worktree/packages/app/src/big.ts', label: 'src/big.ts', tokens: 12_000, at: 1_000_000 }]],
  ])
  const { clock } = engine(on, usage, () => transcript, undefined, '/worktree/packages/app')
  on('store.get', (_$, e) => ({ value: storeWt.get(e.key) }))
  on('store.set', (_$, e) => {
    storeWt.set(e.key, e.value)
    return { value: undefined }
  })
  on('store.delete', (_$, e) => {
    storeWt.delete(e.key)
    return { value: undefined }
  })
  on('vcs.detect', () => ({ vcs: 'git', root: '/worktree', mainRoot: '/repo-main', branch: 'feat/wt', revision: 'abc', defaultBranch: 'main', remote: null }))
  await $.session.start({ ...START, cwd: '/worktree/packages/app' })
  await clock.settle()
  expect(storeWt.has('guards:/worktree/packages/app')).toBe(false)
  const wtMigrated = (storeWt.get('guards:/repo-main') as { tool: string; key: string }[]) ?? []
  expect(wtMigrated.some(g => g.tool === 'Read' && g.key === '/repo-main/packages/app/src/big.ts')).toBe(true)
})

test('Stage B fixes: relative mainRoot from VCS adapter never creates a relative store key', async () => {
  const roots = await guardRoots({
    session: { cwd: async () => '/worktree' },
    vcs: {
      detect: async () => ({
        vcs: 'git',
        root: '/worktree',
        mainRoot: '../relative-main',
        branch: 'main',
        revision: 'abc',
        defaultBranch: 'main',
        remote: null,
      }),
    },
  } as never)
  expect(roots.key).toBe('guards:/worktree')
  expect(roots.mainRoot).toBe('/worktree')
})

test('Stage B fixes: desktop strip cold-cache Handoff button triggers handoff', async ($, on) => {
  const { clock } = engine(on, { ...usage, context: { ...usage.context, tokens: 80_000, percent: 40 } }, () => transcript)
  on('ui.render', { component: 'AbovePrompt' }, () => ({ type: 'Box', props: {}, children: [] }) as never)
  const writes = new Map<string, string>()
  on('fs.exists', () => ({ value: true }))
  on('fs.read', () => ({ deny: 'ENOENT' }))
  on('fs.write', (_$, e) => {
    writes.set(slashed(e.path), e.text)
    return { value: undefined }
  })
  let askCalled = false
  on('tool.call', { tool: 'AskUserQuestion' }, () => {
    askCalled = true
    throw new Error('AskUserQuestion must not be called')
  })

  await $.session.start({ ...START, surface: 'desktop' })
  await $.turn.complete(turn)
  await clock.advance(61 * 60_000)
  await clock.settle()

  const band = await strip($, 'desktop', 140)
  const drawn = JSON.stringify(await band.drawn())
  expect(drawn).toContain('cache cold')
  expect(drawn).not.toContain('w handoff')
  expect(drawn).toContain('Handoff')

  await band.press({ key: 'handoff' })
  await clock.settle()
  expect([...writes.keys()].some(p => p.endsWith(HANDOFF))).toBe(true)
  expect(askCalled).toBe(false)
  await band.unmount()
})

const bigOutput = (lines = 400, secret = '') => {
  const out: string[] = []
  for (let i = 1; i <= lines; i++) {
    if (i === 180) out.push(`ERROR: database connection failed at retry 3${secret ? ` token=${secret}` : ''}`)
    else if (i === 181) out.push('ERROR: database connection failed at retry 3') // duplicate should be deduped
    else if (i === 220) out.push('warning: deprecated API call in worker pool')
    else out.push(`line ${i} padding output payload ${'x'.repeat(210)}`)
  }
  return out.join('\n')
}

test('U1: buildSpillPreview keeps head, deduped matched error/warning lines with L#, tail, and path', () => {
  const raw = bigOutput(400)
  const preview = buildSpillPreview(raw, `${SPILL_DIR}/tu_1.txt`, 24_000)
  expect(preview).toContain('[cc-side-context spilled ~24.0k tokens (400 lines)')
  expect(preview).toContain('--- head ---')
  expect(preview).toContain('line 1 ')
  expect(preview).toContain('--- matched errors/warnings ---')
  expect(preview).toContain('L180: ERROR: database connection failed at retry 3')
  expect(preview).not.toContain('L181: ERROR: database connection failed at retry 3')
  expect(preview).toContain('L220: warning: deprecated API call in worker pool')
  expect(preview).toContain('--- tail ---')
  expect(preview).toContain('line 400 ')
  expect(preview).toContain(`Full output saved at ${SPILL_DIR}/tu_1.txt`)
  expect(preview.length).toBeLessThanOrEqual(6_000)
})

test('U1: Bash, WebFetch, Grep, and mcp__* spill with schema intact; Read, errors, and small results pass through', async ($, on) => {
  resetSpillState()
  const storeMem = new Map<string, unknown>()
  const writes = new Map<string, string>()
  const chmodCalls: string[][] = []
  const { clock } = engine(on, usage, () => transcript)
  on('store.get', (_$, e) => ({ value: storeMem.get(e.key) }))
  on('store.set', (_$, e) => {
    storeMem.set(e.key, e.value)
    return { value: undefined }
  })
  on('fs.exists', (_$, e) => ({ value: slashed(e.path).endsWith(HANDOFF_IGNORE) }))
  on('fs.list', (_$, e) => {
    if (slashed(e.path).endsWith(SPILL_DIR)) {
      const files = [...writes.entries()]
        .filter(([p]) => p.includes(`${SPILL_DIR}/`))
        .map(([p, t]) => ({ name: p.split('/').pop()!, kind: 'file' as const, size: t.length, mtimeMs: 1_000_000, isLink: false }))
      return { value: files }
    }
    return { value: [] }
  })
  on('fs.write', (_$, e) => {
    writes.set(slashed(e.path), e.text)
    return { value: undefined }
  })
  on('process.run', (_$, e) => {
    chmodCalls.push([...e.argv])
    return { value: { stdout: '', stderr: '', exitCode: 0, isStdoutTruncated: false, isStderrTruncated: false } }
  })
  on('session.redact', (_$, e) => ({ value: e.text.replace(/SECRET_ABC/g, '[REDACTED]') }))

  const huge = bigOutput(400, 'SECRET_ABC')
  on('tool.run', { tool: 'Bash' }, (_$, e) => {
    if (e.tool_use_id === 'bash-small') return { result: { stdout: 'ok', stderr: '', interrupted: false } } as never
    if (e.tool_use_id === 'bash-err') return { isError: true, result: { stdout: huge, stderr: 'boom', interrupted: false } } as never
    return { result: { stdout: huge, stderr: 'warn stderr', interrupted: false } } as never
  })
  on('tool.run', { tool: 'WebFetch' }, () => ({
    result: { result: huge, bytes: huge.length, code: 200, url: 'https://example.com' },
  }) as never)
  on('tool.run', { tool: 'Grep' }, () => ({
    result: { content: huge, numFiles: 12, mode: 'content' },
  }) as never)
  on('tool.run', { tool: /^mcp__/ }, () => ({
    result: 'mcp-raw',
    content: [{ type: 'text', text: huge }],
  }) as never)
  on('tool.run', { tool: 'Read' }, () => ({
    result: { file: { content: huge } },
  }) as never)

  await $.session.start(START)
  await clock.settle()

  // 1. Bash oversized spills, preserves interrupted flag, redacts secret, chmod 600
  const bashOut = (await $.tool.run({ tool: 'Bash', command: 'cat huge.log', tool_use_id: 'tu-bash-1' } as never)) as {
    result: { stdout: string; stderr: string; interrupted: boolean }
  }
  expect(bashOut.result.interrupted).toBe(false)
  expect(bashOut.result.stderr).toBe('')
  expect(bashOut.result.stdout).toContain('[cc-side-context spilled ~')
  expect(bashOut.result.stdout).toContain('L180: ERROR: database connection failed at retry 3')
  expect(bashOut.result.stdout).toContain(`${SPILL_DIR}/tu-bash-1.txt`)
  const bashSpillEntry = [...writes.entries()].find(([p]) => p.endsWith(`${SPILL_DIR}/tu-bash-1.txt`))
  expect(bashSpillEntry?.[1]).toContain('[REDACTED]')
  expect(bashSpillEntry?.[1]).not.toContain('SECRET_ABC')
  expect(chmodCalls.some(c => c[0] === 'chmod' && c[1] === '600' && slashed(c[2] ?? '').endsWith(`${SPILL_DIR}/tu-bash-1.txt`))).toBe(true)

  // 2. WebFetch preserves bytes/code/url
  const wfOut = (await $.tool.run({ tool: 'WebFetch', url: 'https://example.com', prompt: 'all', tool_use_id: 'tu-wf-1' } as never)) as {
    result: { result: string; bytes: number; code: number; url: string }
  }
  expect(wfOut.result.bytes).toBe(huge.length)
  expect(wfOut.result.code).toBe(200)
  expect(wfOut.result.url).toBe('https://example.com')
  expect(wfOut.result.result).toContain('[cc-side-context spilled ~')

  // 3. Grep preserves object fields
  const grepOut = (await $.tool.run({ tool: 'Grep', pattern: 'foo', tool_use_id: 'tu-grep-1' } as never)) as {
    result: { content: string; numFiles: number; mode: string }
  }
  expect(grepOut.result.numFiles).toBe(12)
  expect(grepOut.result.mode).toBe('content')
  expect(grepOut.result.content).toContain('[cc-side-context spilled ~')

  // 4. mcp__* replaces content text block
  const mcpOut = (await $.tool.run({ tool: 'mcp__srv__query', tool_use_id: 'tu-mcp-1' } as never)) as unknown as {
    content: { type: string; text: string }[]
  }
  expect(mcpOut.content[0]?.type).toBe('text')
  expect(mcpOut.content[0]?.text).toContain('[cc-side-context spilled ~')

  // 5. Read, errored results, and small outputs are NEVER spilled
  const readOut = (await $.tool.run({ tool: 'Read', file_path: '/tmp/big.txt', tool_use_id: 'tu-read-1' } as never)) as {
    result: { file: { content: string } }
  }
  expect(readOut.result.file.content).toBe(huge)
  const errOut = (await $.tool.run({ tool: 'Bash', command: 'fail', tool_use_id: 'bash-err' } as never)) as {
    isError: boolean
    result: { stdout: string }
  }
  expect(errOut.isError).toBe(true)
  expect(errOut.result.stdout).toBe(huge)
  const smallOut = (await $.tool.run({ tool: 'Bash', command: 'echo ok', tool_use_id: 'bash-small' } as never)) as {
    result: { stdout: string }
  }
  expect(smallOut.result.stdout).toBe('ok')

  // 6. Both terminal and desktop panes show live cumulative saved tokens in footer/session line
  for (const surface of ['terminal', 'desktop'] as const) {
    const pane = await $.ui.mount({
      plugin: 'cc-side-context',
      surface,
      component: 'Pane',
      requestId: PANE,
      props: { placement: 'dock', bodyColumns: 52, scroll: { bodyRows: 40 } },
    } as never)
    expect(JSON.stringify(await pane.drawn())).toContain('saved ~')
    await pane.unmount()
  }

  // 7. ToolResult badge shows spilled summary + clickable Allow full next on BOTH terminal and desktop
  // (even though the spilled preview output itself is < 5k tokens!)
  for (const surface of ['terminal', 'desktop'] as const) {
    const tr = await $.ui.mount({
      plugin: 'cc-side-context',
      surface,
      component: 'ToolResult',
      props: {
        tool: 'Bash',
        tool_use_id: 'tu-bash-1',
        output: { stdout: bashOut.result.stdout },
        isErrored: false,
        isExpanded: false,
      },
    } as never)
    const drawn = JSON.stringify(await tr.drawn())
    expect(drawn).toContain('spilled ~')
    expect(drawn).toContain('saved ~')
    expect(drawn).toContain('Allow full next')
    // Press Allow full next -> next oversized call passes through untouched once
    await tr.press({ key: 'unspill-tu-bash-1' })
    const bypassed = (await $.tool.run({ tool: 'Bash', command: 'cat huge.log', tool_use_id: `tu-bypass-${surface}` } as never)) as {
      result: { stdout: string }
    }
    expect(bypassed.result.stdout).toBe(huge)
    await tr.unmount()
  }

  // 8. /side-context unspill & spill allow-next arm one-shot bypass
  const unspillRes = (await $.command.run(run('unspill'))) as { text: string }
  expect(unspillRes.text).toContain('pass through in full')
  const unspilled = (await $.tool.run({ tool: 'Bash', command: 'cat huge.log', tool_use_id: 'tu-unspill-cmd' } as never)) as {
    result: { stdout: string }
  }
  expect(unspilled.result.stdout).toBe(huge)

  const spillAllowRes = (await $.command.run(run('spill allow-next'))) as { text: string }
  expect(spillAllowRes.text).toContain('pass through in full')
  const unspilled2 = (await $.tool.run({ tool: 'Bash', command: 'cat huge.log', tool_use_id: 'tu-unspill-cmd-2' } as never)) as {
    result: { stdout: string }
  }
  expect(unspilled2.result.stdout).toBe(huge)

  // 9. Metrics, /side-context stats, and /side-context doctor report spills & savings
  const curMetrics = (storeMem.get('metrics') as Record<string, number> | undefined) ?? {}
  storeMem.set('metrics', { ...curMetrics, cacheRewriteTokensSaved: 50_000 })
  expect(curMetrics.spillsCount).toBe(4)
  expect(curMetrics.spilledTokensSaved).toBeGreaterThan(60_000)

  const statsRes = (await $.command.run(run('stats'))) as { text: string }
  expect(statsRes.text).toContain('Saved (est.)')
  expect(statsRes.text).toContain('cache rewrites avoided')
  expect(statsRes.text).toContain('spilled')

  const docRes = (await $.command.run(run('doctor'))) as { text: string }
  expect(docRes.text).toContain('spills 4')
  expect(docRes.text).toContain('• Spills: 4 files')
  expect(docRes.text).toContain(SPILL_DIR)
})

test('U1: spillThreshold: 0 disables spilling', { options: { spillThreshold: 0 } }, async ($, on) => {
  resetSpillState()
  const { clock } = engine(on, usage, () => transcript)
  const huge = bigOutput(400)
  on('tool.run', { tool: 'Bash' }, () => ({ result: { stdout: huge, stderr: '' } }) as never)
  await $.session.start(START)
  await clock.settle()
  const out = (await $.tool.run({ tool: 'Bash', command: 'cat huge.log', tool_use_id: 'tu-off-1' } as never)) as {
    result: { stdout: string }
  }
  expect(out.result.stdout).toBe(huge)
})

test('U1: failed .gitignore write falls back to TMPDIR and pruneSpills removes expired and over-cap files', async ($, on) => {
  resetSpillState()
  const writes = new Map<string, string>()
  const removed: string[] = []
  const now = 10 * 24 * 60 * 60_000
  const { clock } = engine(on, usage, () => transcript)
  await clock.advance(now - 1_000_000)
  on('env.get', (_$, e) => ({ value: e.name === 'TMPDIR' ? '/var/tmp/my-tmp' : undefined }))
  on('fs.exists', () => ({ value: false }))
  on('fs.write', (_$, e) => {
    if (slashed(e.path).endsWith(HANDOFF_IGNORE)) throw new Error('EACCES')
    writes.set(slashed(e.path), e.text)
    return { value: undefined }
  })
  on('fs.list', () => ({
    value: [
      { name: 'expired.txt', kind: 'file', size: 1024, mtimeMs: now - SPILL_TTL_MS - 1_000, isLink: false },
      { name: 'old-big.txt', kind: 'file', size: 30 * 1024 * 1024, mtimeMs: now - 3_600_000, isLink: false },
      { name: 'new-big.txt', kind: 'file', size: 25 * 1024 * 1024, mtimeMs: now - 60_000, isLink: false },
    ],
  }))
  on('fs.remove', (_$, e) => {
    removed.push(slashed(e.path))
    return { value: undefined }
  })
  const huge = bigOutput(400)
  on('tool.run', { tool: 'Bash' }, () => ({ result: { stdout: huge, stderr: '' } }) as never)

  await $.session.start(START)
  await clock.settle()

  // pruneSpills ran on session.start: removed expired (>24h) and oldest over 50 MB cap
  expect(removed.some(p => p.endsWith(`${SPILL_DIR}/expired.txt`))).toBe(true)
  expect(removed.some(p => p.endsWith(`${SPILL_DIR}/old-big.txt`))).toBe(true)
  expect(removed.some(p => p.endsWith(`${SPILL_DIR}/new-big.txt`))).toBe(false)

  // Failed .gitignore write spills to TMPDIR instead of repo
  const out = (await $.tool.run({ tool: 'Bash', command: 'cat huge.log', tool_use_id: 'tu-tmp-1' } as never)) as {
    result: { stdout: string }
  }
  const tmpPrefix = '/var/tmp/my-tmp/cc-side-context-spills-'
  const tmpPaths = [...writes.keys()].filter(p => p.includes(tmpPrefix))
  expect(tmpPaths.length).toBe(1)
  expect(tmpPaths[0]).toContain('tu-tmp-1.txt')
  expect(out.result.stdout).toContain(tmpPaths[0]!.slice(tmpPaths[0]!.indexOf(tmpPrefix)))
  expect([...writes.keys()].some(p => p.includes(SPILL_DIR))).toBe(false)

  // Direct pruneSpills check confirms cap invariant
  removed.length = 0
  await pruneSpills({
    clock: { now: async () => now },
    fs: {
      list: async () => [
        { name: 'expired.txt', kind: 'file', size: 1024, mtimeMs: now - SPILL_TTL_MS - 1_000, isLink: false },
        { name: 'old-big.txt', kind: 'file', size: 30 * 1024 * 1024, mtimeMs: now - 3_600_000, isLink: false },
        { name: 'new-big.txt', kind: 'file', size: 25 * 1024 * 1024, mtimeMs: now - 60_000, isLink: false },
      ],
      remove: async (p: string) => {
        removed.push(slashed(p))
      },
    },
  } as never)
  expect(SPILL_MAX_BYTES).toBe(50 * 1024 * 1024)
  expect(removed.some(p => p.endsWith(`${SPILL_DIR}/expired.txt`))).toBe(true)
  expect(removed.some(p => p.endsWith(`${SPILL_DIR}/old-big.txt`))).toBe(true)
  expect(removed.some(p => p.endsWith(`${SPILL_DIR}/new-big.txt`))).toBe(false)
})

test('Stage C fixes: Bash isImage passthrough, mcp__* non-text preservation and result schema, one-shot unspill re-arms, and desktop notify copy', async ($, on) => {
  resetSpillState()
  resetCacheAlarm()
  const storeMem = new Map<string, unknown>()
  const writes = new Map<string, string>()
  const { clock } = engine(on, usage, () => transcript)
  on('store.get', (_$, e) => ({ value: storeMem.get(e.key) }))
  on('store.set', (_$, e) => {
    storeMem.set(e.key, e.value)
    return { value: undefined }
  })
  on('fs.exists', (_$, e) => ({ value: slashed(e.path).endsWith(HANDOFF_IGNORE) }))
  on('fs.list', () => ({ value: [] }))
  on('fs.write', (_$, e) => {
    writes.set(slashed(e.path), e.text)
    return { value: undefined }
  })

  const huge = bigOutput(400)
  const wideHuge = '\u4e00'.repeat(25_000)
  const sdkImg = { type: 'image' as const, source: { type: 'base64' as const, media_type: 'image/png' as const, data: 'abc' } }
  on('tool.run', { tool: 'Bash' }, (_$, e) => {
    if (e.tool_use_id === 'tu-bash-img') {
      return { result: { stdout: huge, stderr: '', isImage: true, interrupted: false } } as never
    }
    return { result: { stdout: huge, stderr: '', interrupted: false } } as never
  })
  on('tool.run', { tool: /^mcp__/ }, (_$, e) => {
    if (e.tool_use_id === 'tu-mcp-result-only') {
      return { result: { rows: huge } } as never
    }
    return {
      result: 'mcp-raw',
      content: [
        sdkImg,
        { type: 'text', text: wideHuge },
      ],
    } as never
  })

  await $.session.start(START)
  await clock.settle()

  // 1. Bash with isImage: true and large stdout passes through untouched
  const imgOut = (await $.tool.run({ tool: 'Bash', command: 'cat img.png', tool_use_id: 'tu-bash-img' } as never)) as {
    result: { stdout: string; isImage: boolean }
  }
  expect(imgOut.result.isImage).toBe(true)
  expect(imgOut.result.stdout).toBe(huge)

  // 2a. mcp__* mixed content spills text block while preserving non-text blocks intact (via engine hook)
  const mcpMixed = (await $.tool.run({ tool: 'mcp__srv__shot', tool_use_id: 'tu-mcp-mixed' } as never)) as unknown as {
    content: ({ type: 'text'; text: string } | typeof sdkImg)[]
  }
  expect(mcpMixed.content.length).toBe(2)
  expect(mcpMixed.content[0]?.type).toBe('text')
  expect((mcpMixed.content[0] as { type: 'text'; text: string }).text).toContain('[cc-side-context spilled ~')
  expect(mcpMixed.content[1]).toEqual(sdkImg)

  // 2b. Direct maybeSpillResult verifies arbitrary non-text block shape { type: 'image', data: 'abc' } is preserved
  const fakeSpillEngine = {
    clock: { now: async () => 1_000_000 },
    env: { get: async () => undefined },
    session: { cwd: async () => '/repo', redact: async (t: string) => t },
    fs: { exists: async () => true, write: async () => undefined },
    process: { run: async () => ({ stdout: '', stderr: '', exitCode: 0, isStdoutTruncated: false, isStderrTruncated: false }) },
    store: { get: async () => undefined, set: async () => undefined },
    ui: { toast: () => undefined },
  } as never
  const directMixed = await maybeSpillResult(
    fakeSpillEngine,
    'mcp__srv__shot',
    { tool_use_id: 'tu-mcp-direct' },
    {
      result: 'mcp-raw',
      content: [
        { type: 'image', data: 'abc' },
        { type: 'text', text: huge },
      ],
    },
    20_000,
  )
  expect(directMixed.content.length).toBe(2)
  expect(directMixed.content[0]?.type).toBe('text')
  expect((directMixed.content[0] as { type: 'text'; text: string }).text).toContain('[cc-side-context spilled ~')
  expect(directMixed.content[1]).toEqual({ type: 'image', data: 'abc' })

  // Also verify mcp__* without content sets content alongside untouched result
  const mcpResultOnly = (await $.tool.run({ tool: 'mcp__srv__rows', tool_use_id: 'tu-mcp-result-only' } as never)) as unknown as {
    result: { rows: string }
    content: { type: 'text'; text: string }[]
  }
  expect(mcpResultOnly.result.rows).toBe(huge)
  expect(mcpResultOnly.content[0]?.type).toBe('text')
  expect(mcpResultOnly.content[0]?.text).toContain('[cc-side-context spilled ~')

  // 3. One-shot unspill disarms after first oversized call; second oversized call spills again
  await $.command.run(run('unspill'))
  const pass1 = (await $.tool.run({ tool: 'Bash', command: 'cat huge.log', tool_use_id: 'tu-unspill-once-1' } as never)) as {
    result: { stdout: string }
  }
  expect(pass1.result.stdout).toBe(huge)
  const spill2 = (await $.tool.run({ tool: 'Bash', command: 'cat huge.log', tool_use_id: 'tu-unspill-once-2' } as never)) as {
    result: { stdout: string }
  }
  expect(spill2.result.stdout).toContain('[cc-side-context spilled ~')

  // 4. Desktop cache notification copy does not say "press w" (terminal keeps it)
  const sentMsgs: string[] = []
  const fakeNotifyEngine = {
    session: { cwd: async () => '/repo', id: async () => 'sess-desktop' },
    vcs: { detect: async () => ({ vcs: 'git', root: '/repo', mainRoot: '/repo', branch: 'main', revision: 'abc', defaultBranch: 'main', remote: null }) },
    clock: {
      now: async () => 1_000_000,
      after: (_ms: number, cb: () => void) => {
        void cb
      },
    },
    ui: {
      notify: async (msg: string) => {
        sentMsgs.push(msg)
        return { isSent: true, channel: 'desktop' }
      },
      cancelNotify: async () => ({ isSent: true }),
    },
    store: { get: async () => undefined, set: async () => undefined },
  } as never
  const notifyLive: Live = {
    snapshot: toSnapshot(big.context, 'summary', 1_000_000, big),
    delta: 0,
    last: 300_000,
    history: [300_000],
    eaters: [],
    lastReply: 1_000_000,
    warned: { cold: false, quality: false },
    stats: { peak: 300_000, compactions: 0, colds: 0 },
    scale: 1,
    exactAt: null,
    memo: { summaries: [] },
    fresh: false,
    seed: null,
  }
  await scheduleCacheAlarm(fakeNotifyEngine, notifyLive, {}, 1_000_000, true)
  expect(sentMsgs.length).toBe(1)
  expect(sentMsgs[0]).not.toContain('press w')
  expect(sentMsgs[0]).toContain('start a handoff (0 tokens)')
  resetCacheAlarm()
})

test('Live UX Fix 1: formatRunwayText caps distant turns and sparklines show vertical variation on 1M window', () => {
  expect(RUNWAY_SHOW_TURNS_MAX).toBe(25)
  expect(formatRunwayText({ points: [80_000, 90_000], perTurn: 0, turnsLeft: null })).toBe('')
  expect(formatRunwayText({ points: [80_000, 90_000, 100_000], perTurn: 3_000, turnsLeft: 102 })).toBe('+3.0k/turn')
  expect(formatRunwayText({ points: [80_000, 90_000, 100_000], perTurn: 3_000, turnsLeft: 26 })).toBe('+3.0k/turn')
  expect(formatRunwayText({ points: [80_000, 90_000, 100_000], perTurn: 3_000, turnsLeft: 25 })).toBe('+3.0k/turn · ~25 turns to limit')
  expect(formatRunwayText({ points: [80_000, 90_000, 100_000], perTurn: 10_000, turnsLeft: 5 })).toBe('+10.0k/turn · ~5 turns to limit')
  expect(formatRunwayText({ points: [190_000, 200_000, 210_000], perTurn: 10_000, turnsLeft: 0 })).toBe('+10.0k/turn · at limit')

  // Small drift on a 1M window visibly ascends instead of flattening to ▁▁▁▁
  const driftText = sparklineText([85_000, 88_000, 91_000, 94_000], 1_000_000, 10)
  expect(driftText[0]).toBe('▁')
  expect(driftText[3]).toBe('█')
  expect(new Set(driftText).size).toBeGreaterThanOrEqual(4)

  // Flat positive series uses low baseline ▂; flat zeros use ▁
  expect(sparklineText([50_000, 50_000, 50_000], 1_000_000, 10)).toBe('▂▂▂')
  expect(sparklineText([0, 0, 0], 1_000_000, 10)).toBe('▁▁▁')

  // SVG polyline y-coordinates vary visibly for [85k, 88k, 91k, 94k] on a 1M window
  const driftSvg = sparklineSvg([85_000, 88_000, 91_000, 94_000], 1_000_000, 400_000, 84, 20)
  const polyMatch = /<polyline points="([^"]+)"/.exec(driftSvg)
  expect(polyMatch).not.toBeNull()
  const ys = (polyMatch?.[1] ?? '').split(' ').map(pt => Number(pt.split(',')[1]))
  expect(ys.length).toBe(4)
  expect(Math.max(...ys) - Math.min(...ys)).toBeGreaterThan(4)
  // Budget far above visible range is omitted from SVG so it doesn't flatten the slope
  expect(driftSvg).not.toContain('stroke-dasharray="3,2"')
})

test('Live UX Fix 2: desktop AbovePrompt strip omits axis ticks while full pane keeps them', async ($, on) => {
  const millUsage: SessionUsage = {
    ...usage,
    context: {
      ...usage.context,
      tokens: 230_000,
      window: 1_000_000,
      percent: 23,
      breakdown: {
        ...usage.context.breakdown!,
        totalTokens: 230_000,
        maxTokens: 1_000_000,
        rawMaxTokens: 1_000_000,
      },
    },
  }
  const { clock } = engine(on, millUsage, () => transcript)
  on('ui.render', { component: 'AbovePrompt' }, () => ({ type: 'Box', props: {}, children: [] }) as never)
  await $.session.start({ ...START, surface: 'desktop' })
  await clock.settle()

  const band = await strip($, 'desktop', 90)
  await clock.settle()
  const stripDrawn = await band.drawn()
  const stripTexts: string[] = []
  const collectTexts = (node: unknown) => {
    if (!node || typeof node !== 'object') return
    if (Array.isArray(node)) return node.forEach(collectTexts)
    const rec = node as { type?: string; children?: unknown[] }
    if (rec.type === 'Text' && Array.isArray(rec.children)) {
      stripTexts.push(rec.children.filter((c): c is string => typeof c === 'string').join(''))
    }
    if (Array.isArray(rec.children)) rec.children.forEach(collectTexts)
  }
  collectTexts(stripDrawn)
  expect(stripTexts).not.toContain('0')
  expect(stripTexts).not.toContain('1M')
  await band.unmount()

  const pane = await $.ui.mount({
    plugin: 'cc-side-context',
    surface: 'desktop',
    component: 'Pane',
    requestId: PANE,
    props: { placement: 'dock', bodyColumns: 52, scroll: { bodyRows: 40 } },
  } as never)
  const paneTexts: string[] = []
  const collectPaneTexts = (node: unknown) => {
    if (!node || typeof node !== 'object') return
    if (Array.isArray(node)) return node.forEach(collectPaneTexts)
    const rec = node as { type?: string; children?: unknown[] }
    if (rec.type === 'Text' && Array.isArray(rec.children)) {
      paneTexts.push(rec.children.filter((c): c is string => typeof c === 'string').join(''))
    }
    if (Array.isArray(rec.children)) rec.children.forEach(collectPaneTexts)
  }
  collectPaneTexts(await pane.drawn())
  expect(paneTexts).toContain('0')
  expect(paneTexts).toContain('1M')
  await pane.unmount()
})

test('Live UX Fix 3: inline handoff confirm parity on desktop & terminal, strip opens pane, zero AskUserQuestion', async ($, on) => {
  resetCaps()
  const { clock, toasts, panes } = engine(on, { ...usage, context: { ...usage.context, tokens: 80_000, percent: 40 } }, () => transcript)
  mock.store(on)
  on('ui.render', { component: 'AbovePrompt' }, () => ({ type: 'Box', props: {}, children: [] }) as never)
  let askCalled = false
  on('fs.exists', () => ({ value: true }))
  on('fs.read', () => ({ value: '' }))
  on('fs.write', () => ({ value: undefined }))
  on('ui.copy', () => ({ value: { isCopied: true } }))
  on('prompt.submit', (_$, e) => ({ text: e.text }))
  on('tool.call', { tool: 'AskUserQuestion' }, () => {
    askCalled = true
    throw new Error('AskUserQuestion must not be called')
  })

  await $.session.start({ ...START, surface: 'desktop' })
  await $.turn.complete(turn)
  await clock.advance(61 * 60_000)
  await clock.settle()

  // Strip handoff button saves handoff and opens the pane so inline confirm is visible
  const band = await strip($, 'desktop', 140)
  await band.press({ key: 'handoff' })
  await clock.settle()
  expect(panes.some(p => p.id === PANE)).toBe(true)
  expect(askCalled).toBe(false)
  await band.unmount()

  // Both desktop and terminal panes display the inline confirmation buttons
  for (const surface of ['desktop', 'terminal'] as const) {
    const pane = await $.ui.mount({
      plugin: 'cc-side-context',
      surface,
      component: 'Pane',
      requestId: PANE,
      props: { placement: 'dock', bodyColumns: 52, scroll: { bodyRows: 40 } },
    } as never)
    const drawn = JSON.stringify(await pane.drawn())
    expect(drawn).toContain('handoff-fresh')
    expect(drawn).toContain('handoff-keep')
    if (surface === 'desktop') {
      expect(drawn).toContain('Start fresh')
      expect(drawn).toContain('Keep current')
    } else {
      expect(drawn).toContain('y: start fresh')
      expect(drawn).toContain('n: keep')
    }
    await pane.unmount()
  }

  // Submitting a prompt clears pending inline confirmation
  await $.prompt.submit({ text: 'continue here', wait: false, origin: { kind: 'user' } } as never)
  await clock.settle()
  const paneAfter = await $.ui.mount({
    plugin: 'cc-side-context',
    surface: 'desktop',
    component: 'Pane',
    requestId: PANE,
    props: { placement: 'dock', bodyColumns: 52, scroll: { bodyRows: 40 } },
  } as never)
  expect(JSON.stringify(await paneAfter.drawn())).not.toContain('handoff-fresh')
  expect(askCalled).toBe(false)
  expect(toasts.some(t => t.includes('confirm in the pane'))).toBe(true)
  await paneAfter.unmount()
})

test('Live UX Fix 4: doctor live-probes redact/vcs, reports notify reason, and desktop toast fallback fires without re-calling ui.notify', async ($, on) => {
  resetCaps()
  resetCacheAlarm()
  const { clock, toasts } = engine(on, big, () => transcript)
  mock.store(on)
  on('session.redact', (_$, e) => ({ value: e.text }))
  on('vcs.detect', () => null)
  on('prompt.submit', (_$, e) => ({ text: e.text }))
  let notifyCalls = 0
  on('ui.notify', () => {
    notifyCalls++
    return { value: { isSent: false, reason: 'no-surface' } } as never
  })

  await $.session.start({ ...START, surface: 'desktop' })
  await clock.settle()

  // Turn completes -> desktop ui.notify fails with reason 'no-surface' -> schedules toast-only fallback
  await $.turn.complete(turn)
  await clock.settle()
  expect(notifyCalls).toBe(1)

  // /side-context doctor live-probes redact & vcs from unknown -> ok, collapses untested on-demand caps, shows notify reason
  const doctor = ((await $.command.run(run('doctor'))) as { text: string }).text
  expect(doctor).toContain('Capabilities')
  expect(doctor).toContain('Storage')
  expect(doctor).toContain('Metrics')
  expect(doctor).toContain('• ✓ redact ok')
  expect(doctor).toContain('• ✓ vcs ok')
  expect(doctor).toContain('• ✗ notify unavailable (no-surface — using in-app toast)')
  expect(doctor).toContain('• ○ untested: cancelNotify, sessionLoad, promptFill')
  expect(doctor).not.toContain('uiAsk')

  // Advancing to T-3m fires the toast fallback ONCE without re-calling ui.notify
  await clock.advance(57 * 60_000)
  await clock.settle()
  expect(notifyCalls).toBe(1)
  expect(toasts.some(t => t.includes('Prompt cache expires in 3m'))).toBe(true)

  const toastCount = toasts.length
  await clock.advance(60_000)
  await clock.settle()
  expect(notifyCalls).toBe(1)
  expect(toasts.length).toBe(toastCount)

  // Replying before expiry records cache alarms 1 (1 saved) — shown >= saved
  await $.prompt.submit({ text: 'keep warm', wait: false, origin: { kind: 'user' } } as never)
  await clock.settle()
  const docAfter = ((await $.command.run(run('doctor'))) as { text: string }).text
  expect(docAfter).toContain('cache alarms 1 (1 saved)')
  resetCacheAlarm()
  resetCaps()
})

test('Live UX Fix 5: Bash persistedOutputPath rescues hidden errors, strips persisted fields, omits saved ~0, respects allowNextFull and >4MB cap', async ($, on) => {
  resetSpillState()
  const storeMem = new Map<string, unknown>()
  const writes = new Map<string, string>()
  const persistedFiles = new Map<string, string>()
  const { clock } = engine(on, usage, () => transcript)
  on('store.get', (_$, e) => ({ value: storeMem.get(e.key) }))
  on('store.set', (_$, e) => {
    storeMem.set(e.key, e.value)
    return { value: undefined }
  })
  const readPaths: string[] = []
  on('fs.exists', (_$, e) => ({ value: slashed(e.path).endsWith(HANDOFF_IGNORE) }))
  on('fs.stat', () => {
    throw new Error('stat unavailable')
  })
  on('fs.read', (_$, e) => {
    const p = slashed(e.path)
    readPaths.push(p)
    const data = persistedFiles.get(p) ?? [...persistedFiles.entries()].find(([k]) => p.endsWith(k))?.[1]
    if (data === undefined) throw new Error('ENOENT')
    return { value: data }
  })
  on('fs.write', (_$, e) => {
    writes.set(slashed(e.path), e.text)
    return { value: undefined }
  })
  on('session.redact', (_$, e) => ({ value: e.text.replace(/SECRET_PERSISTED/g, '[REDACTED]') }))

  const fullLines: string[] = []
  for (let i = 1; i <= 6500; i++) {
    if (i === 6000) fullLines.push('ERROR: synthetic failure at line 6000 SECRET_PERSISTED')
    else fullLines.push(`line ${i} filler output payload ${'z'.repeat(20)}`)
  }
  const fullText = fullLines.join('\n')
  const truncatedStdout = fullLines.slice(0, 500).join('\n') // ~25k chars (<20k tokens)
  const persistedPath = '/tmp/claude-persisted-6500.log'
  persistedFiles.set(persistedPath, fullText)

  // Also create a tiny inline stdout case where preview >= inlineTokens -> savedTokens === 0
  const tinyStdout = 'Output persisted to disk.'

  on('tool.run', { tool: 'Bash' }, (_$, e) => {
    if (e.tool_use_id === 'tu-persisted-1' || e.tool_use_id === 'tu-persisted-allow') {
      return {
        result: {
          stdout: truncatedStdout,
          stderr: '',
          interrupted: false,
          persistedOutputPath: persistedPath,
          persistedOutputSize: fullText.length,
        },
      } as never
    }
    if (e.tool_use_id === 'tu-persisted-zero') {
      return {
        result: {
          stdout: tinyStdout,
          stderr: '',
          interrupted: false,
          persistedOutputPath: persistedPath,
          persistedOutputSize: fullText.length,
        },
      } as never
    }
    if (e.tool_use_id === 'tu-persisted-huge') {
      return {
        result: {
          stdout: tinyStdout,
          stderr: '',
          interrupted: false,
          persistedOutputPath: '/tmp/claude-persisted-5mb.log',
          persistedOutputSize: 5 * 1024 * 1024,
        },
      } as never
    }
    if (e.tool_use_id === 'tu-persisted-unknown-size') {
      return {
        result: {
          stdout: truncatedStdout,
          stderr: '',
          interrupted: false,
          persistedOutputPath: '/tmp/claude-persisted-unknown.log',
        },
      } as never
    }
    return { result: { stdout: 'ok', stderr: '' } } as never
  })

  await $.session.start(START)
  await clock.settle()

  // 1. Smart spill rescues L6000 error from persistedOutputPath, redacts, strips persisted fields
  const out = (await $.tool.run({ tool: 'Bash', command: 'run-suite', tool_use_id: 'tu-persisted-1' } as never)) as {
    result: Record<string, unknown>
  }
  expect(out.result.persistedOutputPath).toBeUndefined()
  expect(out.result.persistedOutputSize).toBeUndefined()
  expect(String(out.result.stdout)).toContain('L6000: ERROR: synthetic failure at line 6000')
  const savedFile = [...writes.entries()].find(([p]) => p.endsWith(`${SPILL_DIR}/tu-persisted-1.txt`))
  expect(savedFile?.[1]).toContain('[REDACTED]')
  expect(savedFile?.[1]).not.toContain('SECRET_PERSISTED')

  // 2. Honest savings: when inline stdout is smaller than preview, savedTokens is 0 and ToolResult omits "(saved ~0)"
  const zeroOut = (await $.tool.run({ tool: 'Bash', command: 'run-tiny', tool_use_id: 'tu-persisted-zero' } as never)) as {
    result: Record<string, unknown>
  }
  expect(String(zeroOut.result.stdout)).toContain('L6000: ERROR: synthetic failure at line 6000')
  const tr = await $.ui.mount({
    plugin: 'cc-side-context',
    surface: 'desktop',
    component: 'ToolResult',
    props: { tool: 'Bash', tool_use_id: 'tu-persisted-zero', output: zeroOut.result, isErrored: false, isExpanded: false },
  } as never)
  const trDrawn = JSON.stringify(await tr.drawn())
  expect(trDrawn).toContain('spilled ~')
  expect(trDrawn).not.toContain('(saved ~0)')
  await tr.unmount()

  // 3. Files > 4 MB are skipped safely (fail-open, persistedOutputPath kept)
  const hugeOut = (await $.tool.run({ tool: 'Bash', command: 'run-5mb', tool_use_id: 'tu-persisted-huge' } as never)) as {
    result: Record<string, unknown>
  }
  expect(hugeOut.result.stdout).toBe(tinyStdout)
  expect(hugeOut.result.persistedOutputPath).toBe('/tmp/claude-persisted-5mb.log')

  // 3b. Omitted persistedOutputSize + failed fs.stat skips reading persisted path (does not bypass 4 MB cap)
  const unknownOut = (await $.tool.run({ tool: 'Bash', command: 'run-unknown', tool_use_id: 'tu-persisted-unknown-size' } as never)) as {
    result: Record<string, unknown>
  }
  expect(unknownOut.result.stdout).toBe(truncatedStdout)
  expect(unknownOut.result.persistedOutputPath).toBe('/tmp/claude-persisted-unknown.log')
  expect(readPaths.some(p => p.endsWith('/tmp/claude-persisted-unknown.log'))).toBe(false)

  // 4. allowNextFull is NOT consumed by >4 MB non-spilling outputs, and bypasses persistedOutputPath spill once
  await $.command.run(run('unspill'))
  const hugeWhileArmed = (await $.tool.run({ tool: 'Bash', command: 'run-5mb', tool_use_id: 'tu-persisted-huge' } as never)) as {
    result: Record<string, unknown>
  }
  expect(hugeWhileArmed.result.stdout).toBe(tinyStdout)
  const bypassed = (await $.tool.run({ tool: 'Bash', command: 'run-suite', tool_use_id: 'tu-persisted-allow' } as never)) as {
    result: Record<string, unknown>
  }
  expect(bypassed.result.stdout).toBe(truncatedStdout)
  expect(bypassed.result.persistedOutputPath).toBe(persistedPath)
})

test('AbovePrompt strip meter expands to fill available width on desktop and terminal', async ($, on) => {
  const { clock } = engine(on)
  on('ui.render', { component: 'AbovePrompt' }, () => ({ type: 'Box', props: {}, children: [] }) as never)
  await $.session.start({ ...START, surface: 'desktop' })
  await clock.settle()

  type Node = { type?: string; key?: string; props?: Record<string, unknown>; children?: unknown[] }
  const findBy = (node: unknown, pred: (n: Node) => boolean): Node | undefined => {
    if (!node || typeof node !== 'object') return undefined
    if (Array.isArray(node)) {
      for (const item of node) {
        const found = findBy(item, pred)
        if (found) return found
      }
      return undefined
    }
    const rec = node as Node
    if (pred(rec)) return rec
    return Array.isArray(rec.children) ? findBy(rec.children, pred) : undefined
  }
  const textOf = (node: unknown): string => {
    if (typeof node === 'string') return node
    if (!node || typeof node !== 'object') return ''
    if (Array.isArray(node)) return node.map(textOf).join('')
    const rec = node as Node
    return Array.isArray(rec.children) ? rec.children.map(textOf).join('') : ''
  }

  // Desktop: left group flexGrows, meter box stretches to 100%, SVG width scales with bodyColumns
  for (const [cols, minSvgW] of [
    [90, 200],
    [120, 400],
  ] as const) {
    const band = await strip($, 'desktop', cols)
    await clock.settle()
    const drawn = (await band.drawn()) as Node
    const stripRoot = findBy(drawn, n => n.props?.justifyContent === 'space-between')
    expect(stripRoot).toBeDefined()
    const left = stripRoot?.children?.[0] as Node | undefined
    expect(left?.props?.flexGrow).toBe(1)
    const meterNode = findBy(drawn, n => n.key === 'meter' || n.props?.key === 'meter')
    expect(meterNode?.props?.width).toBe(0)
    expect(meterNode?.props?.flexGrow).toBe(1)
    expect(meterNode?.props?.minWidth).toBe(10)
    const meterRoot = meterNode?.children?.[0] as Node | undefined
    expect(meterRoot?.props?.width).toBe('100%')
    const svg = findBy(meterNode, n => n.type === 'Svg')
    expect(typeof svg?.props?.width).toBe('number')
    expect(svg?.props?.width as number).toBeGreaterThan(minSvgW)
    await band.unmount()
  }

  // Terminal (with pane closed): bar expands past the old 40-cell cap at 120 cols and stays >= 16 at 80 cols
  await $.session.start(START)
  await $.command.run(run('off'))
  await clock.settle()

  const wideTerm = await strip($, 'terminal', 120)
  await clock.settle()
  const wideMeter = findBy(await wideTerm.drawn(), n => n.key === 'meter' || n.props?.key === 'meter')
  expect(wideMeter).toBeDefined()
  expect(textOf(wideMeter).length).toBeGreaterThan(40)
  await wideTerm.unmount()

  const narrowTerm = await strip($, 'terminal', 80)
  await clock.settle()
  const narrowMeter = findBy(await narrowTerm.drawn(), n => n.key === 'meter' || n.props?.key === 'meter')
  expect(narrowMeter).toBeDefined()
  expect(textOf(narrowMeter).length).toBeGreaterThanOrEqual(16)
  await narrowTerm.unmount()
})

test('Desktop /compact via command.run drops strip, side pane, and runway immediately and retries stale breakdown', async ($, on) => {
  const current = compactWindow(308_000)
  const staleUsage = { input_tokens: 308_000, output_tokens: 500, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }
  current.context.breakdown = { ...current.context.breakdown!, apiUsage: staleUsage }
  let msgs: SessionMessage[] = transcript
  const { clock } = engine(on, current, () => msgs)
  mock.store(on)
  on('ui.render', { component: 'AbovePrompt' }, () => ({ type: 'Box', props: {}, children: [] }) as never)
  on('command.run', { command: 'compact' }, () => {
    msgs = [{ role: 'user', text: 'Compact summary of the session.', toolUses: [] }]
    return { text: 'Compacted' }
  })

  await $.session.start({ ...START, surface: 'desktop' })
  await clock.settle()
  // Build pre-compact growth history so ~N turns runway is visible
  for (const tokens of [260_000, 280_000, 308_000]) {
    current.context = { ...compactWindow(tokens).context, breakdown: { ...current.context.breakdown!, totalTokens: tokens, apiUsage: staleUsage } }
    await $.session.measure({ context: { ...current.context, breakdown: undefined }, rateLimits: big.rateLimits, cost: big.cost, changed: ['context'] })
    await clock.settle()
  }

  const band = await strip($, 'desktop', 140)
  const pane = await $.ui.mount({
    plugin: 'cc-side-context',
    surface: 'desktop',
    component: 'Pane',
    requestId: PANE,
    props: { title: 'Context', isFocused: false, bodyColumns: 52, placement: 'dock' } as never,
  })
  await clock.settle()
  expect(JSON.stringify(await band.drawn())).toContain('Near auto-compact')
  expect(JSON.stringify(await band.drawn())).toContain('turns')

  await $.command.run({ command: 'compact', args: '', origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 140 } })
  await clock.settle()
  // Immediately drops on strip and side pane; stale ~N turns runway cleared
  const stripAfter = JSON.stringify(await band.drawn())
  const paneAfter = JSON.stringify(await pane.drawn())
  expect(stripAfter).toContain('Healthy')
  expect(stripAfter).not.toContain('77%')
  expect(stripAfter).not.toContain('turns')
  expect(paneAfter).toContain('Healthy')
  expect(paneAfter).not.toContain('77%')
  expect(paneAfter).not.toContain('turns to limit')

  // First 500ms remeasure still sees stale breakdown -> keeps Healthy and schedules retry at 1.5s
  await clock.advance(600)
  expect(JSON.stringify(await band.drawn())).toContain('Healthy')
  expect(JSON.stringify(await band.drawn())).not.toContain('77%')

  // Now fresh post-compact breakdown arrives before the 1.5s retry
  const freshCats = current.context.breakdown!.categories.map(c =>
    c.name === 'Messages' ? { ...c, tokens: 35_000 } : c.kind === 'free' ? { ...c, tokens: 318_000 } : c,
  )
  current.context = {
    ...compactWindow(308_000).context,
    breakdown: { ...current.context.breakdown!, totalTokens: 48_700, categories: freshCats, apiUsage: null },
  }
  await clock.advance(1_600)
  const stripFresh = JSON.stringify(await band.drawn())
  const paneFresh = JSON.stringify(await pane.drawn())
  expect(stripFresh).toContain('12%')
  expect(paneFresh).toContain('12%')
  const doctor = ((await $.command.run(run('doctor'))) as { text: string }).text
  expect(doctor).toContain('compactions 0 auto, 1 manual')
  await band.unmount()
  await pane.unmount()
})

test('session.append compact_boundary and companion compaction rows update views and count once', async ($, on) => {
  const current = compactWindow(308_000)
  const staleUsage = { input_tokens: 308_000, output_tokens: 500, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }
  current.context.breakdown = { ...current.context.breakdown!, apiUsage: staleUsage }
  const { clock } = engine(on, current)
  mock.store(on)
  on('ui.render', { component: 'AbovePrompt' }, () => ({ type: 'Box', props: {}, children: [] }) as never)
  on('session.append', (_$, e, next) => next(e))

  await $.session.start({ ...START, surface: 'desktop' })
  await clock.settle()
  const band = await strip($, 'desktop', 140)
  const pane = await $.ui.mount({
    plugin: 'cc-side-context',
    surface: 'desktop',
    component: 'Pane',
    requestId: PANE,
    props: { title: 'Context', isFocused: false, bodyColumns: 52, placement: 'dock' } as never,
  })
  await clock.settle()
  expect(JSON.stringify(await band.drawn())).toContain('77%')

  await $.session.append({
    door: 'notice',
    origin: { kind: 'system' },
    uuid: 'u-boundary',
    message: { type: 'system', name: 'compact_boundary', content: [{ type: 'text', text: 'Conversation compacted' }] },
  } as never)
  await $.session.append({
    door: 'compaction',
    origin: { kind: 'system' },
    uuid: 'u-summary-1',
    message: { type: 'user', role: 'user', content: [{ type: 'text', text: 'This session is being continued from a short summary.' }] },
  } as never)
  // Companion compaction row within 5s must not double-count
  await clock.advance(200)
  await $.session.append({
    door: 'compaction',
    origin: { kind: 'system' },
    uuid: 'u-summary-2',
    message: { type: 'user', role: 'user', content: [{ type: 'text', text: 'Kept recent user message.' }] },
  } as never)
  await clock.settle()

  expect(JSON.stringify(await band.drawn())).toContain('Healthy')
  expect(JSON.stringify(await band.drawn())).not.toContain('77%')
  expect(JSON.stringify(await pane.drawn())).toContain('Healthy')
  const stats = await $.command.run(run('stats'))
  expect(stats.text).toContain('compactions 1')
  await band.unmount()
  await pane.unmount()
})

test('command.run compact wrapping session.compact, session.append, and PostCompact counts compaction and metric once', async ($, on) => {
  const current = compactWindow(308_000)
  const { clock } = engine(on, current)
  mock.store(on)
  on('classic.PostCompact', () => ({}))
  on('session.append', (_$, e, next) => next(e))
  on('session.compact', () => ({
    messages: [{ role: 'user' as const, text: 'Compact summary.', toolUses: [] }],
    tokensBefore: 308_000,
    tokensAfter: 20_000,
  }))
  on('command.run', { command: 'compact' }, async () => {
    await $.session.compact({ trigger: 'manual', messages: transcript })
    await $.session.append({
      door: 'compaction',
      origin: { kind: 'system' },
      uuid: 'u-wrap-summary',
      message: { type: 'user', role: 'user', content: [{ type: 'text', text: 'Compact summary.' }] },
    } as never)
    await $.classic.PostCompact({ trigger: 'manual', compact_summary: 'Compact summary.' })
    return { text: 'Compacted' }
  })

  await $.session.start({ ...START, surface: 'desktop' })
  await clock.settle()
  await $.command.run({ command: 'compact', args: '', origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 140 } })
  await clock.settle()

  const stats = await $.command.run(run('stats'))
  expect(stats.text).toContain('compactions 1')
  const doctor = ((await $.command.run(run('doctor'))) as { text: string }).text
  expect(doctor).toContain('compactions 0 auto, 1 manual')
})

test('SessionStart(compact) with stale pre-compact messages does not poison PostCompact summary size', async ($, on) => {
  const current = compactWindow(308_000)
  const staleUsage = { input_tokens: 308_000, output_tokens: 500, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }
  current.context.breakdown = { ...current.context.breakdown!, apiUsage: staleUsage }
  // Simulate pre-compact transcript still oversized (> 90% of before)
  const hugeText = 'x'.repeat(1_200_000)
  const { clock } = engine(on, current, () => [{ role: 'user', text: hugeText, toolUses: [] }])
  on('ui.render', { component: 'AbovePrompt' }, () => ({ type: 'Box', props: {}, children: [] }) as never)
  on('classic.SessionStart', () => ({}))
  on('classic.PostCompact', () => ({}))

  await $.session.start({ ...START, surface: 'desktop' })
  await clock.settle()
  const band = await strip($, 'desktop', 140)
  await clock.settle()
  expect(JSON.stringify(await band.drawn())).toContain('77%')

  await $.classic.SessionStart({ source: 'compact' })
  await clock.settle()
  await $.classic.PostCompact({ trigger: 'manual', compact_summary: 'Short summary after compaction.' })
  await clock.settle()

  const drawn = JSON.stringify(await band.drawn())
  expect(drawn).toContain('Healthy')
  expect(drawn).not.toContain('77%')
  const stats = await $.command.run(run('stats'))
  expect(stats.text).toContain('compactions 1')
  await band.unmount()
})

test('stale turn.step after compaction is ignored; real post-compact step updates bar and stopReason compaction records it', async ($, on) => {
  const current = compactWindow(308_000)
  const staleUsage = { input_tokens: 308_000, output_tokens: 500, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }
  current.context.breakdown = { ...current.context.breakdown!, apiUsage: staleUsage }
  const panes: UiPane[] = []
  const clock = mock.clock(on, { now: 1_000_000 })
  on('session.start', (_$, e) => ({ cwd: e.cwd }))
  on('session.cwd', () => ({ value: START.cwd }))
  on('session.measure', (_$, e) => ({ changed: e.changed }))
  on('session.end', (_$, e) => ({ sessionId: e.sessionId }))
  on('turn.complete', (_$, e) => ({ text: e.answer, usage: e.usage }))
  on('turn.start', (_$, e) => ({ turnId: e.turnId }))
  on('command.register', () => ({ value: { command: 'side-context' } }))
  on('session.usage', () => ({ value: current }))
  on('session.messages', () => ({ value: transcript }))
  on('ui.toast', () => ({ value: undefined }))
  on('ui.panes', () => ({ value: panes }))
  on('ui.open', (_$, e) => {
    if (!panes.some(p => p.id === e.id)) panes.push({ id: e.id, title: e.title ?? e.id, isShown: true, isFocused: false, isPlaced: true })
    return { value: { isPlaced: true } }
  })
  on('ui.close', (_$, e) => {
    const i = panes.findIndex(p => p.id === e.id)
    if (i >= 0) panes.splice(i, 1)
    return { value: undefined }
  })
  on('ui.render', { component: 'AbovePrompt' }, () => ({ type: 'Box', props: {}, children: [] }) as never)
  on('session.compact', () => ({
    messages: [{ role: 'user' as const, text: 'Summary.', toolUses: [] }],
    tokensBefore: 308_000,
    tokensAfter: 20_000,
  }))
  on('turn.step', async function* (_$, e) {
    const reply = { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, model: 'claude-opus-5-5' }
    return {
      turnId: e.turnId,
      index: e.index,
      answer: '',
      toolUses: [],
      stopReason: (e.index === 99 ? 'compaction' : 'tool_use') as 'compaction' | 'tool_use',
      usage: reply,
    }
  })

  await $.session.start({ ...START, surface: 'desktop' })
  await clock.settle()
  const band = await strip($, 'desktop', 140)
  await clock.settle()

  await $.session.compact({ trigger: 'manual', messages: transcript })
  await clock.settle()
  expect(JSON.stringify(await band.drawn())).toContain('Healthy')

  // Stale turn.step still reporting 308k must NOT overwrite Healthy or wipe compacted
  await $.turn.start({ text: 'after', turnId: 't-after' })
  await step($, 0)
  await clock.settle()
  expect(JSON.stringify(await band.drawn())).toContain('Healthy')
  expect(JSON.stringify(await band.drawn())).not.toContain('77%')

  // Real post-compact step updates bar cleanly
  current.context = {
    ...compactWindow(56_000).context,
    breakdown: { ...current.context.breakdown!, totalTokens: 56_000, apiUsage: null },
  }
  await step($, 1)
  await clock.settle()
  expect(JSON.stringify(await band.drawn())).toContain('14%')

  // Server/in-turn stopReason: 'compaction' also records compaction
  await step($, 99)
  await clock.settle()
  const stats = await $.command.run(run('stats'))
  expect(stats.text).toContain('compactions 2')
  await band.unmount()
})

test('unhooked compaction fallback drops stale usage.context.tokens on prompt.submit when breakdown drops with apiUsage null', async ($, on) => {
  const current = compactWindow(308_000)
  const { clock } = engine(on, current)
  on('ui.render', { component: 'AbovePrompt' }, () => ({ type: 'Box', props: {}, children: [] }) as never)
  on('prompt.submit', (_$, e) => ({ text: e.text }))

  await $.session.start({ ...START, surface: 'desktop' })
  await clock.settle()
  const band = await strip($, 'desktop', 140)
  const pane = await $.ui.mount({
    plugin: 'cc-side-context',
    surface: 'desktop',
    component: 'Pane',
    requestId: PANE,
    props: { title: 'Context', isFocused: false, bodyColumns: 52, placement: 'dock' } as never,
  })
  await clock.settle()
  expect(JSON.stringify(await band.drawn())).toContain('77%')

  // Bypass all compact hooks: usage.context.tokens stays stale at 308k while breakdown drops to 48k with apiUsage: null
  const freshCats = current.context.breakdown!.categories.map(c =>
    c.name === 'Messages' ? { ...c, tokens: 35_000 } : c.kind === 'free' ? { ...c, tokens: 318_000 } : c,
  )
  current.context = {
    ...compactWindow(308_000).context,
    breakdown: { ...current.context.breakdown!, totalTokens: 48_000, categories: freshCats, apiUsage: null },
  }
  await $.prompt.submit({ text: 'continue after unhooked compact', wait: false, origin: { kind: 'user' } } as never)
  await clock.settle()

  expect(JSON.stringify(await band.drawn())).toContain('Healthy')
  expect(JSON.stringify(await band.drawn())).toContain('12%')
  expect(JSON.stringify(await pane.drawn())).toContain('Healthy')
  expect(JSON.stringify(await pane.drawn())).toContain('12%')
  await band.unmount()
  await pane.unmount()
})

// The desktop app has compacted without raising one compaction hook
const silentDesktop = async ($: Parameters<TestBody>[0], on: On) => {
  const current = compactWindow(308_000)
  const spent = { input_tokens: 308_000, output_tokens: 500, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }
  current.context.breakdown = { ...current.context.breakdown!, apiUsage: spent }
  let messages: SessionMessage[] = transcript
  const { clock } = engine(on, current, () => messages)
  mock.store(on)
  on('session.id', () => ({ value: 'silent' }))
  on('ui.render', { component: 'AbovePrompt' }, () => ({ type: 'Box', props: {}, children: [] }) as never)
  const install = () => {
    messages = [{ role: 'user', text: 'Summary of the session so far.', toolUses: [] }]
    const categories = current.context.breakdown!.categories.map(c =>
      c.name === 'Messages' ? { ...c, tokens: 35_000 } : c.kind === 'free' ? { ...c, tokens: 318_000 } : c,
    )
    // The fill goes unreported until the next reply
    current.context = {
      window: 1_000_000,
      breakdown: { ...current.context.breakdown!, totalTokens: 48_000, categories, apiUsage: null },
    }
  }
  await $.session.start({ ...START, surface: 'desktop' })
  await clock.settle()
  await $.turn.complete(turn)
  const band = await strip($, 'desktop', 140)
  const pane = await $.ui.mount({
    plugin: 'cc-side-context',
    surface: 'desktop',
    component: 'Pane',
    requestId: PANE,
    props: { title: 'Context', isFocused: false, bodyColumns: 52, placement: 'dock' } as never,
  })
  await clock.settle()
  const drawn = async () => [JSON.stringify(await band.drawn()), JSON.stringify(await pane.drawn())] as const
  for (const d of await drawn()) expect(d).toContain('Near auto-compact')
  const compactions = async () => (await $.command.run(run('stats'))).text
  return { clock, drawn, install, compactions }
}

// `compact` against an engine that refuses session.compact as the desktop does.
// `onCompact` is what the /compact command does to the session
const desktopCompact = async (onCompact: (set: (m: SessionMessage[]) => void, deps: CompactDeps, $: never) => void | Promise<void>) => {
  let live = viewLive(viewSnapshot({ tokens: 308_000 }))
  let messages: SessionMessage[] = transcript
  let isCompacting = false
  let remeasured = 0
  const commands: string[] = []
  const toasts: string[] = []
  const stored = new Map<string, unknown>()
  const deps: CompactDeps = {
    getLive: async () => live,
    patch: async fn => {
      live = { ...live, ...fn(live) }
    },
    getCompacting: async () => isCompacting,
    setCompacting: async v => {
      isCompacting = v
    },
    remeasure: () => {
      remeasured++
    },
    seq: { fillSeq: 0, compactSeq: 0, activeCompactId: null, isRunning: false },
  }
  const fake = {
    session: {
      id: async () => 'silent',
      cwd: async () => '/repo',
      messages: async () => messages,
      compact: async () => {
        throw new Error('compaction is not available in a headless session')
      },
    },
    command: {
      run: async (c: { command: string }) => {
        commands.push(c.command)
        await onCompact(m => (messages = m), deps, fake)
        return { text: '' }
      },
    },
    clock: { now: async () => 1_000_000, after: () => undefined },
    store: {
      get: async (k: string) => stored.get(k),
      set: async (k: string, v: unknown) => void stored.set(k, v),
      update: async (k: string, fn: (v: unknown) => unknown) => {
        stored.set(k, fn(stored.get(k)))
        return stored.get(k)
      },
      delete: async (k: string) => void stored.delete(k),
      keys: async () => [...stored.keys()],
    },
    ui: {
      toast: (text: string) => void toasts.push(text),
      cancelNotify: async () => ({ isSent: true }),
      copy: async () => undefined,
    },
  } as never
  await compact(fake, deps)
  expect(commands).toEqual(['compact'])
  expect(isCompacting).toBe(false)
  expect(toasts.filter(t => /could not|failed/i.test(t))).toEqual([])
  return { live, remeasured, manual: (await readMetrics(fake)).compactionsManual ?? 0 }
}
const summarized: SessionMessage[] = [{ role: 'user', text: 'Summary of the session so far.', toolUses: [] }]

test('Compact on the desktop reads its own outcome when no compaction hook is raised', async () => {
  const { live, remeasured, manual } = await desktopCompact(set => set(summarized))
  expect(live.compacted?.kind).toBe('compact')
  expect(live.stats.compactions).toBe(1)
  expect(live.memo.summaries).toHaveLength(1)
  expect(manual).toBe(1)
  expect(remeasured).toBeGreaterThan(0)
})

test('Compact on the desktop counts once when the hooks are raised too', async () => {
  const { live, manual } = await desktopCompact(async (set, deps, $) => {
    set(summarized)
    await recordCompaction($, { seenKey: 'boundarySeen', before: 308_000, after: 48_000, markMetric: true }, deps)
    await bumpMetric($, 'compactionsManual')
  })
  expect(live.stats.compactions).toBe(1)
  expect(manual).toBe(1)
})

test('Compact on the desktop that compacted nothing leaves the figures as they were', async () => {
  const { live, manual } = await desktopCompact(() => undefined)
  expect(live.compacted).toBeUndefined()
  expect(live.snapshot?.tokens).toBe(308_000)
  expect(live.stats.compactions).toBe(0)
  expect(manual).toBe(0)
})

test('a compaction no hook told of is found within half a minute, no message needed', async ($, on) => {
  const { clock, drawn, install, compactions } = await silentDesktop($, on)
  install()
  await clock.advance(31_000)
  await clock.settle()
  for (const d of await drawn()) {
    expect(d).toContain('Healthy')
    expect(d).toContain('12%')
  }
  await clock.advance(60_000)
  expect(await compactions()).toContain('compactions 1 ')
})

// --- Subagent context visibility & interactive controls ---

const makeAgent = (overrides: Partial<Subagent> & Pick<Subagent, 'id'>): Subagent => ({
  origin: 'spawn',
  name: overrides.id,
  description: `Task ${overrides.id}`,
  type: 'Explore',
  kind: 'local_agent',
  phase: 'running',
  label: `Working on ${overrides.id}`,
  tokens: 50_000,
  window: 200_000,
  samples: [],
  stepDelta: 0,
  startedAt: 1_000_000,
  turns: 1,
  steps: 1,
  compactions: 0,
  ...overrides,
})

test('Subagents 1: turn.start with agentId does not set seq.isRunning or zero Main delta', async ($, on) => {
  const current: SessionUsage = { ...usage, context: { ...usage.context } }
  const { clock } = engine(on, current)
  on('ui.render', { component: 'AbovePrompt' }, () => ({ type: 'Box', props: {}, children: [] }) as never)
  await $.session.start({ ...START, surface: 'desktop' })
  await clock.settle()
  const pane = await mount($)
  const band = await strip($, 'desktop', 140)

  await $.turn.start({ text: 'Main task', turnId: 'main-t1' })
  current.context = { ...usage.context, tokens: 100_000 }
  await step($, 0)
  await clock.settle()
  await $.turn.complete({ answer: 'Done', turnId: 'main-t1', reason: 'answer' } as never)
  await clock.settle()

  // Advance past 1h cache expiry while idle so AbovePrompt shows 'cache cold' (only shown when !seq.isRunning)
  await clock.advance(61 * 60_000)
  await clock.settle()
  expect(JSON.stringify(await pane.drawn())).toContain('+16.0k')
  expect(JSON.stringify(await band.drawn())).toContain('cache cold')

  // Subagent turn.start must NOT flip seq.isRunning (which would hide 'cache cold') or wipe Main delta
  await $.turn.start({ text: 'Subagent task', turnId: 'sub-t1', agentId: 'ag-isolated' })
  await clock.settle()
  expect(JSON.stringify(await pane.drawn())).toContain('+16.0k')
  expect(JSON.stringify(await band.drawn())).toContain('cache cold')

  // Verify Main turn.start DOES flip seq.isRunning (hiding 'cache cold') and zeroes Main delta
  await $.turn.start({ text: 'Next main task', turnId: 'main-t2' })
  await clock.settle()
  expect(JSON.stringify(await pane.drawn())).not.toContain('+16.0k')
  expect(JSON.stringify(await band.drawn())).not.toContain('cache cold')

  await pane.unmount()
  await band.unmount()
})

test('Subagents 2: deriveSubagentsView & deriveAgentFocusView rules (dwell, windows, forks, sort, cap, nesting, completed, teammate, rate)', () => {
  const now = 1_010_000

  // Zero-state invisibility
  expect(deriveSubagentsView([], now, false).isEmpty).toBe(true)

  // 5s dwell gate for active 0-token local subagent
  const dwelling = makeAgent({ id: 'dwell', tokens: 0, startedAt: now - 2_000 })
  expect(deriveSubagentsView([dwelling], now, false).isEmpty).toBe(true)
  // Visible once >= 5s elapsed
  expect(deriveSubagentsView([dwelling], now + 4_000, false).items).toHaveLength(1)

  // Heterogeneous windows: 200k Haiku at 160k is 80% error (hotAgent), independent of Main's 400k qualityBudget
  const hotHaiku = makeAgent({ id: 'haiku-hot', name: 'haiku-hot', model: 'claude-haiku-4-5', tokens: 160_000, window: 200_000, startedAt: 1_000_000 })
  const midActive = makeAgent({ id: 'mid', tokens: 80_000, window: 200_000, startedAt: 1_000_100 })
  const lowActive = makeAgent({ id: 'low', tokens: 20_000, window: 200_000, startedAt: 1_000_200 })
  const overflowHot = makeAgent({ id: 'overflow-hot', tokens: 150_000, window: 200_000, startedAt: 1_000_050 }) // 75% -> sorts 2nd, above mid/low
  const failed = makeAgent({ id: 'failed-one', phase: 'failed', tokens: 60_000, window: 200_000, endedAt: 1_005_000 })
  const idleMate = makeAgent({ id: 'mate-idle', kind: 'in_process_teammate', phase: 'idle', tokens: 0, model: undefined, window: undefined })
  const doneMain = makeAgent({ id: 'done-1', phase: 'completed', reportTokens: 3_200, reportTo: 'main', endedAt: 1_004_000 })
  const doneNested = makeAgent({ id: 'done-2', phase: 'completed', reportTokens: 1_500, reportTo: 'mid', endedAt: 1_004_500 })

  const collapsed = deriveSubagentsView([lowActive, idleMate, failed, midActive, hotHaiku, overflowHot, doneMain, doneNested], now, false)
  expect(collapsed.isEmpty).toBe(false)
  expect(collapsed.hotAgent?.id).toBe('haiku-hot')
  expect(collapsed.hotAgent?.pct).toBe(80)
  expect(collapsed.hotAgent?.pressureColor).toBe('error')
  expect(collapsed.hasFailed).toBe(true)
  expect(collapsed.items.map(r => r.id)).toEqual(['haiku-hot', 'overflow-hot', 'mid'])
  expect(collapsed.hiddenCount).toBe(3)
  expect(collapsed.hiddenPeakPct).toBe(30) // failed-one at 30%; no summed tokens!
  expect(collapsed.completedCount).toBe(2)
  expect(collapsed.returnedToMainTokens).toBe(3_200) // excludes reportTo: 'mid'

  // Expanded view shows all 6 non-completed items in deterministic bucket order (hot>=70, active, failed, idle)
  const expanded = deriveSubagentsView([lowActive, idleMate, failed, midActive, hotHaiku, overflowHot], now, true)
  expect(expanded.items.map(r => r.id)).toEqual(['haiku-hot', 'overflow-hot', 'mid', 'low', 'failed-one', 'mate-idle'])
  const mateRow = expanded.items.find(r => r.id === 'mate-idle')!
  expect(mateRow.noMetrics).toBe(true)
  expect(mateRow.pct).toBeNull()

  // Nesting: depth-1 child under visible parent, depth>=2 flattened to depth 1, orphan promoted to depth 0
  const parent = makeAgent({ id: 'p', tokens: 120_000, window: 200_000, startedAt: 1_000_000 })
  const child = makeAgent({ id: 'c', parentId: 'p', tokens: 60_000, window: 200_000, startedAt: 1_001_000 })
  const grandchild = makeAgent({ id: 'g', parentId: 'c', tokens: 20_000, window: 200_000, startedAt: 1_002_000 })
  const orphan = makeAgent({ id: 'o', parentId: 'done-1', tokens: 40_000, window: 200_000, startedAt: 1_003_000 })
  const nested = deriveSubagentsView([grandchild, orphan, child, parent, doneMain], now, true)
  expect(nested.items.map(r => [r.id, r.depth])).toEqual([
    ['p', 0],
    ['c', 1],
    ['g', 1],
    ['o', 0],
  ])

  // Fork baseTokens delta & Last 80s rate (never /turn or turns left)
  const forkAgent = makeAgent({
    id: 'fork-1',
    isFork: true,
    baseTokens: 84_000,
    tokens: 132_000,
    window: 200_000,
    samples: [100_000, 105_000, 110_000, 115_000],
  })
  const paneData: PaneData = {
    live: { snapshot: toSnapshot(usage.context, 'summary', now), delta: 0, last: null, history: [], eaters: [], lastReply: null, warned: { cold: false, quality: false }, stats: { peak: 84_000, compactions: 0, colds: 0 }, scale: 1, exactAt: null, memo: { summaries: [] }, fresh: false, seed: null },
    expanded: false,
    storage: false,
    compacting: false,
    guards: [],
    picker: { state: 'closed' },
    now,
    columns: 60,
    quality: 400_000,
    cacheEnd: null,
  }
  const fv = deriveAgentFocusView(forkAgent, paneData, 'terminal')
  expect(fv.forkDelta).toBe(48_000)
  expect(fv.inheritedTokens).toBe(84_000)
  expect(fv.ownWorkTokens).toBe(48_000)
  expect(fv.ratePerMin).toBe(60_000)
  expect(fv.rateText).toBe('+60.0k/min')
  expect(fv.rateText).not.toContain('/turn')
  expect(fv.rateText).not.toContain('turns left')

  // Main nextStep prioritizes subagent >= 80% when Main itself is below 80%
  const mainView = derivePaneView({ ...paneData, agents: [hotHaiku] }, 'terminal')
  expect(mainView.nextStep?.press).toBe('inspectHotAgent')
  expect(mainView.nextStep?.text).toContain('haiku-hot at 80% of 200.0k')
})

test('Subagents 3: dual-surface rendering (Main tray, Agent defs rename, zero-state, inline/widget/storage gating, Strip)', async ($, on) => {
  const { clock } = engine(on)
  await $.session.start(START)
  await clock.settle()
  const ui = { Box: 'Box', Text: 'Text', Button: 'Button', Svg: 'Svg' } as unknown as Parameters<typeof drawPane>[0]

  const snapWithCustomAgents = toSnapshot(
    {
      ...usage.context,
      breakdown: {
        ...usage.context.breakdown!,
        categories: [
          ...usage.context.breakdown!.categories,
          { name: 'Custom agents', tokens: 2_500, color: 'suggestion', isDeferred: false, kind: 'used' },
        ],
      },
    },
    'summary',
    1_000_000,
  )
  const baseData: PaneData = {
    live: { snapshot: snapWithCustomAgents, delta: 0, last: null, history: [], eaters: [], lastReply: null, warned: { cold: false, quality: false }, stats: { peak: 84_000, compactions: 0, colds: 0 }, scale: 1, exactAt: null, memo: { summaries: [] }, fresh: false, seed: null },
    expanded: false,
    storage: false,
    compacting: false,
    guards: [],
    picker: { state: 'closed' },
    now: 1_010_000,
    columns: 60,
    quality: 400_000,
    cacheEnd: null,
  }
  const noopActions = {
    compact: () => undefined,
    handoff: () => undefined,
    guard: () => undefined,
    toggleExpanded: () => undefined,
    toggleStorage: () => undefined,
    exact: () => undefined,
    resume: () => undefined,
    pick: () => undefined,
    cycleAgent: () => undefined,
    inspectAgent: () => undefined,
    backToMain: () => undefined,
  }

  // 1. Zero-state: Agent defs rename present, Subagent runs and 'a: agents' absent
  const zeroTerm = JSON.stringify(drawPane(ui, baseData, noopActions))
  expect(zeroTerm).toContain('Agent defs')
  expect(zeroTerm).not.toContain('Subagent runs')
  expect(zeroTerm).not.toContain('"agents"')

  const zeroWeb = JSON.stringify(drawWebPane(ui, { ...baseData, desktop: true, surface: 'desktop' }, noopActions))
  expect(zeroWeb).toContain('Agent defs')
  expect(zeroWeb).not.toContain('Subagent runs')

  // 2. Active subagent in Main View on Terminal & Desktop, plus inline/widget/storage gating
  const forkHot = makeAgent({
    id: 'review-pay',
    name: 'review-pay',
    model: 'sonnet',
    isFork: true,
    baseTokens: 248_000,
    tokens: 336_000,
    window: 400_000,
    samples: [260_000, 290_000, 336_000],
  })
  const mateNoMetrics = makeAgent({ id: 'pane-mate', name: 'pane-mate', kind: 'in_process_teammate', phase: 'idle', tokens: 0, model: undefined, window: undefined })
  const withAgents: PaneData = { ...baseData, agents: [forkHot, mateNoMetrics] }

  const termDrawn = JSON.stringify(drawPane(ui, { ...withAgents, placement: 'dock' }, noopActions))
  expect(termDrawn).toContain('Subagent runs')
  expect(termDrawn).toContain('review-pay')
  expect(termDrawn).toContain('fork +88.0k')
  expect(termDrawn).toContain('external pane · no metrics')
  expect(termDrawn).toContain('agents')

  const webDrawn = JSON.stringify(drawWebPane(ui, { ...withAgents, desktop: true, surface: 'desktop', placement: 'dock' }, noopActions))
  expect(webDrawn).toContain('Subagent runs')
  expect(webDrawn).toContain('Inspect')
  expect(webDrawn).toContain('fork +88.0k')
  expect(webDrawn).toContain('external pane · no metrics')

  // Gating: inline collapsed shows 1-line summary; widget omits subagent rows; storage omits subagent rows
  const inlineTerm = JSON.stringify(drawPane(ui, { ...withAgents, placement: 'inline', expanded: false }, noopActions))
  expect(inlineTerm).toContain('Subagent runs: ')
  expect(inlineTerm).toContain('1 active')
  expect(inlineTerm).not.toContain('fork +88.0k')

  const widgetWeb = JSON.stringify(drawWebPane(ui, { ...withAgents, desktop: true, surface: 'desktop', placement: 'widget' }, noopActions))
  expect(widgetWeb).not.toContain('Subagent runs')

  const storageTerm = JSON.stringify(drawPane(ui, { ...withAgents, storage: true }, noopActions))
  expect(storageTerm).not.toContain('Subagent runs')

  // Strip in Main mode: shows hot-agent pill ONLY when hotAgent (>=80%) or failed
  const stripCool = JSON.stringify(
    drawStrip(
      ui,
      {
        snapshot: snapWithCustomAgents,
        delta: 0,
        compacting: false,
        paneOpen: false,
        quality: 400_000,
        columns: 120,
        surface: 'desktop',
        isRunning: false,
        now: 1_010_000,
        agents: [makeAgent({ id: 'cool', tokens: 40_000, window: 200_000 })],
      },
      { details: () => undefined, compact: () => undefined },
    ),
  )
  expect(stripCool).not.toContain('agent')

  const stripHot = JSON.stringify(
    drawStrip(
      ui,
      {
        snapshot: snapWithCustomAgents,
        delta: 0,
        compacting: false,
        paneOpen: false,
        quality: 400_000,
        columns: 120,
        surface: 'desktop',
        isRunning: false,
        now: 1_010_000,
        agents: [forkHot],
      },
      { details: () => undefined, compact: () => undefined },
    ),
  )
  expect(stripHot).toContain('1 agent · 84% own')
})

test('Subagents 4: view.agentId auto-switches Pane & Strip, wrapUp safety, isolated guard & spill, and prompt/session lifecycle', async ($, on) => {
  resetSpillState()
  const storeMem = new Map<string, unknown>()
  const views: ({ agentId?: string } | undefined)[] = []
  const sent: { to: unknown; text: string }[] = []
  const subMessages: Record<string, SessionMessage[]> = {
    'ag-hot': [
      { role: 'user', text: 'Inspect big log', toolUses: [] },
      {
        role: 'assistant',
        text: '',
        toolUses: [{ tool_use_id: 'sub-tu-1', tool: 'Read', input: { file_path: '/repo/huge-sub.log' }, text: 'z'.repeat(28_000) }],
      },
    ],
  }
  const agentListData = [
    {
      id: 'ag-hot',
      description: 'Review payments',
      type: 'Explore',
      status: 'running' as const,
      kind: 'local_agent' as const,
      taskStatus: 'running' as const,
      label: 'Reviewing payments',
      startTime: 1_000_000,
      cwd: '/tmp',
      model: 'claude-haiku-4-5',
      contextWindowSize: 200_000,
      tokenCount: 168_000,
      tokenSamples: [120_000, 140_000, 168_000],
      hasRow: true,
    },
    {
      id: 'ag-done',
      description: 'Finished worker',
      type: 'Explore',
      status: 'completed' as const,
      kind: 'local_agent' as const,
      taskStatus: 'completed' as const,
      label: 'Done',
      startTime: 1_000_000,
      cwd: '/tmp',
      model: 'claude-haiku-4-5',
      contextWindowSize: 200_000,
      tokenCount: 50_000,
      tokenSamples: [50_000],
      hasRow: true,
    },
  ]

  const panes: UiPane[] = []
  const toasts: string[] = []
  const clock = mock.clock(on, { now: 1_000_000 })
  on('session.start', (_$, e) => ({ cwd: e.cwd }))
  on('session.cwd', () => ({ value: START.cwd }))
  on('session.measure', (_$, e) => ({ changed: e.changed }))
  on('session.end', (_$, e) => ({ sessionId: e.sessionId }))
  on('turn.complete', (_$, e) => ({ text: e.answer, usage: e.usage }))
  on('turn.start', (_$, e) => ({ turnId: e.turnId }))
  on('turn.step', async function* (_$, e) {
    const reply = { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, model: 'claude-opus-5-5' }
    return { turnId: e.turnId, index: e.index, answer: '', toolUses: [], stopReason: 'tool_use' as const, usage: reply }
  })
  on('command.register', () => ({ value: { command: 'side-context' } }))
  on('session.usage', () => ({ value: usage }))
  on('ui.toast', (_$, e) => {
    toasts.push(e.text)
    return { value: undefined }
  })
  on('ui.panes', () => ({ value: panes }))
  on('ui.open', (_$, e) => {
    if (!panes.some(p => p.id === e.id)) panes.push({ id: e.id, title: e.title ?? e.id, isShown: true, isFocused: false, isPlaced: true })
    return { value: { isPlaced: true } }
  })
  on('ui.close', (_$, e) => {
    const i = panes.findIndex(p => p.id === e.id)
    if (i >= 0) panes.splice(i, 1)
    return { value: undefined }
  })
  on('store.get', (_$, e) => ({ value: storeMem.get(e.key) }))
  on('store.set', (_$, e) => {
    storeMem.set(e.key, e.value)
    return { value: undefined }
  })
  on('store.delete', (_$, e) => {
    storeMem.delete(e.key)
    return { value: undefined }
  })
  on('fs.exists', () => ({ value: true }))
  on('fs.write', () => ({ value: undefined }))
  on('tool.run', { tool: 'Bash' }, () => ({
    result: { stdout: `${'line filler text\n'.repeat(8000)}`, stderr: '', interrupted: false },
  }) as never)
  on('agent.spawn', (_$, e) => ({ model: e.model ?? 'claude-haiku-4-5', agentId: e.name === 'done' ? 'ag-done' : 'ag-hot' }))
  on('agent.list', () => ({ value: agentListData }))
  on('agent.report', (_$, e) => ({ text: e.text }))
  on('session.messages', (_$, e) => {
    const id = (e as { agentId?: string } | undefined)?.agentId
    return { value: id ? (subMessages[id] ?? []) : transcript }
  })
  on('ui.view', (_$, e) => {
    views.push(e)
    return { value: {} }
  })
  on('session.send', (_$, e) => {
    sent.push({ to: e.to, text: e.text })
    return { isDelivered: true }
  })
  on('prompt.submit', (_$, e) => ({ text: e.text }))
  on('ui.render', { component: 'AbovePrompt' }, () => ({ type: 'Box', props: {}, children: [] }) as never)

  await $.session.start({ ...START, surface: 'desktop' })
  await clock.settle()

  // Spawn ag-hot and ag-done, run a spill inside ag-hot
  await $.agent.spawn({ prompt: 'Check payments', description: 'Review payments', subagentType: 'Explore', model: 'haiku', name: 'ag-hot', background: true, fork: false } as never)
  await $.agent.spawn({ prompt: 'Quick check', description: 'Finished worker', subagentType: 'Explore', model: 'haiku', name: 'done', background: true, fork: false } as never)
  await $.turn.complete({ answer: 'Done', turnId: 't-done', agentId: 'ag-done', reason: 'answer' } as never)
  await $.agent.report({ agentId: 'ag-done', subagentType: 'Explore', status: 'completed', text: 'x'.repeat(800), provider: { plugin: 'engine', tier: 'core' } } as never)
  await $.tool.run({ tool: 'Bash', command: 'dump', tool_use_id: 'sp-ag-1', agentId: 'ag-hot' } as never)
  await clock.settle()

  // Mount AbovePrompt first (as on desktop) so 5s active-only poller is enabled
  const band = await $.ui.mount({
    plugin: 'cc-side-context',
    surface: 'desktop',
    component: 'AbovePrompt',
    props: { hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 4, bodyColumns: 120, scroll: { offset: 0, bodyRows: 4 }, view: { agentId: 'ag-hot' } } as never,
  })
  await clock.settle()

  // 5s active-only poller reconciles window & samples from agent.list()
  await clock.advance(5_100)
  await clock.settle()

  // Mounting Pane with view: { agentId: 'ag-hot' } auto-switches to Agent Focus View
  const pane = await $.ui.mount({
    plugin: 'cc-side-context',
    surface: 'desktop',
    component: 'Pane',
    requestId: PANE,
    props: { title: 'Context', isFocused: true, bodyColumns: 56, placement: 'dock', view: { agentId: 'ag-hot' } } as never,
  })
  await clock.settle()

  const paneDrawn = JSON.stringify(await pane.drawn())
  expect(paneDrawn).toContain('ag-hot')
  expect(paneDrawn).toContain('84%')
  expect(paneDrawn).toContain('own window')
  expect(paneDrawn).toContain('200.0k')
  expect(paneDrawn).toContain('Last 80s')
  expect(paneDrawn).toContain('Other scopes')
  expect(paneDrawn).toContain('huge-sub.log')
  expect(paneDrawn).toContain('Firewall: 1 spilled')
  // Hides Main-only buttons
  expect(paneDrawn).not.toContain('"compact"')
  expect(paneDrawn).not.toContain('"handoff"')
  expect(paneDrawn).not.toContain('"exact"')

  const stripDrawn = JSON.stringify(await band.drawn())
  expect(stripDrawn).toContain('ag-hot')
  expect(stripDrawn).toContain('84%')
  expect(stripDrawn).toContain('Wrap up')
  expect(stripDrawn).toContain('← Main')

  // Guard action in Agent Focus View saves project-wide guard WITHOUT polluting Main's EaterIndex
  await pane.press({ key: 'guard' })
  await clock.settle()
  const savedGuards = storeMem.get('guards:/tmp') as { key: string }[] | undefined
  expect(savedGuards?.some(g => g.key === '/repo/huge-sub.log')).toBe(true)
  await pane.unmount()

  const mainPane = await $.ui.mount({
    plugin: 'cc-side-context',
    surface: 'desktop',
    component: 'Pane',
    requestId: PANE,
    props: { title: 'Context', isFocused: false, bodyColumns: 56, placement: 'dock', view: {} } as never,
  })
  await clock.settle()
  const mainDrawn = JSON.stringify(await mainPane.drawn())
  expect(mainDrawn).not.toContain('huge-sub.log')
  expect(mainDrawn).toContain('1 done')
  await mainPane.unmount()

  // Switch back to ag-hot, test Wrap up on active agent calls $.session.send once
  const paneFocus2 = await $.ui.mount({
    plugin: 'cc-side-context',
    surface: 'desktop',
    component: 'Pane',
    requestId: PANE,
    props: { title: 'Context', isFocused: true, bodyColumns: 56, placement: 'dock', view: { agentId: 'ag-hot' } } as never,
  })
  await clock.settle()
  await paneFocus2.press({ key: 'wrapUp' })
  await clock.settle()
  expect(sent).toHaveLength(1)
  expect(sent[0]?.to).toBe('ag-hot')

  // Back to Main button calls $.ui.view({})
  await paneFocus2.press({ key: 'back-main' })
  await clock.settle()
  expect(views.some(v => v && v.agentId === undefined)).toBe(true)
  await paneFocus2.unmount()

  // Wrap up is blocked on completed/failed agent (avoids accidental resume from disk!)
  const sentBefore = sent.length
  const donePane = await $.ui.mount({
    plugin: 'cc-side-context',
    surface: 'desktop',
    component: 'Pane',
    requestId: PANE,
    props: { title: 'Context', isFocused: true, bodyColumns: 56, placement: 'dock', view: { agentId: 'ag-done' } } as never,
  })
  await clock.settle()
  expect(JSON.stringify(await donePane.drawn())).not.toContain('"wrapUp"')
  await donePane.unmount()

  // Calling wrapUpAgent directly on completed/failed agent toasts 'Subagent already finished' without $.session.send
  const directToasts: string[] = []
  let directSendCalled = false
  const fakeAgentsDeps = {
    after: () => ({ cancel: () => undefined }),
    getAgents: async () => [makeAgent({ id: 'ag-done', phase: 'completed' }), makeAgent({ id: 'ag-fail', phase: 'failed' })],
    setAgents: async () => undefined,
    getSelectedAgentId: async () => null,
    setSelectedAgentId: async () => undefined,
    setAgentGuardTargetIdx: async () => undefined,
    setAgentExpanded: async () => undefined,
  }
  const fakeUiEngine = {
    ui: { toast: (t: string) => directToasts.push(t) },
    session: {
      send: async () => {
        directSendCalled = true
        return { isDelivered: true }
      },
    },
  } as never
  expect(await wrapUpAgent(fakeUiEngine, 'ag-done', fakeAgentsDeps)).toBe(false)
  expect(await wrapUpAgent(fakeUiEngine, 'ag-fail', fakeAgentsDeps)).toBe(false)
  expect(directSendCalled).toBe(false)
  expect(directToasts).toEqual(['Subagent already finished', 'Subagent already finished'])
  expect(sent.length).toBe(sentBefore)

  // prompt.submit retains finished subagents for the collapsible tray and resets fold to 'auto'
  await $.prompt.submit({ text: 'next turn', wait: false, origin: { kind: 'user' } } as never)
  await clock.settle()
  const afterPromptPane = await $.ui.mount({
    plugin: 'cc-side-context',
    surface: 'desktop',
    component: 'Pane',
    requestId: PANE,
    props: { title: 'Context', isFocused: false, bodyColumns: 56, placement: 'dock', view: {} } as never,
  })
  await clock.settle()
  const afterPromptDrawn = JSON.stringify(await afterPromptPane.drawn())
  expect(afterPromptDrawn).toContain('ag-hot')
  expect(afterPromptDrawn).toContain('1 done')
  await afterPromptPane.unmount()

  // session.end(clear) resets all agent state
  await $.session.end({ reason: 'clear', sessionId: 's1' } as never)
  await clock.settle()
  const afterClearPane = await $.ui.mount({
    plugin: 'cc-side-context',
    surface: 'desktop',
    component: 'Pane',
    requestId: PANE,
    props: { title: 'Context', isFocused: false, bodyColumns: 56, placement: 'dock', view: {} } as never,
  })
  await clock.settle()
  expect(JSON.stringify(await afterClearPane.drawn())).not.toContain('Subagent runs')
  await afterClearPane.unmount()
  expect(toasts.length).toBeGreaterThanOrEqual(0)

  await band.unmount()
  resetSpillState()
})

test('Subagents 5: guards.ts denied retry key scopes by agentId & spill.ts spillsForAgent isolates by agentId', async ($, on) => {
  resetSpillState()
  const storeMem = new Map<string, unknown>([
    ['guards:/tmp', [{ tool: 'Read', key: '/repo/big.ts', label: 'big.ts', tokens: 12_000, at: 1_000_000, source: 'local' }]],
  ])
  const { clock } = engine(on, usage, () => transcript)
  on('store.get', (_$, e) => ({ value: storeMem.get(e.key) }))
  on('store.set', (_$, e) => {
    storeMem.set(e.key, e.value)
    return { value: undefined }
  })
  on('fs.stat', () => ({ value: { size: 48_000, kind: 'file', mtimeMs: 0, isLink: false } }))
  on('fs.read', () => ({ value: 'x'.repeat(48_000) }))
  on('fs.exists', () => ({ value: true }))
  on('fs.write', () => ({ value: undefined }))
  on('tool.call', { tool: 'Read' }, () => ({ result: { file: { content: 'ok' } } }) as never)

  await $.session.start(START)
  await clock.settle()

  // Parallel subagents ag-1 and ag-2 each get their own 1-shot denial for Read /repo/big.ts
  const d1 = (await $.tool.call({ tool: 'Read', file_path: '/repo/big.ts', agentId: 'ag-1' } as never)) as { deny?: string }
  const d2 = (await $.tool.call({ tool: 'Read', file_path: '/repo/big.ts', agentId: 'ag-2' } as never)) as { deny?: string }
  expect(d1.deny).toBeDefined()
  expect(d2.deny).toBeDefined()

  // Retries pass independently for each agent
  const r1 = (await $.tool.call({ tool: 'Read', file_path: '/repo/big.ts', agentId: 'ag-1' } as never)) as { deny?: string }
  const r2 = (await $.tool.call({ tool: 'Read', file_path: '/repo/big.ts', agentId: 'ag-2' } as never)) as { deny?: string }
  expect(r1.deny).toBeUndefined()
  expect(r2.deny).toBeUndefined()

  // Spill records track agentId and spillsForAgent isolates per-agent totals
  const fakeSpillEngine = {
    clock: { now: async () => 1_000_000 },
    env: { get: async () => undefined },
    session: { cwd: async () => '/tmp', redact: async (t: string) => t },
    fs: { exists: async () => true, write: async () => undefined },
    process: { run: async () => ({ stdout: '', stderr: '', exitCode: 0, isStdoutTruncated: false, isStderrTruncated: false }) },
    store: { get: async () => undefined, set: async () => undefined },
    ui: { toast: () => undefined },
  } as never
  const bigOut = { result: { stdout: `${'line filler text\n'.repeat(8000)}`, stderr: '', interrupted: false } }
  await maybeSpillResult(fakeSpillEngine, 'Bash', { tool_use_id: 'sp-1', tool: 'Bash', agentId: 'ag-1' }, bigOut, 20_000)
  await maybeSpillResult(fakeSpillEngine, 'Bash', { tool_use_id: 'sp-2', tool: 'Bash', agentId: 'ag-2' }, bigOut, 20_000)
  const s1 = spillsForAgent('ag-1')
  const s2 = spillsForAgent('ag-2')
  expect(s1.count).toBe(1)
  expect(s1.savedTokens).toBeGreaterThan(0)
  expect(s2.count).toBe(1)
  expect(s2.savedTokens).toBeGreaterThan(0)
  expect(spillsForAgent('ag-none')).toEqual({ count: 0, savedTokens: 0 })

  resetSpillState()
  expect(spillsForAgent('ag-1')).toEqual({ count: 0, savedTokens: 0 })
})

test('Subagents 6: collapsible finished-subagents tray above Plan usage (Desktop & Terminal)', async ($, on) => {
  const panes: UiPane[] = []
  const clock = mock.clock(on, { now: 1_000_000 })
  on('session.start', (_$, e) => ({ cwd: e.cwd }))
  on('session.cwd', () => ({ value: START.cwd }))
  on('session.measure', (_$, e) => ({ changed: e.changed }))
  on('session.end', (_$, e) => ({ sessionId: e.sessionId }))
  on('turn.complete', (_$, e) => ({ text: e.answer, usage: e.usage }))
  on('turn.start', (_$, e) => ({ turnId: e.turnId }))
  on('command.register', () => ({ value: { command: 'side-context' } }))
  on('session.usage', () => ({ value: usage }))
  on('session.messages', () => ({ value: transcript }))
  on('ui.toast', () => ({ value: undefined }))
  on('ui.panes', () => ({ value: panes }))
  on('ui.open', (_$, e) => {
    if (!panes.some(p => p.id === e.id)) panes.push({ id: e.id, title: e.title ?? e.id, isShown: true, isFocused: false, isPlaced: true })
    return { value: { isPlaced: true } }
  })
  on('ui.close', (_$, e) => {
    const i = panes.findIndex(p => p.id === e.id)
    if (i >= 0) panes.splice(i, 1)
    return { value: undefined }
  })
  on('agent.report', (_$, e) => ({ text: e.text }))
  on('prompt.submit', (_$, e) => ({ text: e.text }))
  const ui = { Box: 'Box', Text: 'Text', Button: 'Button', Svg: 'Svg' } as unknown as Parameters<typeof drawPane>[0]
  const snapWithLimits: Snapshot = {
    ...toSnapshot(usage.context, 'summary', 1_000_000),
    limits: [
      { kind: 'five_hour', percent: 42 },
      { kind: 'seven_day', percent: 61 },
    ],
  }
  const done1 = makeAgent({
    id: 'done-1',
    name: 'audit-api',
    type: 'Explore',
    model: 'haiku',
    phase: 'completed',
    tokens: 48_000,
    window: 200_000,
    reportTokens: 6_200,
    reportTo: 'main',
    startedAt: 990_000,
    endedAt: 1_000_000,
  })
  const base: PaneData = {
    live: { snapshot: snapWithLimits, delta: 0, last: null, history: [], eaters: [], lastReply: null, warned: { cold: false, quality: false }, stats: { peak: 84_000, compactions: 0, colds: 0 }, scale: 1, exactAt: null, memo: { summaries: [] }, fresh: false, seed: null },
    expanded: false,
    storage: false,
    compacting: false,
    guards: [],
    picker: { state: 'closed' },
    now: 1_010_000,
    columns: 56,
    quality: 400_000,
    cacheEnd: null,
    agents: [done1],
  }
  const toggled: boolean[] = []
  const actions = {
    compact: () => undefined,
    handoff: () => undefined,
    guard: () => undefined,
    toggleExpanded: () => undefined,
    toggleStorage: () => undefined,
    exact: () => undefined,
    resume: () => undefined,
    pick: () => undefined,
    inspectAgent: () => undefined,
    cycleAgent: () => undefined,
    toggleSubagentsFold: (open: boolean) => toggled.push(open),
  }

  // Helper sanity
  expect(isSubagentsTrayOpen('auto', 0)).toBe(false)
  expect(isSubagentsTrayOpen('auto', 1)).toBe(true)
  expect(isSubagentsTrayOpen('open', 0)).toBe(true)
  expect(isSubagentsTrayOpen('closed', 2)).toBe(false)
  expect(formatAgentContextTag({ tokens: 0, window: 200_000 })).toBeNull()
  expect(formatAgentContextTag({ tokens: 36_000, window: 200_000 })).toBe('18% · 36.0k/200.0k')
  expect(
    formatAgentContextTag({ tokens: 336_000, window: 400_000, isFork: true, baseTokens: 248_000, phase: 'completed', reportTokens: 4_200 }),
  ).toBe('84% · 336.0k/400.0k · fork +88.0k · →+4.2k')
  expect(formatAgentContextTag({ tokens: 36_000 })).toBe('~36.0k')

  // Desktop: default 'auto' with 0 active is collapsed directly above Plan usage
  const deskCollapsed = JSON.stringify(drawWebPane(ui, { ...base, desktop: true, surface: 'desktop', subagentsFold: 'auto' }, actions))
  expect(deskCollapsed).toContain('Subagent runs')
  expect(deskCollapsed).toContain('1 done')
  expect(deskCollapsed).toContain('Show')
  expect(deskCollapsed).not.toContain('audit-api')
  expect(deskCollapsed.indexOf('Subagent runs')).toBeGreaterThan(deskCollapsed.indexOf('Compact'))
  expect(deskCollapsed.indexOf('Subagent runs')).toBeLessThan(deskCollapsed.indexOf('Plan'))

  // Desktop: 'open' expands finished subagents with final tokens, return footprint, and Inspect button
  const deskOpen = JSON.stringify(drawWebPane(ui, { ...base, desktop: true, surface: 'desktop', subagentsFold: 'open' }, actions))
  expect(deskOpen).toContain('Hide')
  expect(deskOpen).toContain('audit-api')
  expect(deskOpen).toContain('48.0k/200.0k own')
  expect(deskOpen).toContain('→ +6.2k to main')
  expect(deskOpen).toContain('Inspect')
  expect(deskOpen.indexOf('audit-api')).toBeLessThan(deskOpen.indexOf('Plan'))

  // Terminal: default 'auto' collapsed shows compact bar with show toggle; 'open' renders card with finished rows
  const termCollapsed = JSON.stringify(drawPane(ui, { ...base, placement: 'dock', subagentsFold: 'auto' }, actions))
  expect(termCollapsed).toContain('Subagent runs: ')
  expect(termCollapsed).toContain('1 done')
  expect(termCollapsed).toContain('show')
  expect(termCollapsed).not.toContain('audit-api')

  const termOpen = JSON.stringify(drawPane(ui, { ...base, placement: 'dock', subagentsFold: 'open' }, actions))
  expect(termOpen).toContain('audit-api')
  expect(termOpen).toContain('48.0k/200.0k own')
  expect(termOpen).toContain('→ +6.2k to main')
  expect(termOpen).toContain('hide')

  // Interactive cycle: active open -> manual hide -> complete + prompt.submit retains finished & resets to collapsed -> new spawn auto-reopens
  const agentList: AgentInfo[] = []
  on('agent.list', () => ({ value: agentList }))
  let spawnSeq = 0
  on('agent.spawn', () => ({ model: 'haiku', agentId: ++spawnSeq === 1 ? 'ag-live' : 'ag-live-2' }))
  on('turn.step', async function* (_$, e) {
    const id = (e as { agentId?: string }).agentId
    return {
      turnId: e.turnId,
      index: e.index,
      answer: '',
      toolUses: [],
      stopReason: 'end_turn',
      usage: id ? { input_tokens: 20_000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 0, model: 'haiku' } : null,
    } as never
  })
  on('ui.render', { component: 'AbovePrompt' }, () => ({ type: 'Box', props: {}, children: [] }) as never)
  await $.session.start({ ...START, surface: 'desktop' })
  await clock.settle()
  const pane = await $.ui.mount({
    plugin: 'cc-side-context',
    surface: 'desktop',
    component: 'Pane',
    requestId: PANE,
    props: { title: 'Context', isFocused: false, bodyColumns: 56, placement: 'dock', view: {} } as never,
  })
  await $.agent.spawn({ prompt: 'Run task 1', description: 'Task one', subagentType: 'Explore', model: 'haiku', name: 'first-ag', background: true, fork: false } as never)
  await clock.settle()
  for await (const _ of $.turn.step({ turnId: 't1', index: 0, model: 'haiku', messageCount: 1, agentId: 'ag-live' })) {
    // pass
  }
  await clock.advance(350)
  await clock.settle()
  expect(JSON.stringify(await pane.drawn())).toContain('Hide')
  await pane.press({ key: 'toggle-subagents' })
  await clock.settle()
  expect(JSON.stringify(await pane.drawn())).toContain('Show')

  // Complete first-ag -> prompt.submit retains it in collapsed 'auto' mode
  await $.agent.report({ agentId: 'ag-live', subagentType: 'Explore', provider: { plugin: 'engine', tier: 'core' }, status: 'completed', text: 'Done report text here.' } as never)
  await clock.advance(350)
  await clock.settle()
  await $.prompt.submit({ text: 'next turn', wait: false, origin: { kind: 'user' } } as never)
  await clock.settle()
  const collapsedAfter = JSON.stringify(await pane.drawn())
  expect(collapsedAfter).toContain('Show')
  expect(collapsedAfter).toContain('1 done')
  expect(collapsedAfter).not.toContain('first-ag')

  // User clicks Show to inspect finished subagent while idle
  await pane.press({ key: 'toggle-subagents' })
  await clock.settle()
  const expandedAfter = JSON.stringify(await pane.drawn())
  expect(expandedAfter).toContain('Hide')
  expect(expandedAfter).toContain('first-ag')

  // User manually hides tray, then a new subagent spawns -> auto-reopens!
  await pane.press({ key: 'toggle-subagents' })
  await clock.settle()
  expect(JSON.stringify(await pane.drawn())).toContain('Show')
  await $.agent.spawn({ prompt: 'Run task 2', description: 'Task two', subagentType: 'Explore', model: 'haiku', name: 'second-ag', background: true, fork: false } as never)
  for await (const _ of $.turn.step({ turnId: 't2', index: 0, model: 'haiku', messageCount: 1, agentId: 'ag-live-2' })) {
    // pass
  }
  await clock.advance(350)
  await clock.settle()
  expect(JSON.stringify(await pane.drawn())).toContain('Hide')
  await pane.unmount()
  expect(toggled).toEqual([])
})

test('Subagents 7: AgentRow, subagent Spinner, and Terminal docked AbovePrompt in subagent view', async ($, on) => {
  const panes: UiPane[] = []
  const clock = mock.clock(on, { now: 1_000_000 })
  on('session.start', (_$, e) => ({ cwd: e.cwd }))
  on('session.cwd', () => ({ value: START.cwd }))
  on('session.measure', (_$, e) => ({ changed: e.changed }))
  on('session.end', (_$, e) => ({ sessionId: e.sessionId }))
  on('turn.complete', (_$, e) => ({ text: e.answer, usage: e.usage }))
  on('turn.start', (_$, e) => ({ turnId: e.turnId }))
  on('command.register', () => ({ value: { command: 'side-context' } }))
  on('session.usage', () => ({ value: usage }))
  on('session.messages', () => ({ value: transcript }))
  on('ui.toast', () => ({ value: undefined }))
  on('ui.panes', () => ({ value: panes }))
  on('ui.open', (_$, e) => {
    if (!panes.some(p => p.id === e.id)) panes.push({ id: e.id, title: e.title ?? e.id, isShown: true, isFocused: false, isPlaced: true })
    return { value: { isPlaced: true } }
  })
  on('ui.close', (_$, e) => {
    const i = panes.findIndex(p => p.id === e.id)
    if (i >= 0) panes.splice(i, 1)
    return { value: undefined }
  })
  const agentRowProps: { label: string; isHidden: boolean; body?: string }[] = []
  const spinnerProps: { suffix: string }[] = []
  on('agent.spawn', (_$, e) => ({ model: 'haiku', agentId: (e as { name?: string }).name === 'second' ? 'ag-2' : 'ag-row' }))
  on('turn.step', async function* (_$, e) {
    const id = (e as { agentId?: string }).agentId
    const u =
      id === 'ag-row'
        ? { input_tokens: 30_000, cache_read_input_tokens: 6_000, cache_creation_input_tokens: 0, output_tokens: 0, model: 'haiku' }
        : { input_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 0, model: 'haiku' }
    return { turnId: 't1', index: 0, answer: '', toolUses: [], stopReason: 'end_turn', usage: u } as never
  })
  on('ui.render', { component: 'AgentRow' }, (_$, e) => {
    agentRowProps.push({ label: e.props.label, isHidden: e.props.isHidden, body: e.props.body })
    return { type: 'Box', props: {}, children: [] } as never
  })
  on('ui.render', { component: 'Spinner' }, (_$, e) => {
    spinnerProps.push({ suffix: e.props.suffix })
    return { type: 'Box', props: {}, children: [] } as never
  })
  on('ui.render', { component: 'AbovePrompt' }, () => ({ type: 'Box', props: {}, children: [] }) as never)

  await $.session.start({ ...START, surface: 'terminal' })
  await clock.settle()
  await $.agent.spawn({ prompt: 'Inspect', description: 'Row test', subagentType: 'Explore', model: 'haiku', name: 'row-ag', background: true, fork: false } as never)
  for await (const _ of $.turn.step({ turnId: 't1', index: 0, model: 'haiku', messageCount: 1, agentId: 'ag-row' })) {
    // pass
  }
  await clock.advance(350)
  await clock.settle()

  // AgentRow with metrics gets [18% · 36k/200k] prepended, idempotently, without touching body/isHidden
  const rowActive = await $.ui.mount({
    plugin: 'cc-side-context',
    surface: 'desktop',
    component: 'AgentRow',
    requestId: 'ag-row',
    props: {
      id: 'ag-row',
      description: 'Row test',
      type: 'Explore',
      status: 'running',
      kind: 'local_agent',
      taskStatus: 'running',
      label: 'Scanning files',
      startTime: 1_000_000,
      cwd: '/tmp',
      tokenCount: 36_000,
      contextWindowSize: 200_000,
      tokenSamples: [10_000, 36_000],
      hasRow: true,
      rowIds: ['ag-row'],
      isHidden: false,
    } as never,
  })
  await rowActive.unmount()
  expect(agentRowProps[0]).toEqual({ label: '[18% · 36.0k/200.0k] Scanning files', isHidden: false, body: undefined })

  // Idempotent when label already starts with the tag
  const rowAgain = await $.ui.mount({
    plugin: 'cc-side-context',
    surface: 'desktop',
    component: 'AgentRow',
    requestId: 'ag-row',
    props: {
      id: 'ag-row',
      description: 'Row test',
      type: 'Explore',
      status: 'running',
      kind: 'local_agent',
      taskStatus: 'running',
      label: '[18% · 36.0k/200.0k] Scanning files',
      startTime: 1_000_000,
      cwd: '/tmp',
      tokenCount: 36_000,
      contextWindowSize: 200_000,
      tokenSamples: [10_000, 36_000],
      hasRow: true,
      rowIds: ['ag-row'],
      isHidden: false,
    } as never,
  })
  await rowAgain.unmount()
  expect(agentRowProps[1]?.label).toBe('[18% · 36.0k/200.0k] Scanning files')

  // External-pane / 0-token teammate is untouched
  const rowEmpty = await $.ui.mount({
    plugin: 'cc-side-context',
    surface: 'desktop',
    component: 'AgentRow',
    requestId: 'ext-mate',
    props: {
      id: 'ext-mate',
      description: 'External teammate',
      type: 'teammate',
      status: 'idle',
      kind: 'in_process_teammate',
      taskStatus: 'running',
      label: 'Waiting in pane',
      startTime: 1_000_000,
      cwd: '/tmp',
      tokenCount: 0,
      tokenSamples: [],
      hasRow: true,
      rowIds: ['ext-mate'],
      isHidden: false,
    } as never,
  })
  await rowEmpty.unmount()
  expect(agentRowProps[2]?.label).toBe('Waiting in pane')

  // Spinner for tracked subagent appends context suffix; Main spinner stays untouched
  const subSpin = await $.ui.mount({
    plugin: 'cc-side-context',
    surface: 'desktop',
    component: 'Spinner',
    requestId: 'ag-row',
    props: { word: 'Working', message: null, suffix: '…', mode: 'thinking' } as never,
  })
  await subSpin.unmount()
  expect(spinnerProps[0]?.suffix).toBe('… · ~36.0k')

  const mainSpin = await $.ui.mount({
    plugin: 'cc-side-context',
    surface: 'desktop',
    component: 'Spinner',
    requestId: 'main-spinner',
    props: { word: 'Thinking', message: null, suffix: '…', mode: 'thinking' } as never,
  })
  await mainSpin.unmount()
  expect(spinnerProps[1]?.suffix).toBe('…')

  // Terminal with docked Pane open: Main AbovePrompt stays hidden, subagent view AbovePrompt renders!
  const mainBand = await $.ui.mount({
    plugin: 'cc-side-context',
    surface: 'terminal',
    component: 'AbovePrompt',
    props: { hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 4, bodyColumns: 100, scroll: { bodyRows: 4, contentRows: 1, offset: 0 }, view: {} } as never,
  })
  await clock.settle()
  expect(JSON.stringify(await mainBand.drawn())).not.toContain('Healthy')
  await mainBand.unmount()

  const subBand = await $.ui.mount({
    plugin: 'cc-side-context',
    surface: 'terminal',
    component: 'AbovePrompt',
    props: { hasSurvey: false, isCollapsed: false, isWorking: true, maxRows: 4, bodyColumns: 100, scroll: { bodyRows: 4, contentRows: 1, offset: 0 }, view: { agentId: 'ag-row' } } as never,
  })
  await clock.settle()
  const subBandDrawn = JSON.stringify(await subBand.drawn())
  expect(subBandDrawn).toContain('row-ag')
  expect(subBandDrawn).toContain('"label":"main"')
  expect(subBandDrawn).toContain('36.0k used')
  await subBand.unmount()
})
