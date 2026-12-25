# Architecture and targets

Moved out of the root `CLAUDE.md`, which says when to read it.

## Architecture

- `src/main.ts` — CLI entry (help/version/init/status/stop).
- `src/cli/help.ts` — help and version
- `src/cli/init.ts` — scaffold
- `src/cli/control.ts` — status and stop
- `src/boot.ts` — server boot: owner-lock gate → config → workspace → provider/models → stdio MCP server.
- `src/mcp/` — MCP server, tool defs (few fat tools, NOT one-per-action).
- `src/agent/` — debug agent (Vercel AI SDK loop). The **fast guy** (driver) +
  the **vision guy** (eyes via `look`). Models per role via OpenAI-compatible
  router (OpenRouter default). Defaults: free models per role + one paid
  `fallback` behind each (`src/agent/fallback.ts`).
  - `prompts/` — OUR system prompts: in-repo, versioned, tested, provider-agnostic.
    NEVER rely on a 3rd-party model's defaults. Written compressed — they are
    resent every step ([claude-code-bible/docs/11-compressed-config.md](https://github.com/sebyx07/claude-code-bible/blob/main/docs/11-compressed-config.md)).
- `src/adapters/` — target control behind one shared contract.
  - `browser/` — web via CDP (headless default). ✅ shipped.
  - `desktop/` — X11/Wayland windows. Covers desktop app AND mobile emulator. ✅ shipped.
  - `android/` — ADB + uiautomator. ✅ shipped.
- `src/session/` — cwd-keyed session, per-project workspace, state.
- `src/config/` — load the project config (`.dz/ui-debugger/ui-debugger-mcp.json`
  first, root `.ui-debugger-mcp.json` fallback), resolve model/targets.
- `src/services/` — business logic. Thin handlers, logic here.
- `src/errors.ts` — custom error classes (base `UiDebuggerError` + `ConfigError` /
  `AdapterError` / `AuthError` / `AgentError` / `WorkspaceError` / `ProviderError` /
  etc.). No generic `Error`.

## Targets (one project, many)

| Target  | Adapter | Protocol                                                          | Reads          |
| ------- | ------- | ----------------------------------------------------------------- | -------------- |
| web     | browser | CDP                                                               | DOM            |
| desktop | desktop | X11/Xvfb; Wayland: wlroots capture (`grim`) only, no native input | a11y tree      |
| mobile  | android | ADB (uiautomator)                                                 | view hierarchy |

Three adapters, one shared contract. Story names the target. iOS out of scope on Linux.

**managed** = server launches + owns the target; **attach** = connects to a running
one (`cdpUrl` for web, `adbSerial` for android) and NEVER starts/stops it. Managed
picks the binary via `executablePath`/`emulatorPath`.
