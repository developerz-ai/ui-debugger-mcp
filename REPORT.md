## Symptom

Scheduled weekly maintenance (2026-11-30T07) for `developerz-ai/ui-debugger-mcp` had to deliver at most one PR across four rows: `gate`, `tool-pins`, `deps`, `docs-truth`. A prior run of this task failed before doing work: `./bin/setup` exited 1 with `error: Missing script to execute. Pass --interactive to start the Node.js-compatible REPL.`

## Evidence

- `./bin/setup` on this checkout: `EXIT=0`, ending `==> ready. try: bin/check`. The prior failure did not reproduce; this box had bun 1.4.3 and node v24.21.0 and a clean tree at `49b393c`.
- CI tip: the newest push run of `ci.yml` on `origin/main` tip `49b393c` concluded `success`. Open weekly-maintenance PR: none (open pull requests list was `[]`). Both stop conditions were absent.
- `./bin/check` on fresh main (before changes): `EXIT=0`; stages `==> typecheck`, `==> lint`, `==> test`, `==> test (BrowserAdapter integration, isolated)`.
- Bun release facts: latest `bun-v1.4.5` published 2026-11-19T08:47:28Z; preceding release `bun-v1.4.4` published 2026-10-22T10:11:32Z. Pins were 1.4.3 in `ci.yml` (two jobs), `release.yml` and `mise.toml`.
- Node: current LTS line is 26 (nodejs.org release schedule); CI build and `mise.toml` pinned 24. The `pack-smoke` job on the `>=22` floor was left alone.
- Chromium: `playwright-core` browsers.json revision 1255 (Chrome 159.0.8154.6); `bin/setup` installed/verified it, `bin/check` e2e passed. The v2 cache-key comment in `ci.yml` still named the immutable v1 entry's `chromium-1228` revision; that literal was removed so the comment states a revision-agnostic reason (v1 was saved without the headless shell; the `bun.lock` hash keys each playwright-core revision).
- `bun audit --json`: `EXIT=0`, `"vulnerabilities": {}`. `bun pm ls --all`: `EXIT=0`, no advisory-relevant production entry.
- `docs-truth` checks: no missing `src/` paths, no missing `bun run` scripts, no missing `bin/` scripts. Model-id lists matched after the one fix below.
- After the edits: `./bin/setup && ./bin/check` => `EXIT=0`; `bin/setup` reported `==> bun 1.4.5 (...)`, `full chromium 159.0.8154.6 launched headless`, `==> ready. try: bin/check`; `bin/check` reported `41 pass`, `0 fail`, `115 expect() calls`, 41 tests in 1 file for the isolated integration plus the full typecheck/lint/unit suite.

## Root cause

Three rows were stale against upstream/tool state, plus one stale cache-key comment:

1. `tool-pins` Bun: `ci.yml` (both jobs), `release.yml` and `mise.toml` still pinned bun 1.4.3 while 1.4.5 had been published 2026-11-19 (11 days old at task time) and 1.4.4 on 2026-10-22. Pin bump is explicitly a maintenance-row change Dependabot does not cover.
2. `tool-pins` Node: CI build and `mise.toml` pinned node 24 while the current LTS line is 26. The `engines.node >=22` floor and the `pack-smoke` job pin are a member's call and were not touched.
3. `docs-truth`: `docs/idea/models.md` named the default driver and vision models as `particle-1:free` and `nemotron-3.5-super-vl:free`, but `src/config/load.ts` uses the full provider-prefixed IDs `particle-ai/particle-1:free` and `nvidia/nemotron-3.5-super-vl:free`. The first post-edit `bin/check` failed with a Biome formatter error on the edited table; `bunx biome format --write docs/idea/models.md` fixed the column widths.
4. `tool-pins` Chromium: the v2 cache-key comment in `ci.yml` pinned its explanation to the immutable v1 entry's old `chromium-1228` revision. It is history, not the current install (revision 1255), and would rot again on the next bump. Rewritten without the literal.

The prior run's `bin/setup` failure was environmental on that box, not reproducible here.

## Fix

- `.github/workflows/ci.yml`: `bun-version` 1.4.3 -> 1.4.5 in both the `bun` and `pack-smoke` jobs; `actions/setup-node` `node-version` 24 -> 26 in the build job only.
- `.github/workflows/release.yml`: `bun-version` 1.4.3 -> 1.4.5 (the sole allowed change in that workflow).
- `mise.toml`: `bun` 1.4.3 -> 1.4.5, `node` 24 -> 26.
- `docs/idea/models.md`: full provider-prefixed default model IDs for driver and vision; Biome-formatted table.
- `.github/workflows/ci.yml`: the Chromium cache comment now explains the immutable, incomplete v1 entry without naming a revision; the `playwright-v2` key itself is unchanged.

Not changed: `dependencies`, `package.json` version, `CHANGELOG.md`, the node floor, the `pack-smoke` node pin, or any `src/` file. The Chromium cache key itself needed no version change (keyed on `bun.lock`).

## Verify

On this checkout, run:

```sh
./bin/setup && ./bin/check
```

A fixed system prints `==> bun 1.4.5`, `==> ready. try: bin/check`, then `==> typecheck`, `==> lint`, `==> test`, `==> test (BrowserAdapter integration, isolated)` with `41 pass`, `0 fail`, and exit code 0.
