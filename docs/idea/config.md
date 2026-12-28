# Config

Two files. Clean split: secrets vs project settings.

## `.mcp.json` — how to launch (gitignored, secret)

Standard local MCP server entry. The smart agent's host (Claude Code, Cursor, …)
reads it and spawns this server over stdio.

```jsonc
{
  "mcpServers": {
    "ui-debugger": {
      "command": "npx",
      "args": ["-y", "@developerz.ai/ui-debugger-mcp@latest"],
      "env": {
        "OPENAI_API_KEY": "sk-...",
        "OPENAI_BASE_URL": "https://openrouter.ai/api/v1"
      }
    }
  }
}
```

- Holds the **model API key + base URL** (the agent's brains run in-server).
- Any **OpenAI-compatible router** — `OPENAI_BASE_URL` + an API key in
  `OPENAI_API_KEY` or `OPENROUTER_API_KEY` (`OPENAI_API_KEY` wins when both are
  set). Default base URL: OpenRouter. Also works: z.ai, DeepSeek, or any
  OpenAI-compatible endpoint. See _Providers_ below.
- Gitignored — never commit the key.
- `bunx` works too.

## Bootstrapping — `ui-debugger init`

With no arguments, `ui-debugger-mcp` runs the stdio server. `init` scaffolds a
project; `status` inspects an active run and `stop` ends it. Use `--help` (`-h`)
for usage or `--version` (`-v`) for the installed version.

```bash
npx @developerz.ai/ui-debugger-mcp@latest init   # run in the project root
```

`init` (idempotent — won't clobber existing files):

1. creates the configured workspace, defaulting to `./tmp/ui-debugger-mcp/`
2. writes a starter config — the free-model defaults + a `web` target stub
   (`http://localhost:3000`) — only if absent, at `.dz/ui-debugger/ui-debugger-mcp.json`
   when the repo already has a `.dz/` dir, else at the root `.ui-debugger-mcp.json`
3. adds a `.gitignore` rule for a workspace inside the project (`tmp/` by default)
4. prints the `.mcp.json` snippet to paste (never writes your API key)

Then edit targets/urls to match the app. The dir + config are all the server
needs to start a session for that project.

## Project config — how to debug this app (committed)

Per-project. Lives in the repo, travels with it. Describes the app + targets.

Two candidate locations, one shape (see the `Resolution order` below):

1. **`.dz/ui-debugger/ui-debugger-mcp.json`** — for repos that consolidate their
   agent config under `.dz/`. Checked FIRST; wins when both exist.
2. **`.ui-debugger-mcp.json`** (repo root) — the original location, now the
   legacy fallback.

When both exist the `.dz/` copy wins and the tool prints one line naming the
ignored root file — so root edits that silently do nothing are never a mystery.
A `.dz/` copy that fails to parse is an error, exactly as a bad root copy is;
the root file is NOT read in that case.

```jsonc
{
  "models": {
    // per-role, swappable — see models.md
    "driver": "particle-ai/particle-1:free", // fast guy — controls (blind, text)
    "vision": "nvidia/nemotron-3.5-super-vl:free", // vision guy — describes screenshots
    "summary": "baidu/ernie-5.5-flash-preview:free", // optional — compress findings
    "fallback": "deepseek/deepseek-v4.1-flash:floor" // optional — paid model behind every role
  },
  "workspace": "./tmp/ui-debugger-mcp",
  "targets": {
    "web": {
      "adapter": "browser",
      "url": "http://localhost:3000",
      "headless": true, // optional — defaults to true
      "notes": "needs seeded data — empty tables are expected on /new", // preconditions — see below
      "debugLogin": { "param": "debug-ai" }, // skip captcha, not auth
      "auth": {
        // named login personas — see below
        "admin": {
          "path": "/login",
          "fields": { "email": "admin@dev.local", "password": "admin" },
          "submit": "Sign in"
        }
      },
      // --- managed mode (default): server launches + owns Chrome ---
      "executablePath": null, // null = auto-detect Chrome/Chromium
      "profile": "chrome-user-data", // persistent profile dir under the workspace
      // --- attach mode: connect to an already-running browser ---
      "cdpUrl": null // set → attach over CDP, server does NOT start/stop it
    },
    "desktop": {
      "adapter": "desktop",
      "launch": "my-desktop-app", // foreground command; stays alive while the app window is open (managed)
      "window": { "title": "My Desktop App" }, // MCP desktop targets need a title or class (WM_NAME/WM_CLASS)
      "display": null // X11 DISPLAY, e.g. ":99" for Xvfb; null = inherit env
    },
    "mobile": {
      "adapter": "android", // ADB-driven (uiautomator + screencap)
      // --- managed mode (default): server boots the emulator ---
      "avd": "my-avd", // emulator @my-avd
      "emulatorPath": null, // null = auto-detect first executable file: $ANDROID_HOME → $ANDROID_SDK_ROOT → ~/Android/Sdk → ~/Library/Android/sdk → PATH (a non-executable candidate falls through)
      "headless": true, // default; -no-window + software GL + -no-audio
      "emulatorArgs": [], // appended verbatim, e.g. ["-http-proxy", "…"]
      // --- attach mode: talk to an already-running device/emulator ---
      "adbSerial": null // e.g. "emulator-5554" or "host:5555" → attach, no start/stop
    }
  }
}
```

For managed desktop targets, `launch` must run in the foreground and stay alive
while the app window is open. Do not use `app &`, `nohup`, or backgrounding or
daemonizing wrappers: the server must track the live app process throughout the run.

## `notes` — what is EXPECTED of this app (any adapter)

A freshly-migrated app with no seed data renders empty states everywhere, and the
driver correctly-but-uselessly reports _"the table is empty"_ as the run's
headline defect. `notes` is where the preconditions live, so the driver is told
once instead of finding out the expensive way.

```jsonc
"web": {
  "adapter": "browser",
  "url": "http://localhost:3000",
  "notes": "needs seeded data — empty tables are expected on /new\nfirst load shows an onboarding modal; dismiss it\ndark mode is the default theme"
}
```

|          | `notes` (this)                                  | `goal` (`start_debug`) |
| -------- | ----------------------------------------------- | ---------------------- |
| Scope    | the target — **every** run against this app     | one run                |
| Lives in | the project config (`.dz/…` or root), committed | the call               |
| Says     | what is always true                             | what to do this time   |

One fact per line. They become a `## Known about this app` section of the composed
system prompt (`agent/prompts/compose.ts`), ahead of the goal: _stated by the
project, treat as expected, never `report` one as a bug — and a screen that
CONTRADICTS one IS worth reporting_. A note is context, not a gag order.

**Both consumers get them.** The same section is composed into the SEPARATE
vision model's prompt too — the provider behind `look` (`agent/belt/look.ts`),
which is a different model from the driver whenever control and vision are
split. Without it, a configured expected empty state came back from the eyes as
a visual issue and was persisted in `findings.json` as a defect. With it, an
expected condition is never an issue, and a screen that CONTRADICTS one is still
reported. A self-look run (control == vision) needs nothing extra — the driver
already carries the notes in its own prompt.

**Bounded, and loud about it.** Max 1000 characters (`TARGET_NOTES_MAX_CHARS`),
enforced at config validation — over it, the config fails to load naming the cap.
This section is part of the system prompt, which is resent to the provider on
EVERY step, so an essay here is paid for per step for the whole run. It is never
silently truncated: a caller has to know exactly what the driver was told.

`describe` returns each target's `notes` verbatim, so the caller can see what the
run was told without opening the file.

## `auth` — named login personas (web)

`debugLogin` skips a **captcha**, never auth. `auth` is where "how to sign into
this app" lives, so it is written once instead of re-typed into every `goal`.

```jsonc
"auth": {
  "admin": { "path": "/login", "fields": {…}, "submit": "Sign in" },
  "user":  { "path": "/login", "fields": {…}, "submit": "Sign in", "expect": "text=Sign out" }
}
```

Then `start_debug({ target: "dashboard", as: "admin", goal: "open Audit and …" })`.

| Key      | Meaning                                                            |
| -------- | ------------------------------------------------------------------ |
| `path`   | login page — relative to the target `url`, or absolute             |
| `fields` | hint → value. The KEY locates the control, the VALUE is typed      |
| `submit` | the control that submits — a button/link label, or a selector      |
| `expect` | optional proof of success: something only a signed-in page renders |

**Field keys** are tried most-specific first: `name`, then `id`/`type`, then
`data-testid`, then `aria-label`, then `placeholder`, then the accessible name.
A key that already looks like a selector (`#user`, `[data-testid='email']`,
`input[name=u]`, `css=…`) is used verbatim.

**The login runs out-of-band**, between the first navigation and the driver's
first step — the driver never performs it and never receives the values. Two
reasons: a recipe in the system prompt would be resent to the provider on _every_
step (the repo's rule is that a secret never enters the model's context), and an
in-trail login spends 4-8 of the run's steps on work with one correct answer. The
trail stays honest — the login's actions are recorded as steps, marked as the
pre-run sign-in, with lengths where the values were.

**Everything fails loud, before the run:**

| Situation                                     | What happens                          |
| --------------------------------------------- | ------------------------------------- |
| `as` names no configured persona              | `ConfigError` listing the valid names |
| `as` on a non-web target                      | `ConfigError`                         |
| a field / the submit control does not resolve | `AuthError` naming it and the URL     |
| submitting left the run on `path`             | `AuthError` — never a signed-out run  |
| `expect` set but never appears                | `AuthError`                           |

The last two matter most: a run that silently continues logged out reports every
screen behind the login as an empty page, which reads to the caller exactly like
a real UI bug.

**Redaction.** Persona values never reach the system prompt, and every line this
run writes to `logs/agent.log`, `logs/network.log` and `logs/console.log` is
passed through a value-keyed redactor first (`<redacted, N chars>`), including the
percent-encoded, `+`-for-space and JSON-escaped spellings a form POST produces.
Redaction covers text, not screenshots: secrets rendered on screen can reach
the vision model. `describe` reports persona **names** only.

**These are dev credentials in a committed file.** Point `auth` at a local/seeded
environment, never at production secrets — same posture as any seed fixture.

## Browser session: managed vs attach

The server runs the web target one of two ways, picked by `cdpUrl`:

|                 | **Managed** (default, `cdpUrl` unset) | **Attach** (`cdpUrl` set)                                  |
| --------------- | ------------------------------------- | ---------------------------------------------------------- |
| Who owns Chrome | the server launches it                | already running, someone else's                            |
| Start / stop    | server's job                          | **never** — not its process                                |
| Profile         | persistent dir under the workspace    | whatever that browser already uses                         |
| Binary          | `executablePath` or auto-detected     | n/a                                                        |
| Use case        | normal local debugging                | a live/staging browser, a container, a remote CDP endpoint |

Rules:

- **Only launch/stop Chrome in managed mode.** If a `cdpUrl` is given, attach and
  drive it; do not touch its lifecycle or its profile.
- `executablePath` lets the user point at a specific Chrome/Chromium binary
  (channel, flatpak, custom build). Null → auto-detect. Managed mode only.
- Persistent profile (login, cookies) is a **managed-mode** feature — see
  [`workspace.md`](workspace.md). In attach mode the browser keeps its own state.
- `profile` resolves against the workspace root (`chrome-user-data` →
  `<workspace>/<project>/chrome-user-data`); an absolute path is used as-is. Unset
  → the default `chrome-user-data/`. The dir is created if missing.
- `headless` is optional and defaults to `true`.

## Resolution order

Implemented layers — resolved ONCE, when the server boots (`config/load.ts`):

1. project file — `.dz/ui-debugger/ui-debugger-mcp.json` first, falling back to
   the root `.ui-debugger-mcp.json` (legacy). Both present → `.dz/` wins, with a
   one-line notice naming the ignored root file; a bad `.dz/` copy errors without
   reading root.
2. env (`OPENAI_API_KEY` or `OPENROUTER_API_KEY` — the first wins when both are
   set — plus `OPENAI_BASE_URL`)
3. built-in defaults — managed + headless web, OpenRouter base url, and:
   - `driver` → `particle-ai/particle-1:free` (text, tools)
   - `vision` → `nvidia/nemotron-3.5-super-vl:free` (image)
   - `summary` → `baidu/ernie-5.5-flash-preview:free` (text)
   - `fallback` → `deepseek/deepseek-v4.1-flash:floor` (text + image + tools)

The layers govern disjoint fields, so no two of them compete for one key: the
project file owns models / workspace / targets, env owns only provider
credentials (the file has no provider section), the built-ins fill the rest.

All Zod-validated. Bad config fails fast and loud.

### Proposed, not shipped

- **Per-session config overrides.** A smart-agent message overriding config per
  session is a proposal; nothing reads one. `start_debug` takes no model,
  target or workspace override. The single per-run override that ships is
  `start_debug({ url })` for web targets — it replaces the target's configured
  url for THAT run only; a tool argument, not a config layer.
- **Per-call reloading.** Config is never re-read: a file edited after boot does
  not take effect in the running server. The next `start_debug` refuses to start
  on stale wiring and names the restart that picks the edit up
  (`config/fingerprint.ts`).

## Why split

- Secrets (`.mcp.json`) stay out of the repo.
- Debug settings (the project config, either location) stay in the repo, so
  every dev / agent that opens the project debugs it the same way.
- Matches the gold-standards rule: write project knowledge down, per project.

## Providers — OpenAI-compatible routers

We talk to **any OpenAI-compatible endpoint**: one `OPENAI_BASE_URL` + an API key
in `OPENAI_API_KEY` or `OPENROUTER_API_KEY` (`OPENAI_API_KEY` takes precedence
when both are set). No vendor lock-in (same posture as [developerz-ai/ai-task-master](https://github.com/developerz-ai/ai-task-master)).

- **OpenRouter** (default base url) — one key reaches every provider; model
  strings are `provider/model`, with optional routing suffixes passed through
  verbatim (`:floor` cheapest, `:nitro` fastest). Suffixes are NOT free-form: a
  `#…` suffix is rejected outright (`… is not a valid model ID`, HTTP 400), so
  the shipped defaults are catalog ids (`:free` is part of the id) or `:floor`. If a run dies at step zero with
  that message, the model string in your config is the thing to fix.
- **z.ai, DeepSeek, OpenAI, local (vLLM/Ollama), …** — point `OPENAI_BASE_URL`
  at their OpenAI-compatible URL and use that provider's model names.

### Defaults (free models, one paid fallback)

| Role       | Default                              | Why                                                    |
| ---------- | ------------------------------------ | ------------------------------------------------------ |
| `driver`   | `particle-ai/particle-1:free`        | free, tools — the high-frequency click loop            |
| `vision`   | `nvidia/nemotron-3.5-super-vl:free`  | free, multimodal — describes screenshots, judges looks |
| `summary`  | `baidu/ernie-5.5-flash-preview:free` | free — compress findings for the smart agent           |
| `fallback` | `deepseek/deepseek-v4.1-flash:floor` | paid, cheapest provider — takes over any failed call   |

`:free` models are rate-limited (~20 requests/min per model, a daily cap) and
can be throttled upstream at any time. So every role carries the `fallback`
model: a primary that answers 404 / 408 / 429 / 5xx / a transport error, or
returns nothing at all, has that same call re-issued on the fallback, and the
server prints `ui-debugger-mcp: <role> fell back <primary> -> <fallback> (<reason>)`
on stderr. A 400 is never retried elsewhere — it is a bad request. The fallback
stands in for every role, so it must take tools AND images. It is plain
request-level retry, so it works on any OpenAI-compatible gateway.

Override any role in the project config. Cheap fast model drives; the
vision model is spent only when eyes are needed. No code change to swap.
