import { z } from 'zod';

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

/** What one run shows. `stopped` and `rejected` speak only for ids still shown. */
export type LabRunView = {
  headSha: string;
  classes: string[];
  scores: LabScore[];
  refused: number[];
  /** Some shown ids were not submitted because the batch stopped. */
  stopped: boolean;
  /** The orchestrator refused a shown id's submit, which stopped the batch. */
  rejected: boolean;
  /** The V1/V2/Knights read failed; the scores stand without it. */
  contextFailed: boolean;
};

export const EMPTY_DISAGREEMENTS: DisagreementPage = { rows: [], more: false, capped: false };

export const V3_LAB_PATH = '/images/v3-lab';
/** Running AND browsing: the page path alone reaches neither. */
export const V3_LAB_RUN = 'image.v3Lab.run';
export const DAY_OPTIONS = [7, 14, 30, 90] as const;
export const DEFAULT_DAYS = 14;
export const PAGE_SIZE = 50;

// Query params are hand-editable: anything unrecognised degrades to the default, never a 500.
export const browseSchema = z.object({
  days: z.coerce
    .number()
    .int()
    .refine((n) => (DAY_OPTIONS as readonly number[]).includes(n))
    .catch(DEFAULT_DAYS),
  /** `<head>@<sha>`; empty = the newest image sourceRef in the window (resolved by the page load). */
  ref: z.string().max(200).catch(''),
  /** Empty = every surface. */
  surface: z.string().max(64).catch(''),
  page: z.coerce.number().int().min(1).max(10_000).catch(1),
});
export type Browse = z.infer<typeof browseSchema>;

/** What the window holds, for the filter pickers. Names only, no counts. */
export type BrowseOptions = {
  refs: string[];
  surfaces: string[];
  ref: string | null;
  /** The surface the panels show; '' = every surface. */
  surface: string;
};
export type DailyRow = { day: string; predicted: number; compared: number; agreed: number };
/** One cell of V1 × V3: how many predictions had this pair. */
export type AgreementCell = { v1: string; v3: string; count: number };
/** One page of the list. `capped`: reading stopped at its limit, so older rows exist unread. */
export type DisagreementPage = { rows: DisagreementRow[]; more: boolean; capped: boolean };
export type DisagreementRow = {
  imageId: number;
  question: string;
  surface: string;
  v1: string;
  v3: string;
  confidence: number;
  createdAt: string;
};
