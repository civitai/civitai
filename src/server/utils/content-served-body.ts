import {
  isCsamHeldBodyImage,
  isServableBodyImage,
  readerArticleBody,
  removeBodyMedia,
  siteMediumKept,
  type ArticleBodyImageState,
} from '~/server/utils/article-body-media';
import {
  appendStoredMedia,
  keepWithheldMedia,
  restoreWithheldMedia,
  withheldMediaPlaceholders,
} from '~/server/utils/article-withheld-media';
import { ownerMediaAllowed } from '~/server/common/image-block-marker';
import { isRatingWithinCap } from '~/shared/utils/rating-cap';
import {
  WITHHELD_HREF_ATTRIBUTE,
  WITHHELD_MEDIA_TYPE,
} from '~/shared/constants/withheld-media.constants';

/** A body image as the served-body and put-back rules read it: a linked row and its state. */
export type ServedBodyImage = ArticleBodyImageState & {
  id: number;
  userId: number;
  minor: boolean | null;
};

/**
 * A body image withheld from the body's own author beyond the report-listed rule: held for csam
 * review, or under a block that refuses its owner the media (`ownerMediaAllowed`). The served body
 * strips it (a placeholder on the edit form) and a save puts it back.
 */
export function withheldFromAuthor(
  image: { needsReview: string | null } & Parameters<typeof ownerMediaAllowed>[0]
) {
  return isCsamHeldBodyImage(image) || !ownerMediaAllowed(image);
}

/**
 * The body a viewer is served, and the linked images it keeps. `bodyImages` are the rows linked to
 * the entity; `listedHidden` the report-listed ones this viewer may not see.
 * - Neither owner nor moderator: servable images owned by `ownerId` and, given `browsingLevel`,
 *   rated wholly within it; site media not among them leaves (`readerArticleBody`), and so does an
 *   off-site `img` given `dropOffSiteImages`.
 * - Owner: all but what is withheld from the author (`withheldFromAuthor`).
 * - Moderator: all but `listedHidden`.
 * Owner and moderator keep site media with no link only given `keepUnlinked`. On the `edit` read
 * an owner's or moderator's withheld image becomes a placeholder, which a save puts back
 * (`withheldOnSave`).
 */
export function servedBody<T extends ServedBodyImage>(
  content: string,
  {
    bodyImages,
    listedHidden,
    isOwner,
    isModerator,
    ownerId,
    edit = false,
    keepUnlinked = false,
    rowUrls,
    dropOffSiteImages = false,
    browsingLevel,
  }: {
    bodyImages: T[];
    listedHidden: ReadonlySet<number>;
    isOwner: boolean;
    isModerator: boolean;
    ownerId: number;
    edit?: boolean;
    keepUnlinked?: boolean;
    /** Urls with an `Image` row; for a reader, media naming one not linked here leaves. */
    rowUrls?: ReadonlySet<string>;
    dropOffSiteImages?: boolean;
    /** A reader's cap: an image rated outside it is withheld like a listed one. */
    browsingLevel?: number;
  }
) {
  const reader = !isModerator && !isOwner;
  const hidden =
    reader && browsingLevel !== undefined
      ? new Set([
          ...listedHidden,
          ...bodyImages
            .filter((image) => !isRatingWithinCap(image.nsfwLevel, browsingLevel))
            .map((image) => image.id),
        ])
      : listedHidden;
  const kept = bodyImages.filter(
    (image) =>
      !hidden.has(image.id) &&
      (isModerator ||
        (isOwner
          ? !withheldFromAuthor(image)
          : isServableBodyImage(image) && image.userId === ownerId))
  );
  if (!content) return { content, kept };
  if (reader) {
    return {
      kept,
      content: readerArticleBody(content, bodyImages, hidden, {
        rowUrls,
        ownerId,
        dropOffSiteImages,
      }).content,
    };
  }
  // On the edit form a listed body image, and one withheld from its author, is placeholdered, not
  // dropped, so a save keeps it; it stays withheld so the strip below catches any other spelling.
  const placeholdered = edit
    ? bodyImages
        .filter(
          (image) =>
            listedHidden.has(image.id) || (isOwner && !isModerator && withheldFromAuthor(image))
        )
        .map((image) => image.url)
    : [];
  const body = placeholdered.length
    ? withheldMediaPlaceholders(content, new Set(placeholdered))
    : content;
  return {
    kept,
    content: removeBodyMedia(body, {
      withheld: bodyImages.filter((image) => !kept.includes(image)).map((image) => image.url),
      keepSiteMedia: keepUnlinked ? undefined : new Set(bodyImages.map((image) => image.url)),
    }),
  };
}

/** Whether a save of `sent` over `stored` may drop or name media its saver was not shown. */
export function mayDropWithheld(sent: string, stored: string | null | undefined) {
  return (
    sent.includes(WITHHELD_MEDIA_TYPE) ||
    sent.includes(WITHHELD_HREF_ATTRIBUTE) ||
    (!!stored && sent !== stored)
  );
}

/**
 * The inverse of `servedBody` for a save: `sent` with the stored media its saver was not shown put
 * back. A report-listed image (`listedHidden`) and, when the author saves, one withheld from them
 * goes back in place for an edit-form placeholder, else (unless `editForm`, where deleting the
 * placeholder deletes it) at the end. Given `unlinkedHiddenFrom`, the linked urls of a body whose
 * saver was not shown its unlinked site media, that media goes back at the end too. The result
 * skipped the input sanitizer when it differs from `sent`.
 */
export function withheldOnSave({
  sent,
  stored,
  connected,
  listedHidden,
  authorSaves,
  editForm,
  unlinkedHiddenFrom,
}: {
  sent: string;
  stored: string | null | undefined;
  connected: Pick<ServedBodyImage, 'id' | 'url' | 'needsReview' | 'ingestion' | 'blockedFor'>[];
  listedHidden: ReadonlySet<number>;
  authorSaves: boolean;
  editForm: boolean;
  unlinkedHiddenFrom?: ReadonlySet<string>;
}) {
  const hiddenUrls = new Set(
    connected
      .filter((image) => listedHidden.has(image.id) || (authorSaves && withheldFromAuthor(image)))
      .map((image) => image.url)
  );
  const restored = restoreWithheldMedia(sent, stored, hiddenUrls);
  const withheldKept = editForm ? restored : keepWithheldMedia(restored, stored, hiddenUrls);
  if (!stored || !unlinkedHiddenFrom) return withheldKept;
  const shown = siteMediumKept(unlinkedHiddenFrom);
  return appendStoredMedia(withheldKept, stored, (src, tag) => !shown(tag, src));
}
