# MCP tools — the two-layer design

Two layers of tools, two different audiences. The rule
"few parameterized tools beat many" applies to both, but the win lands differently at each layer.

```
 smart Claude
     │  ── OUTER: MCP tools (this server exposes) ── few, conversational
     ▼
 debug agent  (small model, in-server, Vercel AI SDK)
     │  ── INNER: agent tool belt (observe / act / report) ── few, parameterized
     ▼
 adapter contract  (12 methods: open · find · click · type · pressKey · scroll · readState · screenshot · waitFor · console · network · close)
     │  ── protocol / libs ──
     ▼
 browser (CDP) · desktop (X11/Wayland) · android (ADB)
```

The whole point: **the agent boundary is the compression.** All the per-click
complexity lives at the inner layer. The smart agent never sees it.

---

## Outer layer — what smart Claude sees

A tiny, constant-size surface. The smart agent talks **goals and feedback**, not
clicks. This is the "don't ship one tool per action" rule taken to its limit —
the small agent absorbs every low-level action, so the MCP surface stays ~5 tools
no matter how complex the debugging gets.

| Tool           | Input                                                        | Returns                                                                                |
| -------------- | ------------------------------------------------------------ | -------------------------------------------------------------------------------------- |
| `start_debug`  | `{ target, goal, criteria?, url?, as?, replace?, timeout? }` | `session_id`                                                                           |
| `send_message` | `{ session_id, message }`                                    | ack — inject work mid-run                                                              |
| `get_findings` | `{ session_id, wait?, fields? }`                             | status + findings + evidence paths (+ `truncated`)                                     |
| `describe`     | `{}` or `{ target }`                                         | targets catalog + config (lazy), incl. `personas[]`, `notes`, and the active `session` |
| `end_session`  | `{ session_id }`                                             | closes it                                                                              |

### `as` — sign in without spending steps

`as` names a configured auth persona (`targets.<t>.auth.<name>`, see
[`config.md`](config.md)). The run signs in **out-of-band** before the driver's
first step, so the login costs no driver steps. The prompt gets the persona
name, not the credentials. Persona values are masked in text logs and
model-bound tool text, but screenshots can show on-screen secrets to a vision
model or multimodal driver. An unknown name fails with the valid names,
and a failed login stops the run. `describe` lists only the persona names per
target, so a caller discovers them without reading the config file.

### A lost `session_id` is a detour, not a dead end

One run per project (cwd), so a forgotten `end_session` used to wedge it: the next
`start_debug` was refused and the only recovery was the out-of-band
`ui-debugger-mcp stop` — a shell the caller (an AI whose context just got
compacted) may not have. Two in-band ways back:

- **`describe` reports `session`** — `{ id, status, goal }` for the run this
  project holds, active or just-settled. Read it with `get_findings`, close it
  with `end_session`, or decide it is stale.
- **`start_debug({ replace: true })`** — take the project over: the active run is
  ended first (the `end_session` path — managed Chrome stopped, an attached
  browser only disconnected, web attach first restoring the adopted tab's
  pre-run URL best-effort, profile lock freed), then the new run starts.

The refusal stays the default, and it names the id plus each of those calls. A
silent takeover is the wrong default: it kills a healthy run whose own caller is
still watching it. Replace only ever touches a run **this** server owns — one
held by another live server is still refused, because its browser is not ours to
close.

### Truncation is structural, not just prose

A whole-object `get_findings` caps each list at 20 and says so **in the payload**:
`truncated: { steps: { returned: 20, total: 57 } }`, alongside the text note
pointing at `fields=[…]` (a projected read is never capped). Prose alone let a
caller that skipped the note conclude the run found exactly 20 issues.

### Why plain few-tools, not the 3-tool meta-dispatcher

The bible's `list/describe/manage_resource` dispatcher is for **large CRUD
surfaces** (50+ resources). We have ~5 verbs hit every turn — the bible says
plainly: _"for a handful of resources hit on every turn, plain tools can still
win — the handshake never amortizes there."_ So: plain tools, no dispatcher.

### Apply the parameterization rule anyway

- **Fold, don't multiply.** One `get_findings` with a `fields` param — not
  `get_status` + `get_bugs` + `get_screenshots`. Model asks for what it needs.
- **Rich `describe`.** Carry each target's name + one-line capability inline
  (list_resources-style) so the smart agent picks a target without a round-trip.
- **`criteria` over tool variants.** Pass/fail rules go in a param, not in
  `start_debug_strict` vs `start_debug_loose`.

### Anti-patterns (outer)

- ❌ Exposing `click`, `type`, `screenshot`, `navigate` to smart Claude. That's
  playwright-mcp — chatty, expensive, one action per round-trip. The whole
  project exists to **not** do this.
- ❌ A tool per target (`debug_web`, `debug_mobile`). Target is a param.

---

## Inner layer — the debug agent's tool belt (SQL-like)

The small model drives the target through its own Vercel AI SDK tools. Here
granularity is needed (it really does click and type), but still **few + heavily
parameterized** — treat each protocol like **SQL/REST, not RPC.** The bible:
_"AIs are very good at SQL and REST precisely because those interfaces are
heavily parameterized — one SELECT, one GET, dozens of knobs. That's the same
shape MCP tools should have."_ So: a handful of verbs, lots of composable params.

| Tool      | Shape                                                                                                | Maps to / routes                                                                                                                                                                           |
| --------- | ---------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `observe` | `{ kind, query?, fields?, filters?, limit?, within? }`                                               | `tree` → `readState` · `screenshot` → `screenshot` · `console` → `console` · `network` → `network` · `tabs` → `tabs` (optional)                                                            |
| `act`     | flat object: `{ action, target?, text?, clear?, key?, direction?, amount?, networkIdle?, timeout? }` | `find`, then `click`/`type`/`pressKey`/`scroll`/`open`/`waitFor`/`selectTab` (optional) — picked by the `action` enum (`click`, `type`, `key`, `scroll`, `navigate`, `wait`, `switch_tab`) |
| `look`    | `{ question?, expect? }` → `{ description, matches?, issues[] }`                                     | **vision model** (see [`models.md`](models.md))                                                                                                                                            |
| `report`  | `{ status, steps[], bugs[], visual[], dismissStreamed?, summary? }` (Zod)                            | → surfaced via `get_findings`                                                                                                                                                              |
- **One `act`, not six tools.** `act({action:"click", target})` beats
  `click_element` / `fill_input` / `press_key` — one flat object with an enum discriminant.
- **One `observe` for all channels.** `kind` selects tree / screenshot / console / network / tabs.
- **`look` is the eyes.** The driver is a fast **blind text model**; `look` sends
  the screenshot to a **vision model** that describes / judges how it looks and
  answers questions. Blind-driver + sighted-describer — see [`models.md`](models.md).
- **`report` is the bridge.** Structured, Zod-validated; exactly what outer
  `get_findings` returns. No prose parsing.

### SQL-like parameters (the knobs)

Push composition into params, like a `SELECT`:

| Param              | Like               | Use                                                                                             |
| ------------------ | ------------------ | ----------------------------------------------------------------------------------------------- |
| `query`            | `WHERE` / selector | target a node: CSS/role/text (web), a11y role+name (desktop), resource-id/text (android)        |
| `fields`           | `SELECT cols`      | sparse reads — ask only for role/name/bounds, not the whole tree                                |
| `filters`          | `WHERE field_op`   | `{ visible_eq: true, role_in: ["button","link"] }`; network: `{ pending_eq: true }` = in flight |
| `limit` / `within` | `LIMIT` / scope    | cap tree size; scope to a subtree/region                                                        |
| `kind`             | table              | `tree \| screenshot \| console \| network \| tabs`                                              |

One `observe({kind:"tree", query:"role=button[name=Checkout]", fields:["bounds","enabled"]})`
beats a dozen `get_*` tools. The model composes the call; that's what it's good at.
**Whitelist** allowed `fields`/`filters` per adapter — don't ship an injection surface.

The agent loop is **adapter-blind** — `act`/`observe` hit the shared contract;
the contract is implemented per protocol below.

---

## System prompts — we own them, provider-agnostic

The debug agent's behavior comes from **our** system prompts, checked into this
repo — **not** from whatever a 3rd-party model does by default. Any
OpenAI-compatible router lets the model swap freely; the prompt must make any
competent model behave the same.

- **In-repo, versioned, tested.** Prompts live under `src/agent/prompts/`
  (e.g. `debug-agent.ts`, per-target addenda). Treated as code: reviewed,
  diffed, unit-tested against expected tool-call behavior.
- **Don't rely on model defaults.** Never assume the model "knows" to take a
  screenshot on failure, report visual issues, or stop at the goal. Spell it out:
  the loop, when to `observe` vs `act`, what a finding must contain, pass/fail
  rules, when to ask the smart agent vs proceed.
- **Composed, not monolithic.** Base debug-agent prompt + target addendum
  (web/desktop/android specifics) + the app's address + the signed-in persona +
  the target's `notes` (what is expected of this app) + the session's `story` +
  `criteria`. Same composition pattern as [developerz-ai/ai-task-master](https://github.com/developerz-ai/ai-task-master) subagents.
- **Provider-agnostic.** No vendor-specific tricks. Swap deepseek↔GLM↔Llama via
  any OpenAI-compatible router and the prompt still drives the same loop.

This is what makes the debugger reliable across model choices instead of
inheriting some provider's unstated behavior.

---

## Bottom layer — protocols / libs

The adapter contract bottoms out in real protocols (see
[`adapters.md`](adapters.md), [`desktop-control.md`](desktop-control.md)):

| Adapter | Protocol                   | Likely lib                                               |
| ------- | -------------------------- | -------------------------------------------------------- |
| browser | CDP                        | Playwright / puppeteer-core (drive directly, in-process) |
| desktop | X11/Wayland input + AT-SPI | xdotool / ydotool / libei + AT-SPI (`Atspi` GI)          |
| android | ADB                        | adb + uiautomator (or Appium UiAutomator2)               |

### Build vs reuse (web)

Because the brain is in-server, the web adapter wraps the **Playwright library
directly** — simpler than mounting playwright-mcp as a client (no second MCP
hop, full CDP access for console/network). Desktop + android have no
off-the-shelf MCP worth wrapping → custom adapters over the libs above.

> If we ever _did_ want to reuse an external MCP (e.g. chrome-devtools-mcp), the
> debug agent would mount it as an **MCP client** (`@ai-sdk/mcp`, gold-standards
> pattern) and merge its tools into the inner belt. Not needed for v1.

---

## Implementation notes

- Outer tools: defined with Zod input schemas; `describe` doubles as the catalog.
- Inner tools: Vercel AI SDK `tool()` with flat-object `inputSchema` (action enum + per-action params).
- Everything Zod-validated at the boundary. Custom errors, never generic `Error`.
- Cost: outer surface is flat (~5 tools); the smart agent's context never grows
  with debugging complexity — that's the design goal.
