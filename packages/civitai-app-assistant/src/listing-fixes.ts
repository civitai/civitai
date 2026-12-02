import { GENERATE_APP_COVER } from './cover';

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

/** Where the user changes a listing's images themselves. */
export const LISTING_MEDIA_PLACE =
  'the Media tab of the app’s listing (open the app from /apps/build and edit its listing)';

const manifest = (key: string, what: string): ListingFix => ({
  by: 'manifest',
  key,
  how: `Set "${key}" (${what}) in block.manifest.json, pass report_ready, then offer submit_for_review again: the listing takes it from the next submission.`,
});

export const LISTING_FIXES: Readonly<Record<ListingProblemCode, ListingFix>> = {
  'missing-icon': {
    by: 'needs_user',
    how: `Ask the user to upload a square icon on ${LISTING_MEDIA_PLACE}.`,
  },
  'missing-cover': {
    by: 'tool',
    tool: GENERATE_APP_COVER,
    how: `Offer a cover with ${GENERATE_APP_COVER}: it shows the user the price and a button, and only their press makes it.`,
  },
  'no-screenshots': {
    by: 'needs_user',
    how: `Ask the user to add screenshots of the app on ${LISTING_MEDIA_PLACE}.`,
  },
  'empty-description': manifest('description', 'a few sentences on what the app does'),
  'empty-tagline': manifest('tagline', 'one short line'),
  'empty-category': manifest('category', 'the store category'),
  'blocked-media': {
    by: 'needs_user',
    how: `Ask the user to replace the blocked image on ${LISTING_MEDIA_PLACE}; a blocked cover can also be replaced with ${GENERATE_APP_COVER}.`,
  },
  'scanning-media': {
    by: 'wait',
    how: 'Nothing to do: the image is still being checked and this clears by itself.',
  },
  'hidden-mature-rating': {
    by: 'needs_user',
    how: `Tell the user an image rated above the app’s rating hides it from the SFW store; they replace it on ${LISTING_MEDIA_PLACE}.`,
  },
  'sfw-slot-mature': {
    by: 'needs_user',
    how: `Ask the user to replace the icon or cover with an image within the listing’s rating on ${LISTING_MEDIA_PLACE}.`,
  },
  'no-source-repo': manifest('repository', 'the URL of the app’s public source code'),
  'no-issue-tracker': manifest('bugs', 'a URL where people report problems'),
};

/** `code` as a known problem code, or null. */
export function listingProblemCodeOf(code: unknown): ListingProblemCode | null {
  return typeof code === 'string' && (LISTING_PROBLEM_CODES as readonly string[]).includes(code)
    ? (code as ListingProblemCode)
    : null;
}

/** The fix for `code`; null for a code this build does not know (a newer civitai's). */
export function listingFixOf(code: unknown): ListingFix | null {
  const known = listingProblemCodeOf(code);
  return known ? LISTING_FIXES[known] : null;
}

/** One listing problem as the assistant reads it: what it is, whether it blocks, and its fix. */
export interface ListingProblemForModel {
  code: string;
  label: string;
  blocking: boolean;
  /** `null` for a code this build does not know: explain the label instead. */
  fix: ListingFix | null;
}

/** `problems` (civitai's `{ code, label, blocking }`) with each one's fix, blocking ones first. */
export function withListingFixes(
  problems: readonly { code?: string | null; label: string; blocking: boolean }[]
): ListingProblemForModel[] {
  const out = problems.map((p) => ({
    code: p.code ?? '',
    label: p.label,
    blocking: p.blocking,
    fix: listingFixOf(p.code),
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
 * listing still lacks, each with its fix. Empty when nothing is left to do.
 */
export function submittedListingNote(submitted: SubmittedListing): string {
  const open = [
    ...submitted.problems.filter((p) => p.blocking),
    ...submitted.problems.filter((p) => !p.blocking),
  ].filter((p) => LISTING_FIXES[p.code].by !== 'wait');
  const head = `The user pressed Submit for review: ${submitted.app} ${submitted.version} was sent to moderator review.`;
  if (!open.length) return `${head} Its store listing has nothing left to fix.`;
  const lines = open.map((p) => {
    const fix = LISTING_FIXES[p.code];
    const by = fix.by === 'tool' ? `tool ${fix.tool}` : fix.by === 'manifest' ? 'manifest' : fix.by;
    return `- ${p.code}${p.blocking ? ' (blocks approval)' : ''} [${by}]: ${fix.how}`;
  });
  return [
    `${head} Its store listing still needs:`,
    ...lines,
    `Offer to do these with ask_choice${
      submitted.approvalBlocked ? ' (approval waits on the blocking ones: offer those first)' : ''
    }: the fix you can do as the first option, the others you can do, and "Not now". For [needs_user] items, tell the user exactly what to do; never list as theirs one you can do.`,
  ].join('\n');
}
