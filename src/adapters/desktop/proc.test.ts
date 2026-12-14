import { expect, test } from 'bun:test';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ExecTimeoutError } from '../../errors.js';
import { desktopEnv, isEnoent, makeExec, terminateGroup } from './proc.js';
import { isAlive } from './process-alive.test-helpers.js';

/** Patch `process.env` for one assertion block, always restoring afterwards. */
function withEnv(patch: Record<string, string | undefined>, fn: () => void): void {
  const saved = Object.fromEntries(Object.keys(patch).map((key) => [key, process.env[key]]));
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    fn();
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

// --- desktopEnv ---------------------------------------------------------------

test('desktopEnv overrides DISPLAY and drops inherited WAYLAND_DISPLAY for an explicit display', () => {
  withEnv({ WAYLAND_DISPLAY: 'wayland-0', DISPLAY: ':0' }, () => {
    const env = desktopEnv(':99');
    expect(env.DISPLAY).toBe(':99');
    expect(env.WAYLAND_DISPLAY).toBeUndefined();
    // The parent process env stays untouched.
    expect(process.env.WAYLAND_DISPLAY).toBe('wayland-0');
    expect(process.env.DISPLAY).toBe(':0');
  });
});

test('desktopEnv inherits the env unchanged when no display is configured', () => {
  withEnv({ WAYLAND_DISPLAY: 'wayland-0', DISPLAY: ':0' }, () => {
    const env = desktopEnv();
    expect(env.DISPLAY).toBe(':0');
    expect(env.WAYLAND_DISPLAY).toBe('wayland-0');
  });
});

// --- makeExec (real subprocesses, tiny caps) ----------------------------------

test('makeExec resolves stdout, running the child in the bound env', async () => {
  const exec = makeExec(desktopEnv(':99'));
  expect(await exec('sh', ['-c', 'printf %s "$DISPLAY"'])).toBe(':99');
});

test('makeExec kills a wedged tool at its cap and throws ExecTimeoutError', async () => {
  const exec = makeExec(process.env, 100);
  const started = Date.now();
  const promise = exec('sleep', ['30']);
  await expect(promise).rejects.toThrow(ExecTimeoutError);
  await expect(promise).rejects.toThrow(/`sleep` timed out after 100ms \(SIGKILLed/);
  expect(Date.now() - started).toBeLessThan(5_000); // capped, not parked on the child
});

test('makeExec passes a non-zero exit through raw so callers can triage stderr', async () => {
  const exec = makeExec(process.env);
  const error = await exec('sh', ['-c', 'echo boom >&2; exit 1']).catch((e: unknown) => e);
  // `xdotool search` triage reads `stderr` off the real execFile error — never swallow it.
  expect(error).not.toBeInstanceOf(ExecTimeoutError);
  expect((error as { stderr?: string }).stderr).toBe('boom\n');
});

test('makeExec passes a missing binary through raw as ENOENT', async () => {
  const exec = makeExec(process.env);
  const error = await exec('uidbg-no-such-binary', []).catch((e: unknown) => e);
  expect(error).not.toBeInstanceOf(ExecTimeoutError);
  expect(isEnoent(error)).toBe(true);
});

// --- makeExec with an absolute deadline ---------------------------------------

test('makeExec kills a wedged tool at the DEADLINE, not at its own default cap', async () => {
  // The adapter's own cap is 10s; the enclosing budget is 300ms. A tool that wedges
  // must be cut at the deadline — otherwise the run's remaining wall-clock is gone.
  // The clock seam is frozen at the instant the budget is created. Reading the real
  // clock again inside makeExec costs a millisecond or two, which makes the exact
  // cap (and its error message) jitter between 299ms and 300ms under load.
  const base = Date.now();
  const exec = makeExec(process.env, 10_000, () => base);
  const started = Date.now();
  const promise = exec('sleep', ['30'], { deadline: base + 300 });
  await expect(promise).rejects.toThrow(ExecTimeoutError);
  await expect(promise).rejects.toThrow(/`sleep` timed out after 300ms \(SIGKILLed/);
  const elapsed = Date.now() - started;
  expect(elapsed).toBeLessThan(5_000); // cut at the deadline, not parked on the child
});

test('makeExec rejects a call whose deadline has already passed instead of running it', async () => {
  // A spent budget must not buy another subprocess: the call fails loud at once.
  const exec = makeExec(process.env);
  const promise = exec('sh', ['-c', 'printf late'], { deadline: Date.now() - 1 });
  await expect(promise).rejects.toThrow(ExecTimeoutError);
  await expect(promise).rejects.toThrow(/deadline .* has already passed/);
});

test('makeExec rejects a call that RESOLVES after its deadline instead of returning stdout', async () => {
  // The kill-vs-exit race. The subprocess cap is bounded by the time left to the
  // deadline, so a real child is always SIGKILLed at (or just before) it and can only
  // finish "after the deadline" by exiting right as the kill lands — the
  // post-resolution guard in `makeExec` is what turns such a late result into a
  // failure. A controlled clock, injected through `makeExec`'s `now` seam (the same
  // injected-seam doctrine as `DesktopAdapterInit.atspi` — never a global clock patch,
  // which leaks into every test file running alongside), walks that race
  // deterministically: the child exits successfully inside its 5s cap, but the
  // seam's clock is pushed past the deadline while it runs, so the result lands late.
  // The assertion requires the late-RESOLUTION error specifically — the per-invocation
  // cap error (`timed out after Nms`) must NOT satisfy it, so deleting the guard fails
  // here instead of passing silently.
  const dir = await mkdtemp(join(tmpdir(), 'uidbg-proc-'));
  const go = join(dir, 'go');
  const ready = join(dir, 'ready');
  let nowMs = 0;
  const exec = makeExec(process.env, 10_000, () => nowMs);
  const outcome = exec(
    'sh',
    [
      '-c',
      `: > ${JSON.stringify(ready)}; while [ ! -e ${JSON.stringify(go)} ]; do sleep 0.02; done; printf late`,
    ],
    { deadline: nowMs + 5_000 }, // cap = 5s — enough real time for suite scheduling
  ).then(
    () => null,
    (error: unknown) => error,
  );
  try {
    const armed = Date.now() + 5_000;
    while (!existsSync(ready)) {
      expect(Date.now()).toBeLessThan(armed); // the child never reached its polling loop
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    nowMs = 6_000; // the budget expires while the child is still running
    await writeFile(go, ''); // unblock it — it now exits successfully, but past the deadline
    const error = await outcome;
    expect(error).toBeInstanceOf(ExecTimeoutError);
    expect((error as Error).message).toMatch(/resolved after its deadline/);
  } finally {
    await outcome;
    await rm(dir, { recursive: true, force: true });
  }
});

test('makeExec resolves normally when the deadline is still in the future', async () => {
  const exec = makeExec(process.env);
  expect(await exec('sh', ['-c', 'printf ok'], { deadline: Date.now() + 5_000 })).toBe('ok');
});

// --- terminateGroup (real detached process groups) ----------------------------

/** Spawn a detached `/bin/sh` group running `script`, and hand back its pid. */
function spawnGroup(script: string): number {
  const child = spawn('/bin/sh', ['-c', script], { detached: true, stdio: 'ignore' });
  const pid = child.pid;
  if (pid === undefined) throw new Error('test setup: the shell did not spawn');
  return pid;
}

test('terminateGroup returns once a well-behaved group is actually dead', async () => {
  const pid = spawnGroup('sleep 30');
  await terminateGroup(pid, 2_000);
  expect(isAlive(pid)).toBe(false); // resolved *after* death, not merely after the signal
});

test('terminateGroup escalates to SIGKILL when the group ignores SIGTERM', async () => {
  // An app with a SIGTERM handler ("save changes?") survives the polite signal; without
  // the escalation it outlives close() forever, holding its X/profile locks.
  const dir = await mkdtemp(join(tmpdir(), 'uidbg-proc-'));
  const ready = join(dir, 'ready');
  const pid = spawnGroup(`trap '' TERM; : > ${JSON.stringify(ready)}; while :; do sleep 0.1; done`);
  try {
    const armed = Date.now() + 5_000;
    while (!existsSync(ready)) {
      expect(Date.now()).toBeLessThan(armed); // the trap was never installed
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    const started = Date.now();
    await terminateGroup(pid, 200);
    expect(Date.now() - started).toBeGreaterThanOrEqual(200); // it did wait out the grace
    const deadline = Date.now() + 3_000;
    while (isAlive(pid)) {
      expect(Date.now()).toBeLessThan(deadline); // survived the SIGKILL escalation
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  } finally {
    await terminateGroup(pid, 0);
    await rm(dir, { recursive: true, force: true });
  }
});

test('terminateGroup on an already-dead group is a no-op', async () => {
  const pid = spawnGroup('exit 0');
  await new Promise((resolve) => setTimeout(resolve, 100));
  await expect(terminateGroup(pid, 200)).resolves.toBeUndefined();
});
