/**
 * The open app's store listing as App Assistant judges it: civitai's read, made at the moment it
 * is asked (`readAssistantListing`). Each piece is judged only on that read, never on the model's
 * account of what it did or the history of its tool calls. The listing is a pre-approval draft
 * before the app is submitted, so its pieces go on it first.
 */
import { isAppBlockId } from './app-key';
import { LISTING_FIXES, listingProblemCodeOf, type ListingProblemCode } from './listing-fixes';
import { manifestObjectOf } from './submit';
import type { AssistantTool, ToolResult } from './tool';

/** The tool that shows the user the open app's store listing as a card. */
export const SHOW_LISTING = 'show_listing';

/**
 * Where the listing stands, for the card: `in_review` is a listing whose app version (or the
 * listing itself) waits for a moderator; a draft never sent is `draft`.
 */
export const ASSISTANT_LISTING_STATUSES = [
  'draft',
  'in_review',
  'approved',
  'rejected',
  'removed',
] as const;
export type AssistantListingStatus = (typeof ASSISTANT_LISTING_STATUSES)[number];

export interface AssistantListing {
  /** The app's key, which its on-site listing's slug is. */
  app: string;
  listingId: string;
  name: string;
  tagline: string | null;
  status: AssistantListingStatus;
  /** The icon's and the cover's image (civitai's image key or URL), or null when it has none. */
  iconImage: string | null;
  coverImage: string | null;
  /**
   * Every listing problem civitai reports for what the next submission would publish
   * (`computeListingProblems`), by code. A piece is present exactly when its code is absent.
   */
  problems: { code: ListingProblemCode; blocking: boolean }[];
  /**
   * The app already has an approved version (its listing is linked to a live app). Its next
   * submission is an UPDATE: the missing pieces are shown and offered, but never hold the submit
   * back. Only a FIRST submission is held to the required pieces (operator decision on #12500).
   */
  approvedBefore: boolean;
}

const MAX_TEXT = 300;
const MAX_IMAGE = 2048;

/** `value` (a listing as it came over the wire) as an {@link AssistantListing}, or null. */
export function assistantListingOf(value: unknown): AssistantListing | null {
  if (!value || typeof value !== 'object') return null;
  const v = value as Record<string, unknown>;
  if (typeof v.app !== 'string' || !isAppBlockId(v.app)) return null;
  if (typeof v.listingId !== 'string' || !v.listingId || v.listingId.length > 64) return null;
  if (typeof v.name !== 'string' || !v.name || v.name.length > MAX_TEXT) return null;
  if (!(ASSISTANT_LISTING_STATUSES as readonly unknown[]).includes(v.status)) return null;
  const text = (x: unknown, max: number) =>
    typeof x === 'string' && x && x.length <= max ? x : null;
  if (!Array.isArray(v.problems)) return null;
  const seen = new Set<string>();
  const problems: AssistantListing['problems'] = [];
  for (const p of v.problems.slice(0, 64)) {
    const code = listingProblemCodeOf((p as { code?: unknown } | null)?.code);
    if (!code || seen.has(code)) continue;
    seen.add(code);
    problems.push({ code, blocking: (p as { blocking?: unknown }).blocking === true });
  }
  return {
    app: v.app,
    listingId: v.listingId,
    name: v.name,
    tagline: text(v.tagline, MAX_TEXT),
    status: v.status as AssistantListingStatus,
    iconImage: text(v.iconImage, MAX_IMAGE),
    coverImage: text(v.coverImage, MAX_IMAGE),
    problems,
    // Absent reads as a first submission: the gate then holds it to the required pieces.
    approvedBefore: v.approvedBefore === true,
  };
}

export type ListingPieceKey =
  | 'icon'
  | 'cover'
  | 'description'
  | 'tagline'
  | 'category'
  | 'screenshots'
  | 'issueTracker';

export interface ListingPiece {
  key: ListingPieceKey;
  label: string;
  /** The listing problem civitai reports while this piece is missing. */
  code: ListingProblemCode;
  /**
   * A first submission is refused while it is missing; the others may be skipped. An app with an
   * approved version is never refused for a piece (`approvedBefore`).
   */
  required: boolean;
}

/**
 * The pieces of a store listing, in the order the checklist shows them and the assistant offers
 * them: the required ones first. Required: the publish floor (icon and cover, civitai's
 * `FLOOR_ASSETS`) and a description, which App Assistant asks for before a submit even though
 * civitai only recommends it. Tagline, category, screenshots and an issue tracker are offered and
 * may be skipped. The source repository is left out: it can be published only once the app is
 * approved (`SOURCE_AFTER_APPROVAL_FIX`).
 */
export const LISTING_PIECES: readonly ListingPiece[] = [
  { key: 'icon', label: 'Icon', code: 'missing-icon', required: true },
  { key: 'cover', label: 'Cover image', code: 'missing-cover', required: true },
  { key: 'description', label: 'Description', code: 'empty-description', required: true },
  { key: 'tagline', label: 'Tagline', code: 'empty-tagline', required: false },
  { key: 'category', label: 'Category', code: 'empty-category', required: false },
  { key: 'screenshots', label: 'Screenshots', code: 'no-screenshots', required: false },
  { key: 'issueTracker', label: 'Issue tracker link', code: 'no-issue-tracker', required: false },
];

/**
 * What refuses a FIRST `submit_for_review` (`listingSubmitBlockers` returns none once the listing
 * was approved before): each required piece missing, and an image a scan blocked (civitai's
 * go-live gate refuses it, whatever else the listing has). In the order they are named.
 */
export const SUBMIT_BLOCKING_CODES: readonly ListingProblemCode[] = [
  ...LISTING_PIECES.filter((piece) => piece.required).map((piece) => piece.code),
  'blocked-media',
];

export interface ListingPieceState extends ListingPiece {
  present: boolean;
}

const has = (listing: AssistantListing, code: ListingProblemCode) =>
  listing.problems.some((p) => p.code === code);

/**
 * Each piece of `listing`, present or missing, as civitai's read says; `required` only where it
 * holds this listing's submit back (a first submission).
 */
export function listingPieces(listing: AssistantListing): ListingPieceState[] {
  return LISTING_PIECES.map((piece) => ({
    ...piece,
    required: piece.required && !listing.approvedBefore,
    present: !has(listing, piece.code),
  }));
}

/** The {@link SUBMIT_BLOCKING_CODES} the listing has, in order, whether or not they refuse. */
function missingRequired(listing: AssistantListing): ListingProblemCode[] {
  return SUBMIT_BLOCKING_CODES.filter((code) => has(listing, code));
}

/**
 * The codes that refuse a submit now, in {@link SUBMIT_BLOCKING_CODES} order; empty when none, and
 * always empty for an app that already has an approved version.
 */
export function listingSubmitBlockers(listing: AssistantListing): ListingProblemCode[] {
  return listing.approvedBefore ? [] : missingRequired(listing);
}

/** How a refusal and the assistant's notes name each piece. */
const PIECE_PHRASE: Partial<Record<ListingProblemCode, string>> = {
  'missing-icon': 'an icon',
  'missing-cover': 'a cover image',
  'empty-description': 'a description',
  'empty-tagline': 'a tagline',
  'empty-category': 'a category',
  'no-screenshots': 'screenshots',
  'no-issue-tracker': 'an issue tracker link',
  'blocked-media': 'a replacement for the image a scan blocked',
};

/**
 * A blocked image is replaced with the tool for its kind. Not the listing page: a pre-approval
 * draft's edit page has no Media tab.
 */
const BLOCKED_MEDIA_FIX = 'set_app_icon, generate_app_cover or capture_app_screenshots';

/** A piece's fix as the assistant reads it: the tool, or who acts. */
function fixOf(code: ListingProblemCode): string {
  if (code === 'blocked-media') return BLOCKED_MEDIA_FIX;
  const fix = LISTING_FIXES[code];
  return fix.by === 'tool' ? fix.tool : fix.by;
}

/**
 * Everything the listing still needs that someone can act on, required first (in
 * {@link SUBMIT_BLOCKING_CODES} order), then the optional pieces in {@link LISTING_PIECES} order.
 */
export function listingStillNeeds(listing: AssistantListing): ListingProblemCode[] {
  const required = missingRequired(listing);
  const optional = LISTING_PIECES.filter((p) => !p.required && has(listing, p.code)).map(
    (p) => p.code
  );
  return [...required, ...optional];
}

/** One line per piece: `- an icon (required) [set_app_icon]`. */
function neededLines(listing: AssistantListing): string[] {
  const blocking = new Set(listingSubmitBlockers(listing));
  return listingStillNeeds(listing).map(
    (code) =>
      `- ${PIECE_PHRASE[code] ?? code} (${blocking.has(code) ? 'required' : 'optional'}) [${fixOf(
        code
      )}]`
  );
}

/**
 * What `submit_for_review` is refused with while the listing lacks a required piece: each one,
 * named, in order, with what fixes it.
 */
export function listingSubmitRefusal(listing: AssistantListing): string {
  const blockers = listingSubmitBlockers(listing);
  const named = blockers.map((code) => `${PIECE_PHRASE[code] ?? code} [${fixOf(code)}]`);
  return `Not ready yet: the app's store listing still needs ${named.join(
    ', '
  )}. Call show_listing: its card offers the user each missing piece in turn with its Next button, so do not offer them with ask_choice yourself. Once none is missing, call submit_for_review again.`;
}

/** What the assistant is told about the listing after report_ready and show_listing. */
export function listingNeedsNote(listing: AssistantListing): string {
  const lines = neededLines(listing);
  if (!lines.length)
    return "The app's store listing has every piece: the user sees each one ticked on the card. If they want it in the App Store, offer submit_for_review.";
  return [
    "The user sees a card with each piece of the app's store listing, as Civitai has it now. Still needed, in this order (each with its fix):",
    ...lines,
    `The card offers the user the first missing piece with its Next button, then each next one in this order: do not offer these pieces with ask_choice yourself. You may explain what is missing, and when the user asks for a piece, do it with its fix. ${
      listing.approvedBefore
        ? 'This app already has an approved version: these pieces are recommended, and they do not hold a submit back.'
        : 'Offer submit_for_review only once no required piece is missing.'
    } Tell the user what the card shows, never from memory.`,
  ].join('\n');
}

/**
 * The open app's block.manifest.json keys that are the store listing's text, as the submission
 * would carry them: what civitai's approve writes onto the listing (`buildListingScalarSync`), so
 * the text pieces are judged on what will be published.
 */
export interface ListingManifestText {
  name?: string;
  description?: string;
  tagline?: string;
  category?: string;
  bugs?: string;
  repository?: string;
  contentRating?: string;
}

/** The longest each key is sent: well over what a submit accepts, so nothing it takes is cut. */
export const LISTING_MANIFEST_TEXT_MAX: Readonly<Record<keyof ListingManifestText, number>> = {
  name: 200,
  description: 10_000,
  tagline: 500,
  category: 64,
  bugs: 2048,
  repository: 2048,
  contentRating: 8,
};

/** The listing text keys of a block.manifest.json's text; null when it is not a JSON object. */
export function listingManifestTextOf(text: string): ListingManifestText | null {
  const manifest = manifestObjectOf(text);
  if (!manifest) return null;
  const out: ListingManifestText = {};
  for (const [key, max] of Object.entries(LISTING_MANIFEST_TEXT_MAX) as [
    keyof ListingManifestText,
    number
  ][]) {
    const value = (manifest as Record<string, unknown>)[key];
    if (typeof value === 'string') out[key] = value.slice(0, max);
  }
  return out;
}

/**
 * civitai's read of the user's own store listing for `app`. With `ensure`, a draft is made first
 * when the app has none. `manifest` is the open app's listing text as the submission would carry
 * it (null when it could not be read). Null: no listing of theirs (and none could be made). Throws
 * a message for the user when it could not be read.
 */
export type ReadAssistantListing = (
  app: string,
  opts: { ensure: boolean; manifest: ListingManifestText | null },
  signal?: AbortSignal
) => Promise<AssistantListingAnswer>;

/**
 * Why civitai made no listing for the app: its name (the store slug) is held by another user's
 * app or listing, or the user already holds the most drafts of apps never submitted.
 */
export type AssistantListingRefusal =
  | 'name_taken'
  | 'name_reserved'
  | 'own_listing'
  | 'draft_limit'
  | 'impersonating';

const LISTING_REFUSALS: readonly AssistantListingRefusal[] = [
  'name_taken',
  'name_reserved',
  'own_listing',
  'draft_limit',
  'impersonating',
];

/**
 * civitai's whole answer to a listing read: the listing; a refusal to make one; `unlisted` for an
 * approved app of the user's that has no listing row (an update, never held back); or null (no
 * listing of theirs, and none was asked for).
 */
export type AssistantListingAnswer =
  | AssistantListing
  | { refused: AssistantListingRefusal }
  | { unlisted: 'approved' }
  | null;

/** `value` (civitai's answer over the wire) as an {@link AssistantListingAnswer}; undefined when malformed. */
export function assistantListingAnswerOf(value: unknown): AssistantListingAnswer | undefined {
  if (value === null) return null;
  const v = value as { refused?: unknown; unlisted?: unknown } | undefined;
  if (LISTING_REFUSALS.includes(v?.refused as AssistantListingRefusal))
    return { refused: v!.refused as AssistantListingRefusal };
  if (v?.unlisted === 'approved') return { unlisted: 'approved' };
  return assistantListingOf(value) ?? undefined;
}

/** The listing an answer carries, or null. */
export function listingOfAnswer(
  answer: AssistantListingAnswer | undefined
): AssistantListing | null {
  return answer && 'listingId' in answer ? answer : null;
}

/**
 * What App Assistant is told when the app's name is held by another user's app or listing. The
 * key cannot change in place (block.manifest.json's blockId must be the app's key), so the way
 * out is the same app made again under a new name. Read by the model and shown to the user.
 */
const RENAME_WAY_OUT =
  'Tell the user, and offer with ask_choice to make the app again under a different name: on their pick, call create_app with that name, rebuild the app there with the new key as the blockId in its block.manifest.json, then complete its listing.';
export const listingNameTaken = (app: string) =>
  `The name "${app}" is already used by another developer's app in the store, so this app cannot be listed under it. ${RENAME_WAY_OUT}`;
/** A name civitai never takes as a new app id (reserved, or not a valid id): nobody else holds it. */
export const listingNameReserved = (app: string) =>
  `The name "${app}" cannot be used for an app in the store: it is reserved, or not a valid app id. ${RENAME_WAY_OUT}`;
/** The user's own other listing (an external app's, say) holds the name. */
export const listingNameOwnListing = (app: string) =>
  `The name "${app}" is already used by another store listing of the user's own (an external app's listing, for example), so this app cannot be listed under it. ${RENAME_WAY_OUT}`;
/**
 * The draft limit. Only an app with no approved version reaches it (one with an approved version
 * has its listing, or answers `unlisted`), so its first submission cannot have its listing made or
 * checked: submit_for_review is refused until one of the user's other drafts is submitted or done.
 */
export const LISTING_DRAFT_LIMIT =
  'You already have the most store listing drafts you may keep for apps you have not submitted, so this app’s store listing cannot be made or checked, and it cannot be submitted, until one of those other apps is submitted or finished.';
/** A moderator acting as the user: no listing is made for them, and there is nothing to retry. */
export const LISTING_IMPERSONATING =
  'Store listings are not made while acting as another user, so this app has no listing draft to show.';
export const LISTING_UNLISTED =
  'This app is live, but it has no store listing to show yet, so its pieces cannot be checked here. An update to it can still be submitted.';
export const LISTING_MANIFEST_UNREADABLE =
  'Your app’s block.manifest.json could not be read, so its listing text could not be checked.';

/** civitai refused to make the app a listing: the message is for the model and the user both. */
export class ListingRefusedError extends Error {
  override name = 'ListingRefusedError';
  constructor(readonly code: AssistantListingRefusal, app: string) {
    super(
      code === 'name_taken'
        ? listingNameTaken(app)
        : code === 'name_reserved'
        ? listingNameReserved(app)
        : code === 'own_listing'
        ? listingNameOwnListing(app)
        : code === 'impersonating'
        ? LISTING_IMPERSONATING
        : LISTING_DRAFT_LIMIT
    );
  }
}

// The chat shows the user every thrown error: written for them.
export const LISTING_NO_APP = 'There is no app open, so there is no store listing to show.';
export const LISTING_NONE =
  'This app has no store listing, and one could not be made for it: its name may be taken by another app.';
export const LISTING_UNREADABLE = 'Your app’s store listing could not be read right now.';
export const LISTING_NOT_SET_UP = 'Store listings cannot be read here.';

/** What a `show_listing` call returns: the page draws the card from `listing`, never from the reply. */
export interface ListingCardResult {
  listing: AssistantListing;
  note: string;
}

/** The listing a finished `show_listing` (or a report_ready / submit offer carrying one) read. */
export function listingCardOf({
  name,
  output,
  isError,
  refused,
  stopped,
}: Pick<
  ToolResult,
  'name' | 'output' | 'isError' | 'refused' | 'stopped'
>): AssistantListing | null {
  if (isError || refused !== undefined || stopped) return null;
  if (name !== SHOW_LISTING && name !== 'report_ready' && name !== 'submit_for_review') return null;
  return assistantListingOf((output as { listing?: unknown } | null | undefined)?.listing);
}

/** Where the open app's listing is read from: civitai's read, and the app's manifest text. */
export interface AssistantListingDeps {
  /** The open app's key, or null. */
  currentApp(): string | null;
  read: ReadAssistantListing;
  /** The open app's listing text from its block.manifest.json; null when it cannot be read. */
  manifest(): Promise<ListingManifestText | null>;
}

/**
 * The longest one listing read may take, the manifest read and civitai's read together. Past it the
 * read is abandoned (its signal aborted) and answers {@link LISTING_UNREADABLE}, which the gate
 * refuses on: a read that hangs never hangs submit_for_review or the reply.
 */
export const LISTING_READ_TIMEOUT_MS = 20_000;

/**
 * The open app's listing, read now (a draft made when it has none), within
 * {@link LISTING_READ_TIMEOUT_MS}. Throws a message for the user; an abort of `signal` propagates
 * as that abort.
 */
export async function readOpenAppListing(
  deps: AssistantListingDeps,
  signal?: AbortSignal,
  {
    requireManifest = false,
  }: {
    /**
     * The text pieces must be judged on the manifest the submission carries: without it, throw
     * {@link LISTING_MANIFEST_UNREADABLE} rather than judge them on the listing row (the gate).
     */
    requireManifest?: boolean;
  } = {}
): Promise<AssistantListing | { unlisted: 'approved' }> {
  const app = deps.currentApp();
  if (!app || !isAppBlockId(app)) throw new Error(LISTING_NO_APP);
  signal?.throwIfAborted();
  // The read's own signal: aborted by the caller's, or by the bound.
  const inner = new AbortController();
  const forward = () => inner.abort(signal?.reason);
  signal?.addEventListener('abort', forward, { once: true });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const bound = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error(LISTING_UNREADABLE));
      inner.abort();
    }, LISTING_READ_TIMEOUT_MS);
  });
  const aborted = new Promise<never>((_, reject) => {
    signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
  });
  const work = readWithin(deps, app, inner.signal, signal, requireManifest);
  // Whichever loses the race settles later with nobody waiting: never an unhandled rejection.
  for (const p of [bound, aborted, work]) p.catch(() => undefined);
  try {
    return await Promise.race([work, bound, aborted]);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', forward);
  }
}

async function readWithin(
  deps: AssistantListingDeps,
  app: string,
  readSignal: AbortSignal,
  callerSignal: AbortSignal | undefined,
  requireManifest: boolean
): Promise<AssistantListing | { unlisted: 'approved' }> {
  const manifest = await deps.manifest().catch(() => null);
  if (!manifest && requireManifest) throw new Error(LISTING_MANIFEST_UNREADABLE);
  let answer: AssistantListingAnswer;
  try {
    answer = await deps.read(app, { ensure: true, manifest }, readSignal);
  } catch (error) {
    if (callerSignal?.aborted) throw error;
    if (readSignal.aborted) throw new Error(LISTING_UNREADABLE);
    throw new Error(error instanceof Error && error.message ? error.message : LISTING_UNREADABLE);
  }
  if (!answer) throw new Error(LISTING_NONE);
  if ('refused' in answer) throw new ListingRefusedError(answer.refused, app);
  return answer;
}

/** The listing piece a problem code says is missing, or null for a code that is no piece. */
export function pieceOfCode(code: ListingProblemCode): ListingPieceKey | null {
  return LISTING_PIECES.find((piece) => piece.code === code)?.key ?? null;
}

/** `show_listing`: reads the open app's listing now and shows it as a card. */
export function createShowListingTool(deps: AssistantListingDeps): Record<string, AssistantTool> {
  const tool: AssistantTool = {
    description:
      "Show the user the open app's store listing as Civitai has it right now: a card with its status (draft, in review, approved or rejected) and each piece (icon, cover, description, tagline, category, screenshots, issue tracker link) ticked or missing. Call it whenever the user asks whether the listing is done, what it still needs, or whether the app is in review or live, and after a listing change was saved. It makes the listing's draft first if the app has none. Its answer, not your memory, says what is set.",
    activity: 'Reading your store listing…',
    inputSchema: { properties: {} },
    // The chat passes its call context second (`ChatTool`); only its abort signal is read.
    async execute(_input, context?: { signal?: AbortSignal }) {
      const listing = await readOpenAppListing(deps, context?.signal);
      if (!('listingId' in listing)) throw new Error(LISTING_UNLISTED);
      const result: ListingCardResult = { listing, note: listingNeedsNote(listing) };
      return result;
    },
  };
  return { [SHOW_LISTING]: tool };
}
