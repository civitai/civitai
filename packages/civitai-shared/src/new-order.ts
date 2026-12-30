/** The `nsfwLevelReason` the main app records on an image locked by a Knights consensus; any other reason on a lock is a moderator's. */
export const KNIGHTS_VOTE_NSFW_LEVEL_REASON = 'Knights Vote';

export const KNIGHTS_NSFW_LEVEL_QUESTION = 'knights.image.nsfwLevel';

/** Why an item went to the Inquisitors. Write-back handovers have none; they use `reason`. */
export const KNIGHTS_ESCALATION_REASONS = ['blocked', 'pushed-down', 'no-consensus'] as const;
export type KnightsEscalationReason = (typeof KNIGHTS_ESCALATION_REASONS)[number];

/** Why a settled rating could not be written to the image and went to the Inquisitors instead (`reason`). */
export const KNIGHTS_WRITEBACK_REASONS = [
  'blocked',
  'level-moved',
  'moderator-locked',
  'attempts-exhausted',
  'held',
] as const;
export type KnightsWritebackReason = (typeof KNIGHTS_WRITEBACK_REASONS)[number];

/** `reason` of a rating item re-rated to its most-voted level because its last stage reached no consensus (`rerate`). */
export const NO_CONSENSUS_RERATE_REASON = 'no-consensus-rerate';

/** Ranks a queue item can wait at. Acolytes cannot judge and Inquisitors are the end of the path. */
export const KNIGHTS_STAGE_RANKS = ['Knight', 'Templar', 'Paladin'] as const;

export const KNIGHTS_STAGE_TTL_HOURS = 72;

/**
 * How long an item nobody votes on stays at one stage: its first window plus one extension, after which Knights'
 * tick closes it as `expired` (`escalateExpired`). An item on a post that publishes later than this can never be served.
 */
export const KNIGHTS_STAGE_MAX_HOURS = 2 * KNIGHTS_STAGE_TTL_HOURS;

const HOUR_MS = 3_600_000;

/**
 * The latest an item that nobody votes on can still be open at the stage it entered at `enteredAt`, with its current window
 * ending at `expiresAt`. Knights' tick extends a lapsed window by `KNIGHTS_STAGE_TTL_HOURS` only while the lapse comes before
 * `enteredAt + KNIGHTS_STAGE_MAX_HOURS`, then closes the item (`escalateExpired`). An item enqueued with the default window
 * ends at exactly `enteredAt + KNIGHTS_STAGE_MAX_HOURS`; a custom shorter first window can be extended twice, so it gets one
 * more window as its bound. Knights' `closeUnservableItems` applies the same rule in SQL; change them together.
 */
export function knightsLatestStageEnd(enteredAt: Date, expiresAt: Date): Date {
  const entered = enteredAt.getTime();
  const expires = expiresAt.getTime();
  if (expires >= entered + KNIGHTS_STAGE_MAX_HOURS * HOUR_MS) return expiresAt;
  if (expires >= entered + KNIGHTS_STAGE_TTL_HOURS * HOUR_MS)
    return new Date(expires + KNIGHTS_STAGE_TTL_HOURS * HOUR_MS);
  return new Date(entered + (KNIGHTS_STAGE_MAX_HOURS + KNIGHTS_STAGE_TTL_HOURS) * HOUR_MS);
}

/** Why a Knight blocks an image: the original game's `NewOrderDamnedReason` names and labels, in its order. */
export const KNIGHTS_BLOCK_REASONS = [
  { value: 'InappropriateMinors', label: 'Inappropriate Minors' },
  { value: 'RealisticMinors', label: 'Realistic Minors' },
  { value: 'DepictsRealPerson', label: 'Depicts Real Person' },
  { value: 'Bestiality', label: 'Bestiality' },
  { value: 'Other', label: 'Other' },
] as const;

/** Why a player reports a yes/no question, in the order the picker lists them. Stored as `KnightsQuestionReport.reason`. */
export const KNIGHTS_REPORT_REASONS = [
  { value: 'image', label: 'Problem with the image' },
  { value: 'question', label: 'Problem with the question' },
] as const;

/** The block reasons about a possible minor: one report with either starts a review. */
export const KNIGHTS_MINOR_REASONS = ['InappropriateMinors', 'RealisticMinors'] as const;

export type KnightsReportReason = (typeof KNIGHTS_REPORT_REASONS)[number]['value'];

/** The reason whose majority also pulls the image. */
export const KNIGHTS_IMAGE_REPORT_REASON: KnightsReportReason = KNIGHTS_REPORT_REASONS[0].value;

export const isKnightsReportReason = (value: unknown): value is KnightsReportReason =>
  KNIGHTS_REPORT_REASONS.some((reason) => reason.value === value);

/**
 * The Knights v2 image sources switch, stored as JSON under `system:knights-v2-sources` in sysRedis.
 * The main app reads it to decide what to enqueue and the moderator app writes it, so the shape and the
 * reader live here: a field added on one side cannot drift from the other.
 */
export type KnightsSourcesConfig = {
  enabled: boolean;
  sfwRate: number;
  nsfwRate: number;
  /** Scan sampling pauses while more than this many Knight-stage rating items are open (yes/no questions do not count). Absent when not stored: read it with `knightsSourcesMaxOpen`. */
  maxOpen?: number;
  /** Share of yes/no questions Knights serves, 0 to 1 (0 turns them off). Absent when not stored: Knights then uses its built-in default. */
  yesNoShare?: number;
  /** Knights game tuning saved on the moderator Config page. Absent when nothing is stored. */
  game?: KnightsGameSettings;
  /** Paladins judge the moderator tag review queue as yes/no questions. Absent reads as off. */
  modTagReview?: boolean;
  /**
   * Restricted-review backlog items kept open for players at once; the main app's hourly drip job tops up to it.
   * Absent or 0 reads as off.
   */
  restrictedReviewDrip?: number;
};

const isFiniteNumber = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value);

/**
 * Each Knights game setting the moderator Config page can store, with the built-in `default` Knights uses while none is
 * stored. The `*Disabled` toggles are kill switches: true turns the feature off.
 */
export const KNIGHTS_GAME_SETTINGS = {
  hiddenCheckRate: {
    kind: 'number',
    default: 0.05,
    label: 'Skill check rate',
    range: 'from 0 to 1 (0 stops serving skill checks)',
    valid: (n: number) => n >= 0 && n <= 1,
  },
  hiddenCheckProbationShare: {
    kind: 'number',
    default: 0,
    label: 'Probation share',
    range: 'from 0 to 1 (0 serves no probation checks and pauses their promotion)',
    valid: (n: number) => n >= 0 && n <= 1,
  },
  skillCheckRetireFailureRate: {
    kind: 'number',
    default: 0.15,
    label: 'Retire on hard failures',
    range: 'from 0.05 to 1',
    valid: (n: number) => n >= 0.05 && n <= 1,
  },
  skillCheckRetireMissRate: {
    kind: 'number',
    default: 0.5,
    label: 'Retire on misses',
    range: 'from 0.05 to 1',
    valid: (n: number) => n >= 0.05 && n <= 1,
  },
  reportDailyCap: {
    kind: 'number',
    unit: 'count',
    default: 20,
    label: 'Image reports per player a day',
    range: 'a whole number from 0 to 1000 (0 turns Report off)',
    valid: (n: number) => Number.isInteger(n) && n >= 0 && n <= 1000,
  },
  imageReportThreshold: {
    kind: 'number',
    unit: 'count',
    default: 2,
    label: 'Reports that start a review',
    range: 'a whole number from 1 to 10',
    valid: (n: number) => Number.isInteger(n) && n >= 1 && n <= 10,
  },
  yesNoPlayerDefault: {
    kind: 'toggle',
    default: false,
    label: 'Questions for players who have not chosen',
  },
  apprenticeSmites: {
    kind: 'toggle',
    default: true,
    label: 'Acolyte wrong-answer smites',
  },
  shopDisabled: { kind: 'toggle', default: false, label: 'Shop' },
  conversionDisabled: {
    kind: 'toggle',
    default: false,
    label: 'Gold to Buzz conversion',
  },
  signalsDisabled: {
    kind: 'toggle',
    default: false,
    label: 'Live updates',
  },
  skillCheckServeJudged: {
    kind: 'toggle',
    default: false,
    label: 'Repeat checks and images already seen',
  },
  inquisitorQueue: {
    kind: 'toggle',
    default: false,
    label: 'In-game inquisitor queue',
  },
  restrictDownRating: {
    kind: 'toggle',
    default: true,
    label: 'Restrict down-ratings',
  },
} as const;

type GameSettingSpec = (typeof KNIGHTS_GAME_SETTINGS)[keyof typeof KNIGHTS_GAME_SETTINGS];

export type KnightsGameSettingKey = keyof typeof KNIGHTS_GAME_SETTINGS;

export type KnightsGameSettings = {
  -readonly [K in KnightsGameSettingKey]?: (typeof KNIGHTS_GAME_SETTINGS)[K]['kind'] extends 'toggle'
    ? boolean
    : number;
};

export const KNIGHTS_GAME_SETTING_KEYS = Object.keys(
  KNIGHTS_GAME_SETTINGS
) as KnightsGameSettingKey[];

/** Toggles are booleans; numbers must be finite and in the setting's range. Nothing is coerced. */
export function isValidKnightsGameSetting(key: KnightsGameSettingKey, value: unknown): boolean {
  const spec: GameSettingSpec = KNIGHTS_GAME_SETTINGS[key];
  return spec.kind === 'toggle'
    ? typeof value === 'boolean'
    : isFiniteNumber(value) && spec.valid(value);
}

/** Keeps the usable fields only; undefined when none is, so an absent `game` reads back absent. */
function readGame(value: unknown): KnightsGameSettings | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const stored = value as Record<string, unknown>;
  const game: Record<string, number | boolean> = {};
  for (const key of KNIGHTS_GAME_SETTING_KEYS)
    if (isValidKnightsGameSetting(key, stored[key])) game[key] = stored[key] as number | boolean;
  return Object.keys(game).length ? (game as KnightsGameSettings) : undefined;
}

/** The yes/no share Knights uses while the Config page stores none. */
export const KNIGHTS_YESNO_DEFAULT_SHARE = 0.7;

/** The rates used when the stored JSON omits one. Reading never turns a missing key on. */
export const KNIGHTS_SOURCES_DEFAULT_RATES = { sfwRate: 1, nsfwRate: 0.3 } as const;

export const KNIGHTS_SOURCES_DEFAULT_MAX_OPEN = 5000;
/** The highest open-item cap the moderator Config page accepts. */
export const KNIGHTS_SOURCES_MAX_OPEN_LIMIT = 1_000_000;

/** The highest restricted-review drip the moderator Config page accepts: one backlog call's limit. */
export const KNIGHTS_RESTRICTED_REVIEW_DRIP_LIMIT = 2000;

export const knightsSourcesMaxOpen = (config: KnightsSourcesConfig): number =>
  config.maxOpen ?? KNIGHTS_SOURCES_DEFAULT_MAX_OPEN;

const KNIGHTS_SOURCES_OFF: KnightsSourcesConfig = {
  enabled: false,
  ...KNIGHTS_SOURCES_DEFAULT_RATES,
};

const clampRate = (value: unknown, fallback: number) =>
  isFiniteNumber(value) ? Math.min(1, Math.max(0, value)) : fallback;

const readShare = (value: unknown) =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1
    ? value
    : undefined;

const readCap = (value: unknown) =>
  Number.isSafeInteger(value) && (value as number) >= 0 ? (value as number) : undefined;

/** `stored` is false for an absent or unreadable value, which reads as off. */
export function readKnightsSourcesConfig(raw: string | Buffer | null): {
  config: KnightsSourcesConfig;
  stored: boolean;
} {
  const off = { config: KNIGHTS_SOURCES_OFF, stored: false };
  if (raw == null) return off;
  try {
    const parsed = JSON.parse(Buffer.isBuffer(raw) ? raw.toString('utf8') : raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return off;
    const config = parsed as Record<string, unknown>;
    const maxOpen = readCap(config.maxOpen);
    const yesNoShare = readShare(config.yesNoShare);
    const game = readGame(config.game);
    const modTagReview = typeof config.modTagReview === 'boolean' ? config.modTagReview : undefined;
    const drip = readCap(config.restrictedReviewDrip);
    const restrictedReviewDrip =
      drip !== undefined && drip <= KNIGHTS_RESTRICTED_REVIEW_DRIP_LIMIT ? drip : undefined;
    return {
      stored: true,
      config: {
        enabled: config.enabled === true,
        sfwRate: clampRate(config.sfwRate, KNIGHTS_SOURCES_DEFAULT_RATES.sfwRate),
        nsfwRate: clampRate(config.nsfwRate, KNIGHTS_SOURCES_DEFAULT_RATES.nsfwRate),
        // Left out when not stored, so the moderator page's three-field shape reads back unchanged.
        ...(maxOpen === undefined ? {} : { maxOpen }),
        ...(yesNoShare === undefined ? {} : { yesNoShare }),
        ...(game === undefined ? {} : { game }),
        ...(modTagReview === undefined ? {} : { modTagReview }),
        ...(restrictedReviewDrip === undefined ? {} : { restrictedReviewDrip }),
      },
    };
  } catch {
    return off;
  }
}

export function parseKnightsSourcesConfig(raw: string | Buffer | null): KnightsSourcesConfig {
  return readKnightsSourcesConfig(raw).config;
}
