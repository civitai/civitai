import { KNIGHTS_GAME_SETTINGS } from '@civitai/shared/new-order';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { StoredSettings } from '../settings/stored';

const stored = vi.hoisted(() => ({ current: {} as StoredSettings }));
vi.mock('../settings/runtime', () => ({ storedSettings: async () => stored.current }));

import { DEFAULT_HIDDEN_CHECKS, hiddenCheckSettings } from './config';
import { hiddenSettings } from './runtime';

describe('hiddenCheckSettings', () => {
  it('uses the defaults when nothing is stored', () => {
    expect(hiddenCheckSettings()).toEqual(DEFAULT_HIDDEN_CHECKS);
    expect(DEFAULT_HIDDEN_CHECKS.probationShare).toBe(0);
  });

  it('lets each stored value win, a rate of 0 included, and keeps the rest fixed', () => {
    expect(hiddenCheckSettings({ hiddenCheckRate: 0, hiddenCheckProbationShare: 0.25 })).toEqual({
      ...DEFAULT_HIDDEN_CHECKS,
      rate: 0,
      probationShare: 0.25,
    });
  });

  it('takes the skill-check retire rates from the Config page', () => {
    expect(
      hiddenCheckSettings({ skillCheckRetireFailureRate: 0.2, skillCheckRetireMissRate: 0.6 })
    ).toEqual({
      ...DEFAULT_HIDDEN_CHECKS,
      skillCheckRetireFailureRate: 0.2,
      skillCheckRetireMissRate: 0.6,
    });
  });
});

describe('hiddenSettings', () => {
  afterEach(() => {
    delete process.env.KNIGHTS_HIDDEN_CHECK_RATE;
    delete process.env.KNIGHTS_HIDDEN_CHECK_PROBATION_SHARE;
    delete process.env.KNIGHTS_HIDDEN_CHECK_SEVERE_DISTANCE;
    stored.current = {};
  });

  it('ignores KNIGHTS_* environment values', async () => {
    process.env.KNIGHTS_HIDDEN_CHECK_RATE = '0.2';
    process.env.KNIGHTS_HIDDEN_CHECK_PROBATION_SHARE = '0.5';
    process.env.KNIGHTS_HIDDEN_CHECK_SEVERE_DISTANCE = '3';
    expect(await hiddenSettings()).toEqual(DEFAULT_HIDDEN_CHECKS);
    stored.current = { hiddenCheckProbationShare: 0.1 };
    expect((await hiddenSettings()).probationShare).toBe(0.1);
  });
});

describe('DEFAULT_HIDDEN_CHECKS', () => {
  it('matches the defaults the moderator Config page shows', () => {
    expect(DEFAULT_HIDDEN_CHECKS).toMatchObject({
      rate: KNIGHTS_GAME_SETTINGS.hiddenCheckRate.default,
      probationShare: KNIGHTS_GAME_SETTINGS.hiddenCheckProbationShare.default,
      skillCheckRetireFailureRate: KNIGHTS_GAME_SETTINGS.skillCheckRetireFailureRate.default,
      skillCheckRetireMissRate: KNIGHTS_GAME_SETTINGS.skillCheckRetireMissRate.default,
    });
  });
});
