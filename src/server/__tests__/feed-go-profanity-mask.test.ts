/**
 * feed-go's port of the server profanity mask (apps/feed-go/internal/profanity/mask.go: Clean,
 * MaskOutsideMarkup, MaskHTML), held to the real Node code.
 *
 * apps/feed-go/testdata/golden/profanity-mask/cases.json (written by
 * apps/feed-go/testdata/golden/gen-profanity-mask.mjs) records:
 * - `clean`: SimpleProfanityFilter.clean over every input of the Unicode corpus
 *   (profanity-unicode/cases.json), under the shipped and the managed lists, the changed outputs by
 *   index;
 * - `html`: maskProfanityOutsideMarkup's answer, as maskHtml returns it (`null` when unchanged or
 *   empty), over comment-shaped rich text under four list configurations.
 *
 * This test recomputes every one of them in the Node the app's tests run on, so an obscenity bump, a
 * list edit, a MARKUP_REGEX change or a Node/ICU upgrade that moves an output fails here, and the
 * golden is regenerated from Node. feed-go's mask_test.go holds Go to the same file. On a mismatch the
 * message carries `GOLDEN-ACTUAL <json>`: the golden is only ever set from Node's output, never Go's.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { maskProfanityOutsideMarkup } from '~/components/RenderHtml/mask-profanity';
import { createProfanityFilter } from '~/libs/profanity-simple';

const GOLDEN_DIR = join(process.cwd(), 'apps/feed-go/testdata/golden');

type Config = { blocked: string[] | null; allowed: string[] | null };
type Golden = {
  configs: Record<string, Config>;
  corpus: { file: string; count: number; sha256: string };
  clean: Record<string, Record<string, string>>;
  html: ({ input: string; goHandsBackUnicodeAllow: boolean } & Record<string, unknown>)[];
};

const golden: Golden = JSON.parse(
  readFileSync(join(GOLDEN_DIR, 'profanity-mask/cases.json'), 'utf8')
);
const filters = Object.fromEntries(
  Object.entries(golden.configs).map(([name, c]) => [
    name,
    createProfanityFilter({ moderatorBlocklist: c.blocked, moderatorWhitelist: c.allowed }),
  ])
);
const maskHtml = (html: string, filter: ReturnType<typeof createProfanityFilter>) => {
  if (!html) return null;
  const masked = maskProfanityOutsideMarkup(html, filter);
  return masked === html ? null : masked;
};

describe('feed-go profanity mask golden', () => {
  it('holds four configurations and exercises masking', () => {
    expect(Object.keys(golden.configs).sort()).toEqual([
      'emptyAllow',
      'managedShipped',
      'shipped',
      'unicodeAllow',
    ]);
    expect(golden.html.filter((c) => c.shipped !== null).length).toBeGreaterThan(30);
  });

  it('every html case is maskHtml over the real maskProfanityOutsideMarkup', () => {
    const actual = golden.html.map((c) => {
      const out: Record<string, unknown> = { input: c.input };
      for (const [name, filter] of Object.entries(filters)) out[name] = maskHtml(c.input, filter);
      out.goHandsBackUnicodeAllow = /[^\x00-\x7f]/.test(c.input);
      return out;
    });
    const expected = golden.html;
    if (JSON.stringify(actual) !== JSON.stringify(expected))
      throw new Error(`GOLDEN-ACTUAL ${JSON.stringify(actual)}`);
    expect(actual).toEqual(expected);
  });

  it('is written over the Unicode corpus as it stands', () => {
    const inputs: string[] = JSON.parse(
      readFileSync(join(GOLDEN_DIR, golden.corpus.file), 'utf8')
    ).corpus.inputs;
    expect(inputs.length).toBe(golden.corpus.count);
    expect(createHash('sha256').update(JSON.stringify(inputs)).digest('hex')).toBe(
      golden.corpus.sha256
    );
  });

  it.each(['shipped', 'managedShipped'])(
    'clean over the corpus under %s is the real SimpleProfanityFilter.clean',
    (name) => {
      const inputs: string[] = JSON.parse(
        readFileSync(join(GOLDEN_DIR, golden.corpus.file), 'utf8')
      ).corpus.inputs;
      const changed: Record<string, string> = {};
      inputs.forEach((input, i) => {
        const out = filters[name].clean(input);
        if (out !== input) changed[i] = out;
      });
      if (JSON.stringify(changed) !== JSON.stringify(golden.clean[name]))
        throw new Error(`GOLDEN-ACTUAL ${name} ${JSON.stringify(changed)}`);
      expect(Object.keys(changed).length).toBeGreaterThan(1000);
    }
  );
});
