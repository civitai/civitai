import { Prisma } from '@prisma/client';
import {
  isAppBlockId,
  type AssistantListing,
  type AssistantListingStatus,
  type ListingManifestText,
} from '@civitai/app-assistant';
import { dbWrite } from '~/server/db/client';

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
 *
 * TEXT. An on-site listing's name, tagline, description and category are manifest-governed: the
 * approve writes them from the approved version's block.manifest.json (`buildListingScalarSync`).
 * So the text pieces are judged on the manifest the next submission carries (`manifest`, read
 * from the open app's sandbox by the page or the runner, never from the model), and while the
 * listing is a draft not yet sent, the draft's own copy is kept in step with it, so what the user
 * sees of the draft is what will be published.
 */

/** What deciding access to the app and its listing needs, passed in so each rule is tested on its own. */
export interface AssistantListingAccess {
  /** Whether the user has an App Assistant app under this key (a sandbox of theirs). */
  ownsApp(): Promise<boolean>;
  /** Whether the user may edit listing `listingId` (its owner or an accepted editor). */
  mayEdit(listingId: string): Promise<boolean>;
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
  iconId: true,
  coverId: true,
  icon: { select: { url: true } },
  cover: { select: { url: true } },
  // Only screenshots whose Image is still live, as every other problems read counts them.
  _count: { select: { screenshots: { where: { imageId: { not: null } } } } },
} as const;

type ListingRow = Prisma.AppListingGetPayload<{ select: typeof listingSelect }>;

const readRow = (app: string) =>
  dbWrite.appListing.findFirst({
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
}): Promise<AssistantListing | null> {
  const { userId, app, ensure, manifest, access } = args;
  if (!isAppBlockId(app)) return null;
  let row = await readRow(app);
  if (!row && ensure) row = await makeDraft({ userId, app, manifest, access });
  if (!row || row.kind !== 'onsite') return null;
  if (!(await access.mayEdit(row.id))) return null;

  const status = await statusOf(row);
  // A draft not yet sent keeps the manifest's text, as the submission will carry it. One in review
  // keeps what was sent; an approved listing takes the next version's text only on its approve.
  if (
    manifest &&
    status === 'draft' &&
    row.status === 'draft' &&
    row.appBlockId === null &&
    row.userId === userId
  )
    row = (await syncDraftText(row, manifest)) ?? row;

  return {
    app,
    listingId: row.id,
    name: row.name,
    tagline: textOf(manifest ? manifest.tagline : row.tagline),
    status,
    iconImage: row.icon?.url ?? null,
    coverImage: row.cover?.url ?? null,
    problems: await problemsOf(row, app, manifest),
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
async function statusOf(row: ListingRow): Promise<AssistantListingStatus> {
  if (row.status === 'approved') return 'approved';
  if (row.status === 'pending') return 'in_review';
  if (row.status === 'rejected') return 'rejected';
  if (row.status === 'removed') return 'removed';
  const latest = await dbWrite.appBlockPublishRequest.findFirst({
    where: { slug: row.slug },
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
async function makeDraft(args: {
  userId: number;
  app: string;
  manifest: ListingManifestText | null;
  access: AssistantListingAccess;
}): Promise<ListingRow | null> {
  const { userId, app, manifest, access } = args;
  const [{ newBlockIdError }, { newAppListingId }, { buildListingScalarSync }] = await Promise.all([
    import('~/server/utils/apps-slug'),
    import('~/server/utils/app-block-ids'),
    import('~/server/services/blocks/app-listing-mapper'),
  ]);
  if (newBlockIdError(app)) return null;
  // An app that already exists has its listing made by its approve (or has one already).
  const block = await dbWrite.appBlock.findFirst({ where: { blockId: app }, select: { id: true } });
  if (block) return null;
  if (!(await access.ownsApp())) return null;
  const object = manifestObject(manifest);
  const scalars = buildListingScalarSync({
    manifest: object,
    blockId: app,
    category: textOf(manifest?.category),
  });
  try {
    await dbWrite.appListing.create({
      data: {
        id: newAppListingId(),
        kind: 'onsite',
        status: 'draft',
        slug: app,
        name: scalars.name,
        tagline: scalars.tagline,
        description: scalars.description,
        category: scalars.category,
        // As the submit's draft: approve re-rates it from the app; SFW until then.
        contentRating: textOf(manifest?.contentRating) ?? 'g',
        appBlockId: null,
        userId,
      },
    });
  } catch (err) {
    // Another call made it first (the slug is unique): read what is there.
    if (!(err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002')) throw err;
  }
  return readRow(app);
}

/** Writes the manifest's text onto a draft never sent, when it differs; the row as written. */
async function syncDraftText(
  row: ListingRow,
  manifest: ListingManifestText
): Promise<ListingRow | null> {
  const { buildListingScalarSync } = await import('~/server/services/blocks/app-listing-mapper');
  const scalars = buildListingScalarSync({
    manifest: manifestObject(manifest),
    blockId: row.slug,
    category: textOf(manifest.category),
  });
  if (
    scalars.name === row.name &&
    scalars.tagline === row.tagline &&
    scalars.description === row.description &&
    scalars.category === row.category
  )
    return row;
  // Guarded: a draft that was sent, approved or deleted meanwhile is left as it is.
  const updated = await dbWrite.appListing.updateMany({
    where: { id: row.id, status: 'draft', appBlockId: null },
    data: {
      name: scalars.name,
      tagline: scalars.tagline,
      description: scalars.description,
      category: scalars.category,
    },
  });
  return updated.count > 0
    ? {
        ...row,
        name: scalars.name,
        tagline: scalars.tagline,
        description: scalars.description,
        category: scalars.category,
      }
    : null;
}

/**
 * The listing's problems for what the next submission would publish (`computeListingProblems`,
 * the one rule every listing surface reports by): its media from the row, its text and links from
 * `manifest` when there is one (an approve writes them from it), else from the row.
 */
async function problemsOf(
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
    loadListingAssetScansBatch([{ id: row.id, iconId: row.iconId, coverId: row.coverId }], dbWrite),
    readListingProblemLinkMaps([row.id], dbWrite),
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
      const { env } = await import('~/env/server');
      const baseUrl = env.APP_ASSISTANT_SANDBOX_URL;
      if (!baseUrl) return false;
      const [{ mintAppAssistantToken }, { createSandboxClient }] = await Promise.all([
        import('~/server/services/app-assistant/app-assistant.service'),
        import('@civitai/app-assistant'),
      ]);
      const client = createSandboxClient({
        baseUrl,
        getToken: async () => {
          const minted = await mintAppAssistantToken(args.userId, 'sandbox', args.impersonatedBy);
          if (!minted) throw new Error('no App Assistant consent');
          return minted.token;
        },
      });
      const sandboxes = await client.list();
      return sandboxes.some((s) => s.app === args.app);
    },
    async mayEdit(listingId) {
      const { resolveListingRole } = await import(
        '~/server/services/blocks/listing-revision.service'
      );
      return (await resolveListingRole(listingId, args.userId, false)) !== null;
    },
  };
}
