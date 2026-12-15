import { Prisma } from '@prisma/client';
import { csamHeldImageSql } from '@civitai/shared/csam-held';
import { TRPCError } from '@trpc/server';
import type { ImageConnectionType } from '~/server/common/enums';
import { dbWrite } from '~/server/db/client';
import { logToAxiom } from '~/server/logging/client';
import {
  getContentMedia,
  nonUploadContentMediaUrls,
} from '~/server/services/article-content-cleanup.service';
import { assertNotDealFileImages } from '~/server/services/deal-file-image';
import {
  ARTICLE_CONTENT_IMAGE_UNAVAILABLE_MESSAGE,
  ARTICLE_CONTENT_LINK_UNAVAILABLE_MESSAGE,
  assertClientImageUrlsUsable,
  assertClientKeysIssuedToCaller,
  COVER_IMAGE_UNAVAILABLE_MESSAGE,
  imageUrlUnavailableError,
  keyIssuers,
  serverCopySql,
} from '~/server/services/image-url-ownership';
import {
  CSAM_HELD_REVIEW,
  isSiteUploadMediaUrl,
  offSiteImageSources,
  siteLinkUuidsIn,
} from '~/server/utils/article-body-media';
import type { MediaType } from '~/shared/utils/prisma/enums';
import { ImageIngestionStatus } from '~/shared/utils/prisma/enums';
import type { ExtractedMedia } from '~/utils/article-helpers';

export const MODEL_DESCRIPTION_IMAGE_UNAVAILABLE_MESSAGE =
  'One of the images in this model description is no longer available. Please re-upload it.';

export const MODEL_DESCRIPTION_OFF_SITE_IMAGE_MESSAGE =
  "Images from other websites can't be used in a model description. Upload the image with the editor's image button instead, then save again.";

/** At most this many keys each description field of a model save adds are looked up; the rest stay unlinked. */
export const MODEL_ADDED_KEY_LOOKUPS = 100;

type Tx = Prisma.TransactionClient;

/** The content image urls of `content` with no `Image` row. */
export async function contentUrlsWithoutRows(content: string) {
  const urls = [...new Set(getContentMedia(content).map((media) => media.url))];
  if (!urls.length) return [];
  // primary: it decides which of a save's urls are still unlinked, so rows created moments ago count.
  const existing = await dbWrite.image.findMany({
    where: { url: { in: urls } },
    select: { url: true },
  });
  const existingUrls = new Set(existing.map((image) => image.url));
  return urls.filter((url) => !existingUrls.has(url));
}

/** Each check takes a bounded number of keys; a body can hold more images than that. */
const CONTENT_URLS_PER_CHECK = 16;
export function urlChunks(urls: string[]) {
  const chunks: string[][] = [];
  for (let i = 0; i < urls.length; i += CONTENT_URLS_PER_CHECK) {
    chunks.push(urls.slice(i, i + CONTENT_URLS_PER_CHECK));
  }
  return chunks;
}

const contentMediaUrls = (content: string | null | undefined) =>
  content ? getContentMedia(content).map((media) => media.url) : [];

/**
 * The content urls a link would create rows for, checked against the body's owner before a save.
 * A url already in `storedContent` never refuses a model save.
 */
export async function assertContentUrlsUsable({
  content,
  storedContent,
  userId,
  ownerId,
  kind,
  beforeKeyChecks,
  storedKeysAlsoIssuedTo,
}: {
  content: string;
  storedContent?: string | null;
  userId: number;
  ownerId: number;
  kind: 'article' | 'model';
  /** Run before the key checks when the body names a url with no row. */
  beforeKeyChecks?: () => Promise<unknown>;
  /**
   * Article: who besides the owner a stored url's key may be issued to (the editor its hold settles
   * against). The saver's own keys count only among the urls the save adds.
   */
  storedKeysAlsoIssuedTo?: () => Promise<number | undefined>;
}) {
  const imageMessage =
    kind === 'model'
      ? MODEL_DESCRIPTION_IMAGE_UNAVAILABLE_MESSAGE
      : ARTICLE_CONTENT_IMAGE_UNAVAILABLE_MESSAGE;
  // Body media must be site uploads; a url already stored still saves.
  const storedNonUpload = new Set(storedContent ? nonUploadContentMediaUrls(storedContent) : []);
  if (nonUploadContentMediaUrls(content).some((url) => !storedNonUpload.has(url)))
    throw imageUrlUnavailableError(
      kind === 'model' ? MODEL_DESCRIPTION_OFF_SITE_IMAGE_MESSAGE : imageMessage
    );
  const missing = await contentUrlsWithoutRows(content);
  const stored = new Set(contentMediaUrls(storedContent));
  // A url this save adds may name an existing row; linking skips a copy already stored.
  const added = [...new Set(contentMediaUrls(content))].filter((url) => !stored.has(url));
  if (kind === 'model') {
    const storedOffSite = new Set(storedContent ? offSiteImageSources(storedContent) : []);
    if (offSiteImageSources(content).some((src) => !storedOffSite.has(src)))
      throw imageUrlUnavailableError(MODEL_DESCRIPTION_OFF_SITE_IMAGE_MESSAGE);
  } else {
    // A link adds no row, so one to a site image with none (and not uploaded by this save) is refused.
    const media = new Set(contentMediaUrls(content).map((url) => url.toLowerCase()));
    const storedLinks = new Set(storedContent ? siteLinkUuidsIn(storedContent) : []);
    const addedLinks = siteLinkUuidsIn(content).filter(
      (uuid) => !storedLinks.has(uuid) && !media.has(uuid)
    );
    if (addedLinks.length) {
      // primary: guards the save, as the media check below.
      const rows = await dbWrite.image.findMany({
        // Both cases, as keys are stored; `lower(url)` would skip the url index.
        where: { url: { in: [...addedLinks, ...addedLinks.map((uuid) => uuid.toUpperCase())] } },
        select: { url: true },
      });
      const rowed = new Set(rows.map((row) => row.url.toLowerCase()));
      if (addedLinks.some((uuid) => !rowed.has(uuid)))
        throw imageUrlUnavailableError(ARTICLE_CONTENT_LINK_UNAVAILABLE_MESSAGE);
    }
  }
  if (added.length) {
    // primary: guards the save, and a copy recorded moments ago must already refuse.
    const rows = await dbWrite.image.findMany({
      where: { url: { in: added } },
      select: { id: true, url: true, userId: true },
    });
    await assertNotDealFileImages(
      rows.map((row) => row.id),
      'used here'
    );
    const ownUrls = new Set(rows.filter((row) => row.userId === ownerId).map((row) => row.url));
    if (rows.some((row) => !ownUrls.has(row.url))) throw imageUrlUnavailableError(imageMessage);
  }
  try {
    if (missing.length) await beforeKeyChecks?.();
    const addedMissing = missing.filter((url) => !stored.has(url));
    if (kind === 'model') {
      for (const urls of urlChunks(addedMissing.slice(0, MODEL_ADDED_KEY_LOOKUPS))) {
        await assertClientImageUrlsUsable({ urls, userId: ownerId, site: 'model-description' });
        const { issuedToOthers } = await keyIssuers({
          urls,
          userId: ownerId,
          alsoIssuedTo: userId,
        });
        if (issuedToOthers.length) throw imageUrlUnavailableError();
      }
      return;
    }
    for (const urls of urlChunks(addedMissing)) {
      await assertClientImageUrlsUsable({ urls, userId: ownerId, site: 'article-content' });
      await assertClientKeysIssuedToCaller({
        urls,
        userId: ownerId,
        alsoIssuedTo: userId,
        site: 'article-content',
      });
    }
    const storedMissing = missing.filter((url) => stored.has(url));
    const storedAlsoIssuedTo = storedMissing.length ? await storedKeysAlsoIssuedTo?.() : undefined;
    for (const urls of urlChunks(storedMissing)) {
      await assertClientImageUrlsUsable({
        urls,
        userId: ownerId,
        shopArtwork: false,
        site: 'article-content',
      });
      const { issuedToOthers } = await keyIssuers({
        urls,
        userId: ownerId,
        alsoIssuedTo: storedAlsoIssuedTo,
      });
      if (issuedToOthers.length) throw imageUrlUnavailableError();
    }
  } catch (error) {
    if (error instanceof TRPCError && error.message === COVER_IMAGE_UNAVAILABLE_MESSAGE)
      throw imageUrlUnavailableError(imageMessage);
    throw error;
  }
}

/** Advisory lock namespace for content image urls (`linkContentImagesInTx`). */
const CONTENT_URL_LOCK_NAMESPACE = 71_003;

/**
 * Locks each url (case-folded) for the rest of `tx`, in sorted order so two linkers never
 * deadlock: `Image.url` is not unique, so this is what stops two of them making a row each.
 */
async function lockContentUrls(tx: Pick<Tx, '$queryRaw'>, urls: string[]) {
  const keys = [...new Set(urls.map((url) => url.toLowerCase()))];
  if (!keys.length) return;
  await tx.$queryRaw`
    SELECT count(*)::int AS locked FROM (
      SELECT pg_advisory_xact_lock(${CONTENT_URL_LOCK_NAMESPACE}::int, h)
      FROM (SELECT DISTINCT hashtext(k) AS h FROM unnest(${keys}::text[]) k ORDER BY 1) hashes
    ) locks
  `;
}

/**
 * Links `media` to one entity inside `tx`: the owner's rows connect, a url whose rows are all
 * someone else's gets neither a link nor a new row, a server copy is skipped, and a url with no row
 * gets a Pending row owned by `ownerId` when it is a site upload and `creatable` says so. Takes the
 * urls' advisory locks first. Returns every row of a body url the owner has (the orphan check's
 * keep list), the rows it created and the owner's rows still Pending.
 */
export async function linkContentImagesInTx(
  tx: Tx,
  {
    entityType,
    entityId,
    media,
    ownerId,
    creatable,
  }: {
    entityType: ImageConnectionType;
    entityId: number;
    media: ExtractedMedia[];
    ownerId: number;
    creatable: (url: string) => boolean;
  }
) {
  const imageUrls = [...new Set(media.map((medium) => medium.url))];
  await lockContentUrls(tx, imageUrls);
  const rowsByUrl = imageUrls.length
    ? await tx.image.findMany({
        where: { url: { in: imageUrls } },
        select: { id: true, url: true, type: true, ingestion: true, userId: true },
      })
    : [];
  const existingImages = rowsByUrl
    .filter((img) => img.userId === ownerId)
    .map(({ userId: _userId, ...img }) => img);
  const urlsWithRows = new Set(rowsByUrl.map((img) => img.url));
  const existingUrlMap = new Map(existingImages.map((img) => [img.url, img]));
  // Still content, so never an orphan, but no connection: it serves its deal or review only.
  const copyIds = existingImages.length
    ? new Set(
        (
          await tx.$queryRaw<{ id: number }[]>`
            SELECT i.id FROM "Image" i
            WHERE i.id IN (${Prisma.join(existingImages.map((img) => img.id))})
              AND ${serverCopySql('i')}
          `
        ).map((row) => row.id)
      )
    : new Set<number>();
  if (copyIds.size)
    logToAxiom({
      type: 'info',
      name: 'content-copy-skipped',
      message: 'skipped linking a server copy in content',
      payload: { entityType, entityId, count: copyIds.size },
    });

  const seen = new Set<string>();
  const missingMedia = media.filter((medium) => {
    if (seen.has(medium.url)) return false;
    seen.add(medium.url);
    return (
      !urlsWithRows.has(medium.url) && isSiteUploadMediaUrl(medium.url) && creatable(medium.url)
    );
  });
  const created: { id: number; url: string; type: MediaType }[] = [];
  if (missingMedia.length) {
    const newImages = await tx.image.createManyAndReturn({
      data: missingMedia.map((medium) => ({
        url: medium.url,
        // The owner's, whoever saved: only the owner's rows link.
        userId: ownerId,
        type: medium.type,
        name: medium.alt,
        ingestion: ImageIngestionStatus.Pending,
        scanRequestedAt: new Date(),
      })),
      select: { id: true, url: true, type: true },
    });
    for (const img of newImages) {
      existingUrlMap.set(img.url, { ...img, ingestion: ImageIngestionStatus.Pending });
      created.push(img);
    }
  }

  for (const url of imageUrls) {
    const image = existingUrlMap.get(url);
    if (!image || copyIds.has(image.id)) continue;
    await tx.imageConnection.upsert({
      where: { imageId_entityType_entityId: { imageId: image.id, entityType, entityId } },
      create: { imageId: image.id, entityType, entityId },
      update: {},
    });
  }

  return {
    // Every row of a body url, not one per url: `Image.url` is not unique.
    contentImageIds: [...existingImages, ...created].map((img) => img.id),
    created,
    pendingExisting: existingImages.filter(
      (img) => img.ingestion === ImageIngestionStatus.Pending && !copyIds.has(img.id)
    ),
  };
}

/**
 * The images connected to an entity as `entityType` but not in `keepImageIds`. A csam-held image
 * (`csamHeldImageSql`, or flagged `CSAM_HELD_REVIEW`) is never one: its owner's save never carries
 * it, and only a moderator may drop its link.
 */
export async function orphanedConnectionImageIds(
  db: Pick<Tx, 'imageConnection' | '$queryRaw'>,
  entityType: ImageConnectionType,
  entityId: number,
  keepImageIds: number[]
) {
  const linked = (
    await db.imageConnection.findMany({
      where: { entityType, entityId, imageId: { notIn: keepImageIds } },
      select: { imageId: true },
    })
  ).map((conn) => conn.imageId);
  if (!linked.length) return [];
  // A deleted image (no foreign key in production) has no row here, so its connection is pruned.
  const held = await db.$queryRaw<{ id: number }[]>`
    SELECT i.id FROM "Image" i
    WHERE i.id IN (${Prisma.join(linked)})
      AND (${Prisma.raw(csamHeldImageSql('i'))} OR i."needsReview" = ${CSAM_HELD_REVIEW})
  `;
  const heldIds = new Set(held.map((row) => row.id));
  return linked.filter((imageId) => !heldIds.has(imageId));
}
