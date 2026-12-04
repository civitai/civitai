/**
 * feed-go's port of the site-search profanity check (apps/feed-go/internal/profanity), held to the
 * real Node check from both ends.
 *
 * 1. Its data (apps/feed-go/internal/profanity/data.json) is the live Node data: the shipped lists,
 *    LIBRARY_OVERMATCH_TOKENS, the word-rules constants, obscenity's English dataset (each raw pattern
 *    parsed by obscenity's own parser), and the matcher's two transformer chains probed on every ASCII
 *    character through the real SimpleProfanityFilter's matcher.
 * 2. Every literal case of the shared fixture (apps/feed-go/testdata/profanity/parity.json) answers
 *    its `node` verdict through the real `profaneSearchCheck`, with only the flag and the two blocklist
 *    rows answered from the fixture. feed-go's parity_test.go holds Go to the same file: never clean
 *    where `node` is profane.
 * 3. The generated corpus (src/__tests__/feed-go-profanity-corpus.ts, built the same way in Go) gets
 *    exactly the recorded verdicts from the real filter under three list configurations.
 * 4. Past ASCII (FEED_GO_SEARCH_PROFANITY_UNICODE): apps/feed-go/internal/profanity/unicode.json is the
 *    live engine's (both transformer chains on every non-ASCII code point, trim's set, the code points
 *    toLowerCase takes to ASCII), and every verdict in
 *    apps/feed-go/testdata/golden/profanity-unicode/cases.json (written by
 *    apps/feed-go/testdata/golden/gen-profanity-unicode.mjs) is the real filter's or the real
 *    profaneSearchCheck's. feed-go's unicode_test.go holds Go to the same file.
 *
 * On a mismatch the message carries `GOLDEN-ACTUAL <json>`: the fixture's verdicts are only ever set
 * from this test's output, never from Go's.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { englishDataset, parseRawPattern } from 'obscenity';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { blockedWords, whitelistWords } from '@civitai/mod-utils/profanity/lists';
import {
  cleanWord,
  isValidWord,
  managedProfanityEntries,
  MIN_DATASET_WORD_LENGTH,
  MIN_MANAGED_PROFANITY_ENTRIES,
  MIN_UNBOUNDED_LETTERS,
} from '@civitai/mod-utils/profanity/word-rules';
import { corpusDigest, corpusInputs, synthetic } from '~/__tests__/feed-go-profanity-corpus';
import { createProfanityFilter, LIBRARY_OVERMATCH_TOKENS } from '~/libs/profanity-simple';
import type * as FliptClient from '~/server/flipt/client';

const h = vi.hoisted(() => ({ flagOn: false }));
vi.mock('~/server/flipt/client', async (importOriginal) => ({
  ...(await importOriginal<typeof FliptClient>()),
  isFlipt: async () => h.flagOn,
}));

import {
  createProfanityListReader,
  profaneSearchCheck,
  setProfanityListReaderForTests,
} from '~/server/services/profanity-list.service';

const DATA = join(process.cwd(), 'apps/feed-go/internal/profanity/data.json');
const FIXTURE = join(process.cwd(), 'apps/feed-go/testdata/profanity/parity.json');
const UNICODE = join(process.cwd(), 'apps/feed-go/internal/profanity/unicode.json');
const UNICODE_CASES = join(
  process.cwd(),
  'apps/feed-go/testdata/golden/profanity-unicode/cases.json'
);

type Chain = { map: number[]; collapse: Record<string, number>; default: number };
type Data = {
  blockedWords: string[];
  whitelistWords: string[];
  overmatchTokens: string[];
  minManagedEntries: number;
  minDatasetWordLength: number;
  minUnboundedLetters: number;
  english: { word: string; patterns: string[]; whitelistedTerms: string[] }[];
  blacklist: Chain;
  whitelist: Chain;
};
type Row = { raw?: string; id?: number; data?: string[]; synthetic?: number };
type Case = {
  name: string;
  flag: 'on' | 'off' | 'unknown';
  rows: Record<string, Row>;
  queries: string[];
  node: 'clean' | 'profane' | null;
  go: 'clean' | 'profane' | 'handback';
  /** feed-go's verdict with FEED_GO_SEARCH_PROFANITY_UNICODE on, where it differs from `go`. */
  goUnicode?: 'clean' | 'profane' | 'handback';
};
type Fixture = {
  cases: Case[];
  corpus: { count: number; sha256: string; verdicts: Record<string, string> };
};

type UnicodeTables = {
  blacklist: [number, number][];
  whitelist: [number, number][];
  space: number[];
  lowerAscii: [number, string][];
};
type UnicodeCases = {
  checks: Case[];
  corpus: { inputs: string[]; verdicts: Record<string, string> };
};

const data = JSON.parse(readFileSync(DATA, 'utf8')) as Data;
const fixture = JSON.parse(readFileSync(FIXTURE, 'utf8')) as Fixture;
const unicodeTables = JSON.parse(readFileSync(UNICODE, 'utf8')) as UnicodeTables;
const unicodeCases = JSON.parse(readFileSync(UNICODE_CASES, 'utf8')) as UnicodeCases;

// obscenity keeps these private; the any-term prefilter reads the same ones.
type Matcher = {
  applyTransformers(input: string, transformers: unknown): [number[], string];
  blacklistMatcherTransformers: unknown;
  whitelistMatcherTransformers: unknown;
};
type Container = {
  patterns: unknown[];
  whitelistedTerms: string[];
  metadata?: { originalWord: string };
};
const containers = (englishDataset as unknown as { containers: Container[] }).containers;

describe('feed-go profanity data.json is the live Node data', () => {
  it('the shipped lists, the overmatch tokens and the word-rules constants', () => {
    expect(data.blockedWords).toEqual(blockedWords);
    expect(data.whitelistWords).toEqual(whitelistWords);
    expect(data.overmatchTokens).toEqual([...LIBRARY_OVERMATCH_TOKENS]);
    expect(data.minManagedEntries).toBe(MIN_MANAGED_PROFANITY_ENTRIES);
    expect(data.minDatasetWordLength).toBe(MIN_DATASET_WORD_LENGTH);
    expect(data.minUnboundedLetters).toBe(MIN_UNBOUNDED_LETTERS);
  });

  it("obscenity's English dataset, each raw pattern parsed by obscenity's parser", () => {
    expect(containers.length).toBeGreaterThan(50);
    expect(data.english.length).toBe(containers.length);
    containers.forEach((c, i) => {
      const mine = data.english[i];
      expect(mine.word).toBe(c.metadata?.originalWord);
      expect(mine.patterns.map((raw) => parseRawPattern(raw))).toEqual(c.patterns);
      expect(mine.whitelistedTerms).toEqual(c.whitelistedTerms);
    });
  });

  // Every ASCII character through the real filter's chains: one character gives the per-character
  // map (none of them drops one), a run of eight its collapse threshold (-1: never collapsed).
  it.each([
    ['blacklist', 'blacklistMatcherTransformers'],
    ['whitelist', 'whitelistMatcherTransformers'],
  ] as const)('the %s transformer chain', (name, key) => {
    for (const filter of [
      createProfanityFilter(),
      createProfanityFilter({ moderatorBlocklist: managedProfanityEntries(blockedWords).usable }),
    ]) {
      const matcher = (filter as unknown as { matcher: Matcher }).matcher;
      const chain = data[name];
      const threshold = (c: number) => chain.collapse[String.fromCharCode(c)] ?? chain.default;
      const RUN = 8;
      for (let c = 0; c < 128; c++) {
        const ch = String.fromCharCode(c);
        const [, one] = matcher.applyTransformers(ch, matcher[key]);
        expect([c, one]).toEqual([c, String.fromCharCode(chain.map[c])]);
        const [, run] = matcher.applyTransformers(ch.repeat(RUN), matcher[key]);
        const t = threshold(chain.map[c]);
        expect([c, run.length]).toEqual([c, t < 0 ? RUN : Math.min(t, RUN)]);
      }
    }
  });
});

// The rows the list service reads, as readBlocklistWithSource returns them: a fixture row absent
// from the cache is a database read of no row (feed-go hands that case back: it never reads the
// database).
let rows: Record<string, Row> = {};
function readRow(type: string) {
  const spec = rows[type];
  if (!spec) return Promise.resolve({ dto: { type, data: [] as string[] }, source: 'db' as const });
  if (spec.raw !== undefined) {
    const parsed = JSON.parse(spec.raw);
    return Promise.resolve({
      dto: { ...parsed, data: parsed.data ?? [] },
      source: 'cache' as const,
    });
  }
  const dto: { id?: number; type: string; data: string[] } = {
    type,
    data: [...synthetic(spec.synthetic ?? 0), ...(spec.data ?? [])],
  };
  if (spec.id !== undefined) dto.id = spec.id;
  return Promise.resolve({ dto, source: 'cache' as const });
}

describe('feed-go site-search profanity parity: the literal cases', () => {
  beforeEach(() => {
    setProfanityListReaderForTests(createProfanityListReader({ readRow: readRow as never }));
  });
  afterAll(() => setProfanityListReaderForTests());

  it('the fixture exercises every verdict, and never asks Go for clean where Node refuses', () => {
    expect(fixture.cases.length).toBeGreaterThanOrEqual(50);
    for (const verdict of ['clean', 'profane'] as const)
      expect(fixture.cases.filter((c) => c.node === verdict).length).toBeGreaterThanOrEqual(10);
    for (const c of [...fixture.cases, ...unicodeCases.checks])
      if (c.node === 'profane') {
        expect([c.name, c.go]).not.toEqual([c.name, 'clean']);
        expect([c.name, c.goUnicode]).not.toEqual([c.name, 'clean']);
      }
  });

  const run = fixture.cases.filter((c) => c.node !== null);
  it.each(run.map((c) => [c.name, c] as const))('%s', async (_name, c) => {
    h.flagOn = c.flag === 'on';
    rows = c.rows;
    const got = await profaneSearchCheck(c.queries);
    expect(got, `GOLDEN-ACTUAL ${JSON.stringify({ name: c.name, node: got })}`).toBe(c.node);
  });
});

describe('feed-go site-search profanity parity: the corpus', () => {
  const inputs = corpusInputs({
    blockedWords,
    whitelistWords,
    english: containers.map((c) => ({
      word: c.metadata?.originalWord ?? '',
      whitelistedTerms: c.whitelistedTerms,
    })),
    cleanWord,
    isValidWord,
  });

  it('is the corpus the fixture records', () => {
    expect({ count: inputs.length, sha256: corpusDigest(inputs) }).toEqual({
      count: fixture.corpus.count,
      sha256: fixture.corpus.sha256,
    });
  });

  it('gets exactly the recorded verdicts from the real filter', () => {
    const managed = managedProfanityEntries(blockedWords);
    expect(managed.enforced).toBe(true);
    const configs = {
      shipped: createProfanityFilter(),
      emptyAllow: createProfanityFilter({ moderatorWhitelist: [] }),
      managedShipped: createProfanityFilter({ moderatorBlocklist: managed.usable }),
    };
    const verdicts = Object.fromEntries(
      Object.entries(configs).map(([name, f]) => [
        name,
        inputs.map((t) => (f.analyze(t).isProfane ? '1' : '0')).join(''),
      ])
    );
    expect(verdicts, `GOLDEN-ACTUAL ${JSON.stringify({ verdicts })}`).toEqual(
      fixture.corpus.verdicts
    );
  });
});

// --- 4. past ASCII (FEED_GO_SEARCH_PROFANITY_UNICODE) -----------------------------------------------

const isSurrogate = (cp: number) => cp >= 0xd800 && cp <= 0xdfff;

/**
 * The chain's per-character map past ASCII, probed as gen-profanity-unicode.mjs probes it: each code
 * point three times then a NUL, through the real matcher. Also checks each probe's copy count against
 * the collapse model feed-go applies (data.json's threshold for an ASCII output, `default` otherwise).
 */
function probeChain(
  matcher: Matcher,
  key: 'blacklistMatcherTransformers' | 'whitelistMatcherTransformers',
  chain: Chain
): { changed: [number, number][]; wrong: unknown[] } {
  const transformers = matcher[key];
  const threshold = (c: number) =>
    c < 128 ? chain.collapse[String.fromCharCode(c)] ?? chain.default : chain.default;
  const COPIES = 3;
  const changed: [number, number][] = [];
  // Collected rather than asserted one by one: a million expect() calls would take minutes.
  const wrong: unknown[] = [];
  const CHUNK = 0x8000;
  for (let lo = 0x80; lo <= 0x10ffff; lo += CHUNK) {
    const probes: { cp: number; start: number }[] = [];
    let s = '';
    for (let cp = lo; cp < lo + CHUNK && cp <= 0x10ffff; cp++) {
      if (isSurrogate(cp)) continue;
      probes.push({ cp, start: s.length });
      s += String.fromCodePoint(cp).repeat(COPIES) + '\0';
    }
    const [toOrig, out] = matcher.applyTransformers(s, transformers);
    const outs = new Map<number, number[]>();
    let p = 0;
    for (let k = 0; k < out.length; ) {
      const c = out.codePointAt(k) as number;
      const orig = toOrig[k];
      k += c > 0xffff ? 2 : 1;
      while (p + 1 < probes.length && probes[p + 1].start <= orig) p++;
      const sep = probes[p].start + (probes[p].cp > 0xffff ? 2 : 1) * COPIES;
      if (orig === sep) {
        if (c !== 0) wrong.push({ separatorAfter: probes[p].cp, became: c });
        continue;
      }
      if (!outs.has(p)) outs.set(p, []);
      outs.get(p)?.push(c);
    }
    probes.forEach(({ cp }, i) => {
      const got = outs.get(i) ?? [];
      const o = got[0];
      const t = threshold(o);
      const want = t < 0 || t === Infinity ? COPIES : Math.min(t, COPIES);
      // Every copy the same output, and as many as the collapse model keeps.
      if (got.length !== want || !got.every((c) => c === o)) wrong.push({ cp, got, want });
      if (o !== cp) changed.push([cp, o]);
    });
  }
  return { changed, wrong };
}

describe('feed-go profanity unicode.json is the live Node engine', () => {
  it.each([
    ['blacklist', 'blacklistMatcherTransformers'],
    ['whitelist', 'whitelistMatcherTransformers'],
  ] as const)(
    'the %s transformer chain on every code point past ASCII',
    (name, key) => {
      for (const filter of [
        createProfanityFilter(),
        createProfanityFilter({ moderatorBlocklist: managedProfanityEntries(blockedWords).usable }),
      ]) {
        const matcher = (filter as unknown as { matcher: Matcher }).matcher;
        const { changed, wrong } = probeChain(matcher, key, data[name]);
        expect(wrong.slice(0, 20)).toEqual([]);
        expect(changed.length, `GOLDEN-ACTUAL ${name} ${changed.length} entries`).toBe(
          unicodeTables[name].length
        );
        expect(changed).toEqual(unicodeTables[name]);
      }
    },
    120_000
  );

  it("trim's set, which is RegExp \\s without the u flag", () => {
    const space: number[] = [];
    const disagree: number[] = [];
    for (let cu = 0; cu <= 0xffff; cu++) {
      const ch = String.fromCharCode(cu);
      if ((ch.trim() === '') !== /\s/.test(ch)) disagree.push(cu);
      if (ch.trim() === '') space.push(cu);
    }
    expect(disagree).toEqual([]);
    expect(space).toEqual(unicodeTables.space);
  });

  it('the code points past ASCII toLowerCase takes to ASCII', () => {
    const lowerAscii: [number, string][] = [];
    for (let cp = 0x80; cp <= 0x10ffff; cp++) {
      if (isSurrogate(cp)) continue;
      const l = String.fromCodePoint(cp).toLowerCase();
      if (l.length > 0 && /^[\x00-\x7f]*$/.test(l)) lowerAscii.push([cp, l]);
    }
    expect(lowerAscii).toEqual(unicodeTables.lowerAscii);
  });
});

describe('feed-go site-search profanity parity past ASCII: the golden', () => {
  it('the corpus gets exactly the recorded verdicts from the real filter', () => {
    const { inputs } = unicodeCases.corpus;
    expect(inputs.length).toBeGreaterThan(10000);
    expect(inputs.filter((t) => !/[^\x00-\x7f]/.test(t))).toEqual([]);
    const managed = managedProfanityEntries(blockedWords);
    const configs = {
      shipped: createProfanityFilter(),
      emptyAllow: createProfanityFilter({ moderatorWhitelist: [] }),
      managedShipped: createProfanityFilter({ moderatorBlocklist: managed.usable }),
    };
    const verdicts = Object.fromEntries(
      Object.entries(configs).map(([name, f]) => [
        name,
        inputs.map((t) => (f.analyze(t).isProfane ? '1' : '0')).join(''),
      ])
    );
    expect(verdicts, `GOLDEN-ACTUAL ${JSON.stringify({ verdicts })}`).toEqual(
      unicodeCases.corpus.verdicts
    );
  });

  describe('each check through the real profaneSearchCheck', () => {
    beforeEach(() => {
      setProfanityListReaderForTests(createProfanityListReader({ readRow: readRow as never }));
    });
    afterAll(() => setProfanityListReaderForTests());

    it('exercises both verdicts', () => {
      for (const verdict of ['clean', 'profane'] as const)
        expect(unicodeCases.checks.filter((c) => c.node === verdict).length).toBeGreaterThanOrEqual(
          5
        );
    });

    it.each(unicodeCases.checks.map((c) => [c.name, c] as const))('%s', async (_name, c) => {
      h.flagOn = c.flag === 'on';
      rows = c.rows;
      const got = await profaneSearchCheck(c.queries);
      expect(got, `GOLDEN-ACTUAL ${JSON.stringify({ name: c.name, node: got })}`).toBe(c.node);
    });
  });
});
