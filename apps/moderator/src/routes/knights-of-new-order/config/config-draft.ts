import {
  KNIGHTS_GAME_SETTING_KEYS,
  KNIGHTS_GAME_SETTINGS,
  KNIGHTS_RESTRICTED_REVIEW_DRIP_LIMIT,
  KNIGHTS_SOURCES_DEFAULT_MAX_OPEN,
  KNIGHTS_SOURCES_MAX_OPEN_LIMIT,
  KNIGHTS_YESNO_DEFAULT_SHARE,
  type KnightsGameSettingKey,
  type KnightsGameSettings,
  type KnightsSourcesConfig,
} from '@civitai/shared/new-order';
import type { SourcesSettings } from '$lib/server/knights/sources-config.service';
import { chooseToggle, CONFIRM_FIELD, defaultField, toggleSubmission } from './game-form';
import { cleanInt } from './number-text';
import { percentToRate, rateToPercent } from './rates';

export type NumberKey = {
  [K in KnightsGameSettingKey]: (typeof KNIGHTS_GAME_SETTINGS)[K]['kind'] extends 'number'
    ? K
    : never;
}[KnightsGameSettingKey];
export type ToggleKey = Exclude<KnightsGameSettingKey, NumberKey>;

/** A number row shows and takes a percentage of the stored 0-1 rate, except a `count` setting: a plain whole number. */
export const NUMBER_ROWS: Record<NumberKey, { description: string }> = {
  reportDailyCap: {
    description:
      'How many images one player can report in a UTC day. 0 turns Report off; reports already made are still reviewed.',
  },
  imageReportThreshold: {
    description:
      'Players who must report an image before Templars and Paladins review it. One report of a possible minor is always enough.',
  },
  hiddenCheckRate: {
    description: 'Share of feed slots that hold a skill check. 0% pauses them.',
  },
  hiddenCheckProbationShare: {
    description:
      'Share of skill checks drawn from probation: candidates built from unanimous player verdicts. They grade no one until at least 20 other players answer them, 80% exactly, which makes them skill checks. 0% turns probation off: no new candidates, none served, none promoted. Checks already promoted keep serving.',
  },
  skillCheckRetireFailureRate: {
    description:
      'A skill check retires once more than this share of its graded Knight answers are two or more levels off, after 20 graded answers. Only the first graded answer from each player counts. Players split on it.',
  },
  skillCheckRetireMissRate: {
    description:
      'A skill check retires once more than this share of its Knight answers miss it, one level off included, after 30 answers. Only the first graded answer from each player counts. The image is borderline.',
  },
};

export const defaultLabel = (value: string) => `Default (${value})`;

export const isCount = (key: NumberKey) => 'unit' in KNIGHTS_GAME_SETTINGS[key];

export const showNumber = (key: NumberKey, value: number) =>
  isCount(key) ? String(value) : `${rateToPercent(value)}%`;

/** Knights' built-in default for a number setting, e.g. "5%". */
export const numberDefault = (key: NumberKey) => showNumber(key, KNIGHTS_GAME_SETTINGS[key].default);

/** The default as it would be typed in the box, whose addon already shows the unit. */
export const numberPlaceholder = (key: NumberKey) =>
  numberText(key, KNIGHTS_GAME_SETTINGS[key].default);

export const MAX_OPEN_LABEL = 'Knights queue: max open items';
export const MAX_OPEN_DEFAULT = KNIGHTS_SOURCES_DEFAULT_MAX_OPEN.toLocaleString('en-US');

export const DRIP_LABEL = 'Restricted backlog';

export const onOff = (on: boolean) => (on ? 'On' : 'Off');

export const TOGGLE_ROWS: Record<ToggleKey, { description: string }> = {
  yesNoPlayerDefault: {
    description:
      "Whether players who never touched the questions switch in Knights settings get yes/no questions. A player's own choice always wins.",
  },
  apprenticeSmites: { description: 'Too many wrong answers earn an Acolyte a smite.' },
  shopDisabled: {
    description: 'Players can spend gold in the shop. Gold keeps accruing either way.',
  },
  conversionDisabled: { description: 'Players can buy Buzz packs with gold.' },
  inquisitorQueue: {
    description:
      'Moderators review settled ratings in the game on /play, and two agreeing moderators add skill checks served to Acolytes and Knights. Off, no review opens and the mod-confirmed pool is not served.',
  },
  skillCheckServeJudged: {
    description:
      'On, a Knight can be served a skill check on an image they already judged in the queue or answered as an Acolyte, and one they answered over 2 days ago once a level has no new checks for them.',
  },
  signalsDisabled: {
    description:
      'Judging pages drop settled items and update stats live. Off, they refresh after each judgment as before.',
  },
  restrictDownRating: {
    description:
      "A consensus more than one level below the image's rating, such as R to PG, goes to the Inquisitors instead of being applied. Off, players can lower an image to any level. A Blocked consensus always goes to the Inquisitors.",
  },
};

/** These store "disabled", so their switch shows the stored value inverted: on means the feature runs. */
export const KILL_SWITCHES: ToggleKey[] = ['shopDisabled', 'conversionDisabled', 'signalsDisabled'];

const shownFor = (key: ToggleKey, stored: boolean) =>
  KILL_SWITCHES.includes(key) ? !stored : stored;

/** Whether the switch is on for a stored value, or for Knights' default when none is stored. */
export const toggleShown = (key: ToggleKey, stored: boolean | undefined): boolean =>
  shownFor(key, stored ?? KNIGHTS_GAME_SETTINGS[key].default);

/** Knights' default as the switch shows it, e.g. "Off". */
export const toggleDefault = (key: ToggleKey) => onOff(toggleShown(key, undefined));

export const toggleLabel = (key: ToggleKey, stored: boolean | undefined) =>
  stored === undefined ? defaultLabel(toggleDefault(key)) : onOff(toggleShown(key, stored));

/** The draft after the switch is set to `on`. */
export const toggleDraft = (settings: SourcesSettings, key: ToggleKey, on: boolean) =>
  chooseToggle(settings.config.game?.[key], shownFor(key, on), KNIGHTS_GAME_SETTINGS[key].default);

export const YES_NO_LABEL = 'Yes/no questions';
// Knights only checks the share against 0 (the rating/yes-no burst rhythm sets how often), so any share above 0 is on.
const YES_NO_DEFAULT = KNIGHTS_YESNO_DEFAULT_SHARE > 0;
export const YES_NO_DEFAULT_LABEL = onOff(YES_NO_DEFAULT);

const yesNoStored = (share: number | undefined) => (share === undefined ? undefined : share > 0);

export const yesNoShown = (draft: Draft) => draft.sources.yesNo ?? YES_NO_DEFAULT;

/** The yes/no draft after its switch is set to `on`. */
export const yesNoDraft = (settings: SourcesSettings, on: boolean) =>
  chooseToggle(yesNoStored(settings.config.yesNoShare), on, YES_NO_DEFAULT);

export type Draft = {
  sources: {
    enabled: boolean;
    sfw: string;
    nsfw: string;
    /** On, off, or undefined to store nothing (Knights' default). */
    yesNo: boolean | undefined;
    /** The open-item cap; blank keeps what is stored. */
    maxOpen: string;
    /** Restricted-review backlog items kept open at once, topped up hourly; blank keeps what is stored, 0 turns it off. */
    restrictedReviewDrip: string;
  };
  numbers: Record<NumberKey, { text: string; reset: boolean }>;
  /** The stored value each toggle would save, undefined to store nothing. */
  toggles: Record<ToggleKey, boolean | undefined>;
};

const NUMBER_KEYS = KNIGHTS_GAME_SETTING_KEYS.filter(
  (key): key is NumberKey => KNIGHTS_GAME_SETTINGS[key].kind === 'number'
);
const TOGGLE_KEYS = KNIGHTS_GAME_SETTING_KEYS.filter(
  (key): key is ToggleKey => KNIGHTS_GAME_SETTINGS[key].kind === 'toggle'
);

const numberText = (key: NumberKey, value: number | undefined) =>
  value === undefined ? '' : isCount(key) ? String(value) : rateToPercent(value);

/** The editable copy of what is stored. An absent key has no rates chosen, so its boxes start empty. */
export function seedDraft(settings: SourcesSettings): Draft {
  const { config, stored } = settings;
  const game = config.game ?? {};
  return {
    sources: {
      enabled: config.enabled,
      sfw: stored ? rateToPercent(config.sfwRate) : '',
      nsfw: stored ? rateToPercent(config.nsfwRate) : '',
      yesNo: yesNoStored(config.yesNoShare),
      maxOpen: config.maxOpen === undefined ? '' : String(config.maxOpen),
      restrictedReviewDrip:
        config.restrictedReviewDrip === undefined ? '' : String(config.restrictedReviewDrip),
    },
    numbers: Object.fromEntries(
      NUMBER_KEYS.map((key) => [key, { text: numberText(key, game[key]), reset: false }])
    ) as Draft['numbers'],
    toggles: Object.fromEntries(TOGGLE_KEYS.map((key) => [key, game[key]])) as Draft['toggles'],
  };
}

/** What a number row would post: a value to store, `clear`, or null when it is unchanged (a blank box keeps the value). */
function numberChange(
  settings: SourcesSettings,
  draft: Draft,
  key: NumberKey
): string | 'clear' | null {
  const saved = settings.config.game?.[key];
  const { text, reset } = draft.numbers[key];
  if (reset) return saved === undefined ? null : 'clear';
  const trimmed = isCount(key) ? cleanInt(text) : text.trim();
  if (trimmed === '' || trimmed === numberText(key, saved)) return null;
  if (isCount(key)) return trimmed;
  const rate = percentToRate(trimmed);
  return rate === null ? trimmed : String(rate);
}

/** Whether a number row's badge says Custom: a stored value stays in effect behind a blank box until it is reset. */
export const numberCustom = (settings: SourcesSettings, draft: Draft, key: NumberKey) => {
  const { text, reset } = draft.numbers[key];
  return !reset && (settings.config.game?.[key] !== undefined || text.trim() !== '');
};

/** What the yes/no switch would post: on, off, `default` to remove the stored share, or null when unchanged. */
const yesNoChange = (settings: SourcesSettings, draft: Draft): 'on' | 'off' | 'default' | null => {
  const change = toggleSubmission(yesNoStored(settings.config.yesNoShare), draft.sources.yesNo);
  if (change === null) return null;
  return change === 'clear' ? 'default' : change.set ? 'on' : 'off';
};

/** What a whole-number box would post: the typed text, or null when blank or unchanged (a blank box keeps the stored value). */
const wholeNumberChange = (text: string, saved: number | undefined): string | null => {
  const trimmed = cleanInt(text);
  return trimmed === '' || trimmed === (saved === undefined ? '' : String(saved)) ? null : trimmed;
};

const maxOpenChange = (settings: SourcesSettings, draft: Draft) =>
  wholeNumberChange(draft.sources.maxOpen, settings.config.maxOpen);

const dripChange = (settings: SourcesSettings, draft: Draft) =>
  wholeNumberChange(draft.sources.restrictedReviewDrip, settings.config.restrictedReviewDrip);

/** Whether the cap row's badge says Custom: a blank box keeps the stored cap in effect. */
export const maxOpenCustom = (settings: SourcesSettings, draft: Draft) =>
  settings.config.maxOpen !== undefined || draft.sources.maxOpen.trim() !== '';

function sourceChanges(settings: SourcesSettings, draft: Draft) {
  const seed = seedDraft(settings).sources;
  const { sources } = draft;
  return [
    sources.enabled !== seed.enabled,
    sources.sfw.trim() !== seed.sfw,
    sources.nsfw.trim() !== seed.nsfw,
    maxOpenChange(settings, draft) !== null,
    dripChange(settings, draft) !== null,
    yesNoChange(settings, draft) !== null,
  ];
}

const SOURCE_LABELS = [
  'Sources on',
  'SFW rate',
  'NSFW rate',
  MAX_OPEN_LABEL,
  DRIP_LABEL,
  YES_NO_LABEL,
];

export function changedSettingLabels(settings: SourcesSettings, draft: Draft): string[] {
  return [
    ...SOURCE_LABELS.filter((_, i) => sourceChanges(settings, draft)[i]),
    ...NUMBER_KEYS.filter((key) => numberChange(settings, draft, key) !== null),
    ...TOGGLE_KEYS.filter(
      (key) => toggleSubmission(settings.config.game?.[key], draft.toggles[key]) !== null
    ),
  ].map((key) =>
    key in KNIGHTS_GAME_SETTINGS ? KNIGHTS_GAME_SETTINGS[key as KnightsGameSettingKey].label : key
  );
}

export const changeCount = (settings: SourcesSettings, draft: Draft): number =>
  changedSettingLabels(settings, draft).length;

/** The sources action's whole form (it always writes the switch and both rates), or null when no source field changed. */
export function sourcesFormData(settings: SourcesSettings, draft: Draft): FormData | null {
  if (!sourceChanges(settings, draft).some(Boolean)) return null;
  const form = new FormData();
  form.set('enabled', String(draft.sources.enabled));
  form.set('sfwPercent', draft.sources.sfw.trim());
  form.set('nsfwPercent', draft.sources.nsfw.trim());
  const yesNo = yesNoChange(settings, draft);
  if (yesNo !== null) form.set('yesNo', yesNo);
  const maxOpen = maxOpenChange(settings, draft);
  if (maxOpen !== null) form.set('maxOpen', maxOpen);
  const drip = dripChange(settings, draft);
  if (drip !== null) form.set('restrictedReviewDrip', drip);
  return form;
}

/** Only the changed game settings, in the shape the game action parses, or null when none changed. */
export function gameFormData(
  settings: SourcesSettings,
  draft: Draft,
  confirmed: boolean
): FormData | null {
  const form = new FormData();
  for (const key of NUMBER_KEYS) {
    const change = numberChange(settings, draft, key);
    if (change === 'clear') form.set(defaultField(key), 'true');
    else if (change !== null) form.set(key, change);
  }
  for (const key of TOGGLE_KEYS) {
    const change = toggleSubmission(settings.config.game?.[key], draft.toggles[key]);
    if (change === 'clear') form.set(defaultField(key), 'true');
    else if (change) form.set(key, String(change.set));
  }
  if ([...form.keys()].length === 0) return null;
  if (confirmed) form.set(CONFIRM_FIELD, 'true');
  return form;
}

/** Blank keeps the stored value; anything else must be a whole number up to `limit` (commas allowed). */
const wholeNumberError = (text: string, limit: number): string | null => {
  const trimmed = cleanInt(text);
  if (trimmed === '') return null;
  return /^\d+$/.test(trimmed) && Number(trimmed) <= limit
    ? null
    : `Enter a whole number up to ${limit.toLocaleString('en-US')}.`;
};

export const maxOpenError = (text: string) =>
  wholeNumberError(text, KNIGHTS_SOURCES_MAX_OPEN_LIMIT);

export const dripError = (text: string) =>
  wholeNumberError(text, KNIGHTS_RESTRICTED_REVIEW_DRIP_LIMIT);

export const percentError = (text: string, required: boolean): string | null => {
  const trimmed = text.trim();
  if (trimmed === '') return required ? 'Enter 0 to 100.' : null;
  return percentToRate(trimmed) === null ? 'Enter 0 to 100.' : null;
};

/** The error under a number row's box; a blank box keeps the stored value. */
export const numberError = (key: NumberKey, text: string): string | null => {
  if (!isCount(key)) return percentError(text, false);
  const { valid, range } = KNIGHTS_GAME_SETTINGS[key];
  const trimmed = cleanInt(text);
  return trimmed === '' || (/^\d+$/.test(trimmed) && valid(Number(trimmed)))
    ? null
    : `Enter ${range}.`;
};

export type KillSwitchChange = {
  label: string;
  /** Whether the feature runs after the save. */ on: boolean;
};

/** The kill switches this draft changes, each with the way it turns, for the confirmation. */
export const changedKillSwitches = (settings: SourcesSettings, draft: Draft): KillSwitchChange[] =>
  KILL_SWITCHES.filter(
    (key) => toggleSubmission(settings.config.game?.[key], draft.toggles[key]) !== null
  ).map((key) => ({
    label: KNIGHTS_GAME_SETTINGS[key].label,
    on: toggleShown(key, draft.toggles[key]),
  }));

export const killSwitchChanged = (settings: SourcesSettings, draft: Draft) =>
  changedKillSwitches(settings, draft).length > 0;

/** "Turns Shop off and Live updates on for every player." */
export function killSwitchConfirmText(changes: KillSwitchChange[]): string {
  const parts = changes.map(({ label, on }) => `${label} ${onOff(on).toLowerCase()}`);
  const list =
    parts.length > 1 ? `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}` : parts[0];
  return `Turns ${list} for every player.`;
}

/** A failed save's message: after an earlier step succeeded, it says what was saved and what was not. */
export const saveError = (saved: string[], failed: string, reason: string): string =>
  saved.length === 0 ? reason : `${saved.join(' and ')} saved; ${failed} were not: ${reason}`;

export const startsFilling = (settings: SourcesSettings, draft: Draft) =>
  draft.sources.enabled && !(settings.stored && settings.config.enabled);

const showGame = (key: KnightsGameSettingKey, value: number | boolean | undefined) => {
  if (KNIGHTS_GAME_SETTINGS[key].kind === 'toggle')
    return toggleLabel(key as ToggleKey, value as boolean | undefined);
  return value === undefined
    ? defaultLabel(numberDefault(key as NumberKey))
    : showNumber(key as NumberKey, value as number);
};

/** What a recorded change moved, in the page's own words. `before` is null for the first save. */
export function changeSummary(
  before: KnightsSourcesConfig | null,
  after: KnightsSourcesConfig | null
): string {
  if (!after) return 'Cleared';
  const parts: string[] = [];
  const moved = <T>(label: string, a: T | undefined, b: T, show: (v: T) => string) => {
    if (!before) parts.push(`${label}: ${show(b)}`);
    else if (a !== b) parts.push(`${label}: ${show(a as T)} to ${show(b)}`);
  };
  moved('Queue sources', before?.enabled, after.enabled, (v) => (v ? 'on' : 'off'));
  moved('SFW rate', before?.sfwRate, after.sfwRate, (v) => `${rateToPercent(v)}%`);
  moved('NSFW rate', before?.nsfwRate, after.nsfwRate, (v) => `${rateToPercent(v)}%`);
  if (before?.yesNoShare !== after.yesNoShare && (before || after.yesNoShare !== undefined)) {
    const show = (v: number | undefined) =>
      v === undefined ? defaultLabel(YES_NO_DEFAULT_LABEL) : onOff(v > 0);
    if (!before || show(before.yesNoShare) !== show(after.yesNoShare))
      parts.push(
        before
          ? `${YES_NO_LABEL}: ${show(before.yesNoShare)} to ${show(after.yesNoShare)}`
          : `${YES_NO_LABEL}: ${show(after.yesNoShare)}`
      );
  }
  if (before?.modTagReview !== after.modTagReview && (before || after.modTagReview !== undefined)) {
    const show = (v: boolean | undefined) => (v ? 'on' : 'off');
    parts.push(
      before
        ? `Paladin tag review: ${show(before.modTagReview)} to ${show(after.modTagReview)}`
        : `Paladin tag review: ${show(after.modTagReview)}`
    );
  }
  if (before?.maxOpen !== after.maxOpen && (before || after.maxOpen !== undefined)) {
    const show = (v: number | undefined) =>
      v === undefined ? defaultLabel(MAX_OPEN_DEFAULT) : v.toLocaleString('en-US');
    parts.push(
      before
        ? `${MAX_OPEN_LABEL}: ${show(before.maxOpen)} to ${show(after.maxOpen)}`
        : `${MAX_OPEN_LABEL}: ${show(after.maxOpen)}`
    );
  }
  if (
    before?.restrictedReviewDrip !== after.restrictedReviewDrip &&
    (before || after.restrictedReviewDrip !== undefined)
  ) {
    const show = (v: number | undefined) =>
      v === undefined || v === 0 ? 'Off' : `${v.toLocaleString('en-US')} open`;
    parts.push(
      before
        ? `${DRIP_LABEL}: ${show(before.restrictedReviewDrip)} to ${show(
            after.restrictedReviewDrip
          )}`
        : `${DRIP_LABEL}: ${show(after.restrictedReviewDrip)}`
    );
  }
  const beforeGame: KnightsGameSettings = before?.game ?? {};
  const afterGame: KnightsGameSettings = after.game ?? {};
  for (const key of KNIGHTS_GAME_SETTING_KEYS) {
    if (beforeGame[key] === afterGame[key]) continue;
    parts.push(
      `${KNIGHTS_GAME_SETTINGS[key].label}: ${showGame(key, beforeGame[key])} to ${showGame(
        key,
        afterGame[key]
      )}`
    );
  }
  return parts.length ? parts.join('; ') : 'No change';
}
