# agents

`agents` owns the discovered agent catalog, child-session execution, `/agent`, `/ps`, `/sessions`, `/side`, and the model-callable `spawn_agent` / `agent_status` tools.

## Surface

```text
/agent list
/agent inspect <name>
/agent run [--yes|--approve] [--title <title>] <name> <task>
/agent observe
/agent summary
/agent settings activityStrip.maxItems <1–20>
/agent drill <row-id|agent|last>
/ps [row-id|agent|last]
/sessions [search-query]
/side [question]
/btw [question]
/btv [question]
```

`spawn_agent` accepts one required `task` plus optional `background`, `agent`, `modelRole`, `requireModelRole`, `title`, and explicit parent context. Omitting `agent` starts a clean child without a role profile. An explicit name resolves only from the project or user catalog.

Without an explicit `modelRole`, bare standalone children inherit the current session model without consulting the
`agent` model role. Bare children and named profiles whose model tier inherits also
receive known parent thinking; unknown parent thinking leaves Pi SDK defaults.
A resolved profile selector or assigned role uses its `:off|minimal|low|medium|high|xhigh`
suffix. Without a suffix it leaves the SDK's per-model/global thinking fallback,
even under a high parent. Separate profile `thinking-level`/`thinkingLevel` fields
do not affect this routing. Pi still clamps effort to model capabilities; terminal
evidence records the child's effective readback, leaving it absent when unavailable.

An explicit `modelRole` (for example `tier-s:high`) overrides the selected profile's
model preference, or selects a model for a bare child. Roles come from the project
`.pi/model-roles/config.json` when present, otherwise the user
`~/.pi/agent/model-roles/config.json`; the project replaces all user assignments.
The `modelRole` parameter advertises assigned roles and their source path before
each parent turn. `requireModelRole: true` requires an explicit assigned role and
refuses before creating a child when it is missing. Other missing roles inherit the
parent model with recorded fallback; malformed assignments fail.

Rows and tool cards display the literal role with model and effort, such as
`tier-s (provider/model, high)`. Until execution is confirmed the label says
`requested`; confirmed fields come from the child, and parent fallback is explicit.
A role selects a model; the `agent` catalog supplies instructions. Adding a role
never creates an agent profile.

## Side chat

In interactive Pi, ask `/side What happens if the request times out?` to open a
separate conversation. `/btw` and `/btv` are aliases. The chat starts with a
snapshot of the active branch, including Pi's normal context compaction.
An empty conversation works too. The question and follow-ups stay in the side chat.
It uses the selected model and thinking level with tools disabled. It runs in memory
until closed or the parent session ends or reloads. When the main chat is
responding, the snapshot stops before its unfinished turn. Choose a concrete
model first if you use a virtual router. Pi does not expose that router to
the separate session.

- Press **F2** in either editor to switch without losing a draft or stopping a reply.
  From main you can also type `/side` with no question.
- Use **Left** with an empty editor or `/ps` to open **Agents**. Select **Main conversation**
  or **Side chat** and press **Enter**. **Esc** dismisses the menu to its previous view.
  It does not switch chats in the side editor.
- Type follow-ups directly. Nested side chats are unavailable. A second `/side question`
  from main offers to continue the chat or replace it with a fresh snapshot.
- Inside the side chat, use `/cancel` or **Ctrl+C** to stop the reply and keep the chat.
  Use `/close` to discard the chat and return to main. Confirm if a reply is in progress.

## Contract and limits

Standalone task defaults and workflow constraints are listed together in the
[budget policy](../../docs/workflows/budgets.md#run-budget).

- Unknown agents, unavailable SDK support, cancellation, failure, blocked execution, and empty answers return explicit errors.
- Direct child-to-child delegation is blocked by removing `spawn_agent` from child sessions.
- Read-only intent and effective tool access differ across standalone profiles, workflow children, external CLI adapters, and Fusion tool-free; see [trust and permission limits](../../docs/workflows/trust.md#approval--trust-discipline).
- Parallel or multi-stage orchestration belongs to the workflow runtime, not one `spawn_agent` call.
- A parent session runs up to four `spawn_agent` calls at once by default. Additional calls queue until a slot opens. Set [`agents.concurrency`](../../docs/configuration.md#standalone-agent-concurrency) to change the project limit.
- In the TUI, `spawn_agent` returns a queued handle by default. When the background queue drains, the main conversation receives one summary of handles and statuses it has yet to collect. Pi starts a follow-up turn after the current turn settles. If the operator aborts that turn, the summary is posted without starting another turn. During manual compaction, results remain available through `agent_status` and the summary can wait until the next main turn.
- `agent_status({handle})` checks without waiting. Set `wait: true` to await the terminal outcome. A terminal error returned for a known handle reports that child's outcome. Handles belong to the launching session. Set `background: false` to await the result in the original tool call, which is the headless default.
- `/agent run` is also nonblocking. A started event appears once the SDK dispatches the child.
- **Left** with a wholly empty focused editor opens **Agents Command Center** fullscreen; `/ps` and Shift+Down are compatibility entry points. `/sessions` opens the same Command Center directly on its **Sessions** tab (`Shift+Tab`, `[`/`]`, or `1`/`2` switch between **Agents** and **Sessions** outside search input, while `Tab` stays dedicated to pane focus). Nonempty/multiline input, autocomplete and bracketed paste retain their normal behavior. Unknown third-party editor capabilities fail closed to `/ps`. The main renderer is stopped, never painted under a child overlay.
- **Sessions** lists saved native Pi JSONL sessions strictly for the exact current working directory (`ctx.sessionManager?.getSessionDir?.()` with fallback to the cwd's default `~/.pi/agent/sessions/` directory; never implicitly widened to a Git root). Catalog discovery, preview extraction (first/last prompt, last reply, confirmed branch model, branch message count, compaction and branch-summary badges), and full conversation viewing (`Enter`, using `ScrollView` with `follow: "none"` and `Ctrl+O` tool expansion) are strictly read-only and never modify or migrate session files on disk. Explicit resume (`R` / `Shift+R`) returns cleanly without `switchSession` on the current session, shows a read-only notice when opened from shortcut/`←` without `ExtensionCommandContext`, refuses while the main session, child agents, or workflows are busy without stopping tasks, prompts for confirmation when idle retained child sessions would close, and runs `commandCtx.switchSession(...)` strictly after `AgentTerminalLease` is released. `/ps` and `/ps <target>` (including an agent named `sessions`) remain unchanged, and built-in `/resume` is untouched.
- The center groups runs and agents by the nearest repository when a `.git` directory or worktree marker exists; otherwise it uses the original launch directory. Repository discovery is a display hint captured while this center is open. It changes no launch identity, cwd, ownership, session key or count. Selectable `Project:` rows show repository and launch directories; workflow/agent cards distinguish repository, launch directory, actual working directory, source and run ID. Compact paths retain their beginning and ending; `P` expands the same fields in place, and the footer shows `Paths: short/full`.
- Known sessions count distinct confirmed SDK child-session IDs within each original launch project, across retained snapshots; repeated execution rounds in the same session count once. Queued/refused attempts without a session ID count only under Executions. **Open** includes retained idle sessions; **Closed** is the remaining known sessions. **Running** separately counts observed working executions. Workflow/group mirrors are excluded. These are bounded known-child counts, not all-time or main-session totals. The center displays the same `running` label for active workflows and agents; runtime/journal states remain unchanged.
- A soft full-row background and a stable marker show selection without bold text. The first tree row, `Main conversation`, returns to main on Enter without stopping any agent; Enter on an agent opens its session or read-only history, and on a project or workflow it focuses details. `Tab` switches the visibly marked tree/details focus at every width; narrow terminals show the focused pane. Up/Down select rows in the tree and scroll in details. Right enters details; Left returns to the tree, then back to the prior screen. Escape/Backspace returns to the prior view, which is the child when the center was opened from one. PgUp/PgDn scroll details by a viewport, and the footer shows the visible detail line range. Selection stays attached to the same execution after insertion or pruning.
- On the Agents tab, `Time` follows `Status`. Running rows show elapsed time (`1m24s` or `1d1h`), and idle or terminal rows show the age of the result (`12s ago`). Details keep the time when the tree is too narrow for the column. Times refresh once per second while the tab is visible. A follow-up prompt starts a fresh interval without resetting execution budgets. Older entries with missing timestamps show `—`.
- Recent history is bounded to 200 child-execution snapshots and 100 terminal workflow runs in this Pi process, not a cross-restart disk session browser. Replaced/removed executions open read-only snapshots without implicit resume. Nested workflows are display provenance, not agent ownership or new lifecycle nesting support.
- In the modern TUI, legacy passive fleet/phase/earlier-run progress panels are suppressed: conversation and composer remain primary. A failure or operator handoff keeps a short actionable notice; full evidence stays in the center and workflow commands.
- The unified logical activity strip is **below** the violet status line in main and child views. It shows four items by default, workflows representing their active descendants once; retained/orphan active children remain visible when their workflow no longer represents them. Overflow is explicit. `/agent settings activityStrip.maxItems 2` persists the project preference in `.pi/agents-ui.json`, preserving unrelated fields and refusing concurrent/invalid writes. The terminal owns font size; rows use one-cell line height, one blank project separator and quiet violet selection rather than a saturated bar.
- The child uses the same native message components, thinking-level editor border, responsive violet Locus status-line renderer and compact bottom agent strip as main (with the status-line extension loaded). Child model, thinking, cwd and context come from that SDK session; unavailable context/compaction facts show `?`, not fabricated zeroes or parent metrics.
- `/ps main`, the center's `Main conversation` row, or Escape outside the center switches to main without stopping the selected agent. Each agent keeps its native multiline editor draft/history and independent ScrollView. PageUp/PageDown, Ctrl+Home/Ctrl+End, mouse scrolling and the native Jump to latest message indicator affect only that view. New output does not force a scrolled viewport to the bottom.
- `/cancel` or Ctrl+C cancels the selected generation, not the agent. `/exit` in an agent stops only that agent and returns to main. `/exit` in main, or Pi's native `/quit`, shuts down all registered agents. A cancellation whose abort cannot establish an idle SDK session does not make that session available for another prompt.
- Successful assignments and verified operator cancellations retain their SDK session in interactive mode. A subsequent explicit prompt uses the same session and original permissions. Cumulative tool, turn and time budgets are never reset. An exhausted budget refuses a follow-up. Caller/workflow cancellation, failed setup, and noninteractive runs still dispose their sessions.
- Workflow agents use the same SDK execution and lifecycle implementation. Workflow launches stay in the background instead of stealing focus for every stage; `/ps` opens them. After assignment completion, explicit interactive follow-ups cannot change the accepted workflow result or resume its graph. Assignment-only return tools are removed; the original permitted work tools remain unchanged. A completed idle workflow slot session is disposed when a new round replaces that slot; persisted round history remains in the journal. An active predecessor is never cancelled by row reuse.
- When an active workflow owns a busy Pi turn, the main interrupt guard protects it on both legacy and Kitty Escape presses. A passive command view can close while the workflow continues. When the guard handles Escape, a focused Pi input field stays open. Use `/workflows stop` to request workflow cancellation.
- Agent screens read the full in-memory SDK conversation, including streaming messages, instead of the bounded roster preview. The SDK remains the only session writer. Native assistant, tool and user-text components render the conversation. The agent editor currently handles `/ps`, `/cancel`, and `/exit`; main-only application/configuration commands remain on main. User-image rendering and arbitrary extension-command forwarding are not added by this change.
- The activity strip, Command Center and child session use the same `running`, `idle` and `failed` display labels. `idle` means the open session's last turn completed; its details say `Last turn: completed`. This does not mean the workflow or its task was accepted. Runtime and journal statuses remain unchanged.
- Child conversations use Pi's native built-in tool presentation, including readable multiline shell commands. The configured tool-expansion key (`Ctrl+O` by default) expands or collapses output in current sessions and read-only history. Unknown tools retain the generic presentation; viewing a conversation never executes its tools.
- Pi 1.3.0 is the supported host floor for the independent renderer and native ScrollView APIs. Both regular and fullscreen main modes return to the original renderer after leaving an agent.
- Workflow completion rows retain the durable catalog identity and add the same session petname shown by `/ps`. Fresh transcript filenames include their stage and petname, and an enabled HTML render uses that human identity as its browser title when the host export exposes a title element.
- Package-owned SDK children use a file-backed Pi session manager inside the owning run/report evidence directory and therefore do not appear beside operator sessions in `pi --resume`. Their durable named JSONL evidence is always exported explicitly at assignment completion; a readable HTML render is added only with [`LOCUS_PI_HTML_TRANSCRIPTS=1`](../../docs/environment-variables.md#locus_pi_html_transcripts).

The catalog follows project -> user precedence: project `.agents/agents/`, then user `~/.agents/agents/`. The package ships no profiles.

## Failure diagnostics

Failed standalone calls and workflow agents point to the project-wide
`.locus-pi/logs/errors.jsonl`. Failure cards retain the cause and complete evidence
paths even when collapsed. Follow [error diagnostics](../../docs/workflows/error-diagnostics.md)
for `jq` queries, rotation, missing facts and logging warnings. Host-rejected
workflow calls remain visible even when their SDK child completed successfully.

## Implementation

- Entrypoint: `extensions/agents/index.ts`
- Tool: `extensions/agents/tool/task-tool.ts`
- Catalog: `extensions/agents/catalog/catalog.ts`
- SDK adapter: `extensions/_shared/agent-runtime/agent-sdk-host.ts`
- Manifest: `extensions/agents/manifest.json`

## Claude Code progress and model execution

Claude Code progress comes from the separately installed
[locus-pi-claude-code-adapter](https://github.com/kroffske/locus-pi-claude-code-adapter).
Select its `claude-code/...` model for the child session. The adapter starts the
Claude Code CLI and translates its output into Pi assistant-message snapshots.

### What the user sees

The adapter requests `stream-json` with partial messages. It shows session text,
available reasoning text, initialization, tool activity, and capacity waits.
`thinking_tokens` records do not become progress messages. Nested Claude tools
appear as text; Pi does not execute those reported tools again.

Locus follows the newest text while a message is streaming. The live transcript
keeps at most 4,000 characters per text block, and the roster preview keeps 300.
Both bounds retain the tail during streaming. The panel also keeps the tail when
the terminal width is smaller, while preserving tree rails. Completed messages and replay keep
the report opening. The canonical final response replaces temporary progress.
The full provider/session output is not expanded by this bounded viewer.

For example, the live CLI check produced this shortened sequence:

```text
[Claude Code progress] Session initialized
[Claude Code progress] Read: .../package.json
[Claude Code progress] Tool finished
The package name is `locus-pi-claude-code-adapter`.
```

### Why display does not invoke the main model

The execution boundary has three owners:

1. The adapter's `createClaudeCodeProvider` registers `stream` and `streamSimple`
   for the CLI provider. `streamClaudeCode` calls `runClaudeCode` once. Its output
   callback only constructs assistant text snapshots. `runClaudeCode` invokes
   the configured executable with `spawn`, sends the prompt on stdin, and parses
   stdout. There is no model call in the progress parser or callback.
2. Pi's pinned agent runtime calls the stream function for the selected model.
   In `@earendil-works/pi-agent-core` 0.84.1, `streamAssistantResponse` consumes
   `event.partial` and emits `message_update`. A status-only update may carry an
   empty delta; the replacement snapshot still contains the new status.
   A final text response has no Pi tool calls, so this response does not cause
   another model turn. This contract is tested with the real Pi loop.
3. Locus's [child-session host](../_shared/agent-runtime/agent-sdk-host.ts)
   subscribes in `driveChildTurn` and passes events to the live store. The
   [transcript projection](../_shared/agent-runtime/agent-live-transcript.ts)
   and [panel](../_shared/agent-runtime/agent-live-panel.ts) transform
   data synchronously. They have no model client or inference callback.

This proves that **rendering Claude Code progress adds no main-model inference**.
It does not mean that Claude Code itself is free: its internal model loop and
aggregate usage belong to Claude Code. A main-model turn that launches a tool,
a later turn that reads its result, explicitly parallel workflow stages, and
user steering are separate actions. Displaying progress neither launches nor
cancels those actions. Workflow command receipts use `triggerTurn: false`;
the model-callable workflow tool awaits completion and returns its native tool
result instead of triggering a turn for each update.

### Verification and limits

The companion adapter test starts a controlled CLI process through the real
runner. It checks streamed text, tool activity, deduplication, ignored counters,
final-result replacement, one runner invocation, and no parent `fetch` calls.
`tests/shared/agent-runtime/agent-progress-runtime.test.ts` uses the installed
Pi loop with controlled provider output. Several progress
updates produce one selected-provider invocation and one turn; reported nested
tools never become Pi tool execution events. The
`tests/shared/agent-runtime/agent-live-transcript.test.ts`
first failed on the previous implementation because the latest status was lost.

A live smoke check also ran Claude Code 2.1.257 through the companion provider
and Pi 0.84.1. Claude read `package.json` and returned the correct package name.
It produced six distinct visible snapshots, one adapter invocation, and zero
parent-process `fetch` calls. The child's network access was allowed; the
parent's `fetch` was replaced with a throwing counter. This is a bounded
execution check, not an account-wide billing audit or proof that unrelated
sessions are idle. The local smoke harness and raw result remain runtime data.

Updating Locus alone does not install or update the separate adapter. Both
changes must be present to get readable CLI events and tail-following previews.

## Screen and lifetime design

One Pi host owns the main session. One flat registry owns execution handles; creator and workflow IDs are metadata, not cascading ownership. Each SDK assignment and later interactive continuation shares the same permission and budget boundary.

The active child uses an independent `TuiAltScreen`. A terminal lease stops the main renderer before starting it, and stops it before restoring main. It never patches private renderer layout fields, opens another writer on a live JSONL file, or mounts the child as an overlay. Per-agent native ScrollViews and editors survive switching; only the selected view receives terminal input.

`working -> idle` means a turn finished, not that the agent exited. Cancellation aborts the current turn and returns to idle only after verified SDK settlement. Explicit exit disposes one execution. Main exit waits for all registered execution cleanups, including an older execution whose workflow row ID was replaced. Cleanup errors are not success receipts.

The alternative editor-container viewer was rejected because the host still rendered and scrolled its own transcript around it. A new process per visit was rejected because it would restart the agent or create two writers for the same session. Direct access to private host layout roots was rejected in favor of the public terminal handoff.

### Command Center visual hierarchy

The center uses lavender metadata, tree connectors and a dedicated status column.
Selection uses the theme's subdued user-message background (a quiet dark fallback
when no theme is available) and a stable marker, without bold text. Textual status
labels accompany semantic colors. Project rows remain identifiable by name rather
than losing the repository prefix to a long absolute path. Repository grouping is
presentation only; the selected card retains the original launch directory.

The right card keeps identity, paths, diagnostics and the complete last message
before the launch prompt; it never places the rest of a result behind its input. `P` expands the existing source/repository/launch/working fields in
place; path mode and panel focus remain visible in the footer. Full paths wrap in
details. `Tab` switches focus at wide and narrow sizes; arrows scroll details only
while that pane is focused. Two panes appear only when each has at least 56
columns; otherwise the focused pane uses the full width. The adaptive key hint
keeps Enter, Escape, Tab and P visible in compact terminals. Enter names its
contextual action: session, history or details. Terminal font sizing remains a terminal setting.
The path shortcut also accepts `З`, the same physical key on a Russian keyboard;
the footer labels it `P/З` so changing the input language is unnecessary.

An answered operator handoff retains its historical `awaiting_operator` run
outcome but projects its current claim as continuing, answered or retryable.
Only unresolved/retryable questions appear as needs-input in the activity strip;
a successful continuation does not rewrite the source run as completed.

### Workflow phases and concise lifecycle notices

The activity strip shows a workflow phase only after that run explicitly emits an
ungrouped phase. Branch-local phases and nested runs cannot overwrite the root's
phase. Completed workflow details call this **Last phase**, not current progress;
no default phase or percentage is invented. Phase text is bounded independently
so the workflow identity and actual state remain visible.

Expected agent cancellation produces one informational acknowledgment. Genuine
failures retain a concise cause and `/ps` details action. Full diagnostics, result
artifact and error-index paths remain in Agent Details (use `P` for full paths)
and durable result/error records; shortening the notification does not erase them.
