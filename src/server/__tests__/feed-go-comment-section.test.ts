/**
 * feed-go's port of the comment-section read (apps/feed-go/internal/commentv3), held to the real
 * read service.
 *
 * apps/feed-go/testdata/golden/comment-section/ (written by
 * apps/feed-go/testdata/golden/gen-comment-section.mjs) records, per case, every statement
 * `getCommentSection` / `countSectionComments` / `getCommentLock` sent (SQL text, parameters, the
 * rows PGlite returned) and the answer. This test runs every case again here, over the committed
 * seed, so a change to the read service's SQL, its parameters or its page assembly fails here and
 * the golden is regenerated from Node; feed-go's tests then hold Go to the new file. The golden is
 * only ever set from Node's output, never Go's.
 */
import { PGlite } from '@electric-sql/pglite';
import { ltree } from '@electric-sql/pglite/contrib/ltree';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import type * as FliptClient from '~/server/flipt/client';
import {
  GOLDEN_CASES,
  GOLDEN_DIR,
  type GoldenFile,
  goldenSeed,
  runGoldenCases,
} from '~/server/services/commentv3/__tests__/feed-go-section-golden';

vi.setConfig({ hookTimeout: 120_000, testTimeout: 60_000 });

// Masking off, as the generator runs it: no `maskedContent` on any comment.
vi.mock('~/server/flipt/client', async (importOriginal) => {
  const original = await importOriginal<typeof FliptClient>();
  return {
    ...original,
    isFlipt: async (flag: string, ...rest: unknown[]) =>
      flag === original.FLIPT_FEATURE_FLAGS.PROFANITY_MANAGED_LIST
        ? false
        : // eslint-disable-next-line @typescript-eslint/no-explicit-any
          (original.isFlipt as any)(flag, ...rest),
  };
});

const dir = join(process.cwd(), GOLDEN_DIR);
const seed = readFileSync(join(dir, 'seed.sql'), 'utf8');
const golden: GoldenFile = JSON.parse(readFileSync(join(dir, 'cases.json'), 'utf8'));

let actual: GoldenFile;
beforeAll(async () => {
  const pg = new PGlite({ extensions: { ltree } });
  try {
    await pg.exec(seed);
    actual = await runGoldenCases(pg);
  } finally {
    await pg.close();
  }
});

describe('feed-go comment-section golden', () => {
  it('the committed seed is the one the cases are written over', () => {
    expect(seed).toBe(goldenSeed());
  });

  it('records every case, and the cases reach what the port must handle', () => {
    expect(golden.cases.map((c) => c.name)).toEqual(GOLDEN_CASES.map((c) => c.name));
    const sections = golden.cases.filter((c) => c.call === 'section' && !c.error);
    // Positive controls: pages that continue, pages that end, errors, pinned roots, deleted
    // placeholders, excluded authors and the viewer's own reactions all occur.
    const pages = sections.map(
      (c) =>
        c.result as {
          nextCursor: string | null;
          comments: { deleted: boolean; myReactions: string[]; pinnedAt: string | null }[];
        }
    );
    expect(pages.some((p) => p.nextCursor !== null)).toBe(true);
    expect(pages.some((p) => p.nextCursor === null)).toBe(true);
    expect(golden.cases.filter((c) => c.error === 'bad cursor')).toHaveLength(2);
    expect(pages.some((p) => p.comments.some((c) => c.deleted))).toBe(true);
    expect(pages.some((p) => p.comments.some((c) => c.pinnedAt !== null))).toBe(true);
    expect(pages.some((p) => p.comments.some((c) => c.myReactions.length > 1))).toBe(true);
    expect(golden.statements.length).toBeGreaterThan(20);
  });

  it.each(GOLDEN_CASES.map((c) => c.name))('%s: the same statements and answer', (name) => {
    const got = actual.cases.find((c) => c.name === name)!;
    const want = golden.cases.find((c) => c.name === name)!;
    // Statements by text, so a reordered table is not a failure; the text is what Go must send.
    const text = (file: GoldenFile, c: typeof got) =>
      c.queries.map(({ statement, ...q }) => ({ sql: file.statements[statement], ...q }));
    const expected = { ...want, queries: text(golden, want) };
    const received = { ...got, queries: text(actual, got) };
    if (JSON.stringify(received) !== JSON.stringify(expected))
      console.error(`GOLDEN-ACTUAL ${name} ${JSON.stringify(received)}`);
    expect(received).toEqual(expected);
  });
});
