import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import type { ProfanityListSource } from '~/server/services/profanity-list.service';
import { setProfanityListReaderForTests } from '~/server/services/profanity-list.service';
import { readTitleVerdict } from '~/server/services/model-title-check';

// The real filter over a stand-in managed list; the reader is the service's own test seam.
const BLOCKED = 'zqvoxblat';
let read: () => Promise<{
  blocked: string[] | null;
  allowed: string[] | null;
  source: ProfanityListSource;
}>;
const listFrom = (source: ProfanityListSource) => async () => ({
  blocked: [BLOCKED],
  allowed: null,
  source,
});

describe('readTitleVerdict', () => {
  beforeEach(() => {
    read = listFrom('managed');
    setProfanityListReaderForTests({ read: () => read() });
  });
  afterAll(() => setProfanityListReaderForTests());

  it('clears a clean title read from the managed list', async () => {
    expect(await readTitleVerdict('A title')).toBe('clean');
  });

  // A stamp is never re-read, so a title cleared against a copy of the list that is not the
  // moderators' own would stay shown after the outage ends. 'shipped' is also what an unreachable
  // flag service yields, so it cannot tell a flag turned off from an outage.
  it.each(['shipped', 'fallback', 'stale'] as const)(
    'leaves a title unchecked on the %s list',
    async (source) => {
      read = listFrom(source);
      expect(await readTitleVerdict('A title')).toBe('unchecked');
    }
  );

  it('leaves a matched title unchecked', async () => {
    expect(await readTitleVerdict(`A ${BLOCKED} title`)).toBe('unchecked');
  });

  it('leaves a title unchecked when the list cannot be read, without throwing', async () => {
    read = async () => {
      throw new Error('down');
    };
    expect(await readTitleVerdict('A title')).toBe('unchecked');
  });
});
