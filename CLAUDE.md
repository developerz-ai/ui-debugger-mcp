# UI Debugger MCP

Bun · TypeScript · Vercel AI SDK · OpenAI-compatible router (OpenRouter default).
MCP server that debugs UIs autonomously.

Smart agent hands a goal (a "story") to a small fast agent inside this server. The
small agent drives the target, gathers evidence, reports findings. Smart agent fixes
code, asks again. Loop until the UI works. No human clicking.

**Goal: stuff WORKS + LOOKS NICE.** Three actors (`docs/idea/models.md`):

- **smart agent** — the boss (Claude/caller): sets goals, fixes code, loops.
- **fast guy** — the driver (fast, text-only, blind): controls the target.
- **vision guy** — the eyes (multimodal): describes screenshots, judges looks.

## Response Rules

- Execute. No preamble.
- Lead with action or answer.
- Terse. Fragments OK.

## What this is

- MCP **server** (stdio). Ships as npm package, run via `npx`/`bunx`.
- The agent brain runs **inside** the server (Vercel AI SDK). Not the caller's.
- Session keyed by **current dir** (cwd). One project = one session.
- One debug run at a time (persistent Chrome profile locks the profile).

## Reference repos (read for patterns, don't copy blind)

- [ai-task-master](https://github.com/developerz-ai/ai-task-master) — build template: Bun + TS + Vercel AI SDK, subagent-as-tool, MCP, Zod, Biome.
- [gold-standards-in-ai](https://github.com/developerz-ai/gold-standards-in-ai) — house rules (its `docs/`): few fat tools, SRP, custom errors, compressed config.
- [claude-code-bible](https://github.com/sebyx07/claude-code-bible) — deeper handbook (its `docs/`). `?debug-ai=true` login bypass pattern.

## Architecture and targets

`src/`: `main.ts`/`cli/` (entry), `boot.ts`, `mcp/`, `agent/` (+ `prompts/`), `adapters/{browser,desktop,android}`, `session/`, `config/`, `services/` (logic; handlers stay thin), `errors.ts`. Read [`docs/agent-reference/architecture.md`](docs/agent-reference/architecture.md) for what each owns, the model roles, and targets (managed vs attach — attach NEVER starts/stops the target).

## MCP tools and CLI

Few, fat tools: `start_debug`, `send_message`, `get_findings`, `describe`, `end_session`. NEVER ship click/type/screenshot as separate tools — that floods context.
Findings carry BOTH functional bugs AND visual/UX feedback ("how it looks").
CLI: no args (stdio server), `init` (NEVER writes the API key), `status`, `stop`.

Before you change a tool, its params or a CLI command, read [`docs/agent-reference/mcp-and-cli.md`](docs/agent-reference/mcp-and-cli.md).

## Config split

- `.mcp.json` — how to LAUNCH server (command, model API key + base url). Gitignored. Secret.
- Project config — how to DEBUG this app (models, targets, urls). Committed.
  Two candidate locations, one shape: `.dz/ui-debugger/ui-debugger-mcp.json`
  (checked FIRST; wins when both exist, with a one-line notice naming the ignored
  root file) or root `.ui-debugger-mcp.json` (legacy). A bad `.dz/` copy errors
  without reading root.

Project config shape:

```
models:  { driver, vision, summary?, fallback? }   per-role; defaults: free models, paid fallback
targets:
  web:     { adapter: "browser", url, headless, notes, debugLogin, auth, executablePath, profile, cdpUrl }
  desktop: { adapter: "desktop", launch, window, notes }  managed only; set window.title or window.class
  mobile:  { adapter: "android", adbSerial, notes }      attach — a real device
  mobile:  { adapter: "android", avd, emulatorPath? }   managed — `avd` only here
workspace: "./tmp/ui-debugger-mcp"
```
managed vs attach: `cdpUrl` (web) / `adbSerial` (android) → attach, never start/stop.

## Sessions, workspace, auth and notes

Read [`docs/agent-reference/sessions.md`](docs/agent-reference/sessions.md) before you change sessions, the workspace layout or logs, pruning, auth personas, target `notes`, or run takeover. Rules that always hold:

- The prune never touches `chrome-user-data/`. Everything that could collide across projects is keyed by cwd.
- `createSecretRedactor` (`src/redact.ts`) masks persona values in text logs and model-bound tool text. Screenshots are not redacted: a vision model or multimodal driver can see secrets rendered on screen. `describe` exposes persona names only. A failed login stops the run.
- Refuse-and-explain stays the DEFAULT for a second run; takeover is opt-in (`replace:true`) and only of a run THIS server owns.

## Login bypass (captcha)

`?debug-ai=true` escape hatch in the app under test. Skips **captcha only**, not
auth. Gate behind `ALLOW_AI_DEBUG_LOGIN` so it's off in prod. Captchas are the #1
blocker for headless agents.

## Finding code: ulsp

Ask the `ulsp` MCP server before a grep and read loop: `explore` for where something is and how it works, `relations` for who calls it. Before you change a symbol run `impact`, and fix the cause its callers share. Grep stays right for strings, comments and config.

## Commands

```
bin/setup              # fresh checkout: deps, dummy/web build, pinned Chromium + lib/launch checks
bin/dev                # preflight, then boot server in watch mode (bun run dev)
bin/check              # preflight + typecheck, lint, test (+ isolated BrowserAdapter integration)
bun test <file>        # unit tests < 10s
bun run lint:fix       # biome auto-fix
```

`bin/dev`/`bin/check` share `bin/lib/preflight.sh`: pinned bun, deps, dummy/web
build, Chromium launch. A miss names `bin/setup`. VS Code: `.vscode/` has tasks
(dev, test, lint:fix, typecheck, check, setup), launch configs (stdio server, current
test file) and Biome-on-save. The `chromium-libs` check runs inside `bin/setup`
only; it is NOT a public CLI subcommand (`main.ts` dispatches only init/status/stop).

## Coding Rules

### Think before coding

- State assumptions. Uncertain → ask.
- Multiple readings → present them, don't pick.

### Simplicity first

- Minimum code. No speculative abstractions.
- 200 lines that could be 50 → write 50.

### Surgical changes

- Touch only what the task needs. No drive-by refactors.

### Quality

- Files ≤ 500 LOC. One responsibility per file.
- Zod at every boundary (config, MCP input, findings).
- **Findings boundary**: `src/findings/schema.ts` defines the full findings shape.
  - {@link StepSchema}, {@link BugSchema}, {@link VisualIssueSchema}, {@link FindingsSchema}
- Custom error classes. Never generic `Error`.
- Strict TS, no `any`. Biome gates.
- Fail fast. Surface errors loud. No silent fallback.

## Adapter contract (the one real seam)

One interface so the agent loop is adapter-blind (`src/adapters/contract.ts`):
required — `selectorDialect · open · find · click · type · pressKey · scroll ·
readState · screenshot · waitFor · console · network · close`;
optional — `tabs · selectTab · takeUnrequestedLoads` (web only: the belt says
"unsupported" for `tabs`/`switch_tab` off web, and skips the load queue
silently). `selectorDialect` is a readonly PROPERTY (`'web' | 'native'`), never
a method. `close()` stops a managed target; for attach it disconnects only —
web attach first returns the adopted tab to its pre-run URL (best-effort).
Web → DOM. Desktop/mobile → a11y tree / view hierarchy — there is
no automatic vision/OCR fallback: the adapter never switches to pixels. The
only vision is the agent-level `look` (the vision model on a captured frame).

A custom-drawn surface (canvas, game, custom widget) exposes no a11y node, so
the adapter finds nothing there; Chromium/Electron need
`--force-renderer-accessibility`.

**Web reads cross document boundaries.** `readState` extracts from every frame,
translating child-frame bounds into page coordinates and tagging nodes with `frame`;
selector actions fall through to whichever frame holds the element. Iframe content is
otherwise invisible to page-level locators.

**Network entries are whole exchanges**, not status lines: `durationMs`, plus
`requestBody`/`responseBody`/`requestHeaders`/`responseHeaders` for `fetch`/`xhr`.
A failing request without its response body is a dead end — that is why this exists.
Credential header values are redacted to `<redacted, N chars>`: presence is
diagnostic, the secret must NEVER enter the model's context or the logs.
Body values under credential-shaped keys (password, token, secret, …) are masked
too, and password-field `value`s read as `<redacted, N chars>`. In-flight requests
read `pending: true` (filter `pending_eq`).

## See also

- `docs/standards/README.md` — the coding, structure and testing rules, each with its source.
- `docs/idea/overview.md` — the problem + the idea.
- `docs/idea/architecture.md` — full system design.
- `docs/idea/adapters.md` — adapter contract + targets.
- `docs/idea/desktop-control.md` — Linux tooling: X11/Wayland input, screenshots, AT-SPI, mobile.
- `docs/idea/agent-loop.md` — story → findings loop.
- `docs/idea/mcp-tools.md` — two tool layers, SQL-like params, in-repo system prompts.
- `docs/idea/models.md` — the three actors (smart agent / fast guy / vision guy), `look`, why CDP.
- `docs/idea/config.md` — `.mcp.json` + the project config (`.dz/…` or root).
- `docs/idea/workspace.md` — per-project space + logs.

## Note

NEVER use git worktrees — work directly in this checkout. Task big enough for
subagents → run them in this same checkout, split into disjoint pieces so no two
agents touch the same files.
