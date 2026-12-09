import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import type { ProfanityListSource } from '~/server/services/profanity-list.service';
import { setProfanityListReaderForTests } from '~/server/services/profanity-list.service';
import { readTitleCheck, readTitleListVersion } from '~/server/services/model-title-check';

// The real filter over a stand-in managed list; the reader is the service's own test seam.
const BLOCKED = 'zqvoxblat';
let read: () => Promise<{
  blocked: string[] | null;
  allowed: string[] | null;
  source: ProfanityListSource;
  version?: string;
}>;
const listFrom =
  (source: ProfanityListSource, version = 'v1') =>
  async () => ({
    blocked: [BLOCKED],
    allowed: null,
    source,
    ...(source === 'managed' ? { version } : {}),
  });

describe('readTitleCheck', () => {
  beforeEach(() => {
    read = listFrom('managed');
    setProfanityListReaderForTests({ read: () => read() });
  });
  afterAll(() => setProfanityListReaderForTests());

  it('clears a clean title read from the managed list, recording its version', async () => {
    expect(await readTitleCheck('A title')).toEqual({ list: 'v1' });
    read = listFrom('managed', 'v2');
    expect(await readTitleCheck('A title')).toEqual({ list: 'v2' });
  });

  // A stamp is never re-read, so a title cleared against a copy of the list that is not the
  // moderators' own would stay shown after the outage ends. 'shipped' is also what an unreachable
  // flag service yields, so it cannot tell a flag turned off from an outage.
  it.each(['shipped', 'fallback', 'stale'] as const)(
    'leaves a title unchecked on the %s list',
    async (source) => {
      read = listFrom(source);
      expect(await readTitleCheck('A title')).toBeNull();
    }
  );

  it('leaves a matched title unchecked', async () => {
    expect(await readTitleCheck(`A ${BLOCKED} title`)).toBeNull();
  });

  it('leaves a title unchecked when the list cannot be read, without throwing', async () => {
    read = async () => {
      throw new Error('down');
    };
    expect(await readTitleCheck('A title')).toBeNull();
  });
});

describe('readTitleListVersion', () => {
  afterAll(() => setProfanityListReaderForTests());

  it('is the managed list version, and null on every other list and on a failed read', async () => {
    setProfanityListReaderForTests({ read: listFrom('managed', 'v7') });
    expect(await readTitleListVersion()).toBe('v7');
    for (const source of ['shipped', 'fallback', 'stale'] as const) {
      setProfanityListReaderForTests({ read: listFrom(source) });
      expect(await readTitleListVersion()).toBeNull();
    }
    setProfanityListReaderForTests({
      read: async () => {
        throw new Error('down');
      },
    });
    expect(await readTitleListVersion()).toBeNull();
  });
});
