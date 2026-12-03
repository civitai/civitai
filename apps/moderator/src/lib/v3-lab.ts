export const V3_LAB_LIMITS = {
  perRun: 10,
  perModeratorPerHour: 100,
  globalPerDay: 500,
} as const;

/** The one wording for every id the Lab will not score, whatever the reason. A reason would tell the
 *  operator which images are held, and why. */
export const NOT_AVAILABLE = 'Not available for this image.';

/** What the Lab shows beside V3 for one image. Every field is a level, a flag or a short label. */
export type LabContext = {
  /** V1's rating: the image's current nsfwLevel bitflag. */
  v1NsfwLevel: number;
  /** A moderator locked the level, so V1's value is a mod ruling. */
  modLocked: boolean;
  /** The V2 shadow rater's axes, 0-4; null when it has not rated the image. */
  v2: { sexual: number | null; violence: number | null; moderator: boolean } | null;
  /** The Knights' settled answer on the nsfw-level question, if any. */
  knights: string | null;
};

export type LabScore =
  | { imageId: number; state: 'scored'; probs: Record<string, number>; context: LabContext | null }
  /** Submitted, but no usable embedding came back. */
  | { imageId: number; state: 'failed' }
  /** Not submitted: the breaker tripped or the batch stopped partway. */
  | { imageId: number; state: 'skipped' };
