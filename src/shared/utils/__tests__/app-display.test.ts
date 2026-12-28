import { describe, expect, it } from 'vitest';
import { appLiveStatus, dashboardAppName } from '~/shared/utils/app-display';

/**
 * The one rule for how a dashboard names and badges an app. Every input value below is
 * distinct, so a fallback that read the wrong field names itself in the failure.
 */
describe('dashboardAppName', () => {
  const ALL = {
    appBlockId: 'apb_row_id',
    listingName: 'Store Name',
    manifest: { name: 'Manifest Name' },
    appName: 'Client Name',
    blockId: 'block-slug',
  };

  it('prefers the listing name — what the store shows', () => {
    expect(dashboardAppName(ALL)).toBe('Store Name');
  });

  it('falls back through the manifest name, the client name, then the block slug', () => {
    expect(dashboardAppName({ ...ALL, listingName: null })).toBe('Manifest Name');
    expect(dashboardAppName({ ...ALL, listingName: null, manifest: {} })).toBe('Client Name');
    expect(dashboardAppName({ ...ALL, listingName: null, manifest: null, appName: null })).toBe(
      'block-slug'
    );
  });

  it('judges the manifest name by the shared appDisplayName rule', () => {
    // That rule rejects an empty or non-string name, so the next fallback is used.
    expect(dashboardAppName({ ...ALL, listingName: null, manifest: { name: '' } })).toBe(
      'Client Name'
    );
    expect(dashboardAppName({ ...ALL, listingName: null, manifest: { name: 42 } })).toBe(
      'Client Name'
    );
  });

  it('treats a blank listing name as absent rather than rendering an empty card title', () => {
    expect(dashboardAppName({ ...ALL, listingName: '   ' })).toBe('Manifest Name');
  });

  it('reaches the raw row id ONLY when nothing readable exists', () => {
    expect(dashboardAppName({ appBlockId: 'apb_row_id' })).toBe('apb_row_id');
    expect(dashboardAppName({ appBlockId: 'apb_row_id', blockId: 'block-slug' })).toBe(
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
