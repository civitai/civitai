import { Prisma } from '@prisma/client';
import {
  isAppBlockId,
  type AssistantListingAnswer,
  type AssistantListingRefusal,
  type AssistantListing,
  type AssistantListingStatus,
  type ListingManifestText,
} from '@civitai/app-assistant';
import { dbWrite } from '~/server/db/client';
import {
  DRAFT_LISTING_LIMIT,
  claimDraftSlug,
  liveRequestlessDraftCount,
  touchDraftOnOwnerRead,
} from '~/server/services/blocks/draft-listing-reservation';

/**
 * App Assistant's read of the user's own store listing for the app open in it (`listing-state.ts`
 * in `@civitai/app-assistant`): what its listing checklist, `show_listing`'s card and the gate on
 * `submit_for_review` judge each piece by. Read on the PRIMARY at the moment it is asked, so a
 * piece the user's press just attached is seen.
 *
 * LISTING FIRST. With `ensure`, an app that has no listing yet gets one: the on-site pre-approval
 * DRAFT a first submit has always minted (`submitVersion`'s draft-at-submit: kind `onsite`,
 * status `draft`, `appBlockId` NULL, owned by the submitter), made earlier, so the icon, cover,
 * screenshots and text go on it BEFORE the app is sent. It is in no moderator queue: the review
 * queue is the pending `AppBlockPublishRequest`, which only the user's Submit for review press
 * makes, and that submit REUSES this draft (its owner-scoped reuse rule). No schema change.
 * The store slug is global while App Assistant keys are per user, so a draft made early is
 * bounded (`draft-listing-reservation.ts`): a per-user limit on live request-less drafts, and an
 * expiry after which another user who needs the slug supersedes it. A name another user holds is
 * answered `name_taken`, so App Assistant offers the same app under a new name.
 *
 * TEXT. An on-site listing's name, tagline, description and category are manifest-governed: the
 * approve writes them from the approved version's block.manifest.json (`buildListingScalarSync`).
 * So the text pieces are judged on the manifest the next submission carries (`manifest`, read
 * from the open app's sandbox by the page or the runner, never from the model). A read never
 * writes the listing's text: the approve does, from the version it approves.
 */

/** What deciding access to the app and its listing needs, passed in so each rule is tested on its own. */
export interface AssistantListingAccess {
  /** Whether the user has an App Assistant app under this key (a sandbox of theirs). */
  ownsApp(): Promise<boolean>;
  /** Whether the user may edit listing `listingId` (its owner or an accepted editor). */
  mayEdit(listingId: string): Promise<boolean>;
  /** Whether the user may ship a new version of the approved app `appBlockId`. */
  mayShipApp(appBlockId: string): Promise<boolean>;
}

const listingSelect = {
  id: true,
  kind: true,
  status: true,
  slug: true,
  name: true,
  tagline: true,
  description: true,
  category: true,
  contentRating: true,
  appBlockId: true,
  userId: true,
  updatedAt: true,
  iconId: true,
  coverId: true,
  icon: { select: { url: true } },
  cover: { select: { url: true } },
  // Only screenshots whose Image is still live, as every other problems read counts them.
  _count: { select: { screenshots: { where: { imageId: { not: null } } } } },
} as const;

type ListingRow = Prisma.AppListingGetPayload<{ select: typeof listingSelect }>;

/** The database the read runs on: the PRIMARY in production (`dbWrite`), passed in for tests. */
export type AssistantListingDb = typeof dbWrite;

const readRow = (db: AssistantListingDb, app: string) =>
  db.appListing.findFirst({
    where: { slug: app, revisionOfId: null },
    select: listingSelect,
  });

/** The listing text keys as a manifest object, for the shared manifest resolvers. */
function manifestObject(manifest: ListingManifestText | null): Record<string, unknown> {
  return { ...(manifest ?? {}) };
}

/**
 * The user's own on-site store listing for `app`, judged now; with `ensure`, a draft is made
 * first when the app has none. Null when there is no listing of theirs (someone else's, an
 * off-site one, or none that could be made).
 */
export async function readAssistantListing(args: {
  userId: number;
  app: string;
  ensure: boolean;
  manifest: ListingManifestText | null;
  access: AssistantListingAccess;
  /**
   * A moderator acting as the user: nothing is made for them. An app with no listing then
   * answers `impersonating` rather than null, which would read as a name someone else holds.
   */
  impersonating?: boolean;
  db?: AssistantListingDb;
}): Promise<AssistantListingAnswer> {
  const { userId, app, ensure, manifest, access, impersonating = false, db = dbWrite } = args;
  if (!isAppBlockId(app)) return null;
  let row = await readRow(db, app);
  const mine = row && row.kind === 'onsite' && (await access.mayEdit(row.id));
  if (!row || !mine) {
    // An approved app with no listing row (or someone else's): its listing is the approve's.
    const block = await db.appBlock.findFirst({
      where: { blockId: app },
      select: { id: true },
    });
    if (block && !row && (await access.mayShipApp(block.id))) return { unlisted: 'approved' };
    if (!ensure) return null;
    if (impersonating) return (await access.ownsApp()) ? { refused: 'impersonating' } : null;
    if (block) return (await access.ownsApp()) ? { refused: 'name_taken' } : null;
    const made = await makeDraft(db, { userId, app, manifest, access });
    if (!made || 'refused' in made) return made;
    row = made;
  }
  // The owner's own App Assistant (report_ready, show_listing) working on their draft keeps its
  // name: a timestamp-only touch, at most once a day. Not a card read again on load (no ensure).
  if (
    ensure &&
    !impersonating &&
    row.userId === userId &&
    row.status === 'draft' &&
    row.appBlockId === null
  )
    await touchDraftOnOwnerRead(db, { id: row.id, userId });
  const status = await statusOf(db, row);
  return {
    app,
    listingId: row.id,
    // As the next submission would publish it.
    name: textOf(manifest?.name) ?? row.name,
    tagline: textOf(manifest ? manifest.tagline : row.tagline),
    status,
    iconImage: row.icon?.url ?? null,
    coverImage: row.cover?.url ?? null,
    problems: await problemsOf(db, row, app, manifest),
    // Linked to a live app: it has an approved version, so its next submit is an update.
    approvedBefore: row.appBlockId !== null,
  };
}

function textOf(value: string | null | undefined): string | null {
  const text = typeof value === 'string' ? value.trim() : '';
  return text ? text : null;
}

/**
 * Where the listing stands. An on-site draft is sent by its app's FIRST submit and stays `draft`
 * while that request waits, so its status is its newest request's: pending is in review, rejected
 * is rejected (the draft is kept for a resubmit), none is a draft never sent.
 */
async function statusOf(db: AssistantListingDb, row: ListingRow): Promise<AssistantListingStatus> {
  if (row.status === 'approved') return 'approved';
  if (row.status === 'pending') return 'in_review';
  if (row.status === 'rejected') return 'rejected';
  if (row.status === 'removed') return 'removed';
  // The listing owner's own requests only: another user's submission of the same name is not
  // this listing's review.
  const latest = await db.appBlockPublishRequest.findFirst({
    where: { slug: row.slug, submittedByUserId: row.userId },
    orderBy: { submittedAt: 'desc' },
    select: { status: true },
  });
  if (latest?.status === 'pending') return 'in_review';
  if (latest?.status === 'rejected') return 'rejected';
  return 'draft';
}

/**
 * Makes the app's pre-approval draft: exactly the row `submitVersion` mints at a first submit,
 * which that submit then reuses. Only for a key that is the user's own App Assistant app, that no
 * approved app holds, and that civitai would take as a new blockId.
 */
async function makeDraft(
  db: AssistantListingDb,
  args: {
    userId: number;
    app: string;
    manifest: ListingManifestText | null;
    access: AssistantListingAccess;
  }
): Promise<ListingRow | { refused: AssistantListingRefusal } | null> {
  const { userId, app, manifest, access } = args;
  const [{ newBlockIdError }, { createOnsiteDraftListing }] = await Promise.all([
    import('~/server/utils/apps-slug'),
    import('~/server/services/blocks/onsite-draft-listing'),
  ]);
  // Only for a key that is one of the user's own App Assistant apps: no one else's slug is
  // claimed, superseded or answered about.
  if (!(await access.ownsApp())) return null;
  // A name civitai would never take as a new blockId (reserved, or not a valid id): the app needs
  // a new name either way, but nobody else holds it.
  if (newBlockIdError(app)) return { refused: 'name_reserved' };
  // What would refuse the CALLER comes first: nobody's expired draft is deleted for a caller who
  // could not then have one.
  if ((await liveRequestlessDraftCount(db, { userId })) >= DRAFT_LISTING_LIMIT)
    return { refused: 'draft_limit' };
  // Another user's live draft, listing or pending first submission holds the name; an EXPIRED
  // request-less draft of theirs is superseded here, and the caller's own draft is reused.
  const claim = await claimDraftSlug({ read: db, write: db }, { slug: app, userId });
  if (claim === 'taken') return { refused: 'name_taken' };
  if (claim === 'own_listing') return { refused: 'own_listing' };
  if (claim === 'own') return readRow(db, app);
  try {
    // The one draft create, exactly the submit's (`createOnsiteDraftListing`): the submit reuses it.
    await createOnsiteDraftListing(db, {
      slug: app,
      manifest: manifestObject(manifest),
      userId,
      logAs: 'assistant draft',
    });
  } catch (err) {
    // Another call made it first (the slug is unique): read what is there.
    if (!(err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002')) throw err;
  }
  const made = await readRow(db, app);
  return made && made.userId === userId ? made : { refused: 'name_taken' };
}

/**
 * The listing's problems for what the next submission would publish (`computeListingProblems`,
 * the one rule every listing surface reports by): its media from the row, its text and links from
 * `manifest` when there is one (an approve writes them from it), else from the row.
 */
async function problemsOf(
  db: AssistantListingDb,
  row: ListingRow,
  app: string,
  manifest: ListingManifestText | null
): Promise<AssistantListing['problems']> {
  const [
    { computeListingProblems, listingProblemInput },
    { loadListingAssetScansBatch },
    { readListingProblemLinkMaps },
    {
      resolveListingDescription,
      resolveListingIssueTracker,
      resolveListingSourceRepo,
      resolveListingTagline,
    },
    { platformSourceRepoFor },
  ] = await Promise.all([
    import('~/server/services/blocks/listing-problems'),
    import('~/server/services/blocks/listing-asset-scans'),
    import('~/server/services/blocks/app-listing-issue-tracker.service'),
    import('~/server/services/blocks/app-listing-mapper'),
    import('~/server/services/blocks/platform-source-link'),
  ]);
  const [scans, linkMaps] = await Promise.all([
    loadListingAssetScansBatch([{ id: row.id, iconId: row.iconId, coverId: row.coverId }], db),
    readListingProblemLinkMaps([row.id], db),
  ]);
  const object = manifest ? manifestObject(manifest) : null;
  // A link whose column this database lacks is unknown (no nudge), never missing.
  const links = {
    sourceRepoUrl: linkMaps.sourceRepoUrls.has(row.id)
      ? object
        ? resolveListingSourceRepo(object, {
            current: linkMaps.sourceRepoUrls.get(row.id) ?? null,
            repo: platformSourceRepoFor(app),
          })
        : linkMaps.sourceRepoUrls.get(row.id) ?? null
      : undefined,
    issueTrackerUrl: linkMaps.issueTrackerUrls.has(row.id)
      ? object
        ? resolveListingIssueTracker(object)
        : linkMaps.issueTrackerUrls.get(row.id) ?? null
      : undefined,
  };
  const { problems } = computeListingProblems(
    listingProblemInput(
      {
        ...row,
        description: object ? resolveListingDescription(object) : row.description,
        tagline: object ? resolveListingTagline(object) : row.tagline,
        // The approve keeps a category the listing (or a moderator) already has.
        category: row.category ?? textOf(manifest?.category),
      },
      {
        kind: 'onsite',
        appRating: textOf(manifest?.contentRating) ?? row.contentRating,
        assetScans: scans.get(row.id) ?? [],
        links,
      }
    )
  );
  return problems.map((p) => ({ code: p.code, blocking: p.severity === 'blocking' }));
}

/**
 * The production access rules: the app is one of the user's own App Assistant sandboxes (read from
 * the sandbox service as the user, as the source-repo save reads it), and the listing is theirs to
 * edit (`resolveListingRole`, the listing editor's own gate, with no moderator override).
 */
export function assistantListingAccess(args: {
  userId: number;
  app: string;
  impersonatedBy: number | null;
}): AssistantListingAccess {
  return {
    async ownsApp() {
      const { sandboxClientFor } = await import(
        '~/server/services/app-assistant/sandbox-client-for'
      );
      const client = await sandboxClientFor(args);
      if (!client) return false;
      const sandboxes = await client.list();
      return sandboxes.some((s) => s.app === args.app);
    },
    async mayEdit(listingId) {
      const { resolveListingRole } = await import(
        '~/server/services/blocks/listing-revision.service'
      );
      return (await resolveListingRole(listingId, args.userId, false)) !== null;
    },
    async mayShipApp(appBlockId) {
      const { mayShipAppVersion } = await import('~/server/services/blocks/app-access.service');
      return mayShipAppVersion(appBlockId, args.userId);
    },
  };
}
