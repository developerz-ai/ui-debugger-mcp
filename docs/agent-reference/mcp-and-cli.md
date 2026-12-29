# MCP tools and CLI

Moved out of the root `CLAUDE.md`, which says when to read it.

## MCP tools (few, fat — not playwright-mcp)

A **conversation**, not a remote control. Small agent owns the clicking loop.

- `start_debug` — open a session with a goal `{ target, goal, criteria?, url?, as?, replace?, timeout? }`
  (`timeout` seconds; always capped — default 300s, max 2_147_483s (Node timer
  ceiling) — so a run never hangs forever).
  `url` (web targets only) overrides the target's configured url for this run;
  required when the target has none.
  `as` names a configured auth persona; the run signs in before the first step.
  `replace:true` replaces an already-open run only if this MCP server owns it (opt-in only).
- `send_message` — talk to the small agent **mid-run** (add work, redirect, answer).
- `get_findings` — poll status + structured findings (functional + visual) + evidence.
  `wait` (int ms, 0..120_000) long-polls for a terminal verdict before reading;
  omit/0 reads now. `fields` projects a subset of findings keys
  (`status|steps|bugs|visual|summary|evidence`, min 1) and is never truncated.
  A whole-object read caps top-level lists at 20 items, attaching
  `truncated: { <field>: {returned,total} }` per capped field plus a steering
  note pointing at `fields=[...]`.
- `describe` — list targets/config for this project (lazy schema) + the run it holds.
  `target` narrows the catalog to a single entry; an unknown name fails loud
  (`TargetNotFoundError`).
- `end_session` — close it.

NEVER ship click/type/screenshot as separate tools — that floods context.
Findings carry BOTH functional bugs AND visual/UX feedback ("how it looks").

Two layers (`docs/idea/mcp-tools.md`): outer = few conversational MCP tools (smart
Claude); inner = the debug agent's belt (`observe`/`act`/`look`/`report`), SQL-like,
heavily parameterized (`query`/`fields`/`filters`), one `act` not six. `look` = the
eyes: sends a screenshot to the **vision guy**.

`observe({kind})` reads `tree | screenshot | console | network | tabs`.
`act({action})` does `click | type | key | scroll | navigate | wait | switch_tab`,
and returns the tab list whenever more than one is open — a click that opens a tab
otherwise reads to a blind driver as "nothing happened".

A default `network` read hides _successful_ static assets and reports `hidden` + how
to see them. Measured on a Vite dev server: 45 script loads to 3 API calls, so an
unfiltered tail of 50 returned zero API traffic. Failed requests are never hidden.

## CLI (bin: `ui-debugger-mcp`)

- no args → run the stdio MCP server (default).
- `init` → scaffold: create the configured workspace (`./tmp/ui-debugger-mcp/`
  by default). If no project config exists, write a starter config (free-model
  defaults + `web` stub) at `.dz/ui-debugger/ui-debugger-mcp.json` when a `.dz/`
  dir exists, else at the root `.ui-debugger-mcp.json`. Add `tmp/` to `.gitignore`
  by default, or a matching rule for a custom workspace unless its project-relative
  path starts with `..`. For an in-project directory such as `..cache`, add the
  ignore rule manually.
  Print the `.mcp.json` snippet to stdout. NEVER writes the API key.
- `status` → the active run for this cwd: session id, target, goal, server pid
  (+ alive?), verdict, finding counts. Reads `state.json` + `findings.json`. No API key.
- `stop` → SIGTERM the recorded server pid (graceful — the server ends the run,
  closes the browser, frees the profile), mark `stopped`.

The server drops `<workspace>/state.json` (pid + active session) on start so these
work from a separate process; SIGTERM/SIGINT also end the run cleanly. One run per
project (cwd) → no run selector needed.
