import { beforeEach, describe, expect, it, vi } from 'vitest';

const { mockFilter, evaluate } = vi.hoisted(() => {
  const evaluate = vi.fn();
  return { evaluate, mockFilter: vi.fn() };
});
vi.mock('~/server/services/profanity-list.service', () => ({
  getServerProfanityFilter: mockFilter,
}));

import { readTitleVerdict } from '~/server/services/model-title-check';

const noMatch = { shouldMarkNSFW: false, metrics: { matchCount: 0 } };
const filterFrom = (source: string) => ({ filter: { evaluateContent: evaluate }, source });

describe('readTitleVerdict', () => {
  beforeEach(() => {
    evaluate.mockReset().mockReturnValue(noMatch);
    mockFilter.mockReset();
  });

  it.each(['managed'])('clears a clean title read from the %s list', async (source) => {
    mockFilter.mockResolvedValue(filterFrom(source));
    expect(await readTitleVerdict('A title')).toBe('clean');
  });

  // A stamp is never re-read, so a title cleared against a copy of the list that is not the
  // moderators' own would stay shown after the outage ends. 'shipped' is also what an unreachable
  // flag service yields, so it cannot tell a flag turned off from an outage.
  it.each(['shipped', 'fallback', 'stale'])(
    'leaves a title unchecked on the %s list',
    async (source) => {
      mockFilter.mockResolvedValue(filterFrom(source));
      expect(await readTitleVerdict('A title')).toBe('unchecked');
    }
  );

  it('leaves a title unchecked when the filter flags it without a counted match', async () => {
    mockFilter.mockResolvedValue(filterFrom('managed'));
    evaluate.mockReturnValue({ shouldMarkNSFW: true, metrics: { matchCount: 0 } });
    expect(await readTitleVerdict('A title')).toBe('unchecked');
  });

  it('leaves a matched title unchecked', async () => {
    mockFilter.mockResolvedValue(filterFrom('managed'));
    evaluate.mockReturnValue({ shouldMarkNSFW: false, metrics: { matchCount: 1 } });
    expect(await readTitleVerdict('A title')).toBe('unchecked');
  });

  it('leaves a title unchecked when the filter cannot be read, without throwing', async () => {
    mockFilter.mockRejectedValue(new Error('down'));
    expect(await readTitleVerdict('A title')).toBe('unchecked');
  });
});
