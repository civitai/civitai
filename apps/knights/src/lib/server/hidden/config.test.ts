import { KNIGHTS_GAME_SETTINGS } from '@civitai/shared/new-order';
import { describe, expect, it } from 'vitest';
import { DEFAULT_HIDDEN_CHECKS, hiddenCheckSettings } from './config';

describe('hiddenCheckSettings', () => {
  it('falls back to the defaults when nothing is set', () => {
    expect(hiddenCheckSettings({})).toEqual(DEFAULT_HIDDEN_CHECKS);
  });

  it('takes the values the environment sets', () => {
    expect(
      hiddenCheckSettings({
        KNIGHTS_HIDDEN_CHECK_RATE: '0.2',
        KNIGHTS_HIDDEN_CHECK_FAILURE_WINDOW_HOURS: '12',
        KNIGHTS_HIDDEN_CHECK_SEVERE_DISTANCE: '3',
        KNIGHTS_HIDDEN_CHECK_SETTLE_DELAY_MINUTES: '5',
        KNIGHTS_HIDDEN_CHECK_RETIRE_MIN_ANSWERS: '40',
        KNIGHTS_HIDDEN_CHECK_RETIRE_FAILURE_RATE: '0.6',
        KNIGHTS_HIDDEN_CHECK_PROBATION_SHARE: '0.5',
      })
    ).toEqual({
      rate: 0.2,
      failureWindowHours: 12,
      severeDistance: 3,
      settleDelayMinutes: 5,
      retireMinAnswers: 40,
      retireFailureRate: 0.6,
      probationShare: 0.5,
    });
  });

  it.each([
    ['not a number', 'abc'],
    ['out of range', '2'],
    ['empty', ''],
  ])('ignores a rate that is %s', (_label, raw) => {
    expect(hiddenCheckSettings({ KNIGHTS_HIDDEN_CHECK_RATE: raw }).rate).toBe(
      DEFAULT_HIDDEN_CHECKS.rate
    );
  });

  it('serves no probation checks unless a share from 0 to 1 is set', () => {
    expect(DEFAULT_HIDDEN_CHECKS.probationShare).toBe(0);
    for (const [raw, share] of [
      ['0', 0],
      ['1', 1],
      ['0.5', 0.5],
    ] as const) {
      expect(
        hiddenCheckSettings({ KNIGHTS_HIDDEN_CHECK_PROBATION_SHARE: raw }).probationShare
      ).toBe(share);
    }
    for (const raw of ['-0.1', '1.5', 'half']) {
      expect(
        hiddenCheckSettings({ KNIGHTS_HIDDEN_CHECK_PROBATION_SHARE: raw }).probationShare
      ).toBe(0);
    }
  });
});

describe('hiddenCheckSettings with stored settings', () => {
  it('lets each stored value win over the environment, a rate of 0 included', () => {
    expect(
      hiddenCheckSettings(
        { KNIGHTS_HIDDEN_CHECK_RATE: '0.2', KNIGHTS_HIDDEN_CHECK_SEVERE_DISTANCE: '3' },
        {
          hiddenCheckRate: 0,
          hiddenCheckFailureWindowHours: 6,
          hiddenCheckSevereDistance: 1,
          hiddenCheckSettleDelayMinutes: 0,
          hiddenCheckRetireMinAnswers: 50,
          hiddenCheckRetireFailureRate: 0.8,
          hiddenCheckProbationShare: 0.25,
        }
      )
    ).toEqual({
      rate: 0,
      failureWindowHours: 6,
      severeDistance: 1,
      settleDelayMinutes: 0,
      retireMinAnswers: 50,
      retireFailureRate: 0.8,
      probationShare: 0.25,
    });
  });

  it('keeps the environment, or the default, for every field nothing is stored for', () => {
    expect(
      hiddenCheckSettings({ KNIGHTS_HIDDEN_CHECK_RATE: '0.2' }, { hiddenCheckRetireMinAnswers: 50 })
    ).toEqual({ ...DEFAULT_HIDDEN_CHECKS, rate: 0.2, retireMinAnswers: 50 });
  });
});

describe('hidden check probation share', () => {
  it('takes a stored share over the environment, 0 included', () => {
    const env = { KNIGHTS_HIDDEN_CHECK_PROBATION_SHARE: '0.5' };
    expect(hiddenCheckSettings(env, { hiddenCheckProbationShare: 0.1 }).probationShare).toBe(0.1);
    expect(hiddenCheckSettings(env, { hiddenCheckProbationShare: 0 }).probationShare).toBe(0);
    expect(hiddenCheckSettings(env, {}).probationShare).toBe(0.5);
  });
});

describe('DEFAULT_HIDDEN_CHECKS', () => {
  it('matches the defaults the moderator Config page shows', () => {
    expect(DEFAULT_HIDDEN_CHECKS).toEqual({
      rate: KNIGHTS_GAME_SETTINGS.hiddenCheckRate.default,
      failureWindowHours: KNIGHTS_GAME_SETTINGS.hiddenCheckFailureWindowHours.default,
      severeDistance: KNIGHTS_GAME_SETTINGS.hiddenCheckSevereDistance.default,
      settleDelayMinutes: KNIGHTS_GAME_SETTINGS.hiddenCheckSettleDelayMinutes.default,
      retireMinAnswers: KNIGHTS_GAME_SETTINGS.hiddenCheckRetireMinAnswers.default,
      retireFailureRate: KNIGHTS_GAME_SETTINGS.hiddenCheckRetireFailureRate.default,
      probationShare: KNIGHTS_GAME_SETTINGS.hiddenCheckProbationShare.default,
    });
  });
});
