import { describe, expect, it } from 'vitest';
import {
  isValidKnightsGameSetting,
  KNIGHTS_GAME_SETTING_KEYS,
  KNIGHTS_GAME_SETTINGS,
  KNIGHTS_RESTRICTED_REVIEW_DRIP_LIMIT,
  KNIGHTS_SOURCES_DEFAULT_MAX_OPEN,
  knightsSourcesMaxOpen,
  parseKnightsSourcesConfig,
  readKnightsSourcesConfig,
} from '../new-order';

describe('readKnightsSourcesConfig', () => {
  it.each([null, '', 'not json', '[]', '"on"', 'null'])('is not stored for %j', (raw) => {
    expect(readKnightsSourcesConfig(raw)).toEqual({
      stored: false,
      config: { enabled: false, sfwRate: 1, nsfwRate: 0.3 },
    });
  });

  it('is stored for an object, filling a missing rate with the default', () => {
    expect(readKnightsSourcesConfig('{"enabled":true,"sfwRate":0.05}')).toEqual({
      stored: true,
      config: { enabled: true, sfwRate: 0.05, nsfwRate: 0.3 },
    });
  });

  it('reads a Buffer like a string and agrees with parseKnightsSourcesConfig', () => {
    const raw = '{"enabled":true,"sfwRate":4,"nsfwRate":-1}';
    expect(parseKnightsSourcesConfig(Buffer.from(raw))).toEqual({
      enabled: true,
      sfwRate: 1,
      nsfwRate: 0,
    });
    expect(parseKnightsSourcesConfig(raw)).toEqual(readKnightsSourcesConfig(raw).config);
  });

  it.each([
    ['a fraction', 99.7],
    ['past the safe integer range', 2 ** 53],
  ])('leaves out a maxOpen that is %s, so the default applies', (_, maxOpen) => {
    const { config } = readKnightsSourcesConfig(JSON.stringify({ enabled: true, maxOpen }));
    expect(config).toEqual({ enabled: true, sfwRate: 1, nsfwRate: 0.3 });
    expect(knightsSourcesMaxOpen(config)).toBe(KNIGHTS_SOURCES_DEFAULT_MAX_OPEN);
  });

  it('reads maxOpen as a whole number of open items, and leaves it out when missing or unusable', () => {
    expect(readKnightsSourcesConfig('{"enabled":true,"maxOpen":1200}').config.maxOpen).toBe(1200);
    expect(readKnightsSourcesConfig('{"enabled":true,"maxOpen":0}').config.maxOpen).toBe(0);
    for (const maxOpen of ['5000', -1, null, true]) {
      expect(readKnightsSourcesConfig(JSON.stringify({ enabled: true, maxOpen })).config).toEqual({
        enabled: true,
        sfwRate: 1,
        nsfwRate: 0.3,
      });
    }
  });
});

describe('readKnightsSourcesConfig restrictedReviewDrip', () => {
  it('reads a whole number of images an hour, 0 to the limit', () => {
    for (const drip of [0, 150, KNIGHTS_RESTRICTED_REVIEW_DRIP_LIMIT])
      expect(
        readKnightsSourcesConfig(JSON.stringify({ enabled: true, restrictedReviewDrip: drip }))
          .config.restrictedReviewDrip
      ).toBe(drip);
  });

  it('leaves out a drip that is missing or unusable, which reads as off', () => {
    for (const drip of [
      undefined,
      -1,
      1.5,
      '100',
      null,
      true,
      KNIGHTS_RESTRICTED_REVIEW_DRIP_LIMIT + 1,
    ])
      expect(
        readKnightsSourcesConfig(JSON.stringify({ enabled: true, restrictedReviewDrip: drip }))
          .config
      ).toEqual({ enabled: true, sfwRate: 1, nsfwRate: 0.3 });
  });
});

describe('readKnightsSourcesConfig yesNoShare', () => {
  it('reads a stored yes/no share between 0 and 1, 0 included', () => {
    expect(readKnightsSourcesConfig('{"enabled":true,"yesNoShare":0}').config.yesNoShare).toBe(0);
    expect(readKnightsSourcesConfig('{"enabled":true,"yesNoShare":0.4}').config.yesNoShare).toBe(
      0.4
    );
  });

  it('leaves the share out when missing or unusable, so the Knights default applies', () => {
    for (const yesNoShare of [undefined, '0.5', -0.1, 1.5, null, Number.NaN]) {
      expect(
        readKnightsSourcesConfig(JSON.stringify({ enabled: true, yesNoShare })).config
      ).not.toHaveProperty('yesNoShare');
    }
  });
});

describe('knightsSourcesMaxOpen', () => {
  it('is the stored cap, or the default when none is stored', () => {
    expect(knightsSourcesMaxOpen(parseKnightsSourcesConfig('{"maxOpen":250}'))).toBe(250);
    expect(knightsSourcesMaxOpen(parseKnightsSourcesConfig('{"maxOpen":0}'))).toBe(0);
    expect(knightsSourcesMaxOpen(parseKnightsSourcesConfig('{"enabled":true}'))).toBe(
      KNIGHTS_SOURCES_DEFAULT_MAX_OPEN
    );
  });
});

describe('readKnightsSourcesConfig game settings', () => {
  it('reads every stored game setting that is in range', () => {
    const game = {
      hiddenCheckRate: 0,
      hiddenCheckProbationShare: 0.1,
      yesNoPlayerDefault: true,
      apprenticeSmites: false,
      shopDisabled: true,
      conversionDisabled: false,
    };
    expect(readKnightsSourcesConfig(JSON.stringify({ enabled: true, game })).config).toEqual({
      enabled: true,
      sfwRate: 1,
      nsfwRate: 0.3,
      game,
    });
  });

  it.each([
    ['hiddenCheckRate', 1.5],
    ['hiddenCheckRate', -0.1],
    ['hiddenCheckRate', '0.1'],
    ['hiddenCheckProbationShare', 1.5],
    ['hiddenCheckProbationShare', -0.1],
    ['yesNoPlayerDefault', 'on'],
    ['apprenticeSmites', 'off'],
    ['shopDisabled', 1],
    ['conversionDisabled', null],
  ])('leaves out %s = %j, so the Knights default applies', (key, value) => {
    // A valid neighbour shows that only the bad field is dropped.
    const other =
      key === 'hiddenCheckProbationShare' ? 'hiddenCheckRate' : 'hiddenCheckProbationShare';
    const raw = JSON.stringify({ enabled: true, game: { [other]: 0.3, [key]: value } });
    expect(readKnightsSourcesConfig(raw).config.game).toEqual({ [other]: 0.3 });
  });

  it('drops the retired harvest settings a page saved before they were removed', () => {
    const game = { harvest: false, harvestHiddenCheckShare: 0.5, hiddenCheckRate: 0.1 };
    expect(readKnightsSourcesConfig(JSON.stringify({ enabled: true, game })).config.game).toEqual({
      hiddenCheckRate: 0.1,
    });
  });

  it('drops a setting that moved off the page, so Knights uses its fixed value', () => {
    const game = { yesNoStretch: 4, hiddenCheckRate: 0.1 };
    expect(readKnightsSourcesConfig(JSON.stringify({ enabled: true, game })).config.game).toEqual({
      hiddenCheckRate: 0.1,
    });
  });

  it('leaves game out when nothing in it is usable, so the main app reads its three fields unchanged', () => {
    for (const game of [undefined, null, 'x', [], {}, { unknown: 1 }]) {
      expect(readKnightsSourcesConfig(JSON.stringify({ enabled: true, game })).config).toEqual({
        enabled: true,
        sfwRate: 1,
        nsfwRate: 0.3,
      });
    }
  });
});

describe('KNIGHTS_GAME_SETTINGS defaults', () => {
  it('gives every setting a default it would itself accept as stored', () => {
    for (const key of KNIGHTS_GAME_SETTING_KEYS)
      expect(isValidKnightsGameSetting(key, KNIGHTS_GAME_SETTINGS[key].default), key).toBe(true);
  });
});

describe('isValidKnightsGameSetting', () => {
  it('accepts only booleans for toggles and in-range finite numbers', () => {
    expect(isValidKnightsGameSetting('hiddenCheckRate', 0)).toBe(true);
    expect(isValidKnightsGameSetting('hiddenCheckRate', 1.01)).toBe(false);
    expect(isValidKnightsGameSetting('hiddenCheckProbationShare', 1)).toBe(true);
    expect(isValidKnightsGameSetting('hiddenCheckProbationShare', Number.POSITIVE_INFINITY)).toBe(
      false
    );
    expect(isValidKnightsGameSetting('shopDisabled', true)).toBe(true);
    expect(isValidKnightsGameSetting('shopDisabled', 'true')).toBe(false);
  });
});

describe('readKnightsSourcesConfig modTagReview', () => {
  it('is off when absent, and reads a stored true or false', () => {
    expect(readKnightsSourcesConfig('{"enabled":true}').config.modTagReview).toBeUndefined();
    expect(
      readKnightsSourcesConfig('{"enabled":true,"modTagReview":true}').config.modTagReview
    ).toBe(true);
    expect(
      readKnightsSourcesConfig('{"enabled":true,"modTagReview":false}').config.modTagReview
    ).toBe(false);
  });

  it('leaves out a value that is not a boolean, so the source stays off', () => {
    for (const modTagReview of ['true', 1, null, { on: true }]) {
      expect(
        readKnightsSourcesConfig(JSON.stringify({ enabled: true, modTagReview })).config
      ).not.toHaveProperty('modTagReview');
    }
  });
});
