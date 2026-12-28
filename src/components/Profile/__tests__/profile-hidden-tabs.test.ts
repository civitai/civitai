import { describe, expect, it } from 'vitest';
import {
  applyHiddenProfileTabs,
  hideEmptyProfileTabs,
} from '~/components/Profile/profile-hidden-tabs';

const tabs = {
  '[username]': { disabled: false },
  models: { disabled: false },
  images: { disabled: false },
  shop: { disabled: false },
};
const visibleKeys = (result: Record<string, { disabled?: boolean }>) =>
  Object.entries(result)
    .filter(([, tab]) => !tab.disabled)
    .map(([key]) => key);

describe('applyHiddenProfileTabs', () => {
  it('drops a hidden tab from a visitor’s nav and keeps the rest', () => {
    const result = applyHiddenProfileTabs(tabs, {
      hiddenTabs: ['models'],
      viewerSeesAll: false,
      enabled: true,
    });
    expect(visibleKeys(result)).toEqual(['[username]', 'images', 'shop']);
  });

  it('drops a hidden Music tab from a visitor’s nav', () => {
    const result = applyHiddenProfileTabs(
      { ...tabs, music: { disabled: false } },
      { hiddenTabs: ['music'], viewerSeesAll: false, enabled: true }
    );
    expect(visibleKeys(result)).toEqual(['[username]', 'models', 'images', 'shop']);
  });

  it('shows the owner (or a moderator) every tab', () => {
    const result = applyHiddenProfileTabs(tabs, {
      hiddenTabs: ['models', 'images'],
      viewerSeesAll: true,
      enabled: true,
    });
    expect(visibleKeys(result)).toEqual(Object.keys(tabs));
  });

  it('never hides Overview or Shop, even when the stored list names them', () => {
    const result = applyHiddenProfileTabs(tabs, {
      hiddenTabs: ['[username]', 'shop', 'images'],
      viewerSeesAll: false,
      enabled: true,
    });
    expect(visibleKeys(result)).toEqual(['[username]', 'models', 'shop']);
  });

  it('hides nothing with the flag off', () => {
    const result = applyHiddenProfileTabs(tabs, {
      hiddenTabs: ['models', 'images'],
      viewerSeesAll: false,
      enabled: false,
    });
    expect(visibleKeys(result)).toEqual(Object.keys(tabs));
  });

  it('keeps a tab disabled for another reason disabled', () => {
    const result = applyHiddenProfileTabs(
      { ...tabs, models: { disabled: true } },
      { hiddenTabs: ['images'], viewerSeesAll: false, enabled: true }
    );
    expect(visibleKeys(result)).toEqual(['[username]', 'shop']);
  });
});

describe('hideEmptyProfileTabs', () => {
  const counted = {
    '[username]': { disabled: false },
    folders: { disabled: false, count: 0 },
    models: { disabled: false, count: 3 },
    images: { disabled: false, count: 0 },
    shop: { disabled: false },
  };

  it('drops empty content tabs from a visitor’s nav, keeping Overview, Shop and non-empty tabs', () => {
    const result = hideEmptyProfileTabs(counted, { viewerSeesAll: false, enabled: true });
    expect(visibleKeys(result)).toEqual(['[username]', 'models', 'shop']);
  });

  it('shows the owner (or a moderator) their empty tabs', () => {
    const result = hideEmptyProfileTabs(counted, { viewerSeesAll: true, enabled: true });
    expect(visibleKeys(result)).toEqual(Object.keys(counted));
  });

  it('hides nothing before the counts load or with the flag off', () => {
    const result = hideEmptyProfileTabs(counted, { viewerSeesAll: false, enabled: false });
    expect(visibleKeys(result)).toEqual(Object.keys(counted));
  });
});
