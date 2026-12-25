# Sessions, workspace, auth and notes

Moved out of the root `CLAUDE.md`, which says when to read it.

## Per-project workspace

`./tmp/ui-debugger-mcp/<project>/`

- `chrome-user-data/` — persistent profile (login, cookies, storage).
- `sessions/<id>/` — `story.md`, `screenshots/`, `findings.json`, `logs/`.
- `state.json` — session keyed by cwd.

The three log trails live in the SESSION, never at the project level:
`sessions/<id>/logs/{console,network,agent}.log` — `console` is the browser/app
console, `network` the request/response trail, `agent` the small agent's step
trail. Path pinned by `sessionPaths().logs` (`src/session/workspace.ts:150`),
written by `appendLog` (`src/session/findings-store.ts:157`).

Which files exist depends on the run: `console`/`network` come from the run's
capture sink — `CaptureSink` declared in `src/adapters/contract.ts` (re-exported
by `src/adapters/browser/cdp.ts`), written by `createCaptureSink`
(`src/services/session-builder.ts`) — threaded to the browser adapter (CDP
console + network) AND to the android adapter (logcat rows,
`src/adapters/factory.ts`). The web half is PUSH-based: the page's console
streams as it happens. The android half is READ-driven —
`AndroidAdapter.console()` streams the logcat rows it parses
(`src/adapters/android/android-adapter.ts` `console()`) — so a mobile run writes
`logs/console.log` only when the driver observes the console, and never writes
`logs/network.log` (ADB has no network channel). A desktop run writes neither.
`agent` is the agent sink (`src/services/session-builder.ts`).

Session id **is** a local timestamp: `YYYY-MM-DD_HH-MM-SS-NNNN`
(`2026-07-27_14-30-05-0001`). Fixed-width, so byte order == time order.

A starting run **prunes** `sessions/` to the newest 5 (itself included) before the
browser launches — evidence is heavy and nothing else ever removed it. Fails loud
(`WorkspaceError`); `chrome-user-data/` is never touched.

Everything that could collide across concurrently-debugged projects is keyed by
cwd — workspace root, profile, `sessions/`, `state.json`, the session registry,
the prune. Two editor windows on two apps never see each other
(`src/session/isolation.test.ts`).

## Auth — named personas (`start_debug({as})`)

`targets.<t>.auth.<name> = { path, fields, submit, expect? }` (web only). The
recipe lives in config, not in every `goal` string.

**Out-of-band, not in-trail.** The login runs between `adapter.open()` and the
loop's first step (`services/login.ts`) — the driver never performs it. Steps are
the scarce resource, and the prompt is resent every step, so a recipe in it would
ship the password to the provider on each one. The prompt gets a NAME-only
"already signed in as X" section; the trail gets the login's steps, marked as the
pre-run sign-in, with lengths where the values were.

Fail loud, always before the run: unknown `as` (ConfigError listing valid names),
unresolvable field/submit, a submit that left the run still on `path` (the check
when `expect` is omitted; with `expect`, the marker must show), or a
login page that redirected away (AuthError). That redirect is accepted as
"already signed in" ONLY for a sole persona whose `expect` shows on the landing
page (no `expect` → AuthError saying to set one); the trail says so. NEVER a silently signed-out run — that reports every screen behind
the login as an empty page.

**Redaction.** `createSecretRedactor` (`src/redact.ts` — the neutral home, a
sibling of `errors.ts`) is bound per run to the persona's values and wraps every
`logs/*.log` sink AND every model-bound belt output (observe network/tabs/tree
`value`, act results + errors, vision `look` text) — plain, percent-encoded,
`+`/form-encoded and JSON-escaped spellings. TEXT only: a screenshot sent to the
vision model can still show a secret rendered on screen. Its signature is the named `Redactor` type, `(text: string) => string`,
which every redactor parameter is annotated with. `describe` exposes names only.

## Target `notes` — preconditions, not a goal

`targets.<t>.notes` (any adapter) = what is EXPECTED of this app: "needs seeded
data — empty tables are expected on /new", "onboarding modal on first load".

Per-target config, NOT the per-run `goal`. Composed once into the prompt as
`## Known about this app`, ahead of the goal: treat as expected, never `report`
one as a bug; a screen CONTRADICTING one still is a finding. Capped at
`TARGET_NOTES_MAX_CHARS` (1000) — fails loud at config validation, never
truncated. The section rides every step; that is what the cap is for. `describe`
returns it verbatim.

**Both consumers.** The same preconditions reach the SEPARATE vision model too —
the provider behind `look` — so a configured expected state (an empty table) is
not filed as a visual defect; a screen CONTRADICTING one is still reported.
Self-look (control == vision) needs nothing: the driver carries them already.

## One run per cwd — never a wedged project

A forgotten `end_session` must not need the out-of-band CLI to recover:

- `describe` reports `session { id, status, goal }` — the run this server holds
  (active OR the retained auto-ended snapshot). The way back to a lost id.
- `start_debug({replace:true})` — opt-in takeover: ends the active run via
  `DebugService.end` (the `end_session` path — NEVER hand-rolled teardown), then
  starts. Only a run THIS server owns; a foreign one still refuses (its browser is
  not ours to close), and neither is a start still in flight.

Refuse-and-explain stays the DEFAULT: a silent takeover kills a healthy run its
caller is watching. The refusal names the id + `get_findings`/`end_session`/
`replace:true`.
