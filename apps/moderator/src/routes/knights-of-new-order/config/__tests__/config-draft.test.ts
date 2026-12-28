import { describe, expect, it } from 'vitest';
import type { SourcesSettings } from '$lib/server/knights/sources-config.service';
import {
  changeCount,
  changedSettingLabels,
  changedKillSwitches,
  changeSummary,
  dripError,
  gameFormData,
  killSwitchChanged,
  killSwitchConfirmText,
  MAX_OPEN_LABEL,
  maxOpenCustom,
  numberCustom,
  numberDefault,
  saveError,
  numberPlaceholder,
  seedDraft,
  sourcesFormData,
  startsFilling,
  toggleDefault,
  toggleDraft,
  toggleLabel,
  toggleShown,
  yesNoDraft,
  yesNoShown,
} from '../config-draft';

const settings = (
  config: Partial<SourcesSettings['config']> = {},
  stored = true
): SourcesSettings => ({
  stored,
  config: { enabled: true, sfwRate: 0.5, nsfwRate: 0.25, ...config },
});

const entries = (form: FormData | null) => (form ? Object.fromEntries(form.entries()) : null);

describe('toggle switches', () => {
  it('show the value in effect: the stored one, else the Knights default', () => {
    expect(toggleShown('apprenticeSmites', undefined)).toBe(true);
    expect(toggleShown('apprenticeSmites', false)).toBe(false);
    expect(toggleShown('inquisitorQueue', undefined)).toBe(false);
  });

  it('show a kill switch as the feature being on: a stored disable is off', () => {
    expect(toggleShown('shopDisabled', undefined)).toBe(true);
    expect(toggleShown('shopDisabled', true)).toBe(false);
    expect(toggleShown('conversionDisabled', false)).toBe(true);
    expect(toggleDefault('signalsDisabled')).toBe('On');
  });

  it('name the default on the badge and a stored value as on or off', () => {
    expect(toggleDefault('inquisitorQueue')).toBe('Off');
    expect(toggleLabel('apprenticeSmites', undefined)).toBe('Default (On)');
    expect(toggleLabel('inquisitorQueue', undefined)).toBe('Default (Off)');
    expect(toggleLabel('shopDisabled', true)).toBe('Off');
    expect(toggleLabel('shopDisabled', false)).toBe('On');
  });
});

describe('number defaults', () => {
  it('shows the code default as the box shows a value, as a percentage', () => {
    expect(numberDefault('hiddenCheckRate')).toBe('5%');
    expect(numberDefault('hiddenCheckProbationShare')).toBe('0%');
  });

  it('puts the default in the box placeholder, without the unit the box already shows', () => {
    expect(numberPlaceholder('hiddenCheckRate')).toBe('5');
  });
});

describe('seedDraft and changeCount', () => {
  it('starts from what is stored, with no changes', () => {
    const seed = settings({ yesNoShare: 0.4, game: { hiddenCheckRate: 0.05, shopDisabled: true } });
    const draft = seedDraft(seed);
    expect(draft.sources).toEqual({
      enabled: true,
      sfw: '50',
      nsfw: '25',
      yesNo: true,
      maxOpen: '',
      restrictedReviewDrip: '',
    });
    expect(draft.numbers.hiddenCheckRate).toEqual({ text: '5', reset: false });
    expect(draft.numbers.hiddenCheckProbationShare).toEqual({ text: '', reset: false });
    expect(draft.toggles.shopDisabled).toBe(true);
    expect(draft.toggles.apprenticeSmites).toBeUndefined();
    expect(changeCount(seed, draft)).toBe(0);
  });

  it('starts the rate boxes empty when nothing is stored', () => {
    expect(seedDraft(settings({}, false)).sources).toMatchObject({ sfw: '', nsfw: '' });
  });

  it('counts each changed row once, resets of stored values included', () => {
    const seed = settings({
      yesNoShare: 0.4,
      game: { hiddenCheckProbationShare: 0.1, apprenticeSmites: true },
    });
    const draft = seedDraft(seed);
    draft.sources.sfw = '60';
    draft.sources.yesNo = undefined;
    draft.numbers.hiddenCheckProbationShare.reset = true;
    draft.numbers.hiddenCheckRate.text = '9';
    draft.toggles.apprenticeSmites = false;
    draft.toggles.shopDisabled = false;
    expect(changeCount(seed, draft)).toBe(6);
  });

  it('does not count a reset of a value that is not stored, a blank box, or the same value retyped', () => {
    const seed = settings({ game: { hiddenCheckProbationShare: 0.1 } });
    const draft = seedDraft(seed);
    draft.numbers.hiddenCheckRate.reset = true;
    draft.numbers.hiddenCheckProbationShare.text = ' 10 ';
    draft.sources.yesNo = undefined;
    expect(changeCount(seed, draft)).toBe(0);
    draft.numbers.hiddenCheckProbationShare.text = '  ';
    expect(changeCount(seed, draft)).toBe(0);
  });
});

describe('form data', () => {
  it('posts nothing to an action whose fields did not change', () => {
    const seed = settings();
    const draft = seedDraft(seed);
    expect(sourcesFormData(seed, draft)).toBeNull();
    expect(gameFormData(seed, draft, false)).toBeNull();
  });

  it('posts the whole sources form, as the existing action expects, when any source field changed', () => {
    const seed = settings({ yesNoShare: 0.4 });
    const draft = seedDraft(seed);
    draft.sources.nsfw = '30';
    expect(entries(sourcesFormData(seed, draft))).toEqual({
      enabled: 'true',
      sfwPercent: '50',
      nsfwPercent: '30',
    });
  });

  it('seeds yes/no from the stored share (any share above 0 is on), and shows the default (on) when unset', () => {
    expect(yesNoShown(seedDraft(settings({ yesNoShare: 0.4 })))).toBe(true);
    expect(yesNoShown(seedDraft(settings({ yesNoShare: 0 })))).toBe(false);
    expect(yesNoShown(seedDraft(settings()))).toBe(true);
    expect(seedDraft(settings()).sources.yesNo).toBeUndefined();
  });

  it('posts the flipped yes/no value when its unset switch is flipped, and nothing when flipped back', () => {
    const seed = settings();
    const draft = seedDraft(seed);
    expect(sourcesFormData(seed, draft)).toBeNull();
    draft.sources.yesNo = yesNoDraft(seed, false);
    expect(entries(sourcesFormData(seed, draft))).toMatchObject({ yesNo: 'off' });
    draft.sources.yesNo = yesNoDraft(seed, true);
    expect(sourcesFormData(seed, draft)).toBeNull();
  });

  it('posts default when a stored yes/no share is reset', () => {
    const seed = settings({ yesNoShare: 0.4 });
    const draft = seedDraft(seed);
    draft.sources.yesNo = undefined;
    expect(entries(sourcesFormData(seed, draft))).toMatchObject({ yesNo: 'default' });
  });

  it('posts the open-item cap only when it changed, and counts it as a change', () => {
    const seed = settings({ maxOpen: 18300 });
    const draft = seedDraft(seed);
    expect(draft.sources.maxOpen).toBe('18300');
    draft.sources.maxOpen = ' 18300 ';
    expect(sourcesFormData(seed, draft)).toBeNull();
    draft.sources.maxOpen = '60000';
    expect(changeCount(seed, draft)).toBe(1);
    expect(entries(sourcesFormData(seed, draft))).toEqual({
      enabled: 'true',
      sfwPercent: '50',
      nsfwPercent: '25',
      maxOpen: '60000',
    });
  });

  it('posts the restricted-review drip only when it changed, and counts it as a change', () => {
    const seed = settings({ restrictedReviewDrip: 150 });
    const draft = seedDraft(seed);
    expect(draft.sources.restrictedReviewDrip).toBe('150');
    draft.sources.restrictedReviewDrip = ' 150 ';
    expect(sourcesFormData(seed, draft)).toBeNull();
    draft.sources.restrictedReviewDrip = '0';
    expect(changeCount(seed, draft)).toBe(1);
    expect(entries(sourcesFormData(seed, draft))).toEqual({
      enabled: 'true',
      sfwPercent: '50',
      nsfwPercent: '25',
      restrictedReviewDrip: '0',
    });
  });

  it('accepts a blank or whole-number drip up to the limit, and flags anything else', () => {
    for (const ok of ['', '0', '150', '2,000']) expect(dripError(ok)).toBeNull();
    for (const bad of ['-1', '1.5', '2001', 'ten']) expect(dripError(bad)).toMatch(/2,000/);
  });

  it('posts only changed game settings: percents as 0-1 rates, resets, toggles as stored booleans', () => {
    const seed = settings({ game: { hiddenCheckProbationShare: 0.1, apprenticeSmites: true } });
    const draft = seedDraft(seed);
    draft.numbers.hiddenCheckRate.text = '2.5';
    draft.numbers.hiddenCheckProbationShare.reset = true;
    draft.toggles.shopDisabled = toggleDraft(seed, 'shopDisabled', false);
    draft.toggles.apprenticeSmites = undefined;
    expect(entries(gameFormData(seed, draft, true))).toEqual({
      hiddenCheckRate: '0.025',
      'default.hiddenCheckProbationShare': 'true',
      shopDisabled: 'true',
      'default.apprenticeSmites': 'true',
      confirmKillSwitches: 'true',
    });
  });
});

describe('toggle switch form data', () => {
  it('posts nothing for an unset switch left alone, or flipped and flipped back', () => {
    const seed = settings();
    const draft = seedDraft(seed);
    expect(gameFormData(seed, draft, false)).toBeNull();
    draft.toggles.inquisitorQueue = toggleDraft(seed, 'inquisitorQueue', true);
    draft.toggles.inquisitorQueue = toggleDraft(seed, 'inquisitorQueue', false);
    expect(gameFormData(seed, draft, false)).toBeNull();
    expect(changeCount(seed, draft)).toBe(0);
  });

  it('stores the flipped value when an unset switch is flipped, in the stored polarity', () => {
    const seed = settings();
    const draft = seedDraft(seed);
    draft.toggles.inquisitorQueue = toggleDraft(seed, 'inquisitorQueue', true);
    draft.toggles.apprenticeSmites = toggleDraft(seed, 'apprenticeSmites', false);
    draft.toggles.conversionDisabled = toggleDraft(seed, 'conversionDisabled', false);
    expect(entries(gameFormData(seed, draft, true))).toEqual({
      inquisitorQueue: 'true',
      apprenticeSmites: 'false',
      conversionDisabled: 'true',
      confirmKillSwitches: 'true',
    });
  });

  it('keeps a stored value stored when the switch moves to the default value, and Reset clears it', () => {
    const seed = settings({ game: { apprenticeSmites: false } });
    const draft = seedDraft(seed);
    draft.toggles.apprenticeSmites = toggleDraft(seed, 'apprenticeSmites', true);
    expect(entries(gameFormData(seed, draft, false))).toEqual({ apprenticeSmites: 'true' });
    draft.toggles.apprenticeSmites = undefined;
    expect(entries(gameFormData(seed, draft, false))).toEqual({
      'default.apprenticeSmites': 'true',
    });
  });
});

describe('confirmations', () => {
  it('flags a change to either kill switch, a reset included', () => {
    const seed = settings({ game: { conversionDisabled: true } });
    const draft = seedDraft(seed);
    expect(killSwitchChanged(seed, draft)).toBe(false);
    draft.toggles.conversionDisabled = undefined;
    expect(killSwitchChanged(seed, draft)).toBe(true);
  });

  it('flags turning the sources on', () => {
    const off = settings({ enabled: false });
    const draft = seedDraft(off);
    draft.sources.enabled = true;
    expect(startsFilling(off, draft)).toBe(true);
    expect(startsFilling(settings(), seedDraft(settings()))).toBe(false);
  });
});

describe('custom badges follow the value in effect', () => {
  it('a number row with a stored value stays Custom while its box is blank', () => {
    const seed = settings({ game: { hiddenCheckRate: 0.1 } });
    const draft = seedDraft(seed);
    draft.numbers.hiddenCheckRate.text = '';
    expect(numberCustom(seed, draft, 'hiddenCheckRate')).toBe(true);
  });

  it('a number row with nothing stored and a blank box is Default; a typed value is Custom', () => {
    const seed = settings();
    const draft = seedDraft(seed);
    expect(numberCustom(seed, draft, 'hiddenCheckRate')).toBe(false);
    draft.numbers.hiddenCheckRate.text = '7';
    expect(numberCustom(seed, draft, 'hiddenCheckRate')).toBe(true);
  });

  it('a reset number row is Default even with a stored value', () => {
    const seed = settings({ game: { hiddenCheckRate: 0.1 } });
    const draft = seedDraft(seed);
    draft.numbers.hiddenCheckRate = { text: '', reset: true };
    expect(numberCustom(seed, draft, 'hiddenCheckRate')).toBe(false);
  });

  it('the max-open row stays Custom while a stored cap is in effect behind a blank box', () => {
    const stored = settings({ maxOpen: 500 });
    const draft = seedDraft(stored);
    draft.sources.maxOpen = ' ';
    expect(maxOpenCustom(stored, draft)).toBe(true);
    const unset = settings();
    expect(maxOpenCustom(unset, seedDraft(unset))).toBe(false);
    const typed = seedDraft(unset);
    typed.sources.maxOpen = '300';
    expect(maxOpenCustom(unset, typed)).toBe(true);
  });
});

describe('changedKillSwitches', () => {
  it('names only the kill switches that changed, with the direction each one turns', () => {
    const seed = settings();
    const draft = seedDraft(seed);
    expect(changedKillSwitches(seed, draft)).toEqual([]);
    draft.toggles.signalsDisabled = true;
    expect(changedKillSwitches(seed, draft)).toEqual([{ label: 'Live updates', on: false }]);
    draft.toggles.shopDisabled = true;
    draft.toggles.apprenticeSmites = false;
    expect(changedKillSwitches(seed, draft)).toEqual([
      { label: 'Shop', on: false },
      { label: 'Live updates', on: false },
    ]);
  });

  it('a reset turns the switch to the default it shows', () => {
    const seed = settings({ game: { conversionDisabled: true } });
    const draft = seedDraft(seed);
    draft.toggles.conversionDisabled = undefined;
    expect(changedKillSwitches(seed, draft)).toEqual([
      { label: 'Gold to Buzz conversion', on: true },
    ]);
  });
});

describe('killSwitchConfirmText', () => {
  it('states the direction of one switch', () => {
    expect(killSwitchConfirmText([{ label: 'Live updates', on: false }])).toBe(
      'Turns Live updates off for every player.'
    );
  });

  it('lists each of several switches with its own direction', () => {
    expect(
      killSwitchConfirmText([
        { label: 'Shop', on: false },
        { label: 'Live updates', on: true },
      ])
    ).toBe('Turns Shop off and Live updates on for every player.');
    expect(
      killSwitchConfirmText([
        { label: 'Shop', on: false },
        { label: 'Gold to Buzz conversion', on: true },
        { label: 'Live updates', on: false },
      ])
    ).toBe('Turns Shop off, Gold to Buzz conversion on and Live updates off for every player.');
  });
});

describe('saveError', () => {
  it('names what was saved before a later step failed', () => {
    expect(saveError(['Queue intake'], 'game settings', 'Enter 0 to 100.')).toBe(
      'Queue intake saved; game settings were not: Enter 0 to 100.'
    );
  });

  it('is the reason alone when nothing was saved', () => {
    expect(saveError([], 'Queue intake', 'Nothing was changed; try again.')).toBe(
      'Nothing was changed; try again.'
    );
  });
});

describe('changeSummary', () => {
  it('names a change of the restricted-review drip', () => {
    expect(
      changeSummary(
        { enabled: true, sfwRate: 1, nsfwRate: 0.3 },
        { enabled: true, sfwRate: 1, nsfwRate: 0.3, restrictedReviewDrip: 150 }
      )
    ).toBe('Restricted backlog: Off to 150 open');
    expect(
      changeSummary(
        { enabled: true, sfwRate: 1, nsfwRate: 0.3, restrictedReviewDrip: 150 },
        { enabled: true, sfwRate: 1, nsfwRate: 0.3, restrictedReviewDrip: 0 }
      )
    ).toBe('Restricted backlog: 150 open to Off');
  });

  it('names a change of the open-item cap', () => {
    expect(
      changeSummary(
        { enabled: true, sfwRate: 0.5, nsfwRate: 0.25, maxOpen: 18300 },
        { enabled: true, sfwRate: 1, nsfwRate: 0.3, maxOpen: 60000 }
      )
    ).toBe(
      'SFW rate: 50% to 100%; NSFW rate: 25% to 30%; Knights queue: max open items: 18,300 to 60,000'
    );
    expect(
      changeSummary(
        { enabled: true, sfwRate: 1, nsfwRate: 0.3 },
        { enabled: true, sfwRate: 1, nsfwRate: 0.3, maxOpen: 60000 }
      )
    ).toBe('Knights queue: max open items: Default (5,000) to 60,000');
  });

  it('names what a recorded change moved, in page terms', () => {
    expect(
      changeSummary(
        {
          enabled: true,
          sfwRate: 1,
          nsfwRate: 0.3,
          game: { shopDisabled: false, hiddenCheckRate: 0.05 },
        },
        {
          enabled: false,
          sfwRate: 0.5,
          nsfwRate: 0.3,
          game: { hiddenCheckRate: 0.1, apprenticeSmites: false },
        }
      )
    ).toBe(
      'Queue sources: on to off; SFW rate: 100% to 50%; Skill check rate: 5% to 10%; Acolyte wrong-answer smites: Default (On) to Off; Shop: On to Default (On)'
    );
  });

  it('names an unset number by its default value', () => {
    expect(
      changeSummary(
        { enabled: true, sfwRate: 1, nsfwRate: 0.3, game: { hiddenCheckProbationShare: 0.2 } },
        { enabled: true, sfwRate: 1, nsfwRate: 0.3, game: { hiddenCheckRate: 0.1 } }
      )
    ).toBe('Skill check rate: Default (5%) to 10%; Probation share: 20% to Default (0%)');
  });

  it('names a yes/no change as on or off, and an unset share by its default', () => {
    expect(
      changeSummary(
        { enabled: true, sfwRate: 1, nsfwRate: 0.3, yesNoShare: 0.3 },
        { enabled: true, sfwRate: 1, nsfwRate: 0.3, yesNoShare: 0 }
      )
    ).toBe('Yes/no questions: On to Off');
    expect(
      changeSummary(
        { enabled: true, sfwRate: 1, nsfwRate: 0.3, yesNoShare: 0 },
        { enabled: true, sfwRate: 1, nsfwRate: 0.3 }
      )
    ).toBe('Yes/no questions: Off to Default (On)');
  });

  it('describes a first save and an unchanged record', () => {
    expect(changeSummary(null, { enabled: true, sfwRate: 1, nsfwRate: 0.3 })).toBe(
      'Queue sources: on; SFW rate: 100%; NSFW rate: 30%'
    );
    expect(
      changeSummary(
        { enabled: true, sfwRate: 1, nsfwRate: 0.3 },
        { enabled: true, sfwRate: 1, nsfwRate: 0.3 }
      )
    ).toBe('No change');
  });
});

describe('changedSettingLabels', () => {
  it('names each changed setting by its page label, and counts the same ones', () => {
    const seed = settings({ game: { hiddenCheckRate: 0.05 } });
    const draft = seedDraft(seed);
    expect(changedSettingLabels(seed, draft)).toEqual([]);
    draft.sources.sfw = '40';
    draft.numbers.hiddenCheckProbationShare = { text: '12', reset: false };
    draft.toggles.inquisitorQueue = toggleDraft(seed, 'inquisitorQueue', true);
    expect(changedSettingLabels(seed, draft)).toEqual([
      'SFW rate',
      'Probation share',
      'In-game inquisitor queue',
    ]);
    expect(changeCount(seed, draft)).toBe(3);
  });

  it('names the restricted backlog in the queue intake order, after max open and before yes/no', () => {
    const seed = settings({});
    const draft = seedDraft(seed);
    draft.sources.yesNo = yesNoDraft(seed, false);
    draft.sources.restrictedReviewDrip = '150';
    draft.sources.maxOpen = '4000';
    expect(changedSettingLabels(seed, draft)).toEqual([
      MAX_OPEN_LABEL,
      'Restricted backlog',
      'Yes/no questions',
    ]);
  });
});
