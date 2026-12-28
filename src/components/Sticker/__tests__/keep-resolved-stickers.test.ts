import { describe, expect, it } from 'vitest';
import type { ResolvedSticker } from '~/components/Sticker/sticker.util';
import { keepResolvedStickers } from '~/components/Sticker/sticker.util';

const art = (id: number) => ({ id, name: `s${id}`, slug: `s${id}`, url: '' } as ResolvedSticker);

describe('keepResolvedStickers', () => {
  // A tree gains an ornament: a longer id list is a new key with no data yet.
  // Every sticker already hung is drawn off this map, so losing them here is the
  // whole tree vanishing and replaying its reveal.
  it('keeps artwork an earlier key resolved while the longer list loads', () => {
    const seen = new Map<number, ResolvedSticker>();
    expect([...keepResolvedStickers(seen, [[art(9)]], [9]).keys()]).toEqual([9]);
    expect([...keepResolvedStickers(seen, [undefined], [9, 10]).keys()]).toEqual([9]);
    expect([...keepResolvedStickers(seen, [[art(9), art(10)]], [9, 10]).keys()]).toEqual([9, 10]);
  });

  it('returns only what is asked for now', () => {
    const seen = new Map<number, ResolvedSticker>();
    keepResolvedStickers(seen, [[art(9), art(10)]], [9, 10]);
    expect([...keepResolvedStickers(seen, [undefined], [10]).keys()]).toEqual([10]);
  });
});
