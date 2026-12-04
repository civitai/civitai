import { afterEach, describe, expect, it, vi } from 'vitest';
import type { StoredSettings } from '../settings/stored';

const stored = vi.hoisted(() => ({ current: {} as StoredSettings }));
vi.mock('../settings/runtime', () => ({ storedSettings: async () => stored.current }));

import { DEFAULT_YESNO, yesNoSettings } from './config';
import { yesNoConfig } from './runtime';

describe('yesNoSettings', () => {
  it('uses the defaults when nothing is stored: questions on, off for players who never chose', () => {
    expect(yesNoSettings()).toEqual(DEFAULT_YESNO);
    expect(DEFAULT_YESNO).toMatchObject({
      stretch: 8,
      maxAgeDays: 14,
      reportThreshold: 5,
      tagReview: false,
      playerDefault: false,
    });
    expect(DEFAULT_YESNO.share).toBeGreaterThan(0.5);
  });

  it('lets each stored value win, a share of 0 and an off included', () => {
    expect(yesNoSettings({ yesNoShare: 0, yesNoPlayerDefault: true, modTagReview: true })).toEqual({
      ...DEFAULT_YESNO,
      share: 0,
      playerDefault: true,
      tagReview: true,
    });
    expect(yesNoSettings({ yesNoPlayerDefault: false }).playerDefault).toBe(false);
  });

  it('keeps the tag review off unless the Config page stored it on', () => {
    expect(yesNoSettings({ modTagReview: false }).tagReview).toBe(false);
  });
});

describe('yesNoConfig', () => {
  afterEach(() => {
    for (const name of [
      'KNIGHTS_YESNO_SHARE',
      'KNIGHTS_YESNO_PLAYER_DEFAULT',
      'KNIGHTS_YESNO_STRETCH',
      'KNIGHTS_YESNO_MAX_AGE_DAYS',
      'KNIGHTS_YESNO_REPORT_THRESHOLD',
    ])
      delete process.env[name];
    stored.current = {};
  });

  it('ignores KNIGHTS_* environment values', async () => {
    process.env.KNIGHTS_YESNO_SHARE = '0';
    process.env.KNIGHTS_YESNO_PLAYER_DEFAULT = 'on';
    process.env.KNIGHTS_YESNO_STRETCH = '4';
    process.env.KNIGHTS_YESNO_MAX_AGE_DAYS = '30';
    process.env.KNIGHTS_YESNO_REPORT_THRESHOLD = '3';
    expect(await yesNoConfig()).toEqual(DEFAULT_YESNO);
  });
});
