import { readFileSync, readdirSync } from 'fs';
import type * as FsPromises from 'fs/promises';
import { join } from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Context } from '~/server/createContext';
import { getStaticContent, getTosMeta } from '~/server/services/content.service';
import { TOS_PROHIBITED_CONTENT_ID } from '~/components/Markdown/rehype-tos-section-ids';

const extraTerm = vi.hoisted(() => ({ text: '' }));
vi.mock('fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof FsPromises>();
  return {
    ...actual,
    readFile: async (...args: Parameters<typeof actual.readFile>) =>
      String(await actual.readFile(...args)) + extraTerm.text,
  };
});

/**
 * The ToS modal scrolls a struck user to §9.6 by an id that lives in the ToS files themselves.
 * Nothing else records that dependency, so this is where a ToS edit finds out it broke something.
 *
 * The identity test is the one that matters operationally: re-acceptance is triggered by comparing
 * the ToS body's hash against what the user accepted, so ANY edit re-prompts everyone unless its new
 * hash is aliased back. It goes through `getTosMeta` — the function the client actually reads — so it
 * covers the hasher, the alias table AND the per-domain file selection. Asserting against a local
 * re-implementation of the hash would leave the hasher itself unguarded.
 */
const CONTENT_ROOT = join(process.cwd(), 'src', 'static-content');

/** `tos.md` -> blue (and red, which has no file of its own); `tos.<x>.md` -> x. */
const tosFiles = readdirSync(CONTENT_ROOT).filter((f) => /^tos(\.[\w-]+)?\.md$/.test(f));

/**
 * The identity users have accepted. It must keep advertising these, or everyone is asked to
 * re-accept.
 */
const ACCEPTED_IDENTITY: Record<string, string> = {
  blue: '0f0267ab412d4f1e050f501406a85367042265223ec38a2b04b2a8e7b61823f0',
  red: '0f0267ab412d4f1e050f501406a85367042265223ec38a2b04b2a8e7b61823f0', // no tos.red.md — falls back to tos.md
  green: 'c8098f0e2e2364091210a1efdf4a1d170dcc0fda179224df977adf570e0873b6',
};

describe('ToS prohibited-content anchor', () => {
  it.each(tosFiles)('%s carries the anchor the ToS modal scrolls to', (file) => {
    const body = readFileSync(join(CONTENT_ROOT, file), 'utf-8');

    expect(
      body,
      `${file} lost id="${TOS_PROHIBITED_CONTENT_ID}". The ToS modal scrolls struck users to §9.6 by it —` +
        ` put it back on the "expressly prohibited" line, or drop the deep link deliberately.`
    ).toContain(`id="${TOS_PROHIBITED_CONTENT_ID}"`);

    // On the prohibited list, not merely somewhere in the document.
    const anchorLine = body.split('\n').find((l) => l.includes(TOS_PROHIBITED_CONTENT_ID)) ?? '';
    expect(anchorLine.toLowerCase()).toContain('expressly prohibited');
  });

  it('every ToS variant on disk is covered by the identity check below', () => {
    // A variant nobody listed would otherwise be silently exempt from the re-prompt guard — and the
    // FIRST edit to it is harmless (nobody has accepted it), so the gap only bites on the second.
    const domains = tosFiles.map((f) => (f === 'tos.md' ? 'blue' : f.slice(4, -3)));
    for (const domain of domains) {
      expect(
        ACCEPTED_IDENTITY[domain],
        `tos.${domain}.md has no entry in ACCEPTED_IDENTITY. Add the hash getTosMeta currently` +
          ` advertises for it, so a later edit cannot re-prompt everyone who accepted it.`
      ).toBeDefined();
    }
  });

  // Legal asked for this rewrite WITHOUT re-acceptance: it drops a right Civitai reserved, so nobody
  // has to agree to anything new. If a later edit to §5.8 does need a re-accept, change this test.
  it.each(Object.keys(ACCEPTED_IDENTITY))(
    '%s serves the 2026-10-22 §5.8 failed-renewal wording without re-acceptance',
    async (domainColor) => {
      const tos = await getStaticContent({
        slug: ['tos'],
        ctx: { domain: domainColor } as Context,
      });
      expect(tos.content).toContain(
        'We will not delete your account or User Content because a renewal payment failed.'
      );
      expect(tos.content).not.toContain('reserves the right to delete your account');

      const { hash } = await getTosMeta({ domainColor });
      expect(hash).toBe(ACCEPTED_IDENTITY[domainColor]);
    }
  );

  it.each(Object.keys(ACCEPTED_IDENTITY))(
    '%s still advertises the identity users have accepted',
    async (domainColor) => {
      const expected = ACCEPTED_IDENTITY[domainColor];
      const { hash } = await getTosMeta({ domainColor });

      expect(
        hash,
        `The ${domainColor} ToS changed and its new hash is not aliased, so EVERY user on it will be\n` +
          `asked to re-accept. If the edit carries no legal meaning, add the new hash to\n` +
          `tosHashOverrideMap pointing at ${expected}. If it does, update ACCEPTED_IDENTITY here —\n` +
          `that is the decision to re-prompt.`
      ).toBe(expected);
    }
  );

  describe('a further edit', () => {
    afterEach(() => {
      extraTerm.text = '';
      vi.resetModules();
    });

    // The aliases exempt exact texts, so the next change to the Terms has to prompt again.
    it.each(Object.keys(ACCEPTED_IDENTITY))('%s asks for re-acceptance', async (domainColor) => {
      extraTerm.text = '\n- 19.99 **New.** You agree to one more thing.\n';
      vi.resetModules(); // the parsed file is cached per module instance
      const content = await import('~/server/services/content.service');

      const { hash } = await content.getTosMeta({ domainColor });

      expect(hash).not.toBe(ACCEPTED_IDENTITY[domainColor]);
    });
  });
});
