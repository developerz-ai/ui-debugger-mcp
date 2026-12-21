/**
 * Prompt-vs-schema drift guard.
 *
 * The prompts TEACH the driver a vocabulary of `act` actions, `observe` kinds and
 * tree `fields` via inline code examples (`` act({action:"click"}) ``,
 * `` observe({kind:"tree"}) ``, `` fields:["role","name"] ``) and the canonical
 * "tool belt" verb list. Nothing stops a doc edit from teaching a verb the belt
 * schemas reject — that shipped once (`hover`, a `frames` kind/action neither
 * schema has) and burns the driver's steps on a call the belt throws away.
 *
 * The terminal `report` example is the same kind of drift risk: it teaches the
 * driver the exact verdict object the `report` tool validates. A key the schema
 * does not have is STRIPPED by Zod — the call succeeds and the verdict lands
 * without the field the driver thought it reported. An enum value the schema
 * rejects fails the call at the worst possible moment — the run's last step.
 *
 * This test extracts every such example from the base prompt (both eye modes)
 * and all three target addenda, and asserts it names something
 * {@link ACT_ACTIONS} / {@link OBSERVE_KINDS} / {@link NODE_FIELDS} actually accepts.
 * The report example is read OUT of the prompt at test time — never copied here
 * — and checked against {@link ReportInputSchema} and the findings sub-schemas.
 */

import { expect, test } from 'bun:test';
import { ANDROID_FILTER_KEYS } from '../../adapters/android/uiautomator.js';
import { NODE_FILTER_KEYS } from '../../adapters/browser/filters.js';
import { CONSOLE_FILTER_KEYS, NETWORK_FILTER_KEYS } from '../../adapters/browser/log-filters.js';
import type { Adapter, Node } from '../../adapters/contract.js';
import { DESKTOP_FILTER_KEYS } from '../../adapters/desktop/atspi.js';
import {
  BUG_KINDS,
  BugSchema,
  StepSchema,
  TERMINAL_STATUSES,
  VISUAL_SEVERITIES,
  VisualIssueSchema,
} from '../../findings/schema.js';
import { ACT_ACTIONS } from '../belt/act.js';
import { VISION_SYSTEM_PROMPT } from '../belt/look.js';
import { NODE_FIELDS, OBSERVE_KINDS, runObserve } from '../belt/observe.js';
import { ReportInputSchema } from '../belt/report.js';
import { ANDROID_ADDENDUM_PROMPT } from './android-addendum.js';
import { debugAgentPrompt } from './debug-agent.js';
import { DESKTOP_ADDENDUM_PROMPT } from './desktop-addendum.js';
import { WEB_ADDENDUM_PROMPT } from './web-addendum.js';

/** The base prompt in both eye modes — the terminal `report` example lives here. */
const BASE_PROMPTS: Record<string, string> = {
  'debug-agent (vision mode)': debugAgentPrompt(false),
  'debug-agent (self-look mode)': debugAgentPrompt(true),
};

/** Every prompt string a driver session can be composed from, labelled for failure messages. */
const PROMPTS: Record<string, string> = {
  ...BASE_PROMPTS,
  'web addendum': WEB_ADDENDUM_PROMPT,
  'desktop addendum': DESKTOP_ADDENDUM_PROMPT,
  'android addendum': ANDROID_ADDENDUM_PROMPT,
};

test('every act({action:"…"}) example names a real ACT_ACTIONS verb', () => {
  for (const [name, prompt] of Object.entries(PROMPTS)) {
    for (const match of prompt.matchAll(/action:"([a-zA-Z]+)"/g)) {
      const action = match[1];
      if (action !== undefined && !(ACT_ACTIONS as readonly string[]).includes(action)) {
        throw new Error(`${name}: act action "${action}" is not in ACT_ACTIONS`);
      }
    }
  }
});

test('every observe({kind:"…"}) example names a real OBSERVE_KINDS channel', () => {
  for (const [name, prompt] of Object.entries(PROMPTS)) {
    for (const match of prompt.matchAll(/kind:"([a-zA-Z]+)"/g)) {
      const kind = match[1];
      if (kind !== undefined && !(OBSERVE_KINDS as readonly string[]).includes(kind)) {
        throw new Error(`${name}: observe kind "${kind}" is not in OBSERVE_KINDS`);
      }
    }
  }
});

test('every fields:[…] example lists only real NODE_FIELDS columns', () => {
  for (const [name, prompt] of Object.entries(PROMPTS)) {
    for (const match of prompt.matchAll(/fields:\[([^\]]*)\]/g)) {
      const list = match[1];
      if (list === undefined) continue;
      const requested = list
        .split(',')
        .map((raw) => raw.trim().replace(/^"|"$/g, ''))
        .filter((field) => field.length > 0);
      for (const field of requested) {
        if (!(NODE_FIELDS as readonly string[]).includes(field)) {
          throw new Error(`${name}: field "${field}" is not in NODE_FIELDS`);
        }
      }
    }
  }
});

// --- the native addenda vs what the belt really does ------------------------

/** The two addenda whose target has no DOM, no tabs, and no Playwright selectors. */
const NATIVE_PROMPTS: Record<string, string> = {
  'desktop addendum': DESKTOP_ADDENDUM_PROMPT,
  'android addendum': ANDROID_ADDENDUM_PROMPT,
};

/** A minimal NATIVE-shaped adapter — it DECLARES the native dialect (and has no `tabs`). */
function nativeAdapter(nodes: Node[]): Adapter {
  return {
    selectorDialect: 'native',
    open: async () => {},
    find: async () => null,
    click: async () => {},
    type: async () => {},
    pressKey: async () => {},
    scroll: async () => {},
    readState: async () => nodes,
    screenshot: async () => new Uint8Array(),
    waitFor: async () => {},
    console: async () => [],
    network: async () => [],
    close: async () => {},
  };
}

/**
 * The keys each observe CHANNEL accepts on a target. The belt forwards filters
 * to the channel's own allowlist: a network key in a console example throws
 * there, so a flat per-target union would let that drift through. An absent
 * channel means the target supports no filters for it (desktop has neither
 * console nor network), so any example teaching one is drift.
 */
const CHANNEL_FILTER_KEYS: Record<string, Record<string, readonly string[]>> = {
  web: {
    tree: NODE_FILTER_KEYS,
    console: CONSOLE_FILTER_KEYS,
    network: NETWORK_FILTER_KEYS,
  },
  desktop: { tree: DESKTOP_FILTER_KEYS },
  android: { tree: ANDROID_FILTER_KEYS, console: ANDROID_FILTER_KEYS },
};

const FILTER_PROMPTS: Record<string, readonly [string, string]> = {
  'web addendum': ['web', WEB_ADDENDUM_PROMPT],
  'desktop addendum': ['desktop', DESKTOP_ADDENDUM_PROMPT],
  'android addendum': ['android', ANDROID_ADDENDUM_PROMPT],
};

/**
 * One taught `filters:{…}` example: which observe kind it belongs to and every
 * key it uses. Split only outside quotes/brackets so values like
 * `resource_in:["script","image"]` are never mistaken for keys. When several
 * keys share one example, every one of them is checked.
 */
interface FilterExample {
  kind: string;
  keys: string[];
}

/**
 * Every filter example in one prompt.
 *
 * Keys are read as raw text: `bogus_key`, `bogusKey` and `"bogusKey"` must all
 * reach the allowlist check, not be skipped by a lowercase-only pattern.
 * Unreadable keys/kinds are thrown, never dropped.
 */
function taughtFilterExamples(prompt: string): FilterExample[] {
  const examples: FilterExample[] = [];
  for (const match of prompt.matchAll(/filters\s*:\s*\{([^}]*)\}/g)) {
    // The example's kind is its nearest preceding `kind:"…"`; filters on their
    // own line inherit the last kind taught in the same section. Without one,
    // there is no channel-specific allowlist to check the keys against.
    // Unrecognised kinds are kept: the allowlist lookup below rejects them,
    // rather than skipping the example.
    const before = prompt.slice(0, match.index);
    const callStart = before.lastIndexOf('observe(');
    const callEnd = callStart < 0 ? -1 : prompt.indexOf(')', callStart);
    const context =
      callStart >= 0 && callEnd > match.index ? prompt.slice(callStart, callEnd) : before;
    const kind = [...context.matchAll(/kind\s*:\s*"([^"]*)"/g)].at(-1)?.[1];
    if (kind === undefined) {
      throw new Error(`a filters:{…} example has no preceding observe kind`);
    }

    let depth = 0;
    let quoted = false;
    let start = 0;
    const entries: string[] = [];
    const body = match[1] ?? '';
    for (let i = 0; i < body.length; i += 1) {
      const char = body.charAt(i);
      if (char === '"') quoted = !quoted;
      else if (!quoted && (char === '[' || char === '{')) depth += 1;
      else if (!quoted && (char === ']' || char === '}')) depth -= 1;
      else if (char === ',' && !quoted && depth === 0) {
        entries.push(body.slice(start, i));
        start = i + 1;
      }
    }
    entries.push(body.slice(start));

    const keys: string[] = [];
    for (const entry of entries) {
      const colon = entry.indexOf(':');
      if (colon < 0) {
        throw new Error(`a filters:{…} entry has no key: ${JSON.stringify(entry.trim())}`);
      }
      const rawKey = entry.slice(0, colon).trim();
      const key = /^"(.*)"$/.exec(rawKey)?.[1] ?? rawKey;
      if (key.length === 0 || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
        throw new Error(`a filters:{…} entry has an unreadable key: ${JSON.stringify(rawKey)}`);
      }
      keys.push(key);
    }
    if (keys.length === 0) throw new Error(`a filters:{…} example teaches no keys`);
    examples.push({ kind, keys });
  }
  return examples;
}

/**
 * Check one prompt's filter examples against the allowlists for their channels.
 * Throws on any drift; `what` only labels the failure.
 */
function assertTaughtFilters(what: string, target: string, prompt: string): void {
  const examples = taughtFilterExamples(prompt);
  for (const { kind, keys } of examples) {
    const allowed = CHANNEL_FILTER_KEYS[target]?.[kind];
    if (allowed === undefined) {
      throw new Error(`${what}: no ${target} filter allowlist for observe kind "${kind}"`);
    }
    for (const key of keys) {
      if (!allowed.includes(key)) {
        throw new Error(
          `${what}: filters:{${key}:…} is not an allowed ${target} ${kind} filter key`,
        );
      }
    }
  }
}

test('every filter key taught by an addendum is accepted by its observe channel', () => {
  for (const [name, [target, prompt]] of Object.entries(FILTER_PROMPTS)) {
    assertTaughtFilters(name, target, prompt);
  }
});

test('the filter-key guard rejects bogus, quoted and wrong-channel keys', () => {
  const prompt = WEB_ADDENDUM_PROMPT;
  expect(() => assertTaughtFilters('web addendum', 'web', prompt)).not.toThrow();

  // An unquoted camelCase key is still a key: the old guard's lowercase-only
  // pattern skipped it, so the real adapter's `unknown console filter` never
  // had a chance to fail the guard.
  const bogus = prompt.replace('filters:{level_eq:', 'filters:{bogusKey: 1, level_eq:');
  expect(bogus).not.toBe(prompt);
  expect(() => assertTaughtFilters('mutated', 'web', bogus)).toThrow(/bogusKey/);

  // Nor does quoting the key hide it.
  const quoted = prompt.replace('filters:{level_eq:', 'filters:{"bogusKey": 1, level_eq:');
  expect(quoted).not.toBe(prompt);
  expect(() => assertTaughtFilters('mutated', 'web', quoted)).toThrow(/bogusKey/);

  // Same for a lowercase unknown key (the exact shape the old pattern accepted
  // when it was the whole key, before it skipped non-lowercase ones).
  const snake = prompt.replace('filters:{level_eq:', 'filters:{bogus_key: 1, level_eq:');
  expect(snake).not.toBe(prompt);
  expect(() => assertTaughtFilters('mutated', 'web', snake)).toThrow(/bogus_key/);

  expect(() =>
    assertTaughtFilters(
      'mutated',
      'web',
      `${prompt}\n\`observe({kind:"console", filters: {bogus_key:1}})\``,
    ),
  ).toThrow(/bogus_key/);
  expect(() =>
    assertTaughtFilters(
      'mutated',
      'web',
      `${prompt}\n\`observe({filters:{status_gte:400},kind:"console"})\``,
    ),
  ).toThrow(/not an allowed web console filter key/);

  // A key valid for another channel still fails where it is taught: the belt
  // forwards it to the console allowlist, which rejects it.
  const wrongChannel = prompt.replace('filters:{level_eq:"error"}', 'filters:{status_gte:400}');
  expect(wrongChannel).not.toBe(prompt);
  expect(CHANNEL_FILTER_KEYS.web?.network).toContain('status_gte');
  expect(() => assertTaughtFilters('mutated', 'web', wrongChannel)).toThrow(
    /not an allowed web console filter key/,
  );

  // And a key taught in an example whose channel has no allowlist at all must
  // also fail, never be skipped.
  expect(() =>
    assertTaughtFilters(
      'mutated',
      'desktop',
      `${DESKTOP_ADDENDUM_PROMPT}\n\`observe({kind:"network", filters:{status_gte:400}})\``,
    ),
  ).toThrow(/no desktop filter allowlist for observe kind "network"/);
});

test('the native addenda teach the exact `target` form the belt emits for them', async () => {
  // Both addenda order the driver to COPY a node's `target` verbatim, so a target
  // in web syntax (`role=button[name="Save" i]`) means every click and type on
  // desktop/android dies in `find` — the addendum example and the emitted string
  // must be the same string.
  const node: Node = {
    role: 'button',
    name: 'Save',
    bounds: { x: 0, y: 0, width: 1, height: 1 },
    enabled: true,
  };
  const res = await runObserve(
    nativeAdapter([node]),
    { saveScreenshot: async () => 'screenshots/001.png' },
    { kind: 'tree' },
  );
  if (res.kind !== 'tree') throw new Error('expected tree result');
  const target = res.nodes[0]?.target;
  expect(target).toBe('button "Save"');
  for (const [name, prompt] of Object.entries(NATIVE_PROMPTS)) {
    if (!prompt.includes(`\`${target}\``)) {
      throw new Error(`${name}: does not teach the emitted target \`${target}\``);
    }
  }
});

function assertNativeUnsupported(name: string, prompt: string, ops: readonly string[]): void {
  const sentences = prompt.split(/[.\n]/);
  for (const op of ops) {
    const mentions = sentences.filter((sentence) => sentence.includes(op));
    if (mentions.length === 0) throw new Error(`${name}: never mentions ${op}`);
    for (const sentence of mentions) {
      const declaration = sentence.match(
        /^(?:\s*`(?:observe|act)\(\{(?:kind|action):"[^"]+"\}\)`(?:\s+and\s+|\s+))+(?:is|are) \*\*unsupported\*\*/,
      );
      expect(declaration).not.toBeNull();
      expect(sentence.slice(declaration?.[0].length ?? 0)).not.toContain(op);
    }
  }
}

test('the native addenda label every unsupported operation next to its mention', () => {
  // Each unsupported op must be declared unsupported IN ITS OWN MENTION BLOCK.
  // A blanket "unsupported" elsewhere would pass while the driver is still told
  // to call one of them; checking each block separately catches that mutation.
  const unsupported: Record<string, readonly string[]> = {
    'desktop addendum': ['kind:"console"', 'kind:"network"', 'kind:"tabs"', 'action:"switch_tab"'],
    'android addendum': ['kind:"network"', 'kind:"tabs"', 'action:"switch_tab"'],
  };
  for (const [name, prompt] of Object.entries(NATIVE_PROMPTS)) {
    assertNativeUnsupported(name, prompt, unsupported[name] ?? []);
  }
  // Android's console IS supported (logcat); it must not be labelled unsupported.
  const androidConsole = ANDROID_ADDENDUM_PROMPT.split('\n\n').find((part) =>
    part.includes('kind:"console"'),
  );
  if (androidConsole === undefined) {
    throw new Error('android addendum: never mentions the logcat console');
  }
  expect(androidConsole).toContain('logcat');
  expect(androidConsole).not.toMatch(/unsupported|error out/);
});

test('unsupported declarations do not excuse later calls or unrelated labels', () => {
  const ops = ['action:"switch_tab"'];
  expect(() => assertNativeUnsupported('android', ANDROID_ADDENDUM_PROMPT, ops)).not.toThrow();
  expect(() =>
    assertNativeUnsupported(
      'android',
      `${ANDROID_ADDENDUM_PROMPT}\nCall \`act({action:"switch_tab"})\`.`,
      ops,
    ),
  ).toThrow();
  expect(() =>
    assertNativeUnsupported(
      'android',
      `${ANDROID_ADDENDUM_PROMPT}\n\`act({action:"switch_tab"})\` works; hover is unsupported.`,
      ops,
    ),
  ).toThrow();
  expect(() =>
    assertNativeUnsupported(
      'android',
      `${ANDROID_ADDENDUM_PROMPT}\n\`act({action:"switch_tab"})\` is **unsupported** but call \`act({action:"switch_tab"})\` anyway.`,
      ops,
    ),
  ).toThrow();
});

test('the native addenda do not sell `observe({kind:"screenshot"})` as vision', () => {
  // `runObserve`'s screenshot branch returns `{path, bytes}` and never image bytes;
  // `look` is the only thing that judges pixels.
  for (const [name, prompt] of Object.entries(NATIVE_PROMPTS)) {
    const row = prompt.split('\n').find((line) => line.includes('kind:"screenshot"'));
    if (row === undefined) throw new Error(`${name}: never mentions the screenshot channel`);
    expect(row).toContain('path');
    expect(row).not.toContain('look');
    // …and `look` still has a row of its own.
    expect(prompt.split('\n').some((line) => line.includes('| `look` |'))).toBe(true);
  }
});

function assertActVerbs(prompt: string): void {
  // The target qualifier after the verbs is guidance, not another action: keep
  // comparing the enumerated verbs verbatim (renaming/dropping one must fail),
  // while allowing switch_tab to say where it is supported.
  const match = prompt.match(/`act` — ([^\n]+)/);
  expect(match).not.toBeNull();
  const listed = (match?.[1] ?? '')
    .split('.')[0]
    ?.replace(/\s*\([^()]*\)\s*$/, '')
    .split(',')
    .map((verb) => verb.trim());
  // The last verb may carry a parenthetical availability note on the same line;
  // allow only that shape, never a renamed or dropped verb.
  expect(listed).toEqual([...ACT_ACTIONS]);
}

test('the base prompt\'s "act" belt line lists exactly ACT_ACTIONS, in order', () => {
  const original = debugAgentPrompt(false);
  assertActVerbs(original);
  const mutated = original.replace('switch_tab (web only)', 'switch_tab or hover (web only)');
  expect(mutated).not.toBe(original);
  expect(() => assertActVerbs(mutated)).toThrow();
  for (const selfLook of [false, true]) {
    const prompt = debugAgentPrompt(selfLook);
    for (const verb of ACT_ACTIONS) {
      expect(prompt).toContain(verb);
    }
    expect(prompt).toMatch(/`observe` — read state: tree, screenshot path/);
  }
});

/**
 * The belt is shared by every target, but four channels are not: console exists
 * on web and android (logcat), network/tabs/switch_tab are web-only, and the
 * per-target addendum is the authority. An unqualified base list used to send
 * desktop/android drivers into calls that throw, or told them Android has no
 * console at all.
 */
function assertBeltAvailability(name: string, prompt: string): void {
  const belt = prompt.split('## Tool belt')[1]?.split('## ')[0] ?? '';
  expect(belt).toContain('- `observe` — read state: tree, screenshot path');
  const observe = belt.split('\n').find((line) => line.startsWith('- `observe`'));
  expect(observe).toBe(
    '- `observe` — read state: tree, screenshot path, then target-dependent channels: console (web, android logcat), network and tabs (web).',
  );
  for (const channel of ['console', 'network', 'tabs', 'switch_tab']) {
    const tool = channel === 'switch_tab' ? 'act' : 'observe';
    const mention = belt
      .split('\n')
      .find(
        (line) =>
          line.startsWith(`- \`${tool}\``) &&
          line.includes(channel) &&
          /target-dependent/i.test(line),
      );
    if (mention === undefined) {
      throw new Error(`${name}: belt never qualifies ${channel} as target-dependent`);
    }
    if (channel === 'switch_tab') {
      expect(mention).toMatch(/target-dependent/i);
    }
  }
  expect(belt).toMatch(/per-target addendum/);
  // Android DOES have a console (logcat); never teach otherwise.
  expect(belt).not.toMatch(/android[^\n.]*(no|without|unsupported|lacks)[^\n.]*console/i);
  expect(belt).not.toMatch(/console[^\n.]*(not|never|unsupported)[^\n.]*(android|logcat)/i);
}

test('the base belt qualifies target-dependent channels in both eye modes', () => {
  for (const [name, prompt] of Object.entries(BASE_PROMPTS)) {
    assertBeltAvailability(name, prompt);
    const mutated = prompt.replace(
      'then target-dependent channels:',
      'channels available on every target:',
    );
    expect(mutated).not.toBe(prompt);
    expect(() => assertBeltAvailability(name, mutated)).toThrow();
    const contradictory = prompt.replace(
      'network and tabs (web).',
      'network and tabs (web) work on every target.',
    );
    expect(contradictory).not.toBe(prompt);
    expect(() => assertBeltAvailability(name, contradictory)).toThrow();
  }
});

// --- the findings vocabulary (severity / kind / terminal status) -------------

/**
 * The prompts also TEACH the findings vocabulary itself — the piped enumerations
 * in the visual-finding shape and the terminal `report` JSON example. A doc edit
 * that teaches `severity: "critical"` or drops `network` from the kind list makes
 * the driver emit findings the schemas reject (or never emit a kind it should).
 * These guards hold every prompt that teaches it — the driver (both eye modes)
 * and the vision guy's system prompt — against the canonical owner,
 * `findings/schema.ts`, so the literals are pinned in exactly one place.
 */

/** The prompts that teach the findings vocabulary, labelled for failure messages. */
const FINDINGS_PROMPTS: Record<string, string> = {
  'debug-agent (vision mode)': debugAgentPrompt(false),
  'debug-agent (self-look mode)': debugAgentPrompt(true),
  'vision guy': VISION_SYSTEM_PROMPT,
};

/**
 * One taught piped enumeration: how to find it, what it must hold, the owner's
 * name for failures.
 *
 * The head is one complete quoted value; every `|` alternative after it is
 * consumed as a WHOLE segment — all characters up to the value's end (a `,`,
 * `}`, `]`, newline, or the next `|`). Reading a PREFIX of an alternative
 * (`[a-z]+` reads an appended `"high2"` as the canonical `high`) let a mutated
 * enumeration pass the membership check below with a value the schema rejects,
 * so {@link enumTokens} throws on any segment it cannot read as a complete
 * quoted value instead of skipping it.
 */
const TAUGHT_ENUMS: ReadonlyArray<[RegExp, readonly string[], string]> = [
  [
    /severity"?\s*:\s*("[^"]+")((?:\s*\|\s*[^,}\]\n|]+)*)/gi,
    VISUAL_SEVERITIES,
    'VISUAL_SEVERITIES',
  ],
  [/"kind"\s*:\s*("[^"]+")((?:\s*\|\s*[^,}\]\n|]+)*)/g, BUG_KINDS, 'BUG_KINDS'],
  [/"status"\s*:\s*("[^"]+")((?:\s*\|\s*[^,}\]\n|]+)*)/g, TERMINAL_STATUSES, 'TERMINAL_STATUSES'],
];

/**
 * Split one matched enumeration into its bare value tokens
 * (`"low" | "medium"` → low, medium), reading every alternative WHOLE.
 *
 * Two taught shapes: the head may hold the entire union in one pair of quotes
 * (`severity: "low|medium|high"`, the inline-code form), or each alternative
 * after a `|` is quoted on its own (`"status": "passed" | "failed"`). A
 * segment that is not a complete quoted value — an unquoted alternative, a
 * value the closing quote never reaches — is thrown, never skipped: a
 * half-read token would pass the membership check while the schema rejects it.
 */
function enumTokens(name: string, owner: string, match: RegExpExecArray): readonly string[] {
  const alternatives = [match[1] ?? '', ...(match[2] ?? '').split('|')].filter(
    (alternative) => alternative.trim().length > 0,
  );
  return alternatives
    .map((alternative) => {
      const quoted = /^"([^"]*)"$/.exec(alternative.trim());
      if (quoted === null) {
        throw new Error(
          `${name}: teaches an unreadable ${owner} alternative ${JSON.stringify(alternative.trim())} — an alternative must be a complete quoted value`,
        );
      }
      return quoted[1] ?? '';
    })
    .flatMap((quoted) => quoted.split('|'))
    .map((token) => token.trim())
    .filter((token) => token.length > 0);
}

/** Every taught enumeration in one prompt must hold canonical findings values only. */
function assertTaughtEnumsHoldCanonicalValues(name: string, prompt: string): void {
  for (const [pattern, canonical, owner] of TAUGHT_ENUMS) {
    for (const match of prompt.matchAll(pattern)) {
      for (const token of enumTokens(name, owner, match)) {
        if (!canonical.includes(token)) {
          throw new Error(
            `${name}: teaches "${token}" in a ${owner} enumeration, which findings/schema.ts does not declare`,
          );
        }
      }
    }
  }
}

test('every taught severity/kind/status enumeration holds canonical findings values only', () => {
  for (const [name, prompt] of Object.entries(FINDINGS_PROMPTS)) {
    assertTaughtEnumsHoldCanonicalValues(name, prompt);
  }
});

test('the enumeration guard rejects `| "high2"` appended to a severity enumeration', () => {
  const prompt = debugAgentPrompt(false);
  const joined = VISUAL_SEVERITIES.map((severity) => `"${severity}"`).join('|');

  // The real prompt passes, and the schema really has no `high2` to pass on.
  expect(() => assertTaughtEnumsHoldCanonicalValues('debug-agent', prompt)).not.toThrow();
  expect([...VISUAL_SEVERITIES]).not.toContain('high2');

  // Appending `| "high2"` to the report example's severity enumeration must
  // FAIL the guard: `[a-z]+` used to read the appended token as the canonical
  // prefix `high`, so a mutated prompt passed while the schema rejects `high2`.
  const appended = prompt.replace(`"severity": ${joined}`, `"severity": ${joined}|"high2"`);
  expect(appended).not.toBe(prompt);
  expect(() => assertTaughtEnumsHoldCanonicalValues('mutated', appended)).toThrow(/high2/);

  // An alternative the reader cannot close (an unquoted one) is drift too —
  // failed loud, never skipped.
  const unquoted = prompt.replace(`"severity": ${joined}`, `"severity": ${joined}|high2`);
  expect(unquoted).not.toBe(prompt);
  expect(() => assertTaughtEnumsHoldCanonicalValues('mutated', unquoted)).toThrow(/high2/);
});

test('every canonical findings value is taught by at least one prompt', () => {
  const taught = new Set<string>();
  for (const [name, prompt] of Object.entries(FINDINGS_PROMPTS)) {
    for (const [pattern, , owner] of TAUGHT_ENUMS) {
      for (const match of prompt.matchAll(pattern)) {
        for (const token of enumTokens(name, owner, match)) taught.add(token);
      }
    }
  }
  for (const [canonical, owner] of [
    [VISUAL_SEVERITIES, 'VISUAL_SEVERITIES'],
    [BUG_KINDS, 'BUG_KINDS'],
    [TERMINAL_STATUSES, 'TERMINAL_STATUSES'],
  ] as const) {
    for (const value of canonical) {
      if (!taught.has(value)) {
        throw new Error(
          `no prompt teaches ${owner} value "${value}" — the driver or vision guy was never told it exists`,
        );
      }
    }
  }
});

// --- the terminal `report` example vs the report schemas --------------------

/** The heading the terminal `report` example lives under in the base prompt. */
const REPORT_SECTION = '## Terminal `report` call';

/** The top-level keys the report example must show — the guard reads each one. */
const REQUIRED_REPORT_KEYS = ['status', 'steps', 'bugs', 'visual'] as const;

/** A severity the findings schema does not accept — the drift the guard must catch. */
const OUT_OF_ENUM_SEVERITY = 'critical';

/**
 * The `"key": value` pairs of one example object.
 *
 * Values are kept as RAW TEXT: the example is pseudo-JSON — its enums are
 * unions (`"passed" | "failed"`) — so a value is read, never `JSON.parse`d. A
 * value ends at the comma that closes it, so one key's text never leaks into
 * the next key's candidates.
 */
type ExamplePairs = ReadonlyMap<string, string>;

/**
 * The offset just past the value that starts at `start`: the matching close
 * bracket of a `{…}`/`[…]` value, the next top-level comma of a scalar, or the
 * end of the text.
 */
function endOfValue(text: string, start: number): number {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = start; index < text.length; index += 1) {
    const char = text.charAt(index);
    if (inString) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') inString = true;
    else if (char === '{' || char === '[') depth += 1;
    else if (char === '}' || char === ']') {
      depth -= 1;
      if (depth <= 0) return index;
    } else if (char === ',' && depth === 0) return index;
  }
  return text.length;
}

/** The `"key": value` pairs of one object body. */
function objectPairs(body: string): ExamplePairs {
  const pairs = new Map<string, string>();
  let rest = body;
  for (;;) {
    const match = /"((?:[^"\\]|\\.)*)"\s*:/.exec(rest);
    if (match === null) return pairs;
    const valueStart = match.index + match[0].length;
    const valueEnd = endOfValue(rest, valueStart);
    pairs.set(match[1] ?? '', rest.slice(valueStart, valueEnd).trim());
    rest = rest.slice(valueEnd);
  }
}

/** The body of the example's outer object — the text between its braces. */
function exampleBody(example: string): string {
  const start = example.indexOf('{');
  if (start < 0) throw new Error('the report example is not an object');
  return example.slice(start + 1, endOfValue(example, start));
}

/** The bodies of the objects an array value holds, at the array's own level. */
function arrayObjectBodies(value: string): readonly string[] {
  const bodies: string[] = [];
  let depth = 0;
  let start = -1;
  for (let index = 0; index < value.length; index += 1) {
    const char = value.charAt(index);
    if (char === '{') {
      depth += 1;
      if (depth === 1) start = index;
    } else if (char === '}') {
      if (depth === 1 && start >= 0) {
        bodies.push(value.slice(start + 1, index));
        start = -1;
      }
      depth -= 1;
    }
  }
  return bodies;
}

/**
 * The object bodies of a nested collection — at least one, or the example is
 * drift.
 *
 * An empty collection teaches the driver NO key and NO enum value, and a guard
 * that iterates an empty collection checks nothing at all: it would pass the
 * very drift it exists to catch (an example whose `bugs` array lost every bug
 * object). One nonempty example per collection is what keeps the key/enum
 * checks below reachable.
 */
function requiredObjectBodies(what: string, value: string): readonly string[] {
  const bodies = arrayObjectBodies(value);
  if (bodies.length === 0) {
    throw new Error(`the report example never shows a ${what} — the collection is empty`);
  }
  return bodies;
}

/** The quoted strings of a raw value — the enum candidates it teaches. */
function stringCandidates(value: string): readonly string[] {
  return [...value.matchAll(/"([^"]*)"/g)].map((match) => match[1] ?? '');
}

/** The value of one key — a key the example never shows is drift, not a skip. */
function requiredValue(pairs: ExamplePairs, key: string): string {
  const value = pairs.get(key);
  if (value === undefined) {
    throw new Error(`the report example never shows "${key}"`);
  }
  return value;
}

/** Every key an example object teaches must be one the schema accepts. */
function assertExampleKeys(what: string, accepted: readonly string[], pairs: ExamplePairs): void {
  for (const key of pairs.keys()) {
    if (!accepted.includes(key)) {
      throw new Error(
        `the report example's ${what} teaches "${key}", which the schema does not accept`,
      );
    }
  }
}

/**
 * Every candidate the example teaches must be an accepted value — and every
 * accepted value must be taught: a half-taught enum is drift too (a driver that
 * never hears "failed" reports a pass it did not earn).
 */
function assertExampleEnum(what: string, accepted: readonly string[], value: string): void {
  const candidates = stringCandidates(value);
  for (const candidate of candidates) {
    if (!accepted.includes(candidate)) {
      throw new Error(
        `the report example teaches "${candidate}" as ${what}, which the schema does not accept`,
      );
    }
  }
  for (const option of accepted) {
    if (!candidates.includes(option)) {
      throw new Error(`the report example never teaches "${option}" as ${what}`);
    }
  }
}

/**
 * Pull the fenced ```json report example out of a prompt.
 *
 * Throws when the section or the fence is missing: a guard that cannot find
 * the example must never pass silently.
 */
function extractReportExample(prompt: string): string {
  const section = prompt.split(REPORT_SECTION)[1];
  if (section === undefined) {
    throw new Error(`the prompt has no "${REPORT_SECTION}" section`);
  }
  const fenced = section.match(/```json\r?\n([\s\S]*?)```/);
  const body = fenced?.[1];
  if (body === undefined) {
    throw new Error(`the "${REPORT_SECTION}" section has no fenced json example`);
  }
  return body;
}

/**
 * Assert the report example teaches exactly what the `report` schemas accept.
 *
 * Throws on any drift: a key the schema does not have, a key the example never
 * shows, a value outside a field's enum, an enum value the example never
 * teaches, or a nested collection that shows no object at all (an empty one
 * teaches no key and no enum — and an empty one would leave the checks below
 * with nothing to check). The example text is a PARAMETER — the caller reads it
 * out of the prompt — so a test can feed this a mutated copy.
 */
function assertReportExampleMatchesSchemas(example: string): void {
  const top = objectPairs(exampleBody(example));
  const reportKeys = Object.keys(ReportInputSchema.shape);

  for (const key of top.keys()) {
    if (!reportKeys.includes(key)) {
      throw new Error(
        `the report example teaches "${key}", which the report schema does not accept`,
      );
    }
  }

  for (const key of REQUIRED_REPORT_KEYS) {
    requiredValue(top, key);
    if (!reportKeys.includes(key)) {
      throw new Error(`the report schema has no "${key}" field`);
    }
  }

  assertExampleEnum(
    'a status',
    ReportInputSchema.shape.status.options,
    requiredValue(top, 'status'),
  );

  const stepKeys = Object.keys(StepSchema.shape);
  for (const body of requiredObjectBodies('step', requiredValue(top, 'steps'))) {
    assertExampleKeys('a step', stepKeys, objectPairs(body));
  }

  const bugKeys = Object.keys(BugSchema.shape);
  const bugKinds = BugSchema.shape.kind.options;
  for (const body of requiredObjectBodies('bug', requiredValue(top, 'bugs'))) {
    const bug = objectPairs(body);
    assertExampleKeys('a bug', bugKeys, bug);
    assertExampleEnum('a bug kind', bugKinds, requiredValue(bug, 'kind'));
  }

  const visualKeys = Object.keys(VisualIssueSchema.shape);
  const severities = VisualIssueSchema.shape.severity.options;
  for (const body of requiredObjectBodies('visual issue', requiredValue(top, 'visual'))) {
    const visual = objectPairs(body);
    assertExampleKeys('a visual issue', visualKeys, visual);
    assertExampleEnum('a visual severity', severities, requiredValue(visual, 'severity'));
  }
}

test("the base prompt's report example teaches exactly what the report schemas accept", () => {
  for (const [name, prompt] of Object.entries(BASE_PROMPTS)) {
    try {
      assertReportExampleMatchesSchemas(extractReportExample(prompt));
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error(`${name}: ${reason}`);
    }
  }
});

test('the report-example guard rejects an unknown key and an out-of-enum severity', () => {
  const example = extractReportExample(debugAgentPrompt(false));

  // The real example passes…
  expect(() => assertReportExampleMatchesSchemas(example)).not.toThrow();

  // …a key the report schema does not have…
  const unknownKey = example.replace(/^\{/, '{ "notAReportKey": "x",');
  expect(unknownKey).not.toBe(example);
  expect(() => assertReportExampleMatchesSchemas(unknownKey)).toThrow(
    /the report example teaches "notAReportKey"/,
  );

  // …a key a NESTED finding does not have…
  const unknownBugKey = example.replace(/"kind":/, '"notABugKey": "x", "kind":');
  expect(unknownBugKey).not.toBe(example);
  expect(() => assertReportExampleMatchesSchemas(unknownBugKey)).toThrow(
    /a bug teaches "notABugKey"/,
  );

  // …and a severity outside the findings enum.
  const severities = [...VisualIssueSchema.shape.severity.options];
  const mutated = severities.map((option, index) =>
    index === severities.length - 1 ? OUT_OF_ENUM_SEVERITY : option,
  );
  const badSeverity = example.replace(
    /"severity":\s*"[^"]*"(?:\s*\|\s*"[^"]*")+/,
    `"severity": ${mutated.map((option) => `"${option}"`).join('|')}`,
  );
  expect(badSeverity).not.toBe(example);
  expect(() => assertReportExampleMatchesSchemas(badSeverity)).toThrow(
    new RegExp(OUT_OF_ENUM_SEVERITY),
  );
});

test('the report-example guard rejects an enum value the example never teaches', () => {
  const example = extractReportExample(debugAgentPrompt(false));

  // A half-taught enum is drift too: drop "flow" and the driver never hears
  // the one bug kind only it can report.
  const halfTaught = example.replace(
    /"kind":\s*"console"\|"network"\|"flow"/,
    '"kind": "console"|"network"',
  );
  expect(halfTaught).not.toBe(example);
  expect(() => assertReportExampleMatchesSchemas(halfTaught)).toThrow(/never teaches "flow"/);
});

test('the report-example guard rejects an empty nested collection', () => {
  const example = extractReportExample(debugAgentPrompt(false));

  // An empty collection teaches the driver no key and no enum value — and a
  // guard that iterated an empty collection would check nothing, so it would
  // pass the very drift it exists to catch. Every nested collection must carry
  // at least one object example.
  const collections: readonly (readonly [string, string])[] = [
    ['steps', 'step'],
    ['bugs', 'bug'],
    ['visual', 'visual issue'],
  ];
  for (const [key, what] of collections) {
    const emptied = example.replace(new RegExp(`"${key}":\\s*\\[[\\s\\S]*?\\],`), `"${key}": [],`);
    expect(emptied).not.toBe(example);
    expect(() => assertReportExampleMatchesSchemas(emptied)).toThrow(
      new RegExp(`never shows a ${what}`),
    );
  }
});

test('the report-example guard fails loud when the example cannot be read', () => {
  expect(() => extractReportExample('a prompt with no report section')).toThrow();
  expect(() => extractReportExample(`${REPORT_SECTION}\n\nno fenced example`)).toThrow();
  expect(() => assertReportExampleMatchesSchemas('not an example')).toThrow();

  const example = extractReportExample(debugAgentPrompt(false));
  const noSteps = example.replace(/"steps":\s*\[[^\]]*\],/, '');
  expect(noSteps).not.toBe(example);
  expect(() => assertReportExampleMatchesSchemas(noSteps)).toThrow(/never shows "steps"/);
});
