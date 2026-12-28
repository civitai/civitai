import { NsfwLevel } from '~/server/common/enums';
import { sfwBrowsingLevelsFlag } from '~/shared/constants/browsingLevel.constants';
import { TagSource } from '~/shared/utils/prisma/enums';
import { isMinorRestrictedLevel } from '@civitai/shared/minor-content-gate';
import { IMAGE_TAGGER_SOURCES, normalizeScanTagName } from '@civitai/shared/scan-tag-names';
import { styleTags, tagsNeedingReview } from '~/libs/tags';

const tagCombos: ComputedTagCombo[] = [
  {
    tag: 'nudity',
    qualifiers: [
      'nude',
      'completely nude',
      'penis',
      'pussy',
      'cleft of venus',
      'vagina',
      'testicles',
      'bottomless + ass',
      'female pubic hair',
      'male pubic hair',
      'colored skin + clothes lift',
      'anus',
    ],
    sources: [TagSource.WD14],
  },
  {
    tag: 'male',
    qualifiers: [
      'male focus',
      '1boy',
      '2boys',
      '3boys',
      '4boys',
      '5boys',
      '6+boys',
      'multiple boys',
    ],
    sources: [TagSource.WD14],
  },
  {
    tag: 'graphic male nudity',
    qualifiers: ['nudity + male'],
    sources: [TagSource.WD14],
  },
  {
    tag: 'female',
    qualifiers: [
      'female focus',
      '1girl',
      '2girls',
      '3girls',
      '4girls',
      '5girls',
      '6+girls',
      'multiple girls',
    ],
    sources: [TagSource.WD14],
  },
  {
    tag: 'child',
    qualifiers: ['male child', 'female child'],
  },
  {
    tag: 'graphic female nudity',
    qualifiers: ['nudity + female'],
    sources: [TagSource.WD14],
  },
  // {
  //   tag: 'illustrated explicit nudity',
  //   qualifiers: ['nudity + !realistic'],
  //   sources: [TagSource.WD14],
  // },
  {
    tag: 'adult toys',
    qualifiers: ['dildo', 'sex toy'],
    sources: [TagSource.WD14],
  },
  {
    tag: 'partial nudity',
    qualifiers: [
      '!nudity',
      'topless',
      'nipples + female',
      'covered nipples + see-through + female',
      'underboob',
      'sideboob',
      'areola slip',
      'pelvic curtain',
      'topless male',
      'no bra + (wet clothes|see-through) + female',
      'naked towel + wet',
      'see-through + no panties',
      'pubic hair',
      'exposed buttocks or anus + from behind',
      'pants pull + no panties',
      // 'bulge',
      // 'cameltoe',
    ],
    sources: [TagSource.WD14],
  },
  {
    tag: 'sexual activity',
    qualifiers: [
      'sex',
      'group sex',
      'clothed sex',
      'tentacle sex',
      'restrained + tentacles + blush',
      'gangbang',
      'handjob',
      'double handjob',
      'footjob',
      'breast sucking',
      'anal',
      'vaginal',
      'paizuri',
      'fellatio',
      'cunnilingus',
      'oralsex machine',
      'cum on body',
      'cum on breasts',
      'cum in mouth',
      'cum on tongue',
      'cum on clothes',
      'cum',
      'female masturbation',
      'masturbation',
      'fingering',
      'ejaculation',
      'erection + !(erection under clothes)',
      'male mastuerbation',
      '(kiss|french kiss) + (nudity|partial nudity)',
      'breast grab',
      'female ejaculation',
      'pussy juice',
    ],
    sources: [TagSource.WD14],
  },
  {
    tag: 'underwear',
    qualifiers: [
      'panties',
      'bra',
      'lingerie',
      'leotard',
      'bikini',
      'swimsuit',
      'underwear only',
      'fundoshi',
      'bikini armor',
      'panties under pantyhose',
      'pasties',
      'sports bra',
      'covered navel + (leotard)',
    ],
    sources: [TagSource.WD14],
    temp: true,
  },
  {
    tag: 'female swimwear or underwear',
    qualifiers: ['underwear + female'],
    sources: [TagSource.WD14],
  },
  {
    tag: 'male swimwear or underwear',
    qualifiers: ['underwear + male'],
    sources: [TagSource.WD14],
  },
  {
    tag: 'barechested male',
    qualifiers: ['topless male', 'bare pectorals', 'pectorals + nipples'],
    sources: [TagSource.WD14],
  },
  {
    tag: 'revealing clothes',
    qualifiers: [
      '!nudity',
      '!partial nudity',
      '!underwear',
      'skin tight + navel',
      'miniskirt',
      '(cleavage|covered nipples) + (large breasts|huge breasts|large_breasts|huge_breasts)',
      'navel + midriff',
      'navel + thighs',
      'midriff + thighs',
      'short shorts',
      'tight pants + (looking back|from behind)',
      'no bra + (open clothes|covered nipples) + female',
      'pantylines',
      'cameltoe',
      'bulge',
    ],
    sources: [TagSource.WD14],
  },
  {
    tag: 'sexual situations',
    qualifiers: [
      '!sexual activity',
      'undressing',
      'downblouse + tongue out',
      'ass focus',
      'pee',
      'peeing',
      'boob grab|breast grab',
      'face to breasts',
      'ball gag',
      'bdsm',
      'ass grab',
      'breast press',
      'grabbing own breast',
      'oral invitation',
      'erection under clothes',
      'lying + on back + legs up',
      'clothes pull',
    ],
    sources: [TagSource.WD14],
  },

  // Old rekognition combos
  {
    tag: 'underwear',
    qualifiers: [
      '!dress',
      '!nudity',
      '!illustrated explicit nudity',
      '!partial nudity',
      '!sexual activity',
      '!graphic female nudity',
      '!graphic male nudity',
      'swimwear',
      'lingerie',
      'bikini',
    ],
    temp: true,
    sources: [TagSource.Rekognition],
  },
  {
    tag: 'female swimwear or underwear',
    qualifiers: ['female + underwear'],
    sources: [TagSource.Rekognition],
  },
  {
    tag: 'male swimwear or underwear',
    qualifiers: ['male + underwear'],
    sources: [TagSource.Rekognition],
  },
  {
    tag: 'partial nudity',
    qualifiers: ['!nudity', 'exposed buttocks or anus + from behind'],
    sources: [TagSource.WD14, TagSource.Rekognition],
  },
];

export function getComputedTags(tags: string[], source: TagSource): string[] {
  const computedTags = new Set(tags);
  const tempTags = new Set<string>();
  const permTags = new Set<string>();

  const applicableCombos = tagCombos.filter((x) => !x.sources || x.sources.includes(source));

  for (const { tag, qualifiers, temp } of applicableCombos) {
    temp ? tempTags.add(tag) : permTags.add(tag);
    if (computedTags.has(tag)) continue;
    for (const qualifier of qualifiers) {
      const result = hasQualifiers(computedTags, qualifier);
      if (result === 'excluded') break;
      if (result === 'pass') {
        computedTags.add(tag);
        break;
      }
    }
  }

  for (const tag of tempTags) {
    if (!permTags.has(tag)) computedTags.delete(tag);
  }

  return [...computedTags].filter((x) => !tags.includes(x));
}

type QualifierResult = 'excluded' | 'fail' | 'pass';
function hasQualifiers(toCheck: Set<string>, qualifier: string): QualifierResult {
  const parts = qualifier.split(' + ').map((x) => x.trim());
  for (const part of parts) {
    const notHave = part.startsWith('!');
    const tagGroup = part.replace(/!|\(|\)/g, '');
    const tags = tagGroup.split('|');

    let hasPart = false;
    for (const tag of tags) {
      if (notHave && toCheck.has(tag)) {
        if (parts.length === 1) return 'excluded';
        return 'fail';
      }
      if (toCheck.has(tag)) {
        hasPart = true;
        break;
      }
    }
    if (!hasPart) return 'fail';
  }

  return 'pass';
}

type ComputedTagCombo = {
  tag: string;
  qualifiers: string[];
  temp?: boolean;
  sources?: TagSource[];
};

type TagForReview<T = { name: string; confidence: number }> = {
  condition: (tag: T, ctx: { nsfwLevel: NsfwLevel; tags: T[] }) => boolean;
  tags: string[];
};
const tagsForReview: TagForReview[] = [
  {
    condition: (tag, { nsfwLevel }) =>
      tag.name === 'unconscious' && sfwBrowsingLevelsFlag < nsfwLevel,
    tags: ['unconscious'],
  },
  {
    condition: (tag, ctx) => tag.name === 'bestiality' && ctx.tags.some((t) => t.name === 'animal'),
    tags: ['bestiality'],
  },
];

export function getConditionalTagsForReview<T extends { name: string; confidence: number }>(
  tags: T[],
  nsfwLevel: NsfwLevel
) {
  const toReview: T[] = [];
  for (const tag of tags) {
    const match = tagsForReview.find(({ condition }) => condition(tag, { tags, nsfwLevel }));
    if (match) toReview.push(...tags.filter((tag) => match.tags.includes(tag.name)));
  }
  return toReview;
}

type ScanTag = { name: string; source: TagSource };
const imageTaggerSources: readonly TagSource[] = IMAGE_TAGGER_SOURCES;

export const isMinorTagName = (name: string) => tagsNeedingReview.includes(name.toLowerCase());
/** An unrated scan (level 0) is not counted as minor-restricted here. */
export const isMinorRestrictedScanLevel = (level: number) =>
  level !== 0 && isMinorRestrictedLevel(level);

/**
 * Whether a scan's tags send the image to minor review. An adult tag never does; rated R and
 * above, a minor tag does.
 * Below R, the image tagger's tags are matched against `signalTags`. The earlier style rule decides
 * instead when the list is empty or unreadable, the scan is unrated or has no image tagger output,
 * or the prompt adds a minor tag the image tagger did not produce.
 */
export function scanTagsNeedMinorReview({
  imageTags,
  promptTags,
  checkedLevel,
  signalTags,
}: {
  /** The scan's stored automated tags. */
  imageTags: ScanTag[];
  /** Tags derived from the prompt that the image's own tags lack. */
  promptTags: ScanTag[];
  checkedLevel: number;
  /** `null` when the list could not be read. */
  signalTags: string[] | null;
}): boolean {
  const tags = [...imageTags, ...promptTags];
  const isMinorTag = (tag: ScanTag) => isMinorTagName(tag.name);
  if (!tags.some(isMinorTag) || tags.some((tag) => tag.name === 'adult')) return false;
  if (isMinorRestrictedScanLevel(checkedLevel)) return true;

  const signalsRead =
    checkedLevel !== 0 &&
    !!signalTags?.length &&
    imageTags.some((tag) => imageTaggerSources.includes(tag.source)) &&
    !promptTags.some(isMinorTag);
  if (!signalsRead) return !tags.some((tag) => styleTags.includes(tag.name));

  const signals = new Set(signalTags.map(normalizeScanTagName));
  return imageTags.some((tag) => signals.has(normalizeScanTagName(tag.name)));
}

/** The age classifier's verdict on one image or video frame. */
export type AgeVerdict = {
  /** `ran`: a verdict to act on. `no-person`: nothing to judge. `unknown`: skipped, failed or absent. */
  state: 'ran' | 'no-person' | 'unknown';
  skipReason: string | null;
  minor: boolean;
  child: boolean;
  personCount: number;
};

/** Codes for the scan audit row. */
export const MINOR_DECISION_ROUTE = {
  none: 'md_r0',
  review: 'md_r1',
  noHold: 'md_r2',
  ruled: 'md_r3',
} as const;
export const MINOR_DECISION_SOURCE = {
  none: 'md_s0',
  model: 'md_s1',
  explicitTag: 'md_s2',
  tagFallback: 'md_s3',
} as const;
export const MINOR_EXPLICIT_ORIGIN = { stored: 'md_x1', prompt: 'md_x2', both: 'md_x3' } as const;
export const MINOR_EXPLICIT_SET = { includesExisting: 'md_e0', newOnly: 'md_e1' } as const;

const BELOW_R_STILL_HOLD = false;

export type MinorDecision = {
  minor: boolean;
  review: boolean;
  route: (typeof MINOR_DECISION_ROUTE)[keyof typeof MINOR_DECISION_ROUTE];
  source: (typeof MINOR_DECISION_SOURCE)[keyof typeof MINOR_DECISION_SOURCE];
  flaggedFrames: number;
  tagFallback: boolean;
};

/** An explicit-tag hit, for measurement only. `newOnly`: no hit tag already sets minor by name. */
export type MinorExplicitHit = { stored: boolean; prompt: boolean; newOnly: boolean };

export const SCAN_REVIEW_FLAGS = ['csam', 'minor', 'child'] as const;
export type ScanReviewFlag = (typeof SCAN_REVIEW_FLAGS)[number];

/** The flags the scan set on one image or video frame. */
export type ScanFrameFlags = {
  flags: ScanReviewFlag[];
  /** Whether the scan read this frame as realistic; null when it gave no reading. */
  realistic: boolean | null;
};

/** `flags`: what matched. Empty when a flagged frame had no realism reading, so nothing could match. */
export type RealisticFlagMatch = { flags: ScanReviewFlag[] };

/**
 * The flags set on a realistic frame of an image or video rated X or above. A frame's flags count
 * only with that frame's own realism reading. Undefined when the rule has nothing to say.
 */
export function readRealisticFlagMatch({
  frames,
  level,
}: {
  frames: ScanFrameFlags[];
  /** The rating the media ends up with: a locked one, else the scan's, at least a judge's minimum. */
  level: number;
}): RealisticFlagMatch | undefined {
  if (level < NsfwLevel.X) return;
  const flagged = frames.filter((frame) => frame.flags.length > 0);
  const flags = SCAN_REVIEW_FLAGS.filter((flag) =>
    flagged.some((frame) => frame.realistic && frame.flags.includes(flag))
  );
  if (flags.length || flagged.some((frame) => frame.realistic === null)) return { flags };
}

/** Codes for the realistic-flag rule's audit row. */
export const REALISTIC_FLAG_ROUTE = { matched: 'md_f1', unread: 'md_f0' } as const;

/** What a scan's minor decision recorded, for its audit rows. */
export type MinorAuditDecision = {
  record: MinorDecision;
  tagRuleMinor: boolean;
  explicit?: MinorExplicitHit;
  /** `applied`: a flag matched, the rule was on and no standing ruling stopped it. */
  realisticFlags?: RealisticFlagMatch & { applied: boolean };
};

/**
 * A scan's minor decision: whether to mark the image minor and send it to review. Off, `tagRule`
 * decides; `record` is what on would decide, kept so the audit can count it.
 */
export function decideMinor({
  on,
  ageFrames,
  explicitTagHit,
  tagRule,
  checkedLevel,
  isVideo,
  standingClearRuling,
}: {
  on: boolean;
  /** One verdict per frame; empty when the scan carried none. */
  ageFrames: AgeVerdict[];
  explicitTagHit: boolean;
  tagRule: { minor: boolean; review: boolean };
  checkedLevel: number;
  isVideo: boolean;
  /** Read only when on. */
  standingClearRuling: boolean;
}): { minor: boolean; review: boolean; record: MinorDecision } {
  const flaggedFrames = ageFrames.filter((f) => f.state === 'ran' && (f.minor || f.child)).length;
  const modelHit = flaggedFrames > 0;
  const unknown = !modelHit && (!ageFrames.length || ageFrames.some((f) => f.state === 'unknown'));
  const fallback = unknown && tagRule.minor;
  const minor = modelHit || explicitTagHit || fallback;
  const review =
    (minor && (isMinorRestrictedScanLevel(checkedLevel) || isVideo || BELOW_R_STILL_HOLD)) ||
    (unknown && tagRule.review);
  const source = modelHit
    ? MINOR_DECISION_SOURCE.model
    : explicitTagHit
    ? MINOR_DECISION_SOURCE.explicitTag
    : fallback
    ? MINOR_DECISION_SOURCE.tagFallback
    : MINOR_DECISION_SOURCE.none;
  const route = review
    ? MINOR_DECISION_ROUTE.review
    : minor
    ? MINOR_DECISION_ROUTE.noHold
    : MINOR_DECISION_ROUTE.none;
  const shadow: MinorDecision = {
    minor,
    review,
    route,
    source,
    flaggedFrames,
    tagFallback: fallback,
  };

  if (!on) return { ...tagRule, record: shadow };
  if (standingClearRuling)
    return {
      minor: false,
      review: false,
      record: { ...shadow, minor: false, review: false, route: MINOR_DECISION_ROUTE.ruled },
    };
  return { minor, review, record: shadow };
}
