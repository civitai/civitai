import { readFileSync } from 'fs';
import { join } from 'path';
import { describe, expect, it } from 'vitest';
import type * as z from 'zod';

// `test/` lives outside `src`, so the `~` alias doesn't reach it — relative import.
import { scanSource } from '../../../../test/source-scan';
import { stripComments } from '../../../../test/strip-comments';
import {
  createCrucibleInputBaseSchema,
  updateCrucibleSchema,
} from '~/server/schema/crucible.schema';
import { updateStorylineSchema } from '~/server/schema/storyline.schema';
import {
  IMAGE_USES,
  IMAGE_USES_WITHOUT_RELATION,
} from '../../../../packages/civitai-db-queries/src/content-deletion.db';

/**
 * Seam guard for the server-owned `Image` columns `id`, `postId` and `index`.
 *
 * `image-server-owned-columns.test.ts` proves the route inputs and the shared writers behave.
 * This pins the two POPULATIONS that decide whether that stays true, and fails when either
 * grows or shrinks:
 *
 *  1. Every reference to the shared image schemas. Route inputs use `imageInputSchema`
 *     (no `id`/`postId`/`index`) or `imageReferenceInputSchema` (adds an `id` naming an
 *     existing row); the full `imageSchema` is for server-internal callers.
 *  2. Every `Image` insert site — `.image.(create|createMany|createManyAndReturn|upsert)(`,
 *     raw `INSERT INTO "Image"`, and nested `create`/`connectOrCreate`/`upsert` under a
 *     relation field typed `Image` — with every value it spreads into the row and every
 *     server-owned column it assigns. A spread of anything but `pickClientImageColumns(…)`
 *     (or `pickClientStillImageColumns(…)`, the same columns with a song refused)
 *     is how client input reaches a server-owned column, so each one is listed.
 *
 * Plus the `createImage` callers, since `createImage` writes the `postId`/`index` it is given.
 * And every literal write of an image foreign-key column (`…ImageId`, `imageId`, `coverId`, …)
 * under `src/server`, with how it decides the id: a route may only point at an image the caller
 * may use. See IMAGE_FK_WRITE_LEDGER for what that detector does not see.
 *
 * Population: non-test `.ts`/`.tsx` under `src/`. A nested create is found when it follows an
 * `Image` relation key within 300 characters of the same statement. Sites are counted per
 * enclosing function (the nearest `function` or `const x = async` declaration before them).
 */

const ROOT = process.cwd();
const URL_UUID = '3f6c2b91-0d84-4a15-9e70-c2b8a4d15e33';

/** The check both collection cover writes make before pointing the cover at an image. */
const COLLECTION_MANAGE_GUARD =
  "if (!permission.manage) { throw throwAuthorizationError('You do not have permission to manage this collection'); }";

// #region population 1: shared image schemas

const SCHEMA_NAMES = [
  'imageSchema',
  'imageInputSchema',
  'imageReferenceInputSchema',
  'comfylessImageSchema',
  'imagePositionSchema',
  'postAddImageInput',
] as const;
type SchemaName = (typeof SCHEMA_NAMES)[number];

/** Every non-test file referencing a shared image schema, with its reference counts. */
const SCHEMA_REFERENCE_LEDGER: Record<string, Partial<Record<SchemaName, number>>> = {
  // Definitions: `imageInputSchema` omits the three columns; the others derive from it. Two route
  // inputs take a fresh upload on it: a video's custom thumbnail and a song's cover.
  'src/server/schema/image.schema.ts': {
    imageSchema: 3,
    imageInputSchema: 5,
    imageReferenceInputSchema: 3,
    imagePositionSchema: 1,
    comfylessImageSchema: 1,
  },
  // post.addImage (`postAddImageInput`, whose `postId` addPostImage checks against the
  // caller) and post.createWithImages.
  'src/server/schema/post.schema.ts': {
    imageInputSchema: 3,
    imagePositionSchema: 3,
    postAddImageInput: 1,
  },
  'src/server/routers/post.router.ts': { postAddImageInput: 2 },
  // Covers: an `id` is a reference the service checks (resolveCoverImageId's assertOwnership,
  // or a moderator-only route).
  'src/server/schema/article.schema.ts': { imageReferenceInputSchema: 3 },
  'src/server/schema/announcement.schema.ts': { imageReferenceInputSchema: 2 },
  'src/server/schema/challenge.schema.ts': { imageReferenceInputSchema: 3 },
  'src/server/schema/creator-service.schema.ts': { imageReferenceInputSchema: 2 },
  'src/server/schema/user-profile.schema.ts': { imageReferenceInputSchema: 5 },
  // Landing spotlight card cover, on moderator-only routes: an `id` must be a moderator's or the
  // official account's upload (resolveCover's assertStaffUpload).
  'src/server/schema/landing-spotlight-card.schema.ts': { imageReferenceInputSchema: 2 },
  // storyline.update's cover and banner uploads: no `id`, so always a new image of the caller's.
  'src/server/schema/storyline.schema.ts': { imageInputSchema: 2 },
  // collection.upsert cover (a reference any collection manager may set; see
  // CONNECT_EXISTING_LEDGER) and collection.addSimpleImagePost (no id).
  'src/server/schema/collection.schema.ts': { imageInputSchema: 2, imageReferenceInputSchema: 2 },
  // Bounty and entry images (bounty-entry.schema reuses `bountyImagesSchema`): an `id` keeps or
  // links an existing image; updateEntityImages checks links.
  'src/server/schema/bounty.schema.ts': { comfylessImageSchema: 2 },
  // Moderator-only routes.
  'src/server/schema/cosmetic-shop.schema.ts': { comfylessImageSchema: 2 },
  'src/server/schema/purchasable-reward.schema.ts': { comfylessImageSchema: 2 },
  // `modelVersionUpsertSchema.images`, reachable from no router input.
  'src/server/schema/model-version.schema.ts': { imageInputSchema: 2 },
  // `.pick({ url, type })` of a generation resource: no server-owned column survives.
  'src/server/schema/generation.schema.ts': { imageSchema: 2 },
  // Client form schemas. Their payloads go to `article.upsert` and to a report flow that keeps
  // only `url`, so the server parses them again with its own input schema.
  'src/components/Article/article-form.schema.ts': { imageSchema: 3 },
  'src/components/Report/OwnershipForm.tsx': { imageSchema: 2 },
};

// #endregion

// #region population 2: Image insert sites

type InsertSite = {
  sites: number;
  /** Every `...x` spread into the row, whitespace-collapsed. */
  spreads: string[];
  /** Every `id`/`postId`/`index` the site assigns, `select` blocks excluded. */
  serverColumns: string[];
  /** What must sit in the function body, before the write, for the assignments to be safe. */
  guards?: string[];
};

const INSERT_SITE_LEDGER: Record<string, InsertSite> = {
  // `postId`/`index` arrive only from addPostImage, which checked the post; `assertPostOwnedBy`
  // re-checks here so no other path can write into someone else's post.
  'src/server/services/image.service.ts#createImage': {
    sites: 1,
    // `metadata`: the stripped client metadata, plus the caller-verified App Blocks stamp or the
    // feedback capture stamp (one spread each).
    spreads: ['pickClientImageColumns(image)', 'metadata', 'metadata'],
    serverColumns: ['postId: image.postId', 'index: image.index'],
    guards: [
      'if (image.postId != null) await assertPostOwnedBy({ postId: image.postId, userId: image.userId });',
    ],
  },
  'src/server/services/image.service.ts#createEntityImages': {
    sites: 1,
    spreads: ['pickClientImageColumns(image)'],
    serverColumns: [],
  },
  'src/server/services/image.service.ts#updateEntityImages': {
    sites: 1,
    spreads: ['pickClientImageColumns(image)'],
    serverColumns: [],
    guards: [
      'const owned = await dbClient.image.count({ where: { id: { in: linkIds }, userId } });' +
        ' if (owned !== new Set(linkIds).size) throw throwAuthorizationError();',
    ],
  },
  // An existing cover is connected by id; the `create` branches (update and create) write client
  // columns only.
  'src/server/services/collection.service.ts#upsertCollection': {
    sites: 2,
    spreads: ['pickClientStillImageColumns(image)', 'pickClientStillImageColumns(image)'],
    serverColumns: ['id: undefined', 'id: undefined'],
    guards: [COLLECTION_MANAGE_GUARD],
  },
  // Only reached when the client sent no `id`, so `where` is always `-1`.
  'src/server/services/user-profile.service.ts#updateUserProfile': {
    sites: 1,
    spreads: ['pickClientStillImageColumns(image)'],
    serverColumns: ['id: image.id ?? -1'],
  },
  'src/server/controllers/user.controller.ts#updateUserHandler': {
    sites: 1,
    spreads: [
      'pickClientStillImageColumns(newPicture)',
      'stripBlockProvenanceMetadata(newPicture.metadata)',
    ],
    serverColumns: [],
  },
  // Server-built rows: nothing from a client image object is spread.
  'src/server/services/content-images.service.ts#linkContentImagesInTx': {
    sites: 1,
    spreads: [],
    serverColumns: [],
  },
  'src/server/services/blocks/app-listing-assets.service.ts#createStoredImage': {
    sites: 1,
    spreads: ['(args.autogenerated ? { appListingAutogenerated: true } : {})'],
    serverColumns: [],
  },
  // `INSERT … SELECT` copying listed columns of an existing row; see DUPLICATE_COLUMNS below.
  'src/server/jobs/daily-challenge-processing.ts#duplicateImage': {
    sites: 1,
    spreads: [],
    serverColumns: [],
  },
};

// #endregion

// #region createImage callers

/**
 * Every function calling `createImage`, with what it spreads in and which server-owned
 * columns it passes. Only addPostImage passes a `postId`/`index`, and only after checking
 * the post belongs to the caller.
 *
 * `clientUrl`: each call's `clientUrl` value, in source order, `null` where it passes none.
 * Omitted: no call passes one. A call whose `url` came from the client must pass it, or
 * `createImage` never checks the url's upload keys were issued to the caller.
 */
const CREATE_IMAGE_CALLER_LEDGER: Record<
  string,
  { calls: number; spreads: string[]; serverColumns: string[]; clientUrl?: (string | null)[] }
> = {
  // A generated daily-challenge cover: the orchestrator output the job staged, owned by the judge.
  'src/server/games/daily-challenge/challenge-cover-gen.ts#stage': {
    calls: 1,
    spreads: [],
    serverColumns: [],
  },
  'src/server/services/post.service.ts#addPostImage': {
    calls: 1,
    spreads: ['imageProps'],
    serverColumns: [],
    clientUrl: ['serverMintedUrl ? undefined : true'],
  },
  // Batch composer drafts: rows with no post. `scheduleBatch` sets `postId`/`index` later by a
  // raw UPDATE scoped to the owner's postless rows.
  'src/server/services/post-batch.service.ts#persistBatchMedia': {
    calls: 1,
    spreads: ['image', 'metadata'],
    serverColumns: [],
    clientUrl: ['true'],
  },
  // `productionCoverImageDeps.createImage`, a pass-through counted under the function above it.
  'src/server/services/cover-image.service.ts#logExistenceUnknown': {
    calls: 1,
    spreads: [],
    serverColumns: [],
  },
  // `deps.createImage`.
  'src/server/services/cover-image.service.ts#resolveCoverImageId': {
    calls: 1,
    spreads: ['pickClientImageColumns(columns)'],
    serverColumns: [],
  },
  'src/server/services/image.service.ts#setVideoThumbnail': {
    calls: 1,
    spreads: ['pickClientImageColumns(customThumbnail)'],
    serverColumns: [],
    clientUrl: ['{ alsoIssuedTo: userId }'],
  },
  // A song's cover: a fresh upload, owned by the song's owner, linked from the song's Track row.
  'src/server/services/post.service.ts#setSongCover': {
    calls: 1,
    spreads: ['pickClientImageColumns(cover)'],
    serverColumns: [],
    clientUrl: ['{ alsoIssuedTo: user.id }'],
  },
  // A song's generated cover: bytes copied server-side from the caller's own workflow; the
  // spread is the size and blurhash `stageGenerationOutputImage` measured.
  'src/server/services/post.service.ts#linkGeneratedSongCover': {
    calls: 1,
    spreads: ['staged.metadata'],
    serverColumns: [],
  },
  'src/pages/api/testing/model3d-seed.ts#handler': { calls: 1, spreads: [], serverColumns: [] },
  'src/server/services/blocks/block-image-upload.service.ts#persistBlockUploadImage': {
    calls: 1,
    spreads: ['blurhashMetadata(blur)'],
    serverColumns: [],
    clientUrl: ['true'],
  },
  'src/server/services/blocks/block-image-upload.service.ts#persistBlockWorkflowOutputImage': {
    calls: 1,
    spreads: [],
    serverColumns: [],
  },
  // `metadata` is built before the call from the staged bytes' own metadata and the source ref.
  'src/server/services/blocks/block-image-upload.service.ts#persistBlockGenerationSourceImage': {
    calls: 1,
    spreads: [],
    serverColumns: [],
  },
  'src/server/services/creator-service-deal-file.service.ts#createScanImage': {
    calls: 1,
    spreads: [],
    serverColumns: [],
  },
  'src/server/services/feedback-capture.service.ts#createCapture': {
    calls: 1,
    spreads: [],
    serverColumns: [],
  },
  'src/server/services/blocks/listing-meta.service.ts#ingestListingAssetFromUrl': {
    calls: 1,
    spreads: [],
    serverColumns: [],
  },
  // A cover video's row: every value measured from the stored object or the video probe.
  'src/server/services/blocks/listing-cover-video.service.ts#persistListingCoverVideo': {
    calls: 1,
    spreads: [],
    serverColumns: [],
    clientUrl: ['true'],
  },
  'src/server/services/blocks/listing-meta.service.ts#ingestListingAssetFromDataUri': {
    calls: 1,
    spreads: [],
    serverColumns: [],
  },
  'src/server/services/blocks/offsite-listing.service.ts#persistListingAssetImage': {
    calls: 1,
    spreads: [],
    serverColumns: [],
    clientUrl: ['true'],
  },
  'src/server/services/orchestrator/handlers/polyGen.handler.ts#ingestThumbnailImage': {
    calls: 1,
    spreads: [],
    serverColumns: [],
  },
  'src/server/services/orchestrator/poll-iteration.ts#downloadAndUploadImage': {
    calls: 1,
    spreads: [],
    serverColumns: [],
  },
  'src/server/services/post-intent/post-intent.service.ts#publishIntent': {
    calls: 1,
    spreads: [],
    serverColumns: [],
  },
  // Every comics call sits under the nearest async declaration above it.
  'src/server/routers/comics.router.ts#createSinglePanel': {
    calls: 11,
    spreads: [],
    serverColumns: [],
    // pollPanelStatus, unlockPanelGeneration and selectPanelImage store generation output the
    // server downloaded itself; every other url here came from the client.
    clientUrl: ['true', 'true', 'true', 'true', 'true', 'true', null, null, null, 'true', 'true'],
  },
};

// #endregion

// #region existing-image references

/**
 * Every `resolveCoverImageId` caller. A cover input may carry an `id` naming an existing row,
 * which the resolver returns as-is after the caller's `assertOwnership`, so each caller either
 * passes one, sits behind a moderator-only route, or takes an input with no `id`.
 */
const COVER_RESOLVER_CALLER_LEDGER: Record<
  string,
  { calls: number; decision: 'assertOwnership' | 'moderator-route' | 'input-has-no-id' }
> = {
  // The cover and the banner.
  'src/server/services/article.service.ts#upsertArticle': { calls: 2, decision: 'assertOwnership' },
  'src/server/services/creator-announcement.service.ts#upsertCreatorAnnouncementRow': {
    calls: 1,
    decision: 'assertOwnership',
  },
  'src/server/services/challenge.service.ts#upsertUserChallenge': {
    calls: 1,
    decision: 'assertOwnership',
  },
  // `challenge.upsert` and `challenge.upsertEvent` are moderatorProcedure.
  'src/server/services/challenge.service.ts#upsertChallenge': {
    calls: 1,
    decision: 'moderator-route',
  },
  'src/server/services/challenge.service.ts#upsertChallengeEvent': {
    calls: 1,
    decision: 'moderator-route',
  },
  // A service cover the seller supplies by id must be their own image, or the offering's current cover.
  'src/server/services/creator-service.service.ts#resolveServiceCoverImageId': {
    calls: 1,
    decision: 'assertOwnership',
  },
  // The crucible inputs' cover and hero schemas have no `id`.
  'src/server/services/crucible.service.ts#createCrucible': {
    calls: 2,
    decision: 'input-has-no-id',
  },
  'src/server/services/crucible.service.ts#updateCrucible': {
    calls: 2,
    decision: 'input-has-no-id',
  },
  // A starting image may name an existing row: a creator's must be their own image, a moderator's
  // may be anyone's (isModerator comes from the session, not the input).
  'src/server/services/crucible.service.ts#resolveStartingImages': {
    calls: 1,
    decision: 'assertOwnership',
  },
  // Landing spotlight card cover (moderator-only routes): an uploaded cover becomes the moderator's
  // own image; an existing id passes assertStaffUpload, a moderator's or the official account's upload.
  'src/server/services/landing-spotlight-card.service.ts#resolveCover': {
    calls: 1,
    decision: 'assertOwnership',
  },
  // The storyline cover and banner upload schemas have no `id`.
  'src/server/services/storyline.service.ts#updateStoryline': {
    calls: 2,
    decision: 'input-has-no-id',
  },
};

/**
 * Every relation `connect` / `connectOrCreate` pointing an `Image` relation at an existing row by
 * id, with the guard that decides it. Direct writes of an image foreign-key column are in
 * IMAGE_FK_WRITE_LEDGER.
 *
 * `decides` says what the guard checks: `image` — the id itself (the caller's own image, or a
 * server-resolved one); `collection-manager` — only that the caller may manage the collection,
 * which lets any collection manager point its cover at any existing image. The collection rows
 * are unchanged from main; they are recorded here so the population stays complete.
 */
const CONNECT_EXISTING_LEDGER: Record<
  string,
  {
    sites: number;
    guard: string;
    guardFollows?: boolean;
    decides: 'image' | 'collection-manager';
    /** For a client id that only the collection-manager rule decides: as in IMAGE_FK_WRITE_LEDGER. */
    dealCopy?: DealCopy;
  }
> = {
  // Covers `imageId` and `image.id` alike, on update and on create.
  'src/server/services/collection.service.ts#upsertCollection': {
    sites: 2,
    guard: COLLECTION_MANAGE_GUARD,
    decides: 'collection-manager',
    dealCopy: 'assertCollectionCoverAllowed(existingCover.id,',
  },
  'src/server/services/collection.service.ts#updateCollectionCoverImage': {
    sites: 1,
    guard: COLLECTION_MANAGE_GUARD,
    decides: 'collection-manager',
    dealCopy: 'assertCollectionCoverAllowed(imageId,',
  },
  // Both ids are what `resolveCoverImageId` returned, not client values.
  'src/server/services/crucible.service.ts#updateCrucible': {
    sites: 2,
    guard: 'const heroImageId = changes.heroImage ? await resolveCoverImageId({',
    decides: 'image',
  },
  // The `where` is reached only when the client sent no `id`, so it is always `-1`.
  // Found through the `(image: …)` parameter of `buildCoverImageUpdate`, not a relation key.
  'src/server/services/user-profile.service.ts#updateUserProfile': {
    sites: 1,
    guard: 'image !== undefined && !image?.id',
    guardFollows: true,
    decides: 'image',
  },
};

// #endregion

// #region image foreign-key writes

/**
 * How a site decides the image id it writes into an image foreign-key column:
 *
 *  - `owner-checked`: the id comes from the client and `guards` maps each such write to the
 *    check that must run before it in the same function.
 *  - `route-guard`: the id comes from the client and the procedure's middleware checks it
 *    (see `ROUTE_GUARDS`).
 *  - `server-derived`: an image the server just created, a row the server read, or a job input.
 *  - `caller-checked`: the id is the function's parameter; `CALLER_CHECKED_CALLERS` lists every
 *    caller, and each either derived it on the server or checks it (`UNSEEN_CLIENT_ID_SITES`).
 *  - `resolver`: what `resolveCoverImageId` returned (its callers are in
 *    `COVER_RESOLVER_CALLER_LEDGER`).
 *  - `moderator-route`: reached only from moderator procedures.
 *  - `collection-manager`: main's collection cover rule — any collection manager may set it.
 *  - `subject`: the row records an action on an image (a reaction, a rating vote, a hide), so
 *    any image the caller can see is a valid target by design.
 *  - `clears`: writes `null` only.
 *  - `not-a-write`: the detector's pattern inside a lookup, SQL text or a type.
 */
type FkDecision =
  | 'owner-checked'
  | 'route-guard'
  | 'server-derived'
  | 'caller-checked'
  | 'resolver'
  | 'moderator-route'
  | 'collection-manager'
  | 'subject'
  | 'clears'
  | 'not-a-write';

/**
 * Every literal write of an image foreign-key column under `src/server` — a `column: value` (or
 * shorthand) key in a Prisma write call's arguments, `where`/`select`/`include`/`orderBy`/`cursor`
 * blocks excluded, or a `x.column = value` assignment building a `data` object — keyed by the
 * nearest function or tRPC procedure.
 *
 * Not covered: a column set through a computed key, through an object built away from the call
 * and passed or spread into it, or in raw SQL.
 */
/**
 * How a write whose id comes from the client keeps out a deal file's scan or preview copy, an image
 * its uploader owns (`dealFileImageSql`):
 *  - a call in the site's body to `assertNotDealFileImages`, or to a helper in `DEAL_COPY_HELPERS`
 *    that calls it;
 *  - `structural`: the site takes only an image in a published or chapter post, or from an allowed
 *    set, and a copy is in no post; the text is the call in its body that requires it;
 *  - `subject`: the row records an action on the image, which attaches it nowhere.
 */
type DealCopy = string | string[] | { structural: string };

/**
 * Helpers a `dealCopy` may name. Each must run the use check on the image its first parameter names:
 * `check` in its body, and `lookup` too when the check names the row the parameter found.
 */
const DEAL_COPY_HELPERS: Record<string, { file: string; check: string; lookup?: string }> = {
  'assertCollectionCoverAllowed(': {
    file: 'src/server/services/collection.service.ts',
    check: "assertNotDealFileImages([imageId], 'used here')",
  },
  'getOwnedImageOrThrow(': {
    file: 'src/server/routers/comics.router.ts',
    check: "assertNotDealFileImages([imageId], 'used here')",
  },
  'loadValidatedImage(': {
    file: 'src/server/services/blocks/app-listing-assets.service.ts',
    check: "assertNotDealFileImages([image.id], 'used here')",
    lookup: 'where: { id: imageId }',
  },
};

/** Decisions whose id comes from the client, so the row names its `dealCopy`. */
const CLIENT_ID_DECISIONS: FkDecision[] = ['owner-checked', 'route-guard', 'collection-manager'];

const IMAGE_FK_WRITE_LEDGER: Record<
  string,
  { writes: string[]; decision: FkDecision; guards?: Record<string, string>; dealCopy?: DealCopy }
> = {
  // A team hat sticker on someone's image: any visible image in a published post is a target by
  // design, and placeTurfSticker checks that before the write.
  'src/server/events/turf/turf.service.ts#placeTurfSticker': {
    writes: ['imageId'],
    decision: 'subject',
  },
  // Called from the daily-challenge jobs, and from upsertUserChallenge with its resolved cover.
  'src/server/games/daily-challenge/challenge-helpers.ts#createChallengeRecord': {
    writes: ['coverImageId: input.coverImageId'],
    decision: 'server-derived',
  },
  // The New Order final-ratings settle SQL: a ClickHouse JOIN condition, not an assignment.
  'src/server/games/new-order/final-ratings-sql.ts#<module>': {
    writes: [
      'new.imageId = orig.imageId WHERE orig.latestCreatedAt <= new.createdAt + INTERVAL ${SETTLE_CLOCK_MARGIN_SECONDS} SECOND`',
    ],
    decision: 'not-a-write',
  },
  'src/server/jobs/daily-challenge-processing.ts#createChallengeFromSelection': {
    writes: ['imageId: coverImageId'],
    decision: 'server-derived',
  },
  // Comics: every `image.id` is the row `createImage` just returned, except where noted.
  'src/server/routers/comics.router.ts#addReferenceImages': {
    writes: ['imageId: image.id'],
    decision: 'server-derived',
  },
  'src/server/routers/comics.router.ts#bulkCreatePanels': {
    writes: ['imageId: image.id', 'imageId: image.id'],
    decision: 'owner-checked',
    dealCopy: 'getOwnedImageOrThrow(panelDef.imageId,',
    guards: {
      'imageId: image.id':
        'const image = await getOwnedImageOrThrow(panelDef.imageId, ctx.user!.id);',
    },
  },
  'src/server/routers/comics.router.ts#createPanelFromImage': {
    writes: ['imageId: input.imageId'],
    decision: 'owner-checked',
    dealCopy: 'getOwnedImageOrThrow(input.imageId,',
    guards: {
      'imageId: input.imageId':
        'const image = await getOwnedImageOrThrow(input.imageId, ctx.user!.id);',
    },
  },
  'src/server/routers/comics.router.ts#createProject': {
    writes: ['coverImageId: cover?.id ?? null', 'heroImageId: hero?.id ?? null'],
    decision: 'server-derived',
  },
  'src/server/routers/comics.router.ts#duplicateChapter': {
    writes: ['imageId: panel.imageId'],
    decision: 'server-derived',
  },
  'src/server/routers/comics.router.ts#duplicatePanel': {
    writes: ['imageId: panel.imageId'],
    decision: 'server-derived',
  },
  'src/server/routers/comics.router.ts#enhancePanel': {
    writes: ['imageId: image.id'],
    decision: 'server-derived',
  },
  'src/server/routers/comics.router.ts#pollPanelStatus': {
    writes: ['imageId: image.id'],
    decision: 'server-derived',
  },
  'src/server/routers/comics.router.ts#replacePanelImage': {
    writes: ['imageId: image.id'],
    decision: 'server-derived',
  },
  'src/server/routers/comics.router.ts#unlockPanelGeneration': {
    writes: ['imageId: image.id'],
    decision: 'server-derived',
  },
  // Clearing, or re-sending the project's current image, skips the lookup.
  'src/server/routers/comics.router.ts#updateProject': {
    writes: [
      'data.coverImageId = input.coverImageId',
      'data.coverImageId = image.id',
      'data.coverImageId = null',
      'data.heroImageId = input.heroImageId',
      'data.heroImageId = image.id',
      'data.heroImageId = null',
    ],
    decision: 'owner-checked',
    dealCopy: [
      'getOwnedImageOrThrow(input.coverImageId,',
      'getOwnedImageOrThrow(input.heroImageId,',
    ],
    guards: {
      'data.coverImageId = input.coverImageId':
        'if (input.coverImageId !== null && input.coverImageId !== project.coverImageId) { await getOwnedImageOrThrow(input.coverImageId, ctx.user.id); }',
      'data.heroImageId = input.heroImageId':
        'if (input.heroImageId !== null && input.heroImageId !== project.heroImageId) { await getOwnedImageOrThrow(input.heroImageId, ctx.user.id); }',
    },
  },
  'src/server/services/content-images.service.ts#linkContentImagesInTx': {
    writes: ['imageId: image.id'],
    decision: 'server-derived',
  },
  'src/server/services/article.service.ts#upsertArticle': {
    writes: ['coverId', 'bannerId', 'coverId', 'bannerId'],
    decision: 'resolver',
  },
  // The song `addPostImage` just created for the caller.
  'src/server/services/audio-scan/track-lyrics.ts#saveGeneratedTrackLyrics': {
    writes: ['imageId'],
    decision: 'server-derived',
  },
  // The song its scan callback is deciding.
  'src/server/services/audio-scan/track-lyrics.ts#saveTranscribedTrackLyrics': {
    writes: ['imageId'],
    decision: 'server-derived',
  },
  // The song getVisibleSongIds admitted; the row only gains the peaks the orchestrator measured.
  'src/server/services/song-peaks.service.ts#settle': {
    writes: ['imageId'],
    decision: 'server-derived',
  },
  // A song the tagger just scored (addPostImage's own, or one its editor polls for); the row only
  // gains the scores the orchestrator returned.
  'src/server/services/post.service.ts#applySongMusicTags': {
    writes: ['imageId'],
    decision: 'server-derived',
  },
  'src/server/services/auto-feature-images.service.ts#runAutoFeatureImages': {
    writes: ['imageId: p.imageId'],
    decision: 'server-derived',
  },
  // `loadValidatedImage` refuses an image the caller does not own (moderators excepted).
  'src/server/services/blocks/app-listing-assets.service.ts#addListingScreenshot': {
    writes: ['imageId'],
    decision: 'owner-checked',
    dealCopy: 'loadValidatedImage(args.imageId,',
    guards: {
      imageId:
        "const validated = await loadValidatedImage(args.imageId, 'screenshot', user, { allowPending: true, });",
    },
  },
  'src/server/services/blocks/app-listing-assets.service.ts#backfillListingAssets': {
    writes: ['imageId', 'coverId: firstScreenshotImageId', 'iconId'],
    decision: 'server-derived',
  },
  'src/server/services/blocks/app-listing-assets.service.ts#setListingCover': {
    writes: ['coverId: validated.imageId'],
    decision: 'owner-checked',
    dealCopy: 'loadValidatedImage(args.imageId,',
    guards: {
      'coverId: validated.imageId':
        "const validated = await loadValidatedImage(args.imageId, 'cover', user, { allowPending: true });",
    },
  },
  'src/server/services/blocks/app-listing-assets.service.ts#setListingIcon': {
    writes: ['iconId: validated.imageId'],
    decision: 'owner-checked',
    dealCopy: 'loadValidatedImage(args.imageId,',
    guards: {
      'iconId: validated.imageId':
        "const validated = await loadValidatedImage(args.imageId, 'icon', user, { allowPending: true });",
    },
  },
  // Copies between a listing and its revision.
  'src/server/services/blocks/offsite-listing.service.ts#applyApprovedRevision': {
    writes: [
      'iconId: shadow.iconId',
      'coverId: shadow.coverId',
      'iconId: shadow.iconId',
      'coverId: shadow.coverId',
    ],
    decision: 'server-derived',
  },
  'src/server/services/blocks/listing-revision.service.ts#beginListingRevision': {
    writes: [
      'iconId: parent.iconId',
      'coverId: parent.coverId',
      'imageId: number | null; order: number; caption: string | null',
      'imageId: s.imageId',
    ],
    decision: 'server-derived',
  },
  // Nested inside upsertChallenge (moderatorProcedure), so the nearest declaration is this one.
  'src/server/services/challenge.service.ts#tryGenerateThemeElements': {
    writes: ['coverImageId', 'imageId: coverImageId', 'coverImageId'],
    decision: 'moderator-route',
  },
  'src/server/services/challenge.service.ts#upsertChallengeEvent': {
    writes: ['coverImageId', 'coverImageId: coverImageId ?? null'],
    decision: 'moderator-route',
  },
  'src/server/services/challenge.service.ts#upsertUserChallenge': {
    writes: ['imageId: coverImageId'],
    decision: 'resolver',
  },
  'src/server/services/collection.service.ts#upsertCollection': {
    writes: ['imageId'],
    decision: 'collection-manager',
    dealCopy: 'assertCollectionCoverAllowed(existingCover.id,',
  },
  'src/server/services/collection.service.ts#validateContestCollectionEntry': {
    writes: ['whereClause.imageId = { in: imageIds }'],
    decision: 'not-a-write',
  },
  'src/server/services/cosmetic-shop.service.ts#upsertCosmeticShopSection': {
    writes: [
      'imageId: image === null ? null : image === undefined ? undefined : image?.id ?? imageRecord?.id',
      'imageId: image?.id ?? imageRecord?.id',
    ],
    decision: 'moderator-route',
  },
  'src/server/services/creator-service.service.ts#upsertServiceOffering': {
    writes: ['coverImageId', 'coverImageId'],
    decision: 'resolver',
  },
  // The starting-image connection rows (writeStartingImageConnections, which the detector reads
  // as part of the function above it): ids resolveStartingImages returned.
  'src/server/services/crucible-starting-image-rules.ts#updateCrucibleStartingImageNsfwLevels': {
    writes: ['imageId'],
    decision: 'resolver',
  },
  'src/server/services/crucible.service.ts#createCrucible': {
    writes: ['imageId', 'heroImageId'],
    decision: 'resolver',
  },
  'src/server/services/crucible.service.ts#submitEntry': {
    writes: ['imageId'],
    decision: 'owner-checked',
    dealCopy: { structural: '...publishedImageWhere()' },
    guards: {
      imageId:
        "if (image.userId !== userId) { return throwBadRequestError('You can only submit your own images'); }",
    },
  },
  'src/server/services/image.service.ts#createEntityImages': {
    writes: ['imageId: image.id'],
    decision: 'server-derived',
  },
  // The linked ids pass the `owned` count in INSERT_SITE_LEDGER's guard.
  'src/server/services/image.service.ts#updateEntityImages': {
    writes: ['imageId: id'],
    decision: 'owner-checked',
    dealCopy: "assertNotDealFileImages(linkIds, 'used here')",
    guards: {
      'imageId: id':
        'const owned = await dbClient.image.count({ where: { id: { in: linkIds }, userId } }); if (owned !== new Set(linkIds).size) throw throwAuthorizationError();',
    },
  },
  'src/server/services/image.service.ts#updateImageNsfwLevel': {
    writes: ['imageId: id'],
    decision: 'subject',
  },
  // The v2 card cover: what resolveCover (resolveCoverImageId, assertStaffUpload for an existing id)
  // returned, on the /api/mod/landing-spotlight-card create and update routes.
  'src/server/services/landing-spotlight-card.service.ts#createSpotlightCard': {
    writes: ['coverImageId'],
    decision: 'resolver',
  },
  'src/server/services/landing-spotlight-card.service.ts#updateSpotlightCard': {
    writes: ['coverImageId'],
    decision: 'resolver',
  },
  // A Music card's song: any member's song is featured by design, and setCardSong checks
  // before the write that it is an audio image in a post, which a deal file's copy never is; the
  // hero read re-checks that it is public and rated PG, as for the cover.
  'src/server/services/landing-spotlight-card.service.ts#setCardSong': {
    writes: ['songImageId: songId'],
    decision: 'subject',
  },
  'src/server/services/model3d.service.ts#upsertModel3DFromWorkflow': {
    writes: ['thumbnailImageId', 'sourceImageId'],
    decision: 'caller-checked',
  },
  // The generator-output link for the image this call just created.
  'src/server/services/post.service.ts#addPostImage': {
    writes: ['imageId: partialResult.id'],
    decision: 'server-derived',
  },
  // The generator-output link for the draft row this call just created.
  'src/server/services/post-batch.service.ts#persistBatchMedia': {
    writes: ['imageId: created.id'],
    decision: 'server-derived',
  },
  // Reached from addResourceToPostImage: behind the route guard, and from scheduleBatch with the
  // draft images it just adopted.
  'src/server/services/post.service.ts#creditResourcesToImages': {
    writes: ['imageId'],
    decision: 'route-guard',
    dealCopy: 'subject',
  },
  'src/server/services/purchasable-reward.service.ts#purchasableRewardPurchase': {
    writes: ['coverImageId: reward.coverImageId'],
    decision: 'server-derived',
  },
  'src/server/services/purchasable-reward.service.ts#purchasableRewardUpsert': {
    writes: ['coverImageId: coverImage === null', 'coverImageId: coverImage === null'],
    decision: 'moderator-route',
  },
  'src/server/services/reaction.service.ts#createReaction': {
    writes: ['imageId: entityId'],
    decision: 'subject',
  },
  'src/server/services/report.service.ts#createImageRatingRequest': {
    writes: ['imageId: id', 'imageId: id'],
    decision: 'subject',
  },
  'src/server/services/storyline-caption.service.ts#setStorylineImageCaption': {
    writes: ['imageId'],
    decision: 'owner-checked',
    dealCopy: { structural: 'await assertChapterPostAuthor({' },
    // The author check is assertChapterPostAuthor's first line.
    guards: { imageId: 'await assertChapterPostAuthor({' },
  },
  // The spark: someone else's image by design, refused unless it may be shown, is outside a block
  // with the starter and its creator's remix gallery is open. Written once, here.
  'src/server/services/storyline.service.ts#createStoryline': {
    writes: ['sparkImageId'],
    decision: 'owner-checked',
    dealCopy: { structural: 'if (sparkImageId) await assertStorylineSpark({' },
    guards: { sparkImageId: 'if (sparkImageId) await assertStorylineSpark({' },
  },
  // The cover and banner picks: from this storyline's own chapters by the owner or an endorsed
  // collaborator, or an image this request uploaded, refused otherwise. A pick sent back unchanged
  // is not judged again. `imageId` records an upload: only ids `resolveCoverImageId` just returned.
  'src/server/services/storyline.service.ts#updateStoryline': {
    writes: ['imageId', 'coverImageId', 'heroImageId'],
    decision: 'owner-checked',
    dealCopy: { structural: 'await assertStorylinePicks(dbWrite, {' },
    guards: {
      imageId: 'await assertStorylinePicks(dbWrite, {',
      coverImageId: 'await assertStorylinePicks(dbWrite, {',
      heroImageId: 'await assertStorylinePicks(dbWrite, {',
    },
  },
  'src/server/services/user-preferences.service.ts#toggleHideImage': {
    writes: ['imageId'],
    decision: 'subject',
  },
  // The account scrub drops the profile picture.
  'src/server/services/user.service.ts#deleteUser': {
    writes: ['profilePictureId: null'],
    decision: 'clears',
  },
  // A version's own images, or community images that pass the showcase eligibility check.
  'src/server/services/version-showcase-curation.service.ts#setVersionShowcase': {
    writes: ['imageId: item.imageId'],
    decision: 'owner-checked',
    dealCopy: { structural: 'const eligible = await getEligibleCommunityImages(' },
    guards: {
      'imageId: item.imageId':
        'const refused = communityItems.find((item) => !allowed.has(item.imageId));',
    },
  },
  // The image createImageIngestionRequest is scanning.
  'src/server/services/video-audio-scan.service.ts#submitAudioScanWorkflow': {
    writes: ['imageId'],
    decision: 'server-derived',
  },
};

/** The middleware each `route-guard` site sits behind, as it appears in its router. */
/**
 * Every raw SQL `INSERT` or `UPDATE` under `src/server` that writes an image-use column
 * (`IMAGE_USES`, `IMAGE_USES_WITHOUT_RELATION`), which `IMAGE_FK_WRITE_LEDGER`'s detector cannot
 * see. A row whose id could come from a client names its `dealCopy`, as there.
 */
const RAW_IMAGE_USE_WRITE_LEDGER: Record<
  string,
  { writes: string[]; decision: FkDecision; dealCopy?: DealCopy }
> = {
  // Reads coverImageId into coverGen; sets no image column.
  'src/server/games/daily-challenge/challenge-cover-gen.ts#adoptQueuedDailies': {
    writes: ['Challenge.coverImageId'],
    decision: 'not-a-write',
  },
  // A candidate the cover job created, re-checked against the cover gate in the same statement.
  'src/server/games/daily-challenge/challenge-cover-gen.ts#swapCover': {
    writes: ['Challenge.coverImageId', 'Collection.imageId'],
    decision: 'server-derived',
  },
  // Each winner's entry, picked by the completion run from the challenge's own judged entries.
  'src/server/games/daily-challenge/challenge-helpers.ts#createChallengeWinners': {
    writes: ['ChallengeWinner.imageId'],
    decision: 'server-derived',
  },
  // bulkSaveItems' images, which it runs through assertCollectionItemsVisibleToViewer (the deal
  // copy check included) before calling.
  'src/server/services/collection.service.ts#insertAcceptedImageItemsNotWithheld': {
    writes: ['CollectionItem.imageId'],
    decision: 'caller-checked',
  },
  // The day's flag images, which the event job picked; no client names them.
  'src/server/events/turf/flag-day.ts#swapFlagDay': {
    writes: ['CollectionItem.imageId', 'CollectionItem.imageId'],
    decision: 'server-derived',
  },
  // The shipped tree's own image, read from its EventTree row; no client names it.
  'src/server/events/tree-farm/line.service.ts#publishTree': {
    writes: ['CollectionItem.imageId'],
    decision: 'server-derived',
  },
  // The slot claim clears it, the attach sets the Image this request just made, and the restore
  // puts back the panel's own stored id; no client names any of them.
  'src/server/routers/comics.router.ts#selectPanelImage': {
    writes: ['ComicPanel.imageId', 'ComicPanel.imageId', 'ComicPanel.imageId'],
    decision: 'server-derived',
  },
  'src/server/services/creator-service-deal-file.service.ts#deleteScanCopies': {
    writes: ['ServiceDealFile.imageId'],
    decision: 'clears',
  },
  // The entrant withdraws their own entry: the image is detached, never set.
  'src/server/services/crucible.service.ts#withdrawCrucibleEntry': {
    writes: ['CrucibleEntry.imageId'],
    decision: 'clears',
  },
  'src/server/services/creator-service-deal-file.service.ts#releaseEntryCopies': {
    writes: ['ServiceDealFileEntry.imageId'],
    decision: 'clears',
  },
  // The copy createScanImage just made, here and below.
  'src/server/services/creator-service-deal-file.service.ts#startPreviewScans': {
    writes: ['ServiceDealFile.imageId'],
    decision: 'server-derived',
  },
  'src/server/services/creator-service-deal-review-images.ts#attachFinalToReview': {
    writes: ['ServiceDealReviewImage.imageId'],
    decision: 'server-derived',
  },
  // Keyed by `dropCopy`, the nearest declaration before the write in the video entry's submit.
  'src/server/services/creator-service-deal-unpack.service.ts#dropCopy': {
    writes: ['ServiceDealFileEntry.imageId'],
    decision: 'server-derived',
  },
  'src/server/services/creator-service-deal-unpack.service.ts#submitEntryImage': {
    writes: ['ServiceDealFileEntry.imageId', 'ServiceDealFileEntry.imageId'],
    decision: 'server-derived',
  },
  // The cover createImage just made from the workflow's output.
  'src/server/services/post.service.ts#linkGeneratedSongCover': {
    writes: ['Track.coverImageId'],
    decision: 'server-derived',
  },
  // The cover createImage just made, or the row on that key when it is already this song's own
  // cover (a retry): any other row on the key is refused first.
  'src/server/services/post.service.ts#setSongCover': {
    writes: ['Track.coverImageId'],
    decision: 'server-derived',
  },
};

const ROUTE_GUARDS: Record<string, { router: string; procedure: string }> = {
  'src/server/services/post.service.ts#creditResourcesToImages': {
    router: 'src/server/routers/post.router.ts',
    procedure:
      'addResourceToImage: verifiedProcedure .meta({ requiredScope: TokenScope.MediaWrite }) .input(addResourceToPostImageInput) .use(isImageOwnerOrModerator) .mutation(addResourceToPostImageHandler)',
  },
};

// #endregion

// #region detectors

const WRITE_CALL = /\.image\s*\.\s*(?:create|createMany|createManyAndReturn|upsert)\s*\(/g;
const RAW_INSERT = /INSERT\s+INTO\s+(?:"?public"?\.)?"Image"/gi;
const COVER_RESOLVER_CALL = /(?<![.\w])resolveCoverImageId\s*\(/g;
const CREATE_IMAGE_CALL = /(?:(?<![.\w])|(?<=\bdeps\.))createImage\s*\(/g;

/** Relation fields of type `Image` (or `Image?` / `Image[]`) on any Prisma model. */
const IMAGE_RELATION_FIELDS = [
  ...new Set(
    [
      ...readFileSync(
        join(ROOT, 'packages/civitai-db-schema/prisma/schema.full.prisma'),
        'utf8'
      ).matchAll(/^[ \t]+(\w+)[ \t]+Image(?:\?|\[\])?[ \t\r\n]/gm),
    ].map((m) => m[1])
  ),
].sort();
const NESTED_CREATE = new RegExp(
  String.raw`\b(?:${IMAGE_RELATION_FIELDS.join(
    '|'
  )})\s*:[^;]{0,300}?\b(?:create|createMany|connectOrCreate|upsert)\s*:`,
  'g'
);

/** A relation typed `Image` pointed at an existing row: `connect` or `connectOrCreate`'s `where`. */
const CONNECT_EXISTING = new RegExp(
  String.raw`\b(?:${IMAGE_RELATION_FIELDS.join(
    '|'
  )})\s*:[^;]{0,300}?\b(?:connect\s*:\s*\{\s*id\s*[:,}]|connectOrCreate\s*:\s*\{\s*where\s*:\s*\{\s*id\s*[:,}])`,
  'g'
);

const DECLARATION =
  /(?:\bfunction\s*\*?\s*(\w+)\s*[<(])|(?:\b(?:const|let)\s+(\w+)\s*=\s*async\b)/g;
/** {@link DECLARATION}, plus a tRPC procedure key (`  updateProject: comicProtectedProcedure`). */
const DECLARATION_OR_PROCEDURE = new RegExp(
  String.raw`${DECLARATION.source}|(?:\n  (\w+): \w*[pP]rocedure\b)`,
  'g'
);

function enclosingFunction(
  text: string,
  offset: number,
  declaration: RegExp = DECLARATION
): { name: string; start: number } {
  let found = { name: '<module>', start: 0 };
  for (const m of text.matchAll(declaration)) {
    if (m.index === undefined || m.index >= offset) break;
    found = { name: m[1] ?? m[2] ?? m[3], start: m.index };
  }
  return found;
}

function balanced(text: string, open: number, openCh: string, closeCh: string): string {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    if (text[i] === openCh) depth++;
    else if (text[i] === closeCh && --depth === 0) return text.slice(open, i + 1);
  }
  return text.slice(open);
}

/** The object literal starting at the first `{` at or after `from`, or '' if something else is. */
function objectAfter(text: string, from: number): string {
  const open = text.indexOf('{', from);
  if (open === -1 || text.slice(from, open).trim() !== '') return '';
  return balanced(text, open, '{', '}');
}

/** The raw SQL statement from `offset` to the end of its template literal. */
function rawStatement(text: string, offset: number): string {
  const end = text.indexOf('`', offset);
  return text.slice(offset, end === -1 ? text.length : end);
}

type Site = { key: string; region: string; body: string; after: string };

function sitesIn(file: string, text: string, re: RegExp): Site[] {
  return [...text.matchAll(re)].map((m) => {
    const offset = m.index ?? 0;
    const fn = enclosingFunction(text, offset);
    const region =
      re === RAW_INSERT
        ? rawStatement(text, offset)
        : re === NESTED_CREATE
        ? objectAfter(text, offset + m[0].length)
        : balanced(text, text.indexOf('(', offset + m[0].length - 1), '(', ')');
    return {
      key: `${file}#${fn.name}`,
      region,
      body: text.slice(fn.start, offset),
      after: text.slice(offset, offset + 400),
    };
  });
}

const collapse = (s: string) => s.replace(/\s+/g, ' ').trim();
/** `collapse`, minus the trailing commas the formatter adds when it wraps a call. */
const normalized = (s: string) => collapse(s).replace(/,(\s*[}\])])/g, '$1');

/** Strips `select: { … }` blocks, which name columns to read rather than write. */
function withoutSelects(region: string): string {
  let out = region;
  for (let i = out.search(/\bselect\s*:\s*\{/); i !== -1; i = out.search(/\bselect\s*:\s*\{/)) {
    const block = balanced(out, out.indexOf('{', i), '{', '}');
    out = out.slice(0, i) + out.slice(out.indexOf('{', i) + block.length);
  }
  return out;
}

/** Every spread expression: an identifier path with an optional call, or a parenthesised one. */
function spreadsOf(region: string): string[] {
  const found: string[] = [];
  for (const m of region.matchAll(/\.\.\.\s*(\(|[\w.]+)/g)) {
    const at = (m.index ?? 0) + m[0].length;
    if (m[1] === '(') {
      found.push(collapse(balanced(region, at - 1, '(', ')')));
      continue;
    }
    const call = region[at] === '(' ? balanced(region, at, '(', ')') : '';
    found.push(collapse(m[1] + call));
  }
  return found;
}

const SERVER_COLUMN = /(?<![\w.])(['"]?)(id|postId|index)\1\s*:\s*([^,\n}]+)/g;
const SERVER_COLUMN_SHORTHAND = /[{,]\s*(id|postId|index)\s*(?=[,}\n])/g;
/** The call's `clientUrl` value, whitespace-collapsed, or null. */
function clientUrlOf(region: string): string | null {
  const text = withoutSelects(region);
  const m = /(?<![\w.])clientUrl\s*(?::\s*(\{|[^,\n}]+)|(?=[,}\s]))/.exec(text);
  if (!m) return null;
  if (m[1] === '{') return collapse(balanced(text, m.index + m[0].length - 1, '{', '}'));
  return collapse(m[1] ?? 'clientUrl');
}

function serverColumnsOf(region: string): string[] {
  const text = withoutSelects(region);
  return [
    ...[...text.matchAll(SERVER_COLUMN)].map((m) => collapse(`${m[2]}: ${m[3]}`)),
    ...[...text.matchAll(SERVER_COLUMN_SHORTHAND)].map((m) => m[1]),
  ];
}

/** An image foreign-key column, by name: `…ImageId`, `imageId`, `coverId`, `profilePictureId`,
 * `iconId`, `avatarId`. Name-based, so a new column spelled this way is caught before it has a
 * relation in the Prisma schema. */
const IMAGE_ID_COLUMN = String.raw`\w*ImageId|imageId|coverId|bannerId|profilePictureId|iconId|avatarId`;

/** A Prisma write call on any model. */
const PRISMA_WRITE =
  /\.\w+\s*\.\s*(?:create|createMany|createManyAndReturn|update|updateMany|upsert)\s*\(/g;
/** `x.coverImageId = …` / `x['coverImageId'] = …`: a write `data` object built up before the call. */
const PROPERTY_ASSIGN = new RegExp(
  String.raw`\b\w+(?:\.(?:${IMAGE_ID_COLUMN})|\[\s*['"](?:${IMAGE_ID_COLUMN})['"]\s*\])\s*=(?![=>])`,
  'g'
);

/** Strips `key: { … }` blocks for each key: they name rows to find or columns to read. */
function withoutBlocks(region: string, keys: string[]): string {
  const re = new RegExp(String.raw`\b(?:${keys.join('|')})\s*:\s*\{`);
  let out = region;
  for (let i = out.search(re); i !== -1; i = out.search(re)) {
    const block = balanced(out, out.indexOf('{', i), '{', '}');
    out = out.slice(0, i) + out.slice(out.indexOf('{', i) + block.length);
  }
  return out;
}

const FK_ASSIGN = new RegExp(
  String.raw`(?<![\w.])(['"]?)(${IMAGE_ID_COLUMN})\1\s*:\s*([^,\n}]+)`,
  'g'
);
const FK_SHORTHAND = new RegExp(String.raw`[{,]\s*(${IMAGE_ID_COLUMN})\s*(?=[,}\n])`, 'g');

/** Every image foreign-key column a write assigns, as `column: value`, lookups excluded. */
function imageFkWritesOf(region: string): string[] {
  const text = withoutBlocks(region, ['where', 'select', 'include', 'orderBy', 'cursor']);
  return [
    ...[...text.matchAll(FK_ASSIGN)].map((m) => collapse(`${m[2]}: ${m[3]}`)),
    ...[...text.matchAll(FK_SHORTHAND)].map((m) => m[1]),
  ];
}

type FkSite = { key: string; writes: string[]; body: string };

function fkSitesIn(file: string, text: string): FkSite[] {
  const at = (offset: number) => enclosingFunction(text, offset, DECLARATION_OR_PROCEDURE);
  const calls = [...text.matchAll(PRISMA_WRITE)].map((m) => {
    const offset = m.index ?? 0;
    const fn = at(offset);
    const region = balanced(text, offset + m[0].length - 1, '(', ')');
    return {
      key: `${file}#${fn.name}`,
      writes: imageFkWritesOf(region),
      body: text.slice(fn.start, offset),
    };
  });
  const assigns = [...text.matchAll(PROPERTY_ASSIGN)].map((m) => {
    const offset = m.index ?? 0;
    const fn = at(offset);
    const end = text.indexOf(';', offset);
    return {
      key: `${file}#${fn.name}`,
      writes: [collapse(text.slice(offset, end === -1 ? undefined : end))],
      body: text.slice(fn.start, offset),
    };
  });
  return [...calls, ...assigns].filter((s) => s.writes.length > 0);
}

/** Each table of `IMAGE_USES` (and the uses without a relation), with its image columns. */
const IMAGE_USE_COLUMNS = new Map<string, string[]>();
for (const [table, column] of [
  ...Object.values(IMAGE_USES),
  ...Object.values(IMAGE_USES_WITHOUT_RELATION),
] as [string, string][])
  IMAGE_USE_COLUMNS.set(table, [...(IMAGE_USE_COLUMNS.get(table) ?? []), column]);

const RAW_WRITE = /\b(?:INSERT\s+INTO|UPDATE)\s+(?:"?public"?\.)?"?(\w+)"?/gi;

/** Raw SQL `INSERT`/`UPDATE` statements that name an image-use column, keyed like `fkSitesIn`. */
function rawImageUseWritesIn(file: string, text: string): FkSite[] {
  return [...text.matchAll(RAW_WRITE)].flatMap((m) => {
    const columns = IMAGE_USE_COLUMNS.get(m[1]);
    if (!columns) return [];
    const offset = m.index ?? 0;
    const statement = rawStatement(text, offset + m[0].length);
    // An INSERT's column list, or an UPDATE's assignments: a column only read is no write.
    const written = /^\s*INSERT/i.test(m[0])
      ? balanced(statement, statement.indexOf('('), '(', ')')
      : (statement.match(/\bSET\b([\s\S]*?)(?:\bWHERE\b|\bFROM\b|\bRETURNING\b|$)/i)?.[1] ?? '')
          .split(',')
          .map((assignment) => assignment.split('=')[0])
          .join(',');
    const writes = columns
      .filter((c) => new RegExp(String.raw`(?:"${c}"|\b${c}\b)`).test(written))
      .map((c) => `${m[1]}.${c}`);
    if (!writes.length) return [];
    const fn = enclosingFunction(text, offset, DECLARATION_OR_PROCEDURE);
    return [{ key: `${file}#${fn.name}`, writes, body: text.slice(fn.start, offset) }];
  });
}

// #endregion

const scan = scanSource(ROOT);
const files = scan.files;
const commentless = new Map(
  files.map((f) => [f, stripComments(readFileSync(join(ROOT, f), 'utf8'))] as const)
);
const collect = (re: RegExp) => files.flatMap((f) => sitesIn(f, commentless.get(f)!, re));
const keysOf = (sites: Site[]) => [...new Set(sites.map((s) => s.key))].sort();
const countsOf = (sites: Site[]) =>
  Object.fromEntries(keysOf(sites).map((k) => [k, sites.filter((s) => s.key === k).length]));
const merged = (sites: Site[], of: (region: string) => string[]) =>
  Object.fromEntries(
    keysOf(sites).map((k) => [k, sites.filter((s) => s.key === k).flatMap((s) => of(s.region))])
  );

describe('population', () => {
  it('scans a real tree', () => {
    expect(files.length).toBeGreaterThan(1000);
    expect(files).toContain('src/server/services/image.service.ts');
    expect(IMAGE_RELATION_FIELDS).toContain('coverImage');
    expect(IMAGE_RELATION_FIELDS).toContain('profilePicture');
  });
});

describe('shared image schemas', () => {
  it('every reference is classified, and no classified reference has gone', () => {
    const re = new RegExp(String.raw`\b(${SCHEMA_NAMES.join('|')})\b`, 'g');
    const actual: Record<string, Partial<Record<SchemaName, number>>> = {};
    for (const f of files) {
      for (const [, name] of scan.code.get(f)!.matchAll(re)) {
        const refs = (actual[f] ??= {});
        refs[name as SchemaName] = (refs[name as SchemaName] ?? 0) + 1;
      }
    }
    expect(actual).toEqual(SCHEMA_REFERENCE_LEDGER);
  });

  it('the generation resource keeps only url and type', () => {
    expect(collapse(scan.code.get('src/server/schema/generation.schema.ts')!)).toContain(
      'image: imageSchema .pick({ url: true, type: true })'
    );
  });
});

describe('Image insert sites', () => {
  const sites = [...collect(WRITE_CALL), ...collect(RAW_INSERT), ...collect(NESTED_CREATE)];

  it('every insert site is classified, and no classified site has gone', () => {
    expect(countsOf(sites)).toEqual(
      Object.fromEntries(Object.entries(INSERT_SITE_LEDGER).map(([k, v]) => [k, v.sites]))
    );
  });

  it('every value spread into a row is listed', () => {
    expect(merged(sites, spreadsOf)).toEqual(
      Object.fromEntries(Object.entries(INSERT_SITE_LEDGER).map(([k, v]) => [k, v.spreads]))
    );
  });

  it('every server-owned column a site assigns is listed', () => {
    expect(merged(sites, serverColumnsOf)).toEqual(
      Object.fromEntries(Object.entries(INSERT_SITE_LEDGER).map(([k, v]) => [k, v.serverColumns]))
    );
  });

  it('each listed guard runs before its write', () => {
    const missing = sites.flatMap((site) =>
      (INSERT_SITE_LEDGER[site.key]?.guards ?? [])
        .filter((guard) => !normalized(site.body).includes(normalized(guard)))
        .map((guard) => `${site.key}: ${guard}`)
    );
    expect(missing).toEqual([]);
  });

  it('the copied-row insert copies no server-owned column', () => {
    const source = commentless.get('src/server/jobs/daily-challenge-processing.ts')!;
    const list = source.match(/const duplicateImageColumns\s*=\s*\[([\s\S]*?)\]/);
    expect(list).not.toBeNull();
    const columns = [...list![1].matchAll(/'(\w+)'/g)].map((m) => m[1]);
    expect(columns).toContain('url');
    expect(columns).not.toContain('id');
    expect(columns).not.toContain('postId');
    expect(columns).not.toContain('index');
  });
});

describe('createImage callers', () => {
  const calls = collect(CREATE_IMAGE_CALL).filter(
    (s) => s.key !== 'src/server/services/image.service.ts#createImage'
  );

  it('every caller is classified, with what it spreads and the columns it passes', () => {
    expect({
      calls: countsOf(calls),
      spreads: merged(calls, spreadsOf),
      serverColumns: merged(calls, serverColumnsOf),
      clientUrl: Object.fromEntries(
        keysOf(calls).map((k) => [
          k,
          calls.filter((s) => s.key === k).map((s) => clientUrlOf(s.region)),
        ])
      ),
    }).toEqual({
      calls: Object.fromEntries(
        Object.entries(CREATE_IMAGE_CALLER_LEDGER).map(([k, v]) => [k, v.calls])
      ),
      spreads: Object.fromEntries(
        Object.entries(CREATE_IMAGE_CALLER_LEDGER).map(([k, v]) => [k, v.spreads])
      ),
      serverColumns: Object.fromEntries(
        Object.entries(CREATE_IMAGE_CALLER_LEDGER).map(([k, v]) => [k, v.serverColumns])
      ),
      clientUrl: Object.fromEntries(
        Object.entries(CREATE_IMAGE_CALLER_LEDGER).map(([k, v]) => [
          k,
          v.clientUrl ?? Array<null>(v.calls).fill(null),
        ])
      ),
    });
  });

  it('addPostImage checks the post before it calls createImage', () => {
    const [site] = calls.filter((s) => s.key.endsWith('#addPostImage'));
    expect(collapse(site.body)).toContain(
      'if (post.userId !== user.id) throw throwAuthorizationError();'
    );
  });

  // The multi-image handlers share createImage's post-owner check per request through
  // addPostImage, which keeps its own per-image check as well. If it stopped forwarding the
  // shared check, createImage would also look the post up once per image.
  it('addPostImage forwards its post-owner check to createImage', () => {
    const [site] = calls.filter((s) => s.key.endsWith('#addPostImage'));
    expect(site.region).toMatch(/[{,]\s*assertPostOwnedBy\s*,/);
  });
});

describe('existing-image references', () => {
  it('every resolveCoverImageId caller has its ownership decision', () => {
    const calls = collect(COVER_RESOLVER_CALL).filter(
      (s) => !s.key.startsWith('src/server/services/cover-image.service.ts#')
    );
    const decided = Object.fromEntries(
      keysOf(calls).map((k) => {
        const regions = calls.filter((s) => s.key === k).map((s) => s.region);
        return [
          k,
          {
            calls: regions.length,
            // Only the absence of `assertOwnership` falls back to the recorded decision, so a
            // caller recorded as passing one goes red the moment it stops.
            decision: regions.every((r) => /\bassertOwnership\s*:/.test(r))
              ? 'assertOwnership'
              : COVER_RESOLVER_CALLER_LEDGER[k]?.decision === 'assertOwnership'
              ? 'MISSING assertOwnership'
              : COVER_RESOLVER_CALLER_LEDGER[k]?.decision ?? 'UNCLASSIFIED',
          },
        ];
      })
    );
    expect(decided).toEqual(COVER_RESOLVER_CALLER_LEDGER);
  });

  it('every write pointing an Image relation at an existing row is classified, and guarded', () => {
    const sites = collect(CONNECT_EXISTING);
    expect(countsOf(sites)).toEqual(
      Object.fromEntries(Object.entries(CONNECT_EXISTING_LEDGER).map(([k, v]) => [k, v.sites]))
    );
    const missing = sites
      .filter((site) => {
        const { guard, guardFollows } = CONNECT_EXISTING_LEDGER[site.key];
        const text = guardFollows ? site.after : site.body;
        return !normalized(text).includes(normalized(guard));
      })
      .map((site) => site.key);
    expect(missing).toEqual([]);
  });

  it("keeps a deal file's copy out of each cover a collection manager points by id", () => {
    const sites = collect(CONNECT_EXISTING);
    const managed = Object.entries(CONNECT_EXISTING_LEDGER).filter(
      ([, v]) => v.decides === 'collection-manager'
    );
    expect(managed.length).toBeGreaterThan(0);
    const missing: string[] = [];
    for (const [key, { dealCopy }] of managed) {
      if (typeof dealCopy !== 'string') missing.push(`${key}: no dealCopy`);
      else
        for (const s of sites.filter((s) => s.key === key))
          if (!normalized(s.body).includes(normalized(dealCopy)))
            missing.push(`${key}: ${dealCopy}`);
    }
    expect(missing).toEqual([]);
  });

  it('only the two collection cover writes decide on the collection manager alone', () => {
    expect(
      Object.entries(CONNECT_EXISTING_LEDGER)
        .filter(([, v]) => v.decides === 'collection-manager')
        .map(([k]) => k)
        .sort()
    ).toEqual([
      'src/server/services/collection.service.ts#updateCollectionCoverImage',
      'src/server/services/collection.service.ts#upsertCollection',
    ]);
  });

  it('the moderator-route resolver callers are reached only from moderator procedures', () => {
    const routerFile = 'src/server/routers/challenge.router.ts';
    const router = scan.code.get(routerFile)!;
    const procedures = [
      ...router.matchAll(/\n  (\w+): (\w+)\b([\s\S]*?)(?=\n  \w+: \w+\b|\n\}\);)/g),
    ];
    const moderatorOnly = Object.entries(COVER_RESOLVER_CALLER_LEDGER)
      .filter(([, v]) => v.decision === 'moderator-route')
      .map(([k]) => k.split('#')[1]);
    expect(moderatorOnly.sort()).toEqual(['upsertChallenge', 'upsertChallengeEvent']);
    for (const fn of moderatorOnly) {
      const call = new RegExp(String.raw`\b${fn}\s*\(`);
      const home = 'src/server/services/challenge.service.ts';
      const callers = files.filter((f) => f !== home && call.test(scan.code.get(f)!));
      expect(callers, fn).toEqual([routerFile]);
      expect(scan.code.get(home)!.match(new RegExp(call, 'g')), fn).toHaveLength(1);
      const via = procedures.filter(([, , , rest]) => call.test(rest)).map(([, , kind]) => kind);
      expect(via, fn).toEqual(['moderatorProcedure']);
    }
  });

  it('the resolver callers recorded as taking no id take a schema without one', () => {
    expect(
      Object.entries(COVER_RESOLVER_CALLER_LEDGER)
        .filter(([, v]) => v.decision === 'input-has-no-id')
        .map(([k]) => k.split('#')[0])
    ).toEqual([
      'src/server/services/crucible.service.ts',
      'src/server/services/crucible.service.ts',
      'src/server/services/storyline.service.ts',
    ]);
    for (const [name, schema] of [
      ['create coverImage', createCrucibleInputBaseSchema.shape.coverImage],
      ['create heroImage', createCrucibleInputBaseSchema.shape.heroImage],
      ['update coverImage', updateCrucibleSchema.shape.coverImage],
      ['update heroImage', updateCrucibleSchema.shape.heroImage],
      ['storyline coverUpload', updateStorylineSchema.shape.coverUpload],
      ['storyline heroUpload', updateStorylineSchema.shape.heroUpload],
    ] as const) {
      const parsed = (schema as z.ZodType).parse({ url: URL_UUID, width: 1, height: 2, id: 7 });
      expect(parsed, name).not.toHaveProperty('id');
    }
  });
});

describe('image foreign-key writes', () => {
  const sites = files
    .filter((f) => f.startsWith('src/server/'))
    .flatMap((f) => fkSitesIn(f, commentless.get(f)!));

  it('every literal image foreign-key write under src/server is classified, and none has gone', () => {
    const actual: Record<string, string[]> = {};
    for (const s of sites) (actual[s.key] ??= []).push(...s.writes);
    expect(actual).toEqual(
      Object.fromEntries(Object.entries(IMAGE_FK_WRITE_LEDGER).map(([k, v]) => [k, v.writes]))
    );
  });

  it('each owner-checked write has its guard before it', () => {
    const owned = Object.entries(IMAGE_FK_WRITE_LEDGER).filter(
      ([, v]) => v.decision === 'owner-checked'
    );
    expect(owned.length).toBeGreaterThan(0);
    const missing: string[] = [];
    for (const [key, { guards }] of owned) {
      expect(guards, key).toBeDefined();
      for (const [write, guard] of Object.entries(guards!)) {
        const at = sites.filter((s) => s.key === key && s.writes.includes(write));
        if (at.length === 0) missing.push(`${key}: no write ${write}`);
        for (const s of at)
          if (!normalized(s.body).includes(normalized(guard))) missing.push(`${key}: ${guard}`);
      }
    }
    expect(missing).toEqual([]);
  });

  it('each route-guard write sits behind its middleware', () => {
    const routed = Object.entries(IMAGE_FK_WRITE_LEDGER)
      .filter(([, v]) => v.decision === 'route-guard')
      .map(([k]) => k);
    expect(routed).toEqual(Object.keys(ROUTE_GUARDS));
    for (const [key, { router, procedure }] of Object.entries(ROUTE_GUARDS)) {
      expect(normalized(commentless.get(router)!), key).toContain(normalized(procedure));
    }
  });

  describe("a deal file's copy", () => {
    const clientIds = Object.entries(IMAGE_FK_WRITE_LEDGER).filter(([, v]) =>
      CLIENT_ID_DECISIONS.includes(v.decision)
    );
    const bodyOf = (file: string, name: string) => {
      const text = commentless.get(file)!;
      const at = text.search(new RegExp(String.raw`\bfunction\s+${name}\s*\(`));
      expect(at, `${file}#${name}`).toBeGreaterThanOrEqual(0);
      return balanced(text, text.indexOf('{', text.indexOf(')', at)), '{', '}');
    };

    it('is kept out by every write whose image id comes from the client', () => {
      expect(clientIds.length).toBeGreaterThan(0);
      expect(clientIds.filter(([, v]) => v.dealCopy === undefined).map(([k]) => k)).toEqual([]);
    });

    it("by a check in the site's own body", () => {
      const missing: string[] = [];
      for (const [key, { dealCopy }] of clientIds) {
        if (dealCopy === 'subject') continue;
        const texts =
          typeof dealCopy === 'string'
            ? [dealCopy]
            : Array.isArray(dealCopy)
            ? dealCopy
            : [dealCopy!.structural];
        const at = sites.filter((s) => s.key === key);
        if (!at.length) missing.push(`${key}: no write`);
        // Every check before the site's last write: the body of the last one holds them all.
        const last = at.at(-1);
        for (const text of texts)
          if (last && !normalized(last.body).includes(normalized(text)))
            missing.push(`${key}: ${text}`);
      }
      expect(missing).toEqual([]);
    });

    // A client id written through a spread `data` object or handed to another module's write,
    // which the literal-write detector does not see. Each names the exact check in its own body.
    const UNSEEN_CLIENT_ID_SITES: Record<string, string> = {
      'src/server/services/model3d.service.ts#upsertModel3D':
        "assertNotDealFileImages([data.thumbnailImageId], 'used here')",
      // Handed on to upsertModel3DFromWorkflow's sourceImageId, dropped when refused.
      'src/server/services/model3d.service.ts#ensureModel3DFromWorkflow':
        'usableHere(claimedSourceImageId!)',
      'src/pages/api/testing/model3d-seed.ts#handler':
        "try { await assertNotDealFileImages( [ ...('imageId' in body.thumbnail ? [body.thumbnail.imageId] : []), ...(body.sourceImageId ? [body.sourceImageId] : []) ], 'used here' ); } catch (e) { return handleEndpointError(res, e); }",
    };

    // Every caller of a `caller-checked` write, by what it passes: an id the server derived, or one
    // it checks in its own body.
    const CALLER_CHECKED_CALLERS: Record<string, Record<string, 'server-derived' | 'checked'>> = {
      'src/server/services/model3d.service.ts#upsertModel3DFromWorkflow': {
        'src/pages/api/testing/model3d-seed.ts#handler': 'checked',
        'src/server/services/orchestrator/handlers/polyGen.handler.ts#handlePolyGenWorkflowResult':
          'server-derived',
      },
    };

    const unseenBody = (key: string) => {
      const [file, name] = key.split('#');
      const text = commentless.get(file)!;
      const arrow = text.search(new RegExp(String.raw`\bconst\s+${name}\s*=\s*async\s*\(`));
      const declared = text.search(new RegExp(String.raw`\bfunction\s+${name}\s*\(`));
      expect(Math.max(arrow, declared), key).toBeGreaterThanOrEqual(0);
      const open =
        arrow >= 0
          ? text.indexOf('=> {', arrow) + 3
          : text.indexOf('{', text.indexOf(')', declared));
      return normalized(balanced(text, open, '{', '}'));
    };

    it('is kept out where a client id reaches a write the detector cannot see', () => {
      const missing: string[] = [];
      for (const [key, check] of Object.entries(UNSEEN_CLIENT_ID_SITES)) {
        if (!unseenBody(key).includes(normalized(check))) missing.push(`${key}: ${check}`);
      }
      expect(missing).toEqual([]);
      expect(normalized(bodyOf('src/server/services/model3d.service.ts', 'usableHere'))).toContain(
        normalized("assertNotDealFileImages([imageId], 'used here')")
      );
    });

    it('is kept out by every caller of a write that trusts its id', () => {
      expect(
        Object.entries(IMAGE_FK_WRITE_LEDGER)
          .filter(([, v]) => v.decision === 'caller-checked')
          .map(([k]) => k)
      ).toEqual(Object.keys(CALLER_CHECKED_CALLERS));
      for (const [key, callers] of Object.entries(CALLER_CHECKED_CALLERS)) {
        const call = new RegExp(String.raw`\b${key.split('#')[1]}\s*\(`, 'g');
        const found = files.flatMap((f) => {
          const text = commentless.get(f)!;
          return [...text.matchAll(call)].map(
            (m) => `${f}#${enclosingFunction(text, m.index!).name}`
          );
        });
        expect(found.sort(), key).toEqual(Object.keys(callers).sort());
        for (const [caller, how] of Object.entries(callers)) {
          if (how !== 'checked') continue;
          expect(Object.keys(UNSEEN_CLIENT_ID_SITES), key).toContain(caller);
          const body = unseenBody(caller);
          const checkAt = body.indexOf(normalized(UNSEEN_CLIENT_ID_SITES[caller]));
          expect(checkAt, caller).toBeGreaterThanOrEqual(0);
          expect(checkAt, caller).toBeLessThan(body.search(call));
        }
      }
    });

    // Ingestion is no deal-file deleter: it removes blocked rows as a moderator would, copies included.
    // A call that dropped the flag would quietly start leaving copies its batch was meant to remove.
    it('is deleted by image ingestion only through its moderator delete', () => {
      const text = commentless.get('src/server/jobs/image-ingestion.ts')!;
      const calls = [...text.matchAll(/(?<![.\w])deleteImages\s*\(/g)].map((m) =>
        normalized(balanced(text, (m.index ?? 0) + m[0].length - 1, '(', ')'))
      );
      expect(calls.length).toBeGreaterThan(0);
      expect(calls.filter((call) => !call.includes('moderatorDelete: true'))).toEqual([]);
    });

    it("by the use check on the written image's own id, directly or through a helper", () => {
      const named = clientIds
        .flatMap(([, v]) => (Array.isArray(v.dealCopy) ? v.dealCopy : [v.dealCopy]))
        .filter((d): d is string => typeof d === 'string' && d !== 'subject');
      for (const text of named)
        expect(
          /^assertNotDealFileImages\(.*, 'used here'\)$/.test(text) ||
            Object.keys(DEAL_COPY_HELPERS).some((helper) => text.startsWith(helper)),
          text
        ).toBe(true);
      for (const [helper, { file, check, lookup }] of Object.entries(DEAL_COPY_HELPERS)) {
        const body = normalized(bodyOf(file, helper.slice(0, -1)));
        expect(body, helper).toContain(normalized(check));
        if (lookup) expect(body, helper).toContain(normalized(lookup));
      }
      // 'used here' reads the deal file and review copy legs alike.
      expect(bodyOf('src/server/services/deal-file-image.ts', 'assertNotDealFileImages')).toContain(
        "act === 'used here' ? serverCopyImageSql : dealFileImageSql"
      );
    });
  });

  it('only the collection cover upsert decides on the collection manager alone', () => {
    expect(
      Object.entries(IMAGE_FK_WRITE_LEDGER)
        .filter(([, v]) => v.decision === 'collection-manager')
        .map(([k]) => k)
    ).toEqual(['src/server/services/collection.service.ts#upsertCollection']);
  });
});

describe('raw SQL image-use writes', () => {
  const sites = files
    .filter((f) => f.startsWith('src/server/'))
    .flatMap((f) => rawImageUseWritesIn(f, commentless.get(f)!));

  it('are each classified, and none has gone', () => {
    const actual: Record<string, string[]> = {};
    for (const s of sites) (actual[s.key] ??= []).push(...s.writes);
    expect(actual).toEqual(
      Object.fromEntries(Object.entries(RAW_IMAGE_USE_WRITE_LEDGER).map(([k, v]) => [k, v.writes]))
    );
  });

  it('keep a deal file copy out wherever the id comes from the client', () => {
    const missing: string[] = [];
    for (const [key, { decision, dealCopy }] of Object.entries(RAW_IMAGE_USE_WRITE_LEDGER)) {
      if (!CLIENT_ID_DECISIONS.includes(decision)) continue;
      if (dealCopy === undefined) missing.push(`${key}: no dealCopy`);
      else if (dealCopy !== 'subject') {
        const texts =
          typeof dealCopy === 'string'
            ? [dealCopy]
            : Array.isArray(dealCopy)
            ? dealCopy
            : [dealCopy.structural];
        for (const s of sites.filter((s) => s.key === key))
          for (const text of texts)
            if (!normalized(s.body).includes(normalized(text))) missing.push(`${key}: ${text}`);
      }
    }
    expect(missing).toEqual([]);
  });

  it('finds an INSERT column list and an UPDATE assignment, not a column only read (control)', () => {
    const src = [
      'async function a(ids) { await db.$executeRaw`INSERT INTO "CollectionItem" ("collectionId", "imageId") VALUES (1, 2)`; }',
      'async function b(id) { await db.$executeRaw`UPDATE "ServiceDealFile" SET "imageId" = NULL WHERE id = ${id}`; }',
      'async function c(id) { await db.$executeRaw`UPDATE "CollectionItem" SET note = "imageId" || 1 WHERE "imageId" = ${id}`; }',
    ].join('\n');
    expect(rawImageUseWritesIn('x.ts', src).map((s) => [s.key, s.writes])).toEqual([
      ['x.ts#a', ['CollectionItem.imageId']],
      ['x.ts#b', ['ServiceDealFile.imageId']],
    ]);
    // The writer the first scanner missed.
    expect(
      sites.filter((s) => s.key === 'src/server/events/turf/flag-day.ts#swapFlagDay')
    ).toHaveLength(2);
  });
});

describe('detector controls', () => {
  it('finds image foreign-key writes in call arguments and data assignments, not lookups', () => {
    const src = [
      'async function a(input) { await db.x.update({ where: { imageId: input.w }, data: { coverImageId: input.c, fooImageId: input.f, name: 1 }, select: { iconId: true } }); }',
      'async function b(imageId) { await tx.y.createMany({ data: ids.map((id) => ({ imageId, coverId: id })) }); }',
      'async function c(input) { const data = {}; data.heroImageId = input.h; data["profilePictureId"] = null; await db.z.update({ data }); }',
      'async function d() { await db.w.findMany({ where: { imageId: 1 } }); }',
    ].join('\n');
    const found = fkSitesIn('x.ts', stripComments(src)).map((s) => [s.key, s.writes]);
    expect(found).toEqual([
      ['x.ts#a', ['coverImageId: input.c', 'fooImageId: input.f']],
      ['x.ts#b', ['coverId: id', 'imageId']],
      ['x.ts#c', ['data.heroImageId = input.h']],
      ['x.ts#c', ['data["profilePictureId"] = null']],
    ]);
  });

  it('keys a write inside a tRPC procedure by the procedure', () => {
    const src =
      'const r = router({\n  setCover: protectedProcedure\n    .mutation(async ({ input }) => { await db.p.update({ data: { coverImageId: input.id } }); }),\n});';
    expect(fkSitesIn('x.ts', src).map((s) => s.key)).toEqual(['x.ts#setCover']);
  });

  const at = (src: string, re: RegExp) => sitesIn('x.ts', stripComments(src), re);

  it('finds an Image relation pointed at an existing row in every spelling', () => {
    const src = [
      'async function a(i) { await db.x.update({ data: { image: { connect: { id: i } } } }); }',
      'async function b(id) { await db.x.update({ data: { coverImage: { connect: { id } } } }); }',
      'async function c(i) { await db.x.update({ data: { image: { connectOrCreate: { where: { id: i }, create: {} } } } }); }',
      'async function d(i) { await db.x.update({ data: { modelVersions: { connect: { id: i } } } }); }',
    ].join('\n');
    expect(keysOf(at(src, CONNECT_EXISTING))).toEqual(['x.ts#a', 'x.ts#b', 'x.ts#c']);
  });

  it('reads the spreads and server columns of a write call', () => {
    const [site] = at(
      'async function add(input) {\n  await db.image.create({ data: { ...input, ...pickClientImageColumns(input), postId: input.postId, index: 2 }, select: { id: true } });\n}',
      WRITE_CALL
    );
    expect(site.key).toBe('x.ts#add');
    expect(spreadsOf(site.region)).toEqual(['input', 'pickClientImageColumns(input)']);
    expect(serverColumnsOf(site.region)).toEqual(['postId: input.postId', 'index: 2']);
  });

  it('finds a nested Image relation create behind a conditional', () => {
    const [site] = at(
      'async function save(p) {\n  await db.user.update({ data: { coverImage: p\n ? { connectOrCreate: { where: { id: p.id }, create: { ...p } } } : undefined } });\n}',
      NESTED_CREATE
    );
    expect(site.key).toBe('x.ts#save');
    expect(spreadsOf(site.region)).toEqual(['p']);
    expect(serverColumnsOf(site.region)).toEqual(['id: p.id']);
  });

  it('reads shorthand and quoted server columns, and parenthesised spreads', () => {
    const [site] = at(
      "async function add(i, postId, index) {\n  await db.image.create({ data: { ...(i as X), postId, index, 'id': 5 } });\n}",
      WRITE_CALL
    );
    expect(spreadsOf(site.region)).toEqual(['(i as X)']);
    expect(serverColumnsOf(site.region).sort()).toEqual(['id: 5', 'index', 'postId']);
  });

  it('ignores a write call in a comment', () => {
    expect(at('// db.image.create({ data: { ...x } })\nconst a = 1;', WRITE_CALL)).toEqual([]);
  });

  it('finds createImage and deps.createImage calls, but not another method of that name', () => {
    const sites = at(
      'async function f(i) { await createImage({ ...i, postId: 1 }); await deps.createImage({ url }); await other.createImage({ url }); }',
      CREATE_IMAGE_CALL
    );
    expect(sites).toHaveLength(2);
    expect(spreadsOf(sites[0].region)).toEqual(['i']);
    expect(serverColumnsOf(sites[0].region)).toEqual(['postId: 1']);
  });

  it('finds a raw insert', () => {
    expect(
      at(
        'async function dup() { await q(`INSERT INTO "Image" (url) VALUES (1)`); }',
        RAW_INSERT
      ).map((s) => s.key)
    ).toEqual(['x.ts#dup']);
  });
});
