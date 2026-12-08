import { execFileSync } from 'node:child_process';

import { describe, expect, it } from 'vitest';

import {
  DEFAULT_CAP,
  parseCap,
  selectColocated,
  summaryLines,
} from '../ci/colocated-browser-tests.mjs';
import { parseNameStatus } from '../ci/related-tests.mjs';

// scripts/ci/colocated-browser-tests.mjs decides which browser tests a PR runs. A wrong "none"
// reads as a green check over a test that never ran, which is the #11704 break this tier exists for.

const M = (...files: string[]) => files.map((file) => ({ status: 'M', file }));

const TESTS = [
  'src/components/Feed/Summary.browser.test.tsx',
  'src/components/Feed/Summary.empty.browser.test.tsx',
  'src/components/Feed/SummaryCard.browser.test.tsx',
  'src/components/Feed/__tests__/useFeed.browser.test.tsx',
  'src/components/Other/Summary.browser.test.tsx',
];

describe('selectColocated', () => {
  it('selects the test beside the source, its dotted variants, and nothing for a longer name', () => {
    const plan = selectColocated({
      changes: M('src/components/Feed/Summary.tsx'),
      browserTests: TESTS,
    });
    expect(plan).toEqual({
      mode: 'run',
      selected: 2,
      files: [
        'src/components/Feed/Summary.browser.test.tsx',
        'src/components/Feed/Summary.empty.browser.test.tsx',
      ],
    });
  });

  it('finds a test in __tests__/ for a source one level up, and not for a same-named file elsewhere', () => {
    expect(
      selectColocated({ changes: M('src/components/Feed/useFeed.ts'), browserTests: TESTS }).files
    ).toEqual(['src/components/Feed/__tests__/useFeed.browser.test.tsx']);
    expect(
      selectColocated({ changes: M('src/components/Elsewhere/useFeed.ts'), browserTests: TESTS })
        .files
    ).toEqual([]);
  });

  it('lists a changed browser test once, though its source changed too', () => {
    const plan = selectColocated({
      changes: M('src/components/Feed/Summary.browser.test.tsx', 'src/components/Feed/Summary.tsx'),
      browserTests: TESTS,
    });
    expect(plan.files).toEqual([
      'src/components/Feed/Summary.browser.test.tsx',
      'src/components/Feed/Summary.empty.browser.test.tsx',
    ]);
  });

  it('ignores a deleted browser test, other test files, and files outside src/', () => {
    const plan = selectColocated({
      changes: [
        { status: 'D', file: 'src/components/Feed/Gone.browser.test.tsx' },
        ...M('src/components/Feed/Summary.test.ts', 'apps/x/src/components/Feed/Summary.tsx'),
      ],
      browserTests: TESTS,
    });
    expect(plan).toEqual({ mode: 'none', files: [], selected: 0 });
  });

  // The tests beside a deleted or renamed-away source still import it, so they must run.
  it('selects the tests beside a deleted source and beside a renamed-away one', () => {
    expect(
      selectColocated({
        changes: [{ status: 'D', file: 'src/components/Feed/useFeed.ts' }],
        browserTests: TESTS,
      }).files
    ).toEqual(['src/components/Feed/__tests__/useFeed.browser.test.tsx']);
    const renamed = parseNameStatus(
      'R100\tsrc/components/Feed/Summary.tsx\tsrc/components/Feed/FeedSummary.tsx\n'
    );
    expect(selectColocated({ changes: renamed, browserTests: TESTS }).files).toEqual([
      'src/components/Feed/Summary.browser.test.tsx',
      'src/components/Feed/Summary.empty.browser.test.tsx',
    ]);
  });

  it('runs at the cap and defers one over it', () => {
    const many = Array.from({ length: 4 }, (_, i) => `src/c/F${i}.browser.test.tsx`);
    const changes = M(...many.map((t) => t.replace('.browser.test.tsx', '.tsx')));
    expect(selectColocated({ changes, browserTests: many, cap: 4 }).mode).toBe('run');
    const over = selectColocated({ changes, browserTests: many, cap: 3 });
    expect(over).toEqual({ mode: 'deferred', files: [], selected: 4 });
    expect(summaryLines(over, 3).join('\n')).toContain(
      'Deferred to batch: 4 colocated browser files'
    );
  });

  // Against the real tree: the #11704 file must select its test under the repo's actual naming.
  it('selects ImageFeedSearchSummary.browser.test.tsx for the #11704 file', () => {
    const tracked = execFileSync('git', ['ls-files', 'src'], { encoding: 'utf8' })
      .split('\n')
      .filter((f) => f.endsWith('.browser.test.tsx'));
    const changes = parseNameStatus(
      'M\tsrc/components/Image/Infinite/ImageFeedSearchSummary.tsx\n'
    );
    expect(selectColocated({ changes, browserTests: tracked }).files).toContain(
      'src/components/Image/Infinite/ImageFeedSearchSummary.browser.test.tsx'
    );
  });
});

describe('parseCap', () => {
  it.each([
    [undefined, DEFAULT_CAP],
    ['', DEFAULT_CAP],
    ['0', 0],
    ['40', 40],
    ['2.5', null],
    ['ten', null],
    ['-1', null],
  ])('%s -> %s', (raw, want) => expect(parseCap(raw)).toBe(want));
});
