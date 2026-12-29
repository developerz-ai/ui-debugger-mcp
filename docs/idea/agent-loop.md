# The agent loop — a conversation

The smart agent and the small debug agent hold a **live conversation** inside a
session. Not fire-and-forget, not a remote control. The smart agent gives intent
in plain language; the small agent works and reports; the smart agent can keep
talking **while the small agent is still working**.

## Roles

- **Smart agent** (Claude / you) — high level. Sets goals, reads findings, fixes
  code, gives feedback, decides when it's done.
- **Small agent** (inside this server) — does the work. Drives the target,
  watches console + network, screenshots, judges how it looks, reports findings.

## The flow

```
smart → start_debug   "On web: log in as test@x, go to checkout, buy item #3."
small ↘  (working: navigates, clicks, watches) → streams progress + findings
smart → send_message  "Also tell me if the price total looks wrong."   ← injected mid-run
small ↘  ...continues, folds in the new ask
smart → get_findings  terminal verdict, bugs[], visual[], evidence paths, pass/fail per step
smart    (fixes code)
smart → end_session   closes the settled run
smart → start_debug   reruns the goal
smart → get_findings  confirms fixed / reports what's still broken
smart    ...loop...
smart → end_session   final cleanup
```

## Mid-run message injection

The smart agent can send messages **while the small agent is working**:

- add work ("also check the mobile view")
- redirect ("skip checkout, the login is the bug")
- answer a question the small agent raised
- tighten the goal ("only care about the navbar now")

The small agent picks these up between steps and adapts. This is what makes it a
conversation, not a job queue. Once the run settles, `send_message` rejects new
messages. Use a fresh run to verify a fix.

## Two kinds of feedback

The small agent reports BOTH:

1. **Functional** — does it work?
   - JS errors (console), failed/hung requests (network), dead buttons,
     wrong navigation, broken flows.
2. **Visual / UX** — how does it look?
   - overlap, cut-off text, bad spacing, misalignment, contrast, broken
     responsive layout, "this looks unfinished."
   - Backed by screenshots so the smart agent can judge too.

Visual feedback is the hard part a code-only agent can't see — that's the point.

## The bigger loop: find → fix → test

Designed for **Claude controlling the whole thing**:

```
1. FIND   small agent runs the flow → returns bugs + visual issues + evidence
2. FIX    Claude edits code to fix them
3. RE-RUN end_session, then start_debug → small agent confirms or reports what remains
          After the final verdict, call end_session for cleanup.
4. TEST   Claude writes integration tests that lock the fix in
          (the story the small agent ran is a ready-made test spec)
5. PR     the run's screenshots stitch into a captioned replay video;
          Claude attaches it to the PR as evidence
```

So a debug story doubles as a test spec: once it passes, Claude turns it into a
real integration test so the bug can't come back — and the same run yields a
short **captioned video** of the flow working, attached to the PR (see
[`workspace.md`](workspace.md#pr-replay-video)).

## Findings shape (what comes back)

```
status:   running | passed | failed
steps:    [ { step, ok, note, screenshot } ]
bugs:     [ { kind: "console"|"network"|"flow", detail, evidence } ]
visual:   [ { issue, where, severity, screenshot } ]
summary:  one-paragraph verdict for the smart agent
evidence: ./tmp/ui-debugger-mcp/<project>/sessions/<id>/...
```

Structured + Zod-validated, so the smart agent never parses prose.
