import { describe, expect, it } from 'vitest';
import { appDisplayName, appLiveStatus } from '~/shared/utils/app-display';

/**
 * The one rule for how a dashboard names and badges an app. Every input value below is
 * distinct, so a fallback that read the wrong field names itself in the failure.
 */
describe('appDisplayName', () => {
  const ALL = {
    appBlockId: 'apb_row_id',
    listingName: 'Store Name',
    appName: 'Client Name',
    blockId: 'block-slug',
  };

  it('prefers the listing name — what the store shows', () => {
    expect(appDisplayName(ALL)).toBe('Store Name');
  });

  it('falls back through the client name, then the block slug', () => {
    expect(appDisplayName({ ...ALL, listingName: null })).toBe('Client Name');
    expect(appDisplayName({ ...ALL, listingName: null, appName: null })).toBe('block-slug');
  });

  it('treats a blank name as absent rather than rendering an empty card title', () => {
    expect(appDisplayName({ ...ALL, listingName: '   ' })).toBe('Client Name');
  });

  it('reaches the raw row id ONLY when nothing readable exists', () => {
    expect(appDisplayName({ appBlockId: 'apb_row_id' })).toBe('apb_row_id');
    expect(appDisplayName({ appBlockId: 'apb_row_id', blockId: 'block-slug' })).toBe(
      'block-slug'
    );
  });
});

describe('appLiveStatus', () => {
  it('the listing decides when there is one', () => {
    expect(
      appLiveStatus({ appBlockId: 'a', listingStatus: 'approved', blockStatus: 'pending' })
    ).toBe('live');
    expect(
      appLiveStatus({ appBlockId: 'a', listingStatus: 'draft', blockStatus: 'approved' })
    ).toBe('draft');
    expect(appLiveStatus({ appBlockId: 'a', listingStatus: 'pending' })).toBe('draft');
    expect(appLiveStatus({ appBlockId: 'a', listingStatus: 'rejected' })).toBe('draft');
  });

  it('a taken-down listing is unlisted, not draft', () => {
    expect(
      appLiveStatus({ appBlockId: 'a', listingStatus: 'removed', blockStatus: 'approved' })
    ).toBe('unlisted');
  });

  it('with no listing, the block review status decides', () => {
    expect(appLiveStatus({ appBlockId: 'a', blockStatus: 'approved' })).toBe('live');
    expect(appLiveStatus({ appBlockId: 'a', blockStatus: 'pending' })).toBe('draft');
    expect(appLiveStatus({ appBlockId: 'a' })).toBe('draft');
  });
});
