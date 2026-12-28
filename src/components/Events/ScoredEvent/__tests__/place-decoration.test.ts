import { describe, expect, it } from 'vitest';
import { heldCopy } from '~/components/Events/ScoredEvent/place-decoration';

const copy = (claimKey: string, over: Record<string, unknown> = {}) => ({
  id: 7,
  claimKey,
  name: 'Garland',
  data: {},
  ...over,
});

describe('heldCopy', () => {
  it('offers a copy the equip accepts and that is not on anything yet', () => {
    const held = [
      copy('placed', { equippedToId: 3 }),
      copy('bound', { forId: 9 }),
      copy('review', { withheld: true }),
      copy('free'),
    ];
    expect(heldCopy(held, 7)?.claimKey).toBe('free');
  });

  it('falls back to a placed free copy, then to any copy, never none while one is held', () => {
    expect(
      heldCopy([copy('bound', { forId: 9 }), copy('placed', { equippedToId: 3 })], 7)?.claimKey
    ).toBe('placed');
    expect(heldCopy([copy('bound', { forId: 9 })], 7)?.claimKey).toBe('bound');
    expect(heldCopy([copy('other', { id: 8 })], 7)).toBeUndefined();
  });
});
