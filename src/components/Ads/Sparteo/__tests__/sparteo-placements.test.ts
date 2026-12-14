import { describe, expect, it } from 'vitest';
import { SPARTEO_PLACEMENTS } from '~/components/Ads/Sparteo/SparteoPlacement';

describe('Sparteo placements', () => {
  // Why these names are frozen: see SPARTEO_PLACEMENTS.
  it('keeps the class names Sparteo targets', () => {
    expect(
      Object.fromEntries(Object.entries(SPARTEO_PLACEMENTS).map(([k, v]) => [k, v.className]))
    ).toEqual({
      banner: 'civ-p-banner',
      'side-tall': 'civ-p-side-tall',
      side: 'civ-p-side',
      feed: 'civ-p-feed',
      'sticky-footer': 'civ-p-sticky-footer',
    });
  });
});
