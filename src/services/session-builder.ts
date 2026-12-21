/**
 * Session builder — assemble one debug run from the resolved config.
 *
 * The heavy wiring behind `start_debug`, in one focused place: resolve the
 * target adapter (CDP browser today), build the inner belt
 * (`observe`/`act`/`look`/`report`) over it, compose the system prompt, and
 * bundle the loop runner the {@link Session} drives in the background. All of it
 * binds to a single per-run {@link FindingsStore} so the running progress trail
 * and the terminal `report` write to the same `findings.json`.
 *
 * Returns an *un-registered* session plus the `open`/`run` seams the service
 * fires only AFTER it has taken the project's profile lock — so a busy race never
 * leaks a launched browser. The builder stays adapter- and model-blind past this
 * seam; swapping the driver model or the target never touches the service.
 */

import { mkdir, writeFile } from 'node:fs/promises';
import type { LanguageModel, Tool } from 'ai';
import type { CaptureSink } from '../adapters/browser/cdp.js';
import { resolveTargetUrl } from '../adapters/browser/launch.js';
import type { Adapter } from '../adapters/contract.js';
import { createAdapter } from '../adapters/factory.js';
import { createActTool } from '../agent/belt/act.js';
import { createLookTool, createSelfLookTool } from '../agent/belt/look.js';
import { createObserveTool } from '../agent/belt/observe.js';
import { withRedactedOutput } from '../agent/belt/redact-output.js';
import { createReportTool } from '../agent/belt/report.js';
import { createActTrail } from '../agent/belt/trail.js';
import { createDebugAgent, runDebugLoop } from '../agent/loop.js';
import { composeSystemPrompt, type TargetName } from '../agent/prompts/compose.js';
import type { ResolvedConfig } from '../config/load.js';
import type { Target } from '../config/schema.js';
import { ConfigError, TargetNotFoundError } from '../errors.js';
import type { Step } from '../findings/schema.js';
import { createSecretRedactor } from '../redact.js';
import { pruneSessions, SESSION_RETENTION } from '../session/cleanup.js';
import { FindingsStore } from '../session/findings-store.js';
import { type LoopRunner, Session, type SessionAdapter } from '../session/session.js';
import {
  ensureSession,
  resolveProfileDir,
  sessionPaths,
  type WorkspacePaths,
} from '../session/workspace.js';
import { performLogin, type ResolvedAuth, resolveAuth } from './login.js';
import { redactFailure } from './login-failure.js';
import { createReplayStep } from './replay.js';
import { createSummarize } from './summarize.js';

/** The three actors the belt + loop + post-verdict step bind to, resolved once and shared across runs. */
export interface BuilderModels {
  /** fast guy — the blind text driver running the click loop. */
  driver: LanguageModel;
  /** vision guy — the multimodal eyes `look` calls through. */
  vision: LanguageModel;
  /** summary guy — condenses the terminal findings into one paragraph for the smart agent. */
  summary: LanguageModel;
  /**
   * Control + vision are the SAME multimodal model (probed at boot via the
   * provider catalog): `look` hands the frame straight to the driver instead
   * of a second blind vision call.
   */
  selfLook?: boolean;
}

/** What the builder needs that does not change between runs. */
export interface SessionBuilderDeps {
  config: ResolvedConfig;
  models: BuilderModels;
  workspace: WorkspacePaths;
  /**
   * Adapter factory seam — the default is the real one ({@link createAdapter}),
   * so every production caller is unchanged.
   *
   * A test injects a fake here to build a WEB target's session without a
   * browser: `createAdapter` for a browser target LAUNCHES a headless Chromium,
   * so asserting on what the builder wrote to disk used to need a browser
   * binary on the machine.
   */
  createAdapter?: typeof createAdapter;
}

/** The per-run inputs `start_debug` hands over. */
export interface BuildSessionParams {
  /** Stable session id (from `generateSessionId`). */
  id: string;
  /** Target name — a key in `config.targets` (e.g. `web`). */
  target: string;
  /** The story the smart agent wants done. */
  goal: string;
  /** Optional pass/fail criteria, one rule per line. */
  criteria?: string;
  /** Per-run URL the caller points the driver at (web); overrides the target's configured url. */
  url?: string;
  /** Named auth persona to sign in as before the first step — a key in the target's `auth`. */
  as?: string;
  /**
   * The run's remaining wall-clock budget (ms) at build time. Assembly happens inside
   * the caller's `timeout`, so the launch/connect wait shortens to fit it.
   */
  timeoutMs?: number;
}

/** A built-but-unregistered session plus the seams the service fires post-lock. */
export interface BuiltSession {
  /** Ready to register with the manager; not yet opened or started. */
  session: Session;
  /**
   * Navigate the adapter to the target (launches/attaches the browser page), then
   * — when `as` named a persona — sign in out-of-band, before the loop starts.
   * `timeoutMs` is the run's budget left AFTER the build — the first navigation
   * spends the caller's cap, never a fresh one of its own.
   */
  open(timeoutMs?: number): Promise<void>;
  /** The background loop runner handed to `session.start()`. */
  run: LoopRunner;
}

/** The builder seam the service calls through; the default binds {@link buildSession}. */
export type SessionBuilder = (params: BuildSessionParams) => Promise<BuiltSession>;

/** Bind {@link buildSession} to its shared deps, yielding the per-run {@link SessionBuilder}. */
export function makeSessionBuilder(deps: SessionBuilderDeps): SessionBuilder {
  return (params) => buildSession(deps, params);
}

/** Compact one-line JSON of a tool input for the agent log (truncated, never throws). */
function compactInput(input: unknown): string {
  try {
    const s = JSON.stringify(input);
    return s.length > 200 ? `${s.slice(0, 199)}…` : s;
  } catch {
    return String(input);
  }
}

/**
 * Wrap a belt tool so every call records its input to `logs/agent.log`, and any
 * thrown error is logged before it propagates — otherwise a belt failure (e.g. a
 * selector that resolves nothing) is invisible: the SDK feeds it back to the model
 * as a tool-error and the run just churns. The wrapper is transparent: same
 * input/output, it only observes.
 */
export function withToolLog(name: string, t: Tool, log: (line: string) => void): Tool {
  const original = t.execute;
  if (!original) return t;
  return {
    ...t,
    execute: async (input, options) => {
      log(`${name} ${compactInput(input)}`);
      try {
        return await original(input, options);
      } catch (err) {
        log(`${name} ERROR ${err instanceof Error ? err.message : String(err)}`);
        throw err;
      }
    },
  };
}

/**
 * The run's durable capture sink: redact, THEN append to the session's log channel.
 *
 * One writer for every captured row, whoever produced it — the browser's CDP
 * capture (console + network) and the android logcat drain alike. The adapters
 * never touch disk; they hand lines to this seam and the session decides what
 * lands in `logs/*.log`. Redaction happens HERE, on the way in, so no second
 * (unredacted) path to the trail can exist.
 *
 * Fire-and-forget by design: a capture burst must never block the adapter that
 * produced it, and a failed write must never fail the read that produced it.
 */
export function createCaptureSink(
  store: FindingsStore,
  redact: (line: string) => string,
): CaptureSink {
  return (channel, line) => {
    void store.appendLog(channel, redact(line)).catch(() => undefined);
  };
}

/**
 * Prompt addendum per adapter kind — one per shipped adapter.
 *
 * `satisfies` (not `:`) keeps the literal values while tying the keys to
 * `Target['adapter']`: a new config adapter kind without an addendum is a type
 * error, and an entry without a schema kind is an excess-property error.
 */
const ADDENDUM_TARGETS = {
  browser: 'web',
  desktop: 'desktop',
  android: 'android',
} satisfies Record<Target['adapter'], TargetName>;

/** Map a config adapter kind to its prompt addendum target — one per shipped adapter. */
function addendumTarget(adapter: Target['adapter']): TargetName {
  switch (adapter) {
    case 'browser':
    case 'desktop':
    case 'android':
      return ADDENDUM_TARGETS[adapter];
    default: {
      const unreachable: never = adapter;
      throw new ConfigError(`unknown adapter type: ${unreachable}`);
    }
  }
}

/**
 * The address `open()` hands the adapter: the URL to navigate to (web), or the
 * window-title hint (desktop — empty when `window` is unset, so the launched
 * window is driven), or empty for android (boot the emulator / attach, then the
 * agent launches the app itself via `act navigate` using the package/activity in
 * the story). The managed launch command itself lives in the target config.
 */
function openAddress(target: Target): string {
  if (target.adapter === 'browser') return target.url ?? ''; // url presence is enforced by resolveRunTarget
  if (target.adapter === 'desktop') return target.window?.title ?? '';
  return '';
}

/**
 * Apply the caller's per-run `url` over the configured target (web only), and
 * require that a web target ends up with *some* URL. Lets the boss point the
 * driver at a local dev server, a preview, or production per run instead of
 * pinning one address in config. Fails loud ({@link ConfigError}) on misuse.
 */
export function resolveRunTarget(target: Target, name: string, url: string | undefined): Target {
  if (url !== undefined) {
    if (target.adapter !== 'browser') {
      throw new ConfigError(
        `'url' only applies to web targets, but '${name}' is '${target.adapter}'`,
      );
    }
    return { ...target, url };
  }
  if (target.adapter === 'browser' && !target.url) {
    throw new ConfigError(
      `web target '${name}' has no URL — pass 'url' to start_debug or set it in .ui-debugger-mcp.json`,
    );
  }
  return target;
}

/**
 * Split a free-text blob into per-line entries; `undefined` when empty/absent.
 * Backs both the run's `criteria` and the target's standing `notes` — each is one
 * rule/fact per line, rendered as a list in the composed prompt.
 */
function splitLines(blob: string | undefined): string[] | undefined {
  if (blob === undefined) return undefined;
  const lines = blob
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  return lines.length > 0 ? lines : undefined;
}

/**
 * Render `sessions/<id>/story.md` — the human-readable record of what this run was
 * asked to do, so a person poking through the workspace after the fact doesn't have
 * to reconstruct the goal from `findings.json` alone.
 */
function renderStoryMd(
  target: string,
  address: string,
  goal: string,
  criteriaLines: string[] | undefined,
): string {
  const criteriaBlock = criteriaLines
    ? criteriaLines.map((line) => `- ${line}`).join('\n')
    : '(none)';
  // The address is not decoration: a run's own record of itself has to say WHICH app
  // it drove. Without it, findings from a run that wandered off-target are
  // indistinguishable after the fact from findings about the app you asked for.
  const addressLine = address ? `\n**Address:** ${address}\n` : '';
  return `# Story\n\n**Target:** ${target}\n${addressLine}\n## Goal\n\n${goal}\n\n## Criteria\n\n${criteriaBlock}\n`;
}

/**
 * The origin `act` pins a web run to — the app under test. Empty for desktop and
 * android, whose `navigate` means a window title or an app package, not a URL.
 */
function runOrigin(target: Target): string | undefined {
  if (target.adapter !== 'browser' || !target.url) return undefined;
  try {
    return new URL(target.url).origin;
  } catch {
    return undefined; // resolveRunTarget already validated it; never block a run on this
  }
}

/**
 * Assemble a debug run: adapter + belt + composed prompt + loop runner, all bound
 * to a fresh {@link FindingsStore}. Throws {@link TargetNotFoundError} if `target`
 * is not configured — BEFORE any device or browser launches, so a bad request never
 * leaks a process.
 */
export async function buildSession(
  deps: SessionBuilderDeps,
  params: BuildSessionParams,
): Promise<BuiltSession> {
  const { config, models, workspace } = deps;
  const { id, target, goal, criteria } = params;

  // `hasOwn`, never a plain index read: `targets` is a plain object, so
  // `targets['constructor']` (or `toString`, `valueOf`, `__proto__`) walks the
  // prototype chain and answers truthy — the guard would pass and the run would
  // die deeper as "unknown adapter type: undefined", after littering a session dir.
  const baseTarget = Object.hasOwn(config.targets, target) ? config.targets[target] : undefined;
  if (!baseTarget) {
    throw new TargetNotFoundError(`target '${target}' not found in config.targets`);
  }
  // "The boss tells the driver where to go": a per-run `url` overrides the target's
  // configured url. Web targets need one or the other — fail loud before any launch.
  const targetConfig = resolveRunTarget(baseTarget, target, params.url);
  // Before disk, before any launch: an unknown `as` must fail here, not silently
  // run the whole goal signed out — every screen behind the login would then read
  // as a broken UI. Resolved against the run's target so a per-run `url` override
  // still anchors the login path.
  const auth = resolveAuth(targetConfig, target, params.as);
  const effectiveConfig: ResolvedConfig =
    targetConfig === baseTarget
      ? config
      : { ...config, targets: { ...config.targets, [target]: targetConfig } };
  const addendum = addendumTarget(targetConfig.adapter);

  const paths = sessionPaths(workspace, id);
  await ensureSession(paths);
  // Housekeeping, before a browser is launched and before this run writes a byte:
  // keep the newest `SESSION_RETENTION` runs (this one included — it sorts newest)
  // and drop the rest, so the workspace stops growing forever. `protect` pins this
  // run's dir even if the clock moved backwards since the previous one.
  await pruneSessions(workspace, { keep: SESSION_RETENTION, protect: id });
  const criteriaLines = splitLines(criteria);
  const notes = splitLines(targetConfig.notes);
  const address = openAddress(targetConfig);
  const origin = runOrigin(targetConfig);
  await writeFile(paths.storyMd, renderStoryMd(target, address, goal, criteriaLines), 'utf8');
  // Bound once, applied to findings text and EVERY durable log line. A persona's
  // values are typed into the app, so they come back at us through the form POST
  // in `network.log` and through anything an adapter error quotes — the same
  // posture `log-format.ts` already holds for credential headers and `?token=`.
  const redact = createSecretRedactor(auth ? Object.values(auth.persona.fields) : []);
  // The store redacts findings TEXT on write; the sink redacts every captured
  // row on its way in — one writer, one redaction gate.
  const store = new FindingsStore(paths, redact);
  // The run's ONE capture sink — the browser's CDP capture and the android logcat
  // drain both stream into it, so every captured row is redacted on its way to disk.
  const onLog = createCaptureSink(store, redact);

  // `profile` is a browser-target key — no other adapter has a profile dir. A managed
  // launch lives in it; attach ignores it (that browser keeps its own state).
  // `ensureWorkspace` pre-creates only the default dir, so a custom one is made here.
  const profile = targetConfig.adapter === 'browser' ? targetConfig.profile : undefined;
  const profileDir = resolveProfileDir(workspace, profile);
  if (profile) await mkdir(profileDir, { recursive: true });

  // The adapter factory seam: the real factory by default, a fake in tests that
  // only care about what the builder WROTE (a web target's story.md) and not
  // about the browser that would drive it.
  const factory = deps.createAdapter ?? createAdapter;
  const adapter = await factory(target, effectiveConfig, profileDir, onLog, params.timeoutMs);
  // The prompt's eye mode MUST match the `look` tool bound below — self-look tells
  // the driver to judge the attached frame itself; the vision variant tells it to ask
  // the vision guy (and how to cope when that model turns out to be text-only).
  const selfLook = models.selfLook === true;
  const instructions = composeSystemPrompt({
    target: addendum,
    story: goal,
    criteria: criteriaLines,
    selfLook,
    address: origin ? address : undefined,
    // Name + path only — never the field values. The prompt is resent every step.
    ...(auth && { auth: { persona: auth.name, loginPath: auth.persona.path } }),
    // The target's standing preconditions: config-level, so they are stated once
    // here instead of re-pasted into every `goal`. Length is capped at the config
    // boundary — this section rides along on every step.
    notes,
  });

  const appendAgentLog = (line: string): Promise<string> =>
    store.appendLog('agent', redact(`${new Date().toISOString()} ${line}`));
  // High-frequency, fire-and-forget: the agent's own log sink + per-step tool logs.
  const logAgent = (line: string) => {
    void appendAgentLog(line).catch(() => undefined);
  };
  // Run-lifecycle breadcrumbs (start/end/error) are AWAITED: on the crash path the
  // process can exit before a fire-and-forget write flushes, losing the very failure
  // we're trying to diagnose. A logging error here is swallowed, never masking the run.
  const flushAgentLog = async (line: string): Promise<void> => {
    try {
      await appendAgentLog(line);
    } catch {
      // best-effort: logging must never break or mask the run
    }
  };

  // One evidence trail per run, shared between the belt's tools (which record
  // into it as they run: `act` records every step, `look` each flagged visual
  // issue, `observe` each error-level console row — deduped, at tool time), the
  // loop (which snapshots all three streams into each running flush) and the
  // `report` tool (which merges all three with the driver's verdict), so the
  // persisted findings and the returned counts derive from the same object.
  // `report` reads it through `settled()`, so evidence gathered in the SAME step
  // still makes the verdict.
  //
  // Built HERE rather than inside `run` because the pre-run login (`open`, below)
  // happens first and has to land on the same trail: the driver did not do it, but
  // it did happen to the app, and a trail that omits it is a lie about the run.
  const trail = createActTrail();

  const run: LoopRunner = async ({ inbox, progress, signal }) => {
    const agent = createDebugAgent({
      model: models.driver,
      tools: {
        observe: withToolLog('observe', createObserveTool(adapter, store, trail, redact), logAgent),
        act: withToolLog('act', createActTool(adapter, store, trail, origin, redact), logAgent),
        look: withToolLog(
          'look',
          selfLook
            ? createSelfLookTool(adapter, store)
            : withRedactedOutput(
                createLookTool(adapter, models.vision, store, trail, notes),
                redact,
              ),
          logAgent,
        ),
        report: withToolLog(
          'report',
          createReportTool(store, () => trail.settled()),
          logAgent,
        ),
      },
      instructions,
      inbox,
      progress,
      log: logAgent,
      trail,
    });
    await flushAgentLog(`run start: target=${target} goal=${JSON.stringify(goal)}`);
    try {
      const result = await runDebugLoop({ agent, abortSignal: signal });
      await flushAgentLog('run end: loop resolved (driver reported or step cap reached)');
      return result;
    } catch (err) {
      // Surface the real failure to disk BEFORE the session folds it into `failed` —
      // awaited, so a crash that exits the process can't race past the flush and leave
      // agent.log empty (the exact case this trace is here to diagnose).
      await flushAgentLog(
        `run error: ${err instanceof Error ? `${err.name}: ${err.message}` : String(err)}`,
      );
      if (err instanceof Error && err.stack) {
        await flushAgentLog(err.stack.split('\n').slice(0, 8).join('\n'));
      }
      throw err;
    }
  };

  const session = new Session<SessionAdapter>({
    id,
    story: goal,
    criteria,
    adapter,
    findingsStore: store,
    // Post-verdict seam: fills `findings.summary` over the summary model when the
    // driver left it empty (best-effort; the session wraps it fail-soft).
    summarize: createSummarize(models.summary, redact),
    // Post-verdict seam: stitches the ordered screenshots into a captioned
    // `replay.mp4` (ffmpeg) and records its path in `findings.evidence` for the PR.
    // `log` surfaces an absent ffmpeg loud in `agent.log`; the step skips, never crashes.
    replay: createReplayStep({ screenshots: store, output: paths.replayMp4, log: logAgent }),
  });

  return {
    session,
    open: async (timeoutMs) => {
      const opened = Date.now();
      await adapter.open(openAddress(targetConfig), timeoutMs);
      if (!auth) return;
      // The login gets what the first navigation LEFT of the budget, not the budget again.
      const left =
        timeoutMs === undefined ? undefined : Math.max(0, timeoutMs - (Date.now() - opened));
      // Out-of-band and BEFORE the loop: the driver never sees the credentials, and
      // a login that cannot complete fails `start_debug` outright instead of handing
      // back a run that will report every screen behind it as empty. See `login.ts`.
      // Login awaits this sink so open() returns with its auth trail durable.
      let steps: Step[];
      try {
        steps = await signIn(adapter, auth, targetConfig, flushAgentLog, left);
      } catch (err) {
        // This failure IS the `start_debug` result, past every log sink — and it quotes
        // the page it is stuck on, whose URL holds the password after a GET submit.
        throw redactFailure(err, redact);
      }
      for (const step of steps) trail.record(step);
    },
    run,
  };
}

/** Run the persona's login against the opened target, anchoring `path` to the run's url. */
function signIn(
  adapter: Adapter,
  auth: ResolvedAuth,
  target: Target,
  log: (line: string) => void,
  timeoutMs?: number,
): Promise<Step[]> {
  const web = target.adapter === 'browser' ? target : undefined;
  const base = web?.url;
  return performLogin(adapter, {
    ...auth,
    solePersona: Object.keys(web?.auth ?? {}).length === 1,
    loginUrl: resolveTargetUrl(auth.persona.path, base),
    timeoutMs,
    log,
  });
}
