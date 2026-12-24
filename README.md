# cc-side-context

**See what is eating your Claude Code context, and fix it in one key.**

[![Claude Code mod](https://img.shields.io/badge/Claude_Code-mod-d97757)](https://code.claude.com/docs/en/plugins/mods/overview) [![Version](https://img.shields.io/badge/version-0.15.2-2c84db)](CHANGELOG.md) [![License: MIT](https://img.shields.io/badge/license-MIT-3fa877)](LICENSE)

A [Claude Code](https://claude.com/claude-code) mod with two parts. A live side pane shows which tool outputs fill your context window, when your prompt cache goes cold, and when a long conversation has started to lose track. A one-row strip above the prompt shows the same at a glance. When it is time to act, one key does it: compact while keeping your decisions, hand off to a fresh session, or guard the file that keeps eating your context.

<img src="docs/panes.png" alt="The cc-side-context pane in the terminal and in the Claude desktop app" width="760">

- **See which outputs fill the window.** `/context` says "Conversation 320k". The pane says `Read package-lock.json ×3  ~60k  19%`. A **Context growth** sparkline tracks `+X/turn` (and projects `~N turns to limit` within 25 turns of the limit), heavy tool results (5k+ tokens) get a quiet inline badge with a clickable **Guard** button, and fresh sessions with a large setup show a Turn-0 setup audit.
- **Stop first-hit blowouts automatically.** Oversized `Bash` (including Claude Code persisted outputs), `Grep`, `WebFetch`, and `mcp__*` outputs (`20k+` tokens by default) spill to disk (redacted in 64k line-bounded chunks, `0600`, gitignored, auto-pruned) and return a deterministic head + matched errors/warnings + tail preview with a clickable **Allow full next** escape hatch. `Read`, `Edit`, and `Write` are never intercepted.
- **Track subagent contexts live.** A collapsible **`Subagent runs`** tray above `Plan` usage stays closed when idle, auto-opens while subagents run, and retains finished runs across turns — showing each agent's fill against its own context window, fork `+delta`, and return-to-main footprint. Live `[pct% · tokens/window]` prefixes also appear in native `AgentRow` lists (`Background tasks` / terminal agent list) and active subagent spinners. Click **Inspect** (or press `a`) to open **Agent Focus View** with per-agent **Biggest outputs**, project-wide `x` Guard, and active-only `u` **Wrap up**.
- **Act on it in one key.** `c` compacts with a keep-list, `w` writes a git-aware (and branch-scoped) handoff note with inline one-click fresh session rotation, `x` stops the same output from coming back (`]` cycles which row it targets).
- **Know when it costs you.** A prompt-cache countdown with an optional pre-expiry OS alert (3 minutes before a 1h cache expires at 25k+ tokens; opt-in 90s for 5m API keys; falls back to an in-app toast when OS notifications are unavailable), plan quota reset countdowns, and a quality limit that warns at 400k on a 1M window, long before auto-compact. The meter spans the window Claude Code actually compacts on: 400k where auto-compact runs on 400k, 1M where it runs on 1M.

Everything runs locally and the code is MIT-licensed. Nothing leaves your machine except the exact counts you ask for ([details](#privacy)).

## Install

```text
/plugin marketplace add bcanozgur/cc-side-context
/plugin install cc-side-context@cc-side-context
```

Then restart Claude Code.

| | |
| --- | --- |
| **Terminal** | The pane docks beside the transcript in every new session, if the terminal is at least 144 columns wide. In a narrower terminal, open it with `/side-context`; until then the strip above the prompt shows the context. |
| **Desktop app** | The strip above the prompt shows the context. **Details** opens the pane beside the chat. |

**Requirements:** Claude Code **2.1.287** or newer in the terminal, **2.1.286** or newer in the desktop app. Check yours with `claude --version`. Mods ([function hooks](https://code.claude.com/docs/en/plugins/mods/overview)) are on by default from those versions. If you set `CLAUDE_CODE_ENABLE_FUNCTION_HOOKS` during early access, you can remove it.

**Update:** run `/plugin`, choose cc-side-context, choose update, then restart.

## Why

- **`/context` stops at the category.** It tells you *Conversation* is 320k tokens. It does not tell you that 60k of that is one `package-lock.json` read three times.
- **Compaction is lossy.** The rules you gave early on, the files you changed and the approaches you rejected are often the first things a summary drops.
- **Long conversations get expensive and worse.** On a 1M window, every message re-sends the whole conversation. Past a few hundred thousand tokens, each message costs a lot of your usage, and answers get worse well before auto-compact starts.
- **The prompt cache expires silently.** It lasts an hour on a subscription within its limits, and 5 minutes on an API key or usage credits. After a long break, your next message pays to write the whole conversation back into the cache, and nothing tells you.

## What it shows

### In the terminal

The pane docks beside the transcript, and the strip sits above the prompt.

<img src="docs/terminal.png" alt="cc-side-context in iTerm: the pane docked beside the transcript with live subagent runs and agent-row context tags" width="900">

### In the desktop app

The strip sits above the prompt, and **Details** opens the pane beside the chat.

<img src="docs/desktop.png" alt="cc-side-context in the Claude desktop app: the strip above the prompt and the pane with live subagent runs beside the chat" width="900">

### The pane, section by section

| Section | What it tells you |
| --- | --- |
| **Summary** | A verdict (Healthy, Filling up, Time to compact) and how much of the window is used. Below that: a meter of the whole window with the limit marked on it and the autocompact buffer at its end, the room left, a **Context growth** sparkline showing `+X/turn` (and `~N turns to limit` within 25 turns of the limit), and this session's figures: tokens used, the cache countdown, cost, and cumulative estimated savings when non-zero. When something needs doing, the next step with its button. |
| **In context** | The conversation first, since it is the part that grows. Then what was loaded at the start, under one **Setup** sum: system prompt, tools, MCP, memory files, skills, and agent definitions (**Agent defs**). Each row shows its size and share. Last, apart, the **Buffer** Claude Code keeps free for auto-compact, which is not in context. Updates after every response, and while a turn runs. Estimated-heavy rows are marked with amber `~` (with an inline note on desktop) and confirmed in red / `*` after **Exact count**, each with a one-line fix. |
| **Biggest outputs** | The tool results still in your conversation, biggest first, each with its share. Repeated reads of the same target merge into one row. A shell command is labeled by what it did (`grep hooks/register.tsx`), without the `cd … &&` in front. `▸` marks the row `x` would guard, and `✓` marks one already guarded. |
| **Subagent runs** | Collapsible tray above **Plan** (closed by default when idle, auto-opens while active, retains finished runs across turns; toggle with **Show**/**Hide** or `t`). Shows each subagent's fill against its own context window, mini-bar, fork `+delta`, and return-to-main token footprint. **Inspect** (or `a`) opens **Agent Focus View** with per-agent **Biggest outputs**, project-wide `x` Guard, and active-only `u` **Wrap up**. |
| **Plan** | Your 5-hour and 7-day usage as bars at the foot of the pane with time-to-reset countdowns (`· 22m`, `· 2d`): blue, orange from 50%, red from 80%. Shown on a subscription, once the first response of the session reports them. |
| **Show all** | `e` adds the largest memory files, MCP tools and skills, each list drawn from its part of **In context**. |
| **Grid** | `s` (terminal) switches to the same grid and category list `/context` draws. |

### Output firewall (auto-spill)

When a `Bash`, `Grep`, `WebFetch`, or `mcp__*` result reaches `spillThreshold` (`20000` estimated tokens by default), cc-side-context writes the full output (best-effort redacted via `$.session.redact` in 64k line-bounded chunks, `0600` on POSIX) to `.claude/side-context/spills/<id>.txt` (falling back to the OS temp directory if `.gitignore` cannot be created) and replaces the tool result with a deterministic preview: head (30 lines), deduplicated matched error/warning lines with 1-based line numbers, tail (30 lines), and the saved file path so Claude can inspect specific ranges with `Read` or `Grep`. When Claude Code pre-truncates a large `Bash` output to disk (`persistedOutputPath`), cc-side-context reads that file (up to a 4 MB safety cap, skipped when size is unknown or larger), rescues hidden error/warning lines into the smart preview, strips the persisted fields so Claude receives the preview, and records only honest inline token savings (omitting `(saved ~0)` when `0`). `Bash` image outputs (`isImage: true`) are skipped, non-text `mcp__*` blocks (such as images) are preserved, and errored tool results plus `Read`, `Edit`, and `Write` are **never** intercepted. Old spill files are pruned automatically on session start (24h TTL, 50 MB cap). Spilled outputs show a compact badge with a clickable **Allow full next** button on both terminal and desktop; `/side-context unspill` (alias: `spill allow-next`) arms the same one-shot bypass.

### Inline badges & Turn-0 setup audit

When `inlineBadges` is on (the default), collapsed tool results of **5k+ tokens** show a quiet one-line badge underneath (`↳ ~6.0k tok (7% of context)`), with a clickable **Guard** button bound to that exact call (or `✓ guarded` if already guarded). Spilled results always show their saved-token badge and **Allow full next** button even though the preview itself is under 5k tokens. On a fresh session whose startup setup is already **15k+ tokens** (with under 2k in messages), the strip and `PromptHint` tail surface a Turn-0 setup audit naming the largest category. When the cache goes cold (at 25k+ tokens), `PromptHint` warns of the full rewrite even when the pane is open. When the pane is closed, `PromptHint` also surfaces concise compact or guard nudges when context nears the limit or a single output exceeds 10k tokens.

### Pre-expiry cache alert

When a session has **25k+ tokens** cached and goes idle, `cacheNotify` (on by default for **1h** caches) sends a project- and session-scoped OS notification (`cc-side-context · <repo> (<branch>)`) **3 minutes** before expiry so you can send a quick reply or hand off with `w`. On **5m** API-key caches, the alert is off by default; set `cacheNotify5m` to `true` to fire **90 seconds** before expiry. When OS notifications are unavailable on a surface (`no-surface`, `no-channel`, `disabled`), it falls back automatically to an in-app toast and records the failure reason in `/side-context doctor`. Replying, starting a turn, or compacting cancels any pending alert.

### The strip

A single row above the prompt. It shows the verdict, the share of the window in use, the meter with the limit marked, and the room left — plus live pills for expiring/cold prompt cache, hot plan quota (`>=80%`) with reset countdown, short runway (`<=8 turns`), and an active subagent hitting `>=80%` or failing. **Details** opens or closes the pane, **Compact** appears there once the context nears the limit, and when the cache is cold a **Handoff** button appears right beside **Details** (the terminal also keeps the `w handoff` hint). When viewing a subagent transcript (`view.agentId`), the strip re-scopes to that subagent (with **Wrap up** at `>=80%` and **← Main**) and stays visible in the terminal even while the docked pane is open; for the main conversation in the terminal, it hides while the pane is docked so it does not repeat what the pane already shows.

## What it does

| Key | Command | Effect |
| --- | --- | --- |
| `c` | `/side-context compact` | **Compact with a keep-list.** The summary is told to keep your goal and rules word for word, every changed file (including read-only git status when available), decisions and rejected approaches, open tasks, and the next step. The same keep-list also goes into auto-compaction and your own `/compact`. Turn this off with `smartCompact`. |
| `w` | `/side-context handoff [rotate]` | **Write a handoff note.** Writes `.claude/side-context/handoff.md` (plus a branch-scoped copy at `.claude/side-context/handoffs/<branch>.md`) from the transcript and read-only git state (branch, revision, diff summary, changed files) at no token cost, includes open tasks from both `TodoWrite` and `TaskCreate`/`TaskUpdate`, runs best-effort secret masking via `$.session.redact`, applies best-effort `0600` file permissions, and keeps the previous note as `handoff.prev.md`. The folder gets a `.gitignore` (`*` and `!guards.json`); if `.gitignore` cannot be written, the note goes to the OS temp directory instead. From the pane, shows an inline **Start fresh** / **Keep current** confirmation (no modal dialog); `/side-context handoff rotate` rotates directly into a fresh session with the resume prompt pre-filled, and declining or lacking support falls back to `/clear` and the copied line. |
| `x` | `/side-context guard [1-5]` | **Stop it happening again.** Guards the targeted eater (or row 1–5) for `Read`, `Bash`, `Grep`, `WebFetch`, and `mcp__*` calls in this project (shared across git worktrees via `mainRoot`). Next time Claude makes that unnarrowed call, it is sent back once with advice on how to make it smaller; asked again, it goes through. Local guards unused for 30 days are dropped. |
| | `/side-context unguard <n\|name>` | Remove one local guard by list number or matching name (repo guards stay in `guards.json`). |
| `]` | | **Cycle guard target** across guardable rows 1–5 in the pane. |
| `a` | | **Cycle / focus Main and subagents** (or click **Inspect** on a subagent row) to enter **Agent Focus View** synced with `view.agentId`. |
| `t` | | **Show / hide `Subagent runs`** collapsible tray above **Plan** (auto-opens when a subagent starts, stays closed by default when idle). |
| `u` | | **Wrap up** the active subagent in **Agent Focus View** via `$.session.send` (blocked on completed/failed/killed agents so finished transcripts are never resumed). |
| `b` | | **Back to Main** from **Agent Focus View**. |
| | `/side-context guards` | List local and repo-shared guards (numbered). `guards clear` removes local guards (repo guards stay). |
| | `/side-context guards export` | Write repo-safe guards to `.claude/side-context/guards.json` (repo-relative POSIX paths for `Read` and `Grep`; out-of-repo absolute paths are skipped so machine paths are never leaked). Committed repo guards never expire. |
| | `/side-context unspill` | Allow the next oversized tool output to pass through in full (one-shot; alias: `/side-context spill allow-next`). |
| `p` | | **Resume a past session.** Only in a new session, before your first message: lists this project's 5 latest sessions by name and how long ago they ran. Press a number to continue one, as `/resume` would. |
| `r` | `/side-context full` | **Count exactly** with the token-count API, as `/context` does. |
| `e` | | **Show all** or **show less**. |
| | `/side-context stats` | **Copy session stats** to share: the context now, turns, the peak, compactions and cold caches since launch, estimated tokens saved (spilled outputs + avoided cache rewrites), and how much of the tool output the biggest outputs took. |
| | `/side-context doctor` | Local diagnostic report in clean bulleted sections (`Capabilities`, `Storage`, `Metrics`): live-probes read-only `redact` and `vcs`, reports failure reasons (including `notify` toast fallback), `.gitignore` status, local/repo guard counts, spill dir count/size, and local counters. No network calls. |
| | `/side-context` · `on` · `off` | Toggle, show or hide the pane. |
| | `/side-context help` | List the options. |

## What it changes in your session

A mod is code that runs with your permissions, so here is everything this one touches. `claude plugin validate .` lists the same hooks from the source.

| Where | What it does |
| --- | --- |
| Compaction | Adds the keep-list (plus read-only git branch and changed files when available) to the summary's instructions, unless `smartCompact` is off. It never removes instructions you gave. |
| `Read`, `Bash`, `Grep`, `WebFetch`, and `mcp__*` calls (`tool.call`) | Acts only on guards you set with `x` (or `/side-context guard`) or committed in `.claude/side-context/guards.json`. An unnarrowed guarded call is sent back **once** with advice; asked again, it goes through. With no guards set, it does nothing. |
| `Bash`, `Grep`, `WebFetch`, and `mcp__*` results (`tool.run`) | Spills non-error outputs at or above `spillThreshold` (`20000` est. tokens by default) to `.claude/side-context/spills/` (redacted in 64k line-bounded chunks, `0600`, gitignored, OS temp fallback) and replaces the result with a deterministic head + matched errors/warnings + tail preview. Also rescues hidden error/warning lines from engine-supplied `Bash` `persistedOutputPath` files up to 4 MB and strips the persisted fields so the preview reaches Claude. Skips `Bash` `isImage: true` results, preserves non-text `mcp__*` blocks, and **`Read`, `Edit`, and `Write` are never intercepted.** Set `spillThreshold: 0` to disable, or use **Allow full next** / `/side-context unspill` for a one-shot bypass. |
| `ToolResult` & `PromptHint` | When `inlineBadges` is on, renders a quiet one-line token badge under collapsed tool results of 5k+ tokens (with a clickable **Guard** button bound to that exact call), a spilled-output badge with a clickable **Allow full next** button, a Turn-0 setup audit hint on heavy fresh sessions, cold-cache warnings, and concise compact/guard hints when the pane is closed. |
| `AgentRow` & subagent `Spinner` | Prepends `[pct% · tokens/window]` context tags to subagent rows (`Background tasks` / terminal agent list) and appends a context suffix to tracked subagent spinners (`requestId` matching an active subagent with `tokens > 0`), without altering `body`, `isHidden`, or Main's spinner. |
| Subagent wrap-up (`$.session.send`) | Only when you explicitly press `u` / **Wrap up** on an active subagent inside **Agent Focus View**. Blocked on completed, failed, or killed agents. |
| Files | Writes to `.claude/side-context/`: `handoff.md`, `handoff.prev.md`, `handoffs/<branch>.md`, and `.gitignore` (`*` and `!guards.json`) when you ask for a handoff with `w`; `spills/<id>.txt` when an oversized tool output spills (auto-pruned after 24h or 50 MB on session start); optionally `guards.json` when you run `/side-context guards export` (out-of-repo absolute paths are skipped). If `.gitignore` cannot be created, handoffs and spills go to the OS temp directory. Applies best-effort `0600` permissions via `chmod` on POSIX systems. |
| Git | Uses read-only `$.vcs` (`detect`, `status`, `diff`) to include branch, revision, diff summary, and changed files in handoff notes and smart compaction. Never modifies git state. |
| Redaction | Calls `$.session.redact` (chunked at 64k chars on line boundaries for large spills) before writing handoff notes, spilled tool outputs, and `/side-context stats` as a best-effort pass. Custom, proprietary, or domain-specific secrets are **not** 100% guaranteed to be caught — review outputs and notes before sharing. |
| Notifications | Calls `$.ui.notify` / `$.ui.cancelNotify` for pre-expiry cache alerts when `cacheNotify` (1h) or `cacheNotify5m` (5m) applies and 25k+ tokens are cached, falling back to an in-app `$.ui.toast` when OS notifications are unavailable. |
| Session rotation | After `w` in the pane, shows an inline **Start fresh** / **Keep current** confirmation inside the pane (no modal dialog). Only if you confirm **Start fresh** (or run `/side-context handoff rotate`) does it call `$.session.load({ messages: [] })` and `$.prompt.fill` with the resume line. |
| Network | Zero telemetry and zero network calls, except the exact counts you ask for (`r`, the grid), which use the same token-count API as `/context`. |
| Clipboard | The handoff's start line, `/side-context stats`, and `/compact` when compacting from the pane fails. |
| Commands | Runs `/resume` when you pick a past session, and `/compact` when you compact from the desktop app. |

## How it compares

[claude-hud](https://github.com/jarrodwatts/claude-hud) keeps a one-line status under your input. Other mods draw context too:

- [cctop](https://claude-mods.com/cctop/) is a full session dashboard: cost, limits, tool latency, subagents.
- [claude-mod-context-window](https://github.com/chrishan17/claude-mod-context-window) lists everything in the window by turn, kind, file and origin.
- [context-pane](https://github.com/koprjaa/claude-code-context-bar) puts a context bar in the prompt footer.

They are good at showing what is there. cc-side-context is about acting on it. The outputs are ranked so the one worth acting on comes first, and the keys compact with a keep-list, hand off to a fresh session, or guard the output so it does not come back. It pairs well with a status-line HUD.

## Settings

Set these in `/config` under plugin options, or with `claude plugin configure cc-side-context`.

| Option | Default | |
| --- | --- | --- |
| `qualityBudget` | `400000` | Past this many tokens, the pane warns and suggests compacting, if that comes before auto-compact. On a 400k auto-compact window auto-compact comes first, so no quality limit is drawn. `0` turns it off. |
| `smartCompact` | `true` | Add the keep-list to every compaction. |
| `cacheTtl` | `auto` | Cache lifetime for the countdown. `auto` follows the expiry Claude Code itself reports (2.1.335 and newer). On an older Claude Code it follows Claude Code's own setting (`promptCacheTtl`, `CLAUDE_CODE_PROMPT_CACHE_TTL`, `FORCE_PROMPT_CACHING_5M`, `ENABLE_PROMPT_CACHING_1H`), and with none of those set it uses 1h on a subscription within its limits and 5m on an API key or usage credits. `5m` or `1h` sets it directly. |
| `cacheNotify` | `true` | Send an OS notification ~3 minutes before a 1-hour prompt cache expires while idle (at 25k+ tokens). |
| `cacheNotify5m` | `false` | Also send an OS notification ~90 seconds before a 5-minute API-key prompt cache expires while idle (at 25k+ tokens). |
| `inlineBadges` | `true` | Show a quiet 1-line token badge under collapsed heavy tool results (5k+ tokens), spilled-output badges with **Allow full next**, a Turn-0 setup audit hint, and pane-closed context hints. |
| `spillThreshold` | `20000` | Automatically spill `Bash`, `Grep`, `WebFetch`, and `mcp__*` outputs at or above this estimated token count to `.claude/side-context/spills/` and return a deterministic head + errors/warnings + tail preview. `Read`, `Edit`, and `Write` are never intercepted. `0` turns it off. |

## How the numbers are made

- **Estimate or exact.** After each response, the breakdown refreshes from a free local estimate. Heavy estimated rows are marked with amber `~` (`Amber ~ values are estimates — run Exact count to verify` on desktop); only an exact count (`r`, or the grid) flags a row as too large in red / `*`. Exact counts send token-count requests, as `/context` does.
- **Biggest outputs** are sized from each tool result's text, so they read `~`: about 4 characters per token for English and code, 2 for accented and non-Latin text, and 1 for CJK and emoji. After an exact count, the sizes are scaled to match it. Results that compaction has already summarized drop off the list.
- **After `/clear`, `/resume`, `/compact`, `/rewind`, or a model switch**, the pane and strip measure the updated conversation at once. The cache countdown resets and starts again at the first reply.
- **The window** is the one Claude Code compacts on, as `/context` measures it: the auto-compact window when it is smaller than the model's (the desktop app's 400k default, `/autocompact`, the `autoCompactWindow` setting, `CLAUDE_CODE_AUTO_COMPACT_WINDOW`), the model's otherwise. The limit pinned on the meter is auto-compact's threshold, or the quality limit when that comes first. Shares and room left are always of the window (`left of 1M`, `left of 400k`), never of the limit. The room Claude Code keeps free for a compaction is painted at the meter's end and listed under In context. With `autoCompactEnabled: false` the window is the model's own (1M) and that buffer is 3k, not 33k. An auto-compaction says so in a toast.
- **The grid** keeps `/context`'s exact count and recounts at most once a minute while it is open.
- **The cache countdown** follows the expiry Claude Code itself reports for the main conversation's cache (2.1.335 and newer). On an older Claude Code it starts at the last main-thread response and uses the lifetime from [Claude Code's prompt caching rules](https://code.claude.com/docs/en/prompt-caching). Subagents and compaction keep their own, shorter caches, which the countdown does not follow.

### Privacy

Nothing leaves your machine except the exact counts (zero telemetry). The resume list reads the start and end of this project's transcripts in your Claude Code config directory, locally. Handoff notes run through `$.session.redact` on a best-effort basis and get `0600` permissions where supported; custom secrets may still remain, so check before sharing. `/side-context guards export` skips out-of-repo absolute paths so machine paths are not written to `.claude/side-context/guards.json`. Local guards, each session's goal, and `/side-context doctor` counters are kept in the plugin's own store under your Claude Code config directory.

## Troubleshooting

| Problem | What to do |
| --- | --- |
| The pane or the strip does not show | Check `claude --version` against the Requirements, and restart after installing. In a terminal narrower than 144 columns, open the pane with `/side-context`. |
| `/side-context` is an unknown command | The mod did not load. Your Claude Code is older than the Requirements, or the plugin is disabled in `/plugin`. |
| The pane says `Measuring…` | The figures appear after the first reading. If it stays, send a message or run `/side-context on`. |
| The Plan bars are missing | Claude Code reports 5h and 7d usage only with a response, and only on a subscription. Send a message. |
| A row is flagged amber `~` | An estimate suggests that row may be large. Press `r` (or **Exact count**) to verify, which either confirms it in red / `*` or clears the highlight. |
| The cache countdown is wrong | Set `cacheTtl` to `5m` or `1h`, and tell us your setup in an issue. |
| A guard gets in the way | `/side-context guards` lists them and `/side-context guards clear` removes them. Claude can always repeat a call to get through. |

Something else? [Open an issue](https://github.com/bcanozgur/cc-side-context/issues) with your Claude Code version (`claude --version`) and, if you can, the output of `/side-context stats`.

## Uninstall

```text
/plugin uninstall cc-side-context@cc-side-context
```

In projects where you wrote handoff notes, you can also delete `.claude/side-context/`.

## Develop

```text
hooks/register.tsx   thin lifecycle, tool, and UI hook wiring
hooks/agents.ts      retained subagent store, view.agentId focus sync, lazy per-agent eaters, wrap-up
hooks/analysis.ts    transcript analysis: outputs, sizes, command labels, guards, keep-list, handoff
hooks/cache.ts       prompt-cache TTL resolution, expiry tracking, and pre-expiry OS alerts
hooks/caps.ts        capability probing, best-effort redaction, and /side-context doctor report
hooks/commands.ts    /side-context command routing
hooks/compact.ts     smart compaction tracking, keep-list memory, and stale-fill protection
hooks/guards.ts      soft guard persistence, matching, repo guards.json export/import
hooks/handoff.ts     git-aware handoff notes, .gitignore / temp fallback, fresh session rotation
hooks/metrics.ts     fail-open local counters for /side-context doctor
hooks/session.ts     measuring loop, session restart, pane open/close, and resume picker
hooks/spill.ts       output firewall / tool.run auto-spill, smart preview, and pruning
hooks/viewmodel.ts   shared view-model derivation for pane, strip, Turn-0 audit, and PromptHint
hooks/pane.tsx       the pane in the terminal, in counted cells
hooks/pane-web.tsx   the pane on the page (desktop app and other surfaces), and the meter
hooks/strip.tsx      the strip above the prompt
types/index.d.ts     state contract and snapshot types
tests/               claude plugin test suite
```

```bash
claude plugin validate --strict .
claude plugin test .
claude --plugin-dir .   # load the working copy into a session
```

Contributions are welcome: see [CONTRIBUTING.md](CONTRIBUTING.md). [CHANGELOG.md](CHANGELOG.md) lists what changed in each release.

## License

[MIT](LICENSE)
