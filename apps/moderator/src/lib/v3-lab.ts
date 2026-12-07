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

/** One pasted source: a Civitai image (a link or a bare id), or an https link to an image elsewhere. */
export type LabSource = { kind: 'civitai'; imageId: number } | { kind: 'url'; url: string };

const IMAGE_LINK =
  /^(?:https?:\/\/)?(?:www\.)?civitai\.(?:com|red|green)\/images\/(\d{1,10})(?:[/?#]|$)/i;
const CIVITAI_HOST = /(?:^|\.)(?:civitai\.(?:com|red|green|blue)|civit\.ai|civitaic\.com)$/i;
export const isCivitaiHost = (host: string) => CIVITAI_HOST.test(host.replace(/\.$/, ''));

/** What the page shows for a source: the id, or the link as pasted. */
export const sourceLabel = (s: LabSource) => (s.kind === 'civitai' ? String(s.imageId) : s.url);

/**
 * The sources in a paste, de-duplicated in order, or what is wrong with it. A link to any other page
 * on a Civitai host is refused rather than fetched: a Civitai image is scored by its id.
 */
export function parseSources(raw: string, max: number): LabSource[] | string {
  const out = new Map<string, LabSource>();
  for (const token of raw.split(/\s+/).flatMap((t) => (/^https?:/i.test(t) ? [t] : t.split(',')))) {
    if (!token) continue;
    const link = IMAGE_LINK.exec(token);
    let source: LabSource | null = null;
    if (/^\d{1,10}$/.test(token) || link)
      source = { kind: 'civitai', imageId: Number(link?.[1] ?? token) };
    else if (token.length <= 2000) {
      try {
        const url = new URL(token);
        if (url.protocol === 'https:' && !isCivitaiHost(url.hostname))
          source = { kind: 'url', url: url.href };
      } catch {
        // falls through to the error below
      }
    }
    if (!source) return `Not an image link or an image id: ${token.slice(0, 80)}`;
    out.set(sourceLabel(source), source);
  }
  if (!out.size) return 'Paste at least one image.';
  return out.size > max ? `Paste at most ${max} images at a time.` : [...out.values()];
}

/** One loaded head, as the page lists it. `shadowShas`: the shas the producers of this head run, none
 *  when no producer writes it, null when they could not be read. `inShadow`: they run exactly its sha. */
export type LabHeadView = {
  name: string;
  question: string;
  status: 'live' | 'pending';
  sha: string;
  shadowShas: string[] | null;
  inShadow: boolean;
};

/** Said in words every way: a missing "in shadow" tag is not something a moderator notices. */
export const shadowLabel = (h: LabHeadView) => {
  if (h.inShadow) return 'in shadow';
  if (!h.shadowShas) return 'not in shadow · producers unread';
  const other = h.shadowShas.filter((s) => s !== h.sha);
  return other.length ? `not in shadow · sha ${other.join(', ')}` : 'not in shadow · no producer';
};

/** One head's reading of one image. `probs` is null for a pending head and for a withheld chip. */
export type LabChip = {
  name: string;
  probs: Record<string, number> | null;
  top: string | null;
  withheld: boolean;
};

type ScoreBase = { label: string; imageId: number | null };
export type LabScore =
  | (ScoreBase & { state: 'scored'; chips: LabChip[]; context: LabContext | null })
  /** Submitted, but no usable embedding came back. */
  | (ScoreBase & { state: 'failed' })
  /** Not submitted: the breaker tripped or the batch stopped partway. */
  | (ScoreBase & { state: 'skipped' })
  /** A link that could not be fetched as an image from a public host. Nothing was submitted. */
  | (ScoreBase & { state: 'unfetchable' });

/** What one run shows. `stopped` and `rejected` speak only for sources still shown. */
export type LabRunView = {
  heads: LabHeadView[];
  scores: LabScore[];
  /** Labels of the sources refused, in paste order. */
  refused: string[];
  /** Some shown sources were not submitted because the batch stopped. */
  stopped: boolean;
  /** The orchestrator refused a shown source's submit, which stopped the batch. */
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
  /** Predictions exist in the window only for heads the Lab may not show. */
  hiddenOnly: boolean;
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
