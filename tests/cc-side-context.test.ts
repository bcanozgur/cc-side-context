import { expect, mock, test } from 'claude-code/testing'
import type { On, SessionMessage, SessionUsage, UiPane } from 'claude-code'
import type { TestBody } from 'claude-code/testing'

import { EaterIndex, GUARD_TTL, agoOf, bashKey, commandOf, eatersOf, estimate, fitWidth, guardHit, projectSlug, targetOf, titleOf, widthOf } from '../hooks/analysis'
import { shownEaters } from '../hooks/pane'
import { meterSource, unfollowOffset } from '../hooks/pane-web'
import { autoCompactNote, cacheEndOf, isStaleBreakdown, pinOf, setupOf, wholeOf, windowOf } from '../hooks/register'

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
const engine = (on: On, current: SessionUsage = usage, messages: () => SessionMessage[] = () => transcript, readUsage?: () => SessionUsage) => {
  const panes: UiPane[] = []
  const toasts: string[] = []
  const breakdowns: (string | undefined)[] = []
  const clock = mock.clock(on, { now: 1_000_000 })
  on('session.start', (_$, e) => ({ cwd: e.cwd }))
  on('session.cwd', () => ({ value: START.cwd }))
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
    expect(drawn).toContain('83.0k left')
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
      expect(drawn).toContain('may be large')
      expect(drawn).toContain('Disable unused plugins in /plugin')
    } else {
      // laid out by the page at the slot's width, never in counted cells
      expect(drawn).toContain('"width":"100%"')
      expect(drawn).toContain('"minWidth":0')
      // the verdict, a meter over the whole window with the limit marked on it
      expect(drawn).toContain('Filling up')
      // led by its share of the limit the advice is read from, not of the window
      expect(drawn).toContain('["50%"]')
      expect(drawn).toContain('[" of 167k"]')
      expect(drawn).toContain('"type":"Svg"')
      expect(drawn).toContain('42% of the 200.0k window in use, auto-compact marked at 167.0k')
      expect(drawn).toContain('84.0k used')
      expect(drawn).toContain(' before the 167.0k auto-compact')
      // every part in a colour of its own, the same on its dot and its stretch of the meter
      expect(drawn).toContain('#3fa877')
      expect(drawn).toContain('#d9a521')
      expect(drawn).toContain('#9a72d8')
      expect(drawn).not.toContain('"suggestion"')
      // one fact per row, with its share of what is in context
      expect(drawn).toContain('System prompt')
      expect(drawn).toContain('["84%"]')
      // an estimate neither flags a row nor gives a fix, nor takes the next
      // step: the count is a quiet button at the foot
      expect(drawn).not.toContain('Disable unused plugins in /plugin')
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
  expect(drawn).toContain('187.4k left')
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
  expect(drawn).toContain('["16%"]')
  expect(drawn).toContain('[" of 400k"]')
  // under it the room left first, then what the session has used
  expect(drawn).toContain('["336.0k left"]')
  expect(drawn).toContain('[" before the 400.0k quality limit"]')
  expect(drawn).toContain('["64.0k used"]')
  expect(drawn).toContain('6% of the 1.0M window in use, quality limit marked at 400.0k')
  // the mark sits 40% of the way along, on the lens's bar and the page's
  expect(drawn).toContain('x=\\"142.0\\" width=\\"4\\"')
  expect(drawn).toContain('"flexGrow":336,"minWidth":0,"height":"100%","backgroundColor":"#80808033"}}')
  expect(drawn).toContain('{"type":"Box","props":{"width":0,"flexGrow":400,"minWidth":0}},{"type":"Box","props":{"flexShrink":0,"width":0.35')
  // past the limit the track a shade fainter, then the buffer at the end
  expect(drawn).toContain('{"type":"Box","props":{"width":0,"flexGrow":33,"minWidth":0,"height":"100%","backgroundColor":"#5f6b7a"}}')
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
  expect(drawn).toContain('50.0k over')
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
  expect(drawn).toContain('370.0k left')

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
  expect(drawn).toContain('["83.0k left of 167k"]')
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
  expect(drawn).toContain('42% of the 200.0k window in use, limit at 167.0k')
  expect(drawn).toContain('>Free</tspan>')
  // its scale either side of it: 0 and the window
  const figure = (text: string) => `{"type":"Box","props":{"flexShrink":0},"children":[{"type":"Text","props":{"dimColor":true},"children":["${text}"]}]}`
  expect(drawn).toContain(`"alignItems":"center"},"children":[${figure('0')}`)
  expect(drawn).toContain(`${figure('200k')}]}`)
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
  expect(drawn).toContain('84.0k of 167.0k · 83.0k left')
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
  expect(drawn).toContain('82.4k left')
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
  expect(drawn).toContain('13.0k over')
  expect(drawn).not.toContain('quality limit')
  // the quality limit lies past auto-compact here: nothing to warn of
  expect(toasts.filter(t => t.includes('Context passed'))).toEqual([])

  const band = JSON.stringify(await (await strip($, 'desktop')).drawn())
  expect(band).toContain('95% of the 400.0k window in use, limit at 367.0k')
  expect(band).toContain('["13.0k over 367k"]')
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
  expect(page).toContain('"flexGrow":82.5,"minWidth":0,"height":"100%","backgroundColor":"#5f6b7a"')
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
  expect(drawn).toContain('183.0k left of 367k')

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
  expect(drawn).not.toContain('183.0k left')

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
  expect(drawn).toContain('307.0k left of 367k')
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
  expect(drawn).not.toContain('183.0k left')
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
