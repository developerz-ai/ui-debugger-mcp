/**
 * Changelog index guard: `CHANGELOG.md` is an index, one row per release
 * (`- [X.Y.Z](docs/changelog/X.Y.Z.md) — date · tag link`), newest first, and
 * each release's notes live in `docs/changelog/X.Y.Z.md` under `# X.Y.Z — date`.
 * Pending notes live in `docs/changelog/unreleased.md`.
 *
 * A release cut by hand moves three things at once — the notes file, its title
 * and the index row — so this fails on the half-made states: a row whose file is
 * missing, a file no row lists, a release listed twice or out of order, or a
 * file whose title disagrees with its row. Every migrated row also keeps the
 * anchor GitHub generated for its old `## [X.Y.Z] - date` heading, so links into
 * the pre-index `CHANGELOG.md` still land.
 */

import { expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const ROOT = resolve(import.meta.dir, '..');
const DIR = join(ROOT, 'docs', 'changelog');
const ROW = /^- \[([^\]]+)\]\(docs\/changelog\/([^)]+)\)(.*)$/;

type Row = { label: string; file: string; rest: string };

function rows(): Row[] {
  const out: Row[] = [];
  for (const line of readFileSync(join(ROOT, 'CHANGELOG.md'), 'utf8').split('\n')) {
    const match = ROW.exec(line);
    if (match) out.push({ label: match[1] ?? '', file: match[2] ?? '', rest: match[3] ?? '' });
  }
  return out;
}

function titleOf(file: string): string {
  return readFileSync(join(DIR, file), 'utf8').split('\n')[0] ?? '';
}

/** Positive when `a` is the newer semantic version. */
function compareVersions(a: string, b: string): number {
  const [x, y] = [a.split('.').map(Number), b.split('.').map(Number)];
  for (let i = 0; i < 3; i++) {
    const diff = (x[i] ?? 0) - (y[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

test('Unreleased is the first row and has its own titled file', () => {
  const [first] = rows();
  expect(first).toMatchObject({ label: 'Unreleased', file: 'unreleased.md' });
  expect(titleOf('unreleased.md')).toBe('# Unreleased');
});

test('every row has its file, and every file has its row', () => {
  const listed = rows().map((row) => row.file);
  const onDisk = readdirSync(DIR).filter((name) => name.endsWith('.md'));
  expect([...listed].sort()).toEqual([...onDisk].sort());
});

test('releases are listed once each, newest first, under a matching title', () => {
  const releases = rows().filter((row) => row.label !== 'Unreleased');
  expect(releases.length).toBeGreaterThan(0);
  const labels = releases.map((row) => row.label);
  expect(new Set(labels).size).toBe(labels.length);
  for (const [index, row] of releases.entries()) {
    expect(row.file).toBe(`${row.label}.md`);
    const date = / — (\d{4}-\d{2}-\d{2})/.exec(row.rest)?.[1];
    expect(titleOf(row.file)).toBe(date ? `# ${row.label} — ${date}` : `# ${row.label}`);
    const next = releases[index + 1];
    if (next) expect(compareVersions(row.label, next.label)).toBeGreaterThan(0);
  }
});

/** GitHub's slug for the pre-index heading `## [X.Y.Z] - date`: `[1.11.1] - 2026-11-27` → `1111---2026-11-27`. */
function legacySlug(label: string, date: string): string {
  return `${label.replaceAll('.', '')}---${date}`;
}

test('every release row keeps its legacy heading anchor', () => {
  for (const row of rows().filter((r) => r.label !== 'Unreleased')) {
    const date = / — (\d{4}-\d{2}-\d{2})/.exec(row.rest)?.[1];
    expect(date).toBeDefined();
    expect(row.rest).toContain(`<a id="${legacySlug(row.label, date ?? '')}"></a>`);
  }
});

/**
 * GitHub slugged a repeated heading `#fixed`, `#fixed-1`, …; only the bare
 * `#added`-style anchor is likely linked, and it named the first occurrence in
 * the old file. Each lands on the row of the release that first carried it.
 */
const LEGACY_SUBSECTION_ANCHORS: Record<string, string> = {
  changed: '1.11.1',
  fixed: '1.11.1',
  security: '1.11.0',
  added: '1.11.0',
  dependencies: '1.11.0',
  verified: '1.5.0',
};

test('legacy subsection anchors land on the release that first carried them', () => {
  const all = rows();
  for (const [anchor, label] of Object.entries(LEGACY_SUBSECTION_ANCHORS)) {
    const carriers = all.filter((row) => row.rest.includes(`<a id="${anchor}"></a>`));
    expect(carriers.map((row) => row.label)).toEqual([label]);
  }
});
