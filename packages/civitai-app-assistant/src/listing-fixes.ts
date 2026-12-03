import { GENERATE_APP_COVER } from './cover';
import { CAPTURE_APP_SCREENSHOTS, SET_APP_ICON } from './listing-media';
import { PUBLISH_APP_SOURCE } from './source-publish';
import { UPDATE_LISTING_TEXT } from './listing-text';

/**
 * What App Assistant can do about each store-listing problem civitai reports (`computeListingProblems`
 * in civitai's `listing-problems.ts`), keyed by the problem's `code`. The ONE place this is decided:
 * the reply after a submit (`submittedListingNote`) and `get_review_feedback`'s listing problems both
 * read it, so they cannot disagree. civitai's `ListingProblemCode` must equal
 * {@link LISTING_PROBLEM_CODES}: `assistantSubmit.ts` fails the typecheck when they differ.
 *
 * Each problem is fixed one of four ways:
 * - `tool`: an Assistant tool fixes it (it may still only OFFER, as `generate_app_cover` does);
 * - `manifest`: a key in `block.manifest.json`, then report_ready and a new submit_for_review;
 * - `needs_user`: nothing the assistant has reaches it, so it tells the user exactly what to do;
 * - `wait`: it clears by itself.
 *
 * A new tool that fixes one (an icon or screenshot tool, say) changes only its entry here to `tool`.
 */
export const LISTING_PROBLEM_CODES = [
  'missing-icon',
  'missing-cover',
  'no-screenshots',
  'empty-description',
  'empty-tagline',
  'empty-category',
  'blocked-media',
  'scanning-media',
  'hidden-mature-rating',
  'sfw-slot-mature',
  'no-source-repo',
  'no-issue-tracker',
] as const;
export type ListingProblemCode = (typeof LISTING_PROBLEM_CODES)[number];

export type ListingFix =
  | { by: 'tool'; tool: string; how: string }
  | { by: 'manifest'; key: string; how: string }
  | { by: 'needs_user'; how: string }
  | { by: 'wait'; how: string };

/**
 * Where the user changes a listing's images themselves. Each fix's text is short: the reply after a
 * submit lists them in its instructions, which the chat cuts at 4,000 characters.
 */
export const LISTING_MEDIA_PLACE = 'the listing’s Media tab (via /apps/build)';

/**
 * A manifest key reaches an on-site listing only when a moderator APPROVES a version carrying it
 * (civitai's approve re-syncs the copy); a new submit replaces the user's own version still waiting for review.
 */
/**
 * The listing's text and links are those manifest keys, set through `update_listing_text`'s card: the
 * user's press writes block.manifest.json, and the listing gets them on the next approved version.
 */
const listingText = (what: string): ListingFix => ({
  by: 'tool',
  tool: UPDATE_LISTING_TEXT,
  how: `Offer ${what} with ${UPDATE_LISTING_TEXT}; the listing gets it when a version with it is approved.`,
});

export const LISTING_FIXES: Readonly<Record<ListingProblemCode, ListingFix>> = {
  'missing-icon': {
    by: 'tool',
    tool: SET_APP_ICON,
    how: `Offer one with ${SET_APP_ICON} (a free crop of the cover, or generated).`,
  },
  'missing-cover': {
    by: 'tool',
    tool: GENERATE_APP_COVER,
    how: `Offer one with ${GENERATE_APP_COVER} (price shown; the user’s press pays).`,
  },
  'no-screenshots': {
    by: 'tool',
    tool: CAPTURE_APP_SCREENSHOTS,
    how: `Offer them with ${CAPTURE_APP_SCREENSHOTS} (free; the user picks).`,
  },
  'empty-description': listingText('a description'),
  'empty-tagline': listingText('a tagline'),
  'empty-category': listingText('a category'),
  'blocked-media': {
    by: 'needs_user',
    how: `The user replaces the blocked image on ${LISTING_MEDIA_PLACE} (a cover also with ${GENERATE_APP_COVER}).`,
  },
  'scanning-media': {
    by: 'wait',
    how: 'Nothing to do: it clears once the image is checked.',
  },
  'hidden-mature-rating': {
    by: 'needs_user',
    how: `An image rated above the app’s rating hides it from the SFW store; the user replaces it on ${LISTING_MEDIA_PLACE}.`,
  },
  'sfw-slot-mature': {
    by: 'needs_user',
    how: `The user replaces the icon or cover with one within the listing’s rating on ${LISTING_MEDIA_PLACE}.`,
  },
  // SOURCE_PUBLISH_RULE's terms: offered with ask_choice, and only once the app is live. Where the
  // listing's status is known not approved, listingFixOf gives SOURCE_AFTER_APPROVAL_FIX instead.
  'no-source-repo': {
    by: 'tool',
    tool: PUBLISH_APP_SOURCE,
    how: `Only once the listing is approved (check get_review_feedback): offer to publish its source; if picked, ${PUBLISH_APP_SOURCE} public: true.`,
  },
  'no-issue-tracker': listingText('an issue tracker link'),
};

/** `code` as a known problem code, or null. */
export function listingProblemCodeOf(code: unknown): ListingProblemCode | null {
  return typeof code === 'string' && (LISTING_PROBLEM_CODES as readonly string[]).includes(code)
    ? (code as ListingProblemCode)
    : null;
}

/**
 * `no-source-repo`'s fix for a listing known NOT to be approved: civitai refuses to publish the
 * source of an app that is not live, so there is nothing to offer yet.
 */
export const SOURCE_AFTER_APPROVAL_FIX: ListingFix = {
  by: 'wait',
  how: 'Publishing its source becomes available once the app is approved; do not offer it before.',
};

/**
 * The fix for `code`; null for a code this build does not know (a newer civitai's). `approved`: whether
 * the listing is approved (`sourcePublishAllowed`), or null when the caller does not know.
 */
export function listingFixOf(code: unknown, approved: boolean | null = null): ListingFix | null {
  const known = listingProblemCodeOf(code);
  if (!known) return null;
  if (known === 'no-source-repo' && approved === false) return SOURCE_AFTER_APPROVAL_FIX;
  return LISTING_FIXES[known];
}

/** One listing problem as the assistant reads it: what it is, whether it blocks, and its fix. */
export interface ListingProblemForModel {
  code: string;
  label: string;
  blocking: boolean;
  /** `null` for a code this build does not know: explain the label instead. */
  fix: ListingFix | null;
}

/**
 * `problems` (civitai's `{ code, label, blocking }`) with each one's fix, blocking ones first.
 * `approved` as {@link listingFixOf}'s.
 */
export function withListingFixes(
  problems: readonly { code?: string | null; label: string; blocking: boolean }[],
  approved: boolean | null = null
): ListingProblemForModel[] {
  const out = problems.map((p) => ({
    code: p.code ?? '',
    label: p.label,
    blocking: p.blocking,
    fix: listingFixOf(p.code, approved),
  }));
  return [...out.filter((p) => p.blocking), ...out.filter((p) => !p.blocking)];
}

/**
 * What the page holds after the user's press on Submit for review sent the app (the submit route's
 * `listing`), for the next reply. Codes only, never the route's free text: the runner gets it from
 * the page (`pageState`), so it carries nothing the page could word. A type, not an interface, so
 * it is page state's JSON (`RunPageState`).
 */
export type SubmittedListing = {
  app: string;
  version: string;
  /** Approval waits on the listing's floor (icon and cover). */
  approvalBlocked: boolean;
  problems: { code: ListingProblemCode; blocking: boolean }[];
};

const MAX_VERSION = 64;

/** `value` as a {@link SubmittedListing}, or null: unknown codes are dropped, anything else malformed is null. */
export function submittedListingOf(value: unknown): SubmittedListing | null {
  if (!value || typeof value !== 'object') return null;
  const v = value as Record<string, unknown>;
  if (typeof v.app !== 'string' || !v.app || v.app.length > 200) return null;
  if (typeof v.version !== 'string' || !v.version || v.version.length > MAX_VERSION) return null;
  if (!Array.isArray(v.problems)) return null;
  const seen = new Set<string>();
  const problems: SubmittedListing['problems'] = [];
  for (const p of v.problems.slice(0, LISTING_PROBLEM_CODES.length * 2)) {
    const code = listingProblemCodeOf((p as { code?: unknown } | null)?.code);
    if (!code || seen.has(code)) continue;
    seen.add(code);
    problems.push({ code, blocking: (p as { blocking?: unknown }).blocking === true });
  }
  return { app: v.app, version: v.version, approvalBlocked: v.approvalBlocked === true, problems };
}

/**
 * What the reply after a submit is told (in its instructions): the app was sent, and what its store
 * listing still lacks, each with its fix; or that nothing is left to fix.
 */
export function submittedListingNote(submitted: SubmittedListing): string {
  const open = [
    ...submitted.problems.filter((p) => p.blocking),
    ...submitted.problems.filter((p) => !p.blocking),
  ].filter((p) => LISTING_FIXES[p.code].by !== 'wait');
  const head = `The user submitted ${submitted.app} ${submitted.version} for review (no new submit until it is reviewed).`;
  if (!open.length) return `${head} Its store listing has nothing left to fix.`;
  // What to do with these is the system prompt's (LISTING_FIX_RULE): here, only the data.
  const lines = open.map((p) => {
    const fix = LISTING_FIXES[p.code];
    const by = fix.by === 'tool' ? fix.tool : fix.by;
    return `- ${p.code}${p.blocking ? ' (blocking)' : ''} [${by}]: ${fix.how}`;
  });
  return [`${head} Its store listing still needs:`, ...lines].join('\n');
}
