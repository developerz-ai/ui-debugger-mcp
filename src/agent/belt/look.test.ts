import { expect, test } from 'bun:test';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MockLanguageModelV3 } from 'ai/test';
import type { Adapter } from '../../adapters/contract.js';
import { AdapterError, AgentError, VisionUnavailableError } from '../../errors.js';
import { FindingsStore } from '../../session/findings-store.js';
import { sessionPaths, workspacePaths } from '../../session/workspace.js';
import {
  createLookExecute,
  createLookTool,
  createSelfLookTool,
  type EvidenceRecorder,
  isImageRejection,
  LookInputSchema,
  type LookIssue,
  type LookResult,
  runLook,
  VISION_SYSTEM_PROMPT,
  type VisionGenerate,
  type VisionRequest,
  visionUnavailableMessage,
} from './look.js';
import { createReportTool, ReportInputSchema } from './report.js';
import { type ActTrail, createActTrail } from './trail.js';

/** A fake {@link Adapter} whose only meaningful method is `screenshot`. */
function fakeAdapter(png: Uint8Array, order?: string[]): Adapter {
  return {
    selectorDialect: 'web',
    open: async () => {},
    find: async () => null,
    click: async () => {},
    type: async () => {},
    pressKey: async () => {},
    scroll: async () => {},
    readState: async () => [],
    screenshot: async () => {
      order?.push('screenshot');
      return png;
    },
    waitFor: async () => {},
    console: async () => [],
    network: async () => [],
    close: async () => {},
  };
}

/** A fake {@link VisionGenerate} returning canned text and recording its request. */
function fakeVision(
  text: string,
  order?: string[],
): { generate: VisionGenerate; seen: VisionRequest[] } {
  const seen: VisionRequest[] = [];
  const generate: VisionGenerate = async (req) => {
    order?.push('generate');
    seen.push(req);
    return { text };
  };
  return { generate, seen };
}

/** A fake {@link EvidenceRecorder} that records what it saved. */
function fakeRecorder(order?: string[]): {
  recorder: EvidenceRecorder;
  saved: Array<{ label: string; data: Uint8Array; extension?: string }>;
} {
  const saved: Array<{ label: string; data: Uint8Array; extension?: string }> = [];
  const recorder: EvidenceRecorder = {
    saveScreenshot: async (label, data, extension) => {
      order?.push('save');
      saved.push({ label, data, extension });
      return `screenshots/001-${label}.${extension ?? 'png'}`;
    },
  };
  return { recorder, saved };
}

const PNG = new Uint8Array([137, 80, 78, 71]);

const cleanReply = JSON.stringify({
  description: 'A blue button, centred.',
  matches: true,
  issues: [{ what: 'low contrast label', where: 'primary button', severity: 'low' }],
});

const visualInspectionRequirements = [
  'Inspect text overlapping neighboring elements.',
  'Inspect borders striking through text.',
  'On table-heavy pages, inspect column boundaries for text crossing into adjacent columns.',
] as const;

for (const requirement of visualInspectionRequirements) {
  test(`vision prompt requires: ${requirement}`, () => {
    expect(VISION_SYSTEM_PROMPT).toContain(requirement);
  });
}

test('vision inspection stays screenshot-only and leaves uncertain defects out of issues', () => {
  expect(VISION_SYSTEM_PROMPT).toContain('## Report only what is ON this screenshot');
  expect(VISION_SYSTEM_PROMPT).toContain('One viewport, not the whole page.');
  expect(VISION_SYSTEM_PROMPT).toContain('Unsure whether it is a defect or the design?');
  expect(VISION_SYSTEM_PROMPT).toContain('leave it\n  out of `issues`');
});

test('captures the frame and sends it to the vision model with the question', async () => {
  const adapter = fakeAdapter(PNG);
  const { generate, seen } = fakeVision(cleanReply);
  const { recorder } = fakeRecorder();
  await runLook(adapter, generate, recorder, { question: 'is the button centred?' });

  expect(seen).toHaveLength(1);
  const content = seen[0]?.messages[0]?.content;
  expect(Array.isArray(content)).toBe(true);
  // both a text part (the question) and the captured image part are sent
  expect(content).toEqual([
    { type: 'text', text: 'Question: is the button centred?' },
    { type: 'file', data: PNG, mediaType: 'image/png' },
  ]);
  expect(seen[0]?.messages[0]?.role).toBe('user');
  expect(typeof seen[0]?.system).toBe('string');
});

// Each case binds one `notes` value to `createLookTool`: `undefined` (no
// preconditions at all), `[]` (an EMPTY preconditions list) and a real list.
// The empty list is a case of its own — the notes section must stay OUT of the
// vision prompt, or the provider is told "expected empty states are never
// issues" while the list that would justify it holds no conditions at all.
for (const [label, notes] of [
  ['no notes', undefined],
  ['empty notes', []],
  ['notes', ['Empty tables are expected on /new.', 'The header must be visible.']],
] as const) {
  test(`separate vision request preserves context and transport (${label})`, async () => {
    const model = slowVision(cleanReply, 0);
    const look = createLookTool(fakeAdapter(PNG), model, fakeRecorder().recorder, undefined, notes);
    await look.execute?.(
      { question: 'How does it look?', expect: 'a readable table' },
      { toolCallId: 'boundary', messages: [], context: {} },
    );
    const prompt = model.doGenerateCalls[0]?.prompt;
    const hasNotes = notes !== undefined && notes.length > 0;
    expect(prompt?.[0]).toEqual({
      role: 'system',
      content: hasNotes ? expect.stringContaining('## Known about this app') : VISION_SYSTEM_PROMPT,
    });
    // [bot] Fake bytes and canned replies prove prompt transport, not visual detection.
    const systemMessage = prompt?.[0];
    expect(systemMessage?.role).toBe('system');
    const systemText = systemMessage?.role === 'system' ? systemMessage.content : '';
    for (const requirement of visualInspectionRequirements) {
      expect(systemText).toContain(requirement);
    }
    expect(systemText).toContain('## Report only what is ON this screenshot');
    expect(systemText).toContain('One viewport, not the whole page.');
    expect(systemText).toContain('Unsure whether it is a defect or the design?');
    expect(systemText).toContain('leave it\n  out of `issues`');
    if (hasNotes) {
      const system = JSON.stringify(prompt?.[0]);
      for (const note of notes) expect(system).toContain(note);
      expect(system).toContain('Expected conditions (including empty states) are not issues');
      expect(system).toContain('Screens that contradict these preconditions remain reportable');
    } else {
      // The base prompt must stand ALONE: it mentions no preconditions this run
      // does not have — an empty state stays a defect until the project says so.
      expect(VISION_SYSTEM_PROMPT).not.toContain('precondition');
      // No notes section may open with no conditions in it — an empty list is
      // not a licence to stop judging empty states.
      expect(JSON.stringify(prompt?.[0])).not.toContain('## Known about this app');
    }
    expect(prompt?.[1]).toEqual({
      role: 'user',
      content: [
        { type: 'text', text: 'Question: How does it look?\nExpected look: a readable table' },
        { type: 'file', data: PNG, mediaType: 'image/png' },
      ],
    });
  });
}

for (const contradictory of [false, true]) {
  test(`run-bound preconditions survive look → trail → default report (${contradictory ? 'contradiction' : 'expected empty state'})`, async () => {
    const root = await mkdtemp(join(tmpdir(), 'look-notes-'));
    try {
      const store = new FindingsStore(sessionPaths(workspacePaths('/project', root), 'notes'));
      const trail = createActTrail();
      const issue: LookIssue = {
        what: 'Header missing above empty table',
        where: 'top',
        severity: 'high',
      };
      const model = new MockLanguageModelV3({
        doGenerate: async ({ prompt }) => {
          // Context-sensitive fake: missing preconditions reproduces the false positive.
          const context = JSON.stringify(prompt.filter((message) => message.role === 'system'));
          const expected =
            context.includes('Empty tables are expected on /new.') &&
            context.includes('Expected conditions (including empty states) are not issues');
          const contradictionAllowed = context.includes(
            'Screens that contradict these preconditions remain reportable',
          );
          const issues =
            contradictory && contradictionAllowed
              ? [issue]
              : expected
                ? []
                : [{ what: 'Empty table', where: 'centre', severity: 'medium' }];
          return {
            content: [
              { type: 'text', text: JSON.stringify({ description: 'An empty table', issues }) },
            ],
            finishReason: { unified: 'stop', raw: 'stop' },
            usage: {
              inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined },
              outputTokens: { total: 1, text: 1, reasoning: undefined },
            },
            warnings: [],
          };
        },
      });
      const look = createLookTool(fakeAdapter(PNG), model, store, trail, [
        'Empty tables are expected on /new.',
        'The header must be visible.',
      ]);
      // `look.execute` may stream, so its result is a union — narrow it to the
      // one shape this tool returns (same cast as the abort-signal test below).
      const result = (await look.execute?.(
        {},
        { toolCallId: 'look', messages: [], context: {} },
      )) as LookResult | undefined;
      const report = createReportTool(store, () => trail.settled());
      await report.execute?.(ReportInputSchema.parse({ status: 'passed' }), {
        toolCallId: 'report',
        messages: [],
        context: {},
      });
      const findings = await store.readFindings();
      expect(findings.visual).toEqual(
        contradictory
          ? [
              {
                issue: issue.what,
                where: issue.where,
                severity: issue.severity,
                screenshot: result?.screenshot,
              },
            ]
          : [],
      );
      expect(trail.visual).toEqual(findings.visual);
      if (contradictory) {
        expect(new Uint8Array(await readFile(findings.visual[0]?.screenshot ?? ''))).toEqual(PNG);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
}

test('parses a clean JSON reply into description + matches + issues', async () => {
  const adapter = fakeAdapter(PNG);
  const { generate } = fakeVision(cleanReply);
  const { recorder } = fakeRecorder();
  const res = await runLook(adapter, generate, recorder, {
    question: 'centred?',
    expect: 'a centred blue button',
  });
  expect(res.description).toBe('A blue button, centred.');
  expect(res.matches).toBe(true);
  expect(res.issues).toEqual([
    { what: 'low contrast label', where: 'primary button', severity: 'low' },
  ]);
});

test('attaches the screenshot as evidence (saves the exact captured png)', async () => {
  const adapter = fakeAdapter(PNG);
  const { generate } = fakeVision(cleanReply);
  const { recorder, saved } = fakeRecorder();
  const res = await runLook(adapter, generate, recorder, { question: 'centred?' });
  expect(saved).toEqual([{ label: 'centred?', data: PNG, extension: 'png' }]);
  expect(res.screenshot).toBe('screenshots/001-centred?.png');
});

test('order: capture, then ask vision, then save evidence', async () => {
  const order: string[] = [];
  const adapter = fakeAdapter(PNG, order);
  const { generate } = fakeVision(cleanReply, order);
  const { recorder } = fakeRecorder(order);
  await runLook(adapter, generate, recorder, { question: 'q' });
  expect(order).toEqual(['screenshot', 'generate', 'save']);
});

test('strips ```json fences before parsing', async () => {
  const adapter = fakeAdapter(PNG);
  const fenced = `Here you go:\n\`\`\`json\n${JSON.stringify({ description: 'ok' })}\n\`\`\``;
  const { generate } = fakeVision(fenced);
  const { recorder } = fakeRecorder();
  const res = await runLook(adapter, generate, recorder, {});
  expect(res.description).toBe('ok');
  expect(res.issues).toEqual([]); // issues default to [] when omitted
});

test('matches is absent when the model omits it', async () => {
  const adapter = fakeAdapter(PNG);
  const { generate } = fakeVision(JSON.stringify({ description: 'no expectation given' }));
  const { recorder } = fakeRecorder();
  const res = await runLook(adapter, generate, recorder, {});
  expect(res.matches).toBeUndefined();
});

test('no question/expect → still prompts for a general description', async () => {
  const adapter = fakeAdapter(PNG);
  const { generate, seen } = fakeVision(JSON.stringify({ description: 'a page' }));
  const { recorder } = fakeRecorder();
  await runLook(adapter, generate, recorder, {});
  expect(seen[0]?.messages[0]?.content).toEqual([
    { type: 'text', text: 'Describe what you see and flag any visual issues.' },
    { type: 'file', data: PNG, mediaType: 'image/png' },
  ]);
});

test('non-JSON reply → throws AgentError (fail loud, no silent fallback)', async () => {
  const adapter = fakeAdapter(PNG);
  const { generate } = fakeVision('the button looks fine to me');
  const { recorder, saved } = fakeRecorder();
  await expect(runLook(adapter, generate, recorder, { question: 'q' })).rejects.toThrow(AgentError);
  expect(saved).toEqual([]); // no evidence saved when the reply is unusable
});

test('schema-invalid reply (bad severity) → throws AgentError', async () => {
  const adapter = fakeAdapter(PNG);
  const bad = JSON.stringify({
    description: 'x',
    issues: [{ what: 'a', where: 'b', severity: 'critical' }],
  });
  const { generate } = fakeVision(bad);
  const { recorder } = fakeRecorder();
  await expect(runLook(adapter, generate, recorder, {})).rejects.toThrow(AgentError);
});

test('adapter screenshot error propagates (fail loud)', async () => {
  const adapter = fakeAdapter(PNG);
  adapter.screenshot = async () => {
    throw new AdapterError('display gone');
  };
  const { generate } = fakeVision(cleanReply);
  const { recorder } = fakeRecorder();
  await expect(runLook(adapter, generate, recorder, {})).rejects.toThrow(AdapterError);
});

test('schema accepts empty, question-only, expect-only', () => {
  expect(LookInputSchema.safeParse({}).success).toBe(true);
  expect(LookInputSchema.safeParse({ question: 'q' }).success).toBe(true);
  expect(LookInputSchema.safeParse({ expect: 'e' }).success).toBe(true);
});

test('schema rejects a non-string question', () => {
  expect(LookInputSchema.safeParse({ question: 42 }).success).toBe(false);
});

test('createLookTool exposes a described tool with an input schema', () => {
  const adapter = fakeAdapter(PNG);
  const { recorder } = fakeRecorder();
  // A model id string is a valid LanguageModel; the model is never invoked here (no execute).
  const look = createLookTool(adapter, 'vision-model-id', recorder);
  expect(typeof look.description).toBe('string');
  expect(look.inputSchema).toBeDefined();
});

test('runLook forwards the abort signal into the vision seam', async () => {
  const adapter = fakeAdapter(PNG);
  const { generate, seen } = fakeVision(cleanReply);
  const { recorder } = fakeRecorder();
  const controller = new AbortController();
  await runLook(adapter, generate, recorder, { question: 'q' }, controller.signal);
  expect(seen[0]?.abortSignal).toBe(controller.signal);
});

/** A mock vision model whose reply resolves after `ms` of real work. */
function slowVision(text: string, ms: number) {
  return new MockLanguageModelV3({
    doGenerate: async () => {
      await new Promise((resolve) => setTimeout(resolve, ms));
      return {
        content: [{ type: 'text' as const, text }],
        finishReason: { unified: 'stop' as const, raw: 'stop' },
        usage: {
          inputTokens: {
            total: 1,
            noCache: 1 as number | undefined,
            cacheRead: undefined,
            cacheWrite: undefined,
          },
          outputTokens: { total: 1, text: 1 as number | undefined, reasoning: undefined },
        },
        warnings: [] as [],
      };
    },
  });
}

test('createLookTool threads the tool abort signal into the vision generateText call', async () => {
  const seenSignals: Array<AbortSignal | undefined> = [];
  const model = new MockLanguageModelV3({
    doGenerate: async ({ abortSignal }) => {
      seenSignals.push(abortSignal);
      return {
        content: [{ type: 'text' as const, text: cleanReply }],
        finishReason: { unified: 'stop' as const, raw: 'stop' },
        usage: {
          inputTokens: {
            total: 1,
            noCache: 1 as number | undefined,
            cacheRead: undefined,
            cacheWrite: undefined,
          },
          outputTokens: { total: 1, text: 1 as number | undefined, reasoning: undefined },
        },
        warnings: [] as [],
      };
    },
  });
  const { recorder } = fakeRecorder();
  const look = createLookTool(fakeAdapter(PNG), model, recorder);
  const controller = new AbortController();
  const result = await look.execute?.(
    { question: 'q' },
    { toolCallId: 't1', messages: [], abortSignal: controller.signal, context: {} },
  );
  // Without the signal a stalled vision provider would block session teardown.
  // (It arrives combined with the per-call deadline, so assert it PROPAGATES.)
  expect(seenSignals[0]?.aborted).toBe(false);
  controller.abort();
  expect(seenSignals[0]?.aborted).toBe(true);
  expect((result as { description: string }).description).toBe('A blue button, centred.');
});

test('isImageRejection matches the provider phrasings for text-only models', () => {
  // z.ai coding endpoint (glm text models)
  expect(isImageRejection("messages.content.type is invalid, allowed values: ['text']")).toBe(true);
  // OpenRouter / OpenAI-compatible variants
  expect(isImageRejection('This model does not support image input')).toBe(true);
  expect(isImageRejection("model doesn't support vision")).toBe(true);
  expect(isImageRejection('image input is not supported by this model')).toBe(true);
  expect(isImageRejection('Invalid content type: image_url')).toBe(true);
});

test('isImageRejection stays quiet on transient/provider-neutral errors', () => {
  expect(isImageRejection('rate limit exceeded')).toBe(false);
  expect(isImageRejection('fetch failed')).toBe(false);
  expect(isImageRejection('The operation was aborted')).toBe(false);
  expect(isImageRejection('insufficient credits')).toBe(false);
});

test('visionUnavailableMessage names the model and tells the driver to stop calling look', () => {
  const msg = visionUnavailableMessage(
    'glm-5.2',
    "content.type is invalid, allowed values: ['text']",
  );
  expect(msg).toContain("'glm-5.2'");
  expect(msg).toContain('Do NOT call look again');
  expect(msg).toContain('.ui-debugger-mcp.json');
});

test('createLookExecute latches VisionUnavailableError: later calls fail fast, no screenshot', async () => {
  const order: string[] = [];
  const adapter = fakeAdapter(PNG, order);
  const generate: VisionGenerate = async () => {
    order.push('generate');
    throw new VisionUnavailableError('look is unavailable for this run: text-only vision model');
  };
  const { recorder } = fakeRecorder();
  const execute = createLookExecute(adapter, generate, recorder);

  await expect(execute({ question: 'q' })).rejects.toThrow(VisionUnavailableError);
  // First call reached the adapter + provider…
  expect(order).toEqual(['screenshot', 'generate']);

  await expect(execute({ question: 'again' })).rejects.toThrow('look is unavailable');
  // …the latched second call touched neither.
  expect(order).toEqual(['screenshot', 'generate']);
});

test('createLookExecute does NOT latch transient errors — the next call retries fully', async () => {
  const order: string[] = [];
  const adapter = fakeAdapter(PNG, order);
  let calls = 0;
  const generate: VisionGenerate = async () => {
    order.push('generate');
    calls += 1;
    if (calls === 1) throw new Error('rate limit exceeded');
    return { text: cleanReply };
  };
  const { recorder } = fakeRecorder(order);
  const execute = createLookExecute(adapter, generate, recorder);

  await expect(execute({ question: 'q' })).rejects.toThrow('rate limit');
  const result = await execute({ question: 'q' });
  expect(result.description).toBe('A blue button, centred.');
  expect(order).toEqual(['screenshot', 'generate', 'screenshot', 'generate', 'save']);
});

// --- vision frame encoding ---------------------------------------------------
//
// Measured on the dummy/web fixture at 1280x720: a UI frame is ~43KB as PNG and
// every text-safe JPEG quality came out the same size or larger (q85 42KB, q90
// 49KB, q95 62KB). So UI must stay PNG — re-encoding costs text sharpness and
// saves nothing. JPEG is only for the inverse case: a photographic frame, where
// PNG is pathological.

/** The image part of the single vision request a test made. */
function imagePartOf(seen: VisionRequest[]): unknown {
  const content = seen[0]?.messages[0]?.content;
  return Array.isArray(content) ? content[1] : undefined;
}

/** An adapter whose PNG is `png` and whose JPEG (when asked) is `jpeg`. */
function encodingAdapter(png: Uint8Array, jpeg: Uint8Array, asked: string[]): Adapter {
  const base = fakeAdapter(png);
  return {
    ...base,
    screenshot: async (opts) => {
      asked.push(opts?.format ?? 'png');
      return opts?.format === 'jpeg' ? jpeg : png;
    },
  };
}

test('a normal UI frame stays PNG — never re-encoded, never a second capture', async () => {
  const asked: string[] = [];
  const png = new Uint8Array(43_000);
  const adapter = encodingAdapter(png, new Uint8Array(1_000), asked);
  const { recorder, saved } = fakeRecorder();

  const { generate, seen } = fakeVision(cleanReply);
  await runLook(adapter, generate, recorder, { question: 'centred?' });

  expect(asked).toEqual(['png']); // one capture, no JPEG round-trip
  expect(imagePartOf(seen)).toEqual({ type: 'file', data: png, mediaType: 'image/png' });
  expect(saved[0]?.data).toBe(png);
});

test('a photo-heavy frame falls back to high-quality JPEG, and the evidence matches it', async () => {
  const asked: string[] = [];
  const png = new Uint8Array(3_000_000); // a gallery/map page — PNG is pathological here
  const jpeg = new Uint8Array(220_000);
  const adapter = encodingAdapter(png, jpeg, asked);
  const { recorder, saved } = fakeRecorder();

  const { generate, seen } = fakeVision(cleanReply);
  await runLook(adapter, generate, recorder, { question: 'centred?' });

  expect(asked).toEqual(['png', 'jpeg']);
  expect(imagePartOf(seen)).toEqual({ type: 'file', data: jpeg, mediaType: 'image/jpeg' });
  // The saved evidence is the frame the model judged, not the discarded PNG.
  expect(saved[0]?.data).toBe(jpeg);
  expect(saved[0]?.extension).toBe('jpg');
});

test('a JPEG that did not actually help is discarded — we keep whichever is smaller', async () => {
  const asked: string[] = [];
  const png = new Uint8Array(500_000);
  const adapter = encodingAdapter(png, new Uint8Array(900_000), asked); // re-encode made it worse
  const { recorder, saved } = fakeRecorder();

  const { generate, seen } = fakeVision(cleanReply);
  await runLook(adapter, generate, recorder, { question: 'centred?' });

  expect(imagePartOf(seen)).toEqual({ type: 'file', data: png, mediaType: 'image/png' });
  expect(saved[0]?.data).toBe(png);
});

test('createSelfLookTool returns the frame itself and maps it to multimodal tool output', async () => {
  const adapter = fakeAdapter(PNG);
  const { recorder, saved } = fakeRecorder();
  const selfLook = createSelfLookTool(adapter, recorder);
  const output = (await selfLook.execute?.(
    { question: 'is the button centred?' },
    { toolCallId: 't1', messages: [], context: {} },
  )) as {
    screenshot: string;
    bytes: number;
    prompt: string;
    frame: string;
    mediaType: 'image/png' | 'image/jpeg';
  };

  expect(saved).toHaveLength(1);
  expect(output.bytes).toBe(PNG.byteLength);
  expect(output.frame).toBe(Buffer.from(PNG).toString('base64'));
  expect(output.prompt).toContain('is the button centred?');

  const modelOutput = await selfLook.toModelOutput?.({
    toolCallId: 't1',
    input: { question: 'is the button centred?' },
    output,
  });
  expect(modelOutput?.type).toBe('content');
  const value = (modelOutput as { value: Array<{ type: string }> }).value;
  expect(value.map((v) => v.type)).toEqual(['text', 'file']);
  const media = value[1] as unknown as { data: { type: string; data: string }; mediaType: string };
  expect(media.mediaType).toBe('image/png');
  expect(media.data).toEqual({ type: 'data', data: output.frame });
});

// --- the evidence trail: createLookTool records what the vision guy surfaced --

/** Run one look through the wired tool and return its result. */
async function callLook(
  look: ReturnType<typeof createLookTool>,
  input: { question?: string } = { question: 'q' },
): Promise<unknown> {
  return look.execute?.(input, { toolCallId: 't1', messages: [], context: {} });
}

test('a look whose vision reply flags issues records each as a VisualIssue with the saved screenshot', async () => {
  const trail = createActTrail();
  const look = createLookTool(
    fakeAdapter(PNG),
    slowVision(cleanReply, 0),
    fakeRecorder().recorder,
    trail,
  );
  await callLook(look);
  expect(trail.visual).toEqual([
    {
      issue: 'low contrast label',
      where: 'primary button',
      severity: 'low',
      screenshot: 'screenshots/001-q.png',
    },
  ]);
});

test('a concurrent trail.settled() started BEFORE the look finishes still sees the issues', async () => {
  // The same-step look + report race: the terminal read begins while the look is
  // still in flight and must wait for it — the issues are recorded BEFORE the
  // gate releases, so the settled read cannot miss them.
  const trail = createActTrail();
  const look = createLookTool(
    fakeAdapter(PNG),
    slowVision(cleanReply, 5),
    fakeRecorder().recorder,
    trail,
  );
  const read = trail.settled();
  await callLook(look);
  const evidence = await read;
  expect(evidence.visual).toEqual([
    {
      issue: 'low contrast label',
      where: 'primary button',
      severity: 'low',
      screenshot: 'screenshots/001-q.png',
    },
  ]);
});

test('a look with zero issues records nothing', async () => {
  const trail = createActTrail();
  const look = createLookTool(
    fakeAdapter(PNG),
    slowVision(JSON.stringify({ description: 'all good', issues: [] }), 0),
    fakeRecorder().recorder,
    trail,
  );
  await callLook(look);
  expect(trail.visual).toEqual([]);
  expect(trail.bugs).toEqual([]);
});

test('a look that throws records nothing but still releases the gate', async () => {
  const trail: ActTrail = createActTrail();
  const model = new MockLanguageModelV3({
    doGenerate: async () => {
      throw new Error('rate limit exceeded');
    },
  });
  const look = createLookTool(fakeAdapter(PNG), model, fakeRecorder().recorder, trail);
  await expect(callLook(look)).rejects.toThrow('rate limit exceeded');
  // The failed look surfaced nothing — and the gate is open again for later reads.
  const evidence = await trail.settled();
  expect(evidence.visual).toEqual([]);
});

test('no trail wired — the look behaves exactly as before', async () => {
  const look = createLookTool(fakeAdapter(PNG), slowVision(cleanReply, 0), fakeRecorder().recorder);
  const result = (await callLook(look)) as { description: string; screenshot: string };
  expect(result.description).toBe('A blue button, centred.');
  expect(result.screenshot).toBe('screenshots/001-q.png');
});

/** A vision model that never answers on its own — it settles only when its signal aborts. */
function stalledVision(seen: AbortSignal[]) {
  return new MockLanguageModelV3({
    doGenerate: ({ abortSignal }) =>
      new Promise<never>((_resolve, reject) => {
        if (!abortSignal) return;
        seen.push(abortSignal);
        if (abortSignal.aborted) reject(abortSignal.reason);
        abortSignal.addEventListener('abort', () => reject(abortSignal.reason), { once: true });
      }),
  });
}

const lookOptions = (abortSignal: AbortSignal) => ({
  toolCallId: 't1',
  messages: [],
  abortSignal,
  context: {},
});

test('a stalled vision provider is cut off at the per-call deadline with a steering error, and the gate releases', async () => {
  const trail = createActTrail();
  const seen: AbortSignal[] = [];
  const look = createLookTool(
    fakeAdapter(PNG),
    stalledVision(seen),
    fakeRecorder().recorder,
    trail,
    undefined,
    20,
  );
  const attempt = look.execute?.({ question: 'q' }, lookOptions(new AbortController().signal));
  await expect(attempt as Promise<unknown>).rejects.toThrow(AgentError);
  await expect(attempt as Promise<unknown>).rejects.toThrow(/did not answer within 20ms/);
  // The in-flight provider request was aborted, not orphaned.
  expect(seen[0]?.aborted).toBe(true);
  // Failure path releases the trail gate: a terminal read does not hang.
  expect((await trail.settled()).visual).toEqual([]);
});

test('a run abort during look stays an abort — never relabelled as a vision timeout', async () => {
  const controller = new AbortController();
  const seen: AbortSignal[] = [];
  const look = createLookTool(fakeAdapter(PNG), stalledVision(seen), fakeRecorder().recorder);
  const attempt = Promise.resolve(
    look.execute?.({ question: 'q' }, lookOptions(controller.signal)),
  ).catch((e: unknown) => e);
  // Abort only once the provider request is genuinely IN FLIGHT — past the
  // screenshot capture, with the model holding its signal.
  while (seen.length === 0) await new Promise((resolve) => setTimeout(resolve, 1));
  expect(seen[0]?.aborted).toBe(false);
  const reason = new DOMException('run ended', 'AbortError');
  controller.abort(reason);
  const error = await attempt;
  // The in-flight request was cancelled, and the rejection IS the run's abort.
  expect(seen[0]?.aborted).toBe(true);
  expect(error).toBe(reason);
});

test('the per-call deadline timer is cleared once the vision call settles', async () => {
  const seenSignals: AbortSignal[] = [];
  const model = new MockLanguageModelV3({
    doGenerate: async (options) => {
      if (options.abortSignal) seenSignals.push(options.abortSignal);
      return slowVision(cleanReply, 0).doGenerate(options);
    },
  });
  const look = createLookTool(
    fakeAdapter(PNG),
    model,
    fakeRecorder().recorder,
    undefined,
    undefined,
    100,
  );
  await look.execute?.({ question: 'q' }, lookOptions(new AbortController().signal));
  // Let a live deadline fire after the completed request. The cap must leave
  // room for suite scheduling before the model call, otherwise this probes a
  // startup race instead of whether `finally` clears the timer.
  await new Promise((resolve) => setTimeout(resolve, 200));
  // A live timer would have aborted the (finished) call's signal by now.
  expect(seenSignals[0]?.aborted).toBe(false);
});
