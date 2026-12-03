import { blockLeavesMedia } from '~/server/common/image-block-marker';
import {
  imageRestrictionSelect,
  isImageServable,
  withReviewForViewer,
  withServableImage,
  type RestrictableImage,
} from '~/server/common/image-visibility';
import {
  BlockedByUsers,
  BlockedUsers,
  HiddenUsers,
} from '~/server/services/user-preferences.service';
import {
  ComicPanelStatus,
  ComicProjectStatus,
  ImageIngestionStatus,
} from '~/shared/utils/prisma/enums';

/** The panels the public reader serves, as a Prisma `panels` relation filter. */
export const readerPanelsWhere = {
  status: ComicPanelStatus.Ready,
  imageUrl: { not: null },
} as const;

type ReaderPanel = {
  image: { tosViolation: boolean; needsReview: string | null; ingestion: string } | null;
};

/** A panel whose image is not yet clean, which holds its chapter back from anyone but owner and mods. */
export const isPanelTainted = ({ image }: ReaderPanel) =>
  !image ||
  image.tosViolation ||
  !!image.needsReview ||
  image.ingestion !== ImageIngestionStatus.Scanned;

/** What `withholdRestrictedPanelImages` reads from a panel's `Image`. */
export const panelImageVisibilitySelect = {
  ...imageRestrictionSelect,
  ingestion: true,
  blockedFor: true,
} as const;

type PanelImage = RestrictableImage & { ingestion: string; blockedFor: string | null };

/** What `withServableCover` reads beyond `imageRestrictionSelect`. */
export const coverBlockSelect = { ingestion: true, blockedFor: true } as const;

export { blockLeavesMedia };

/** The `isImageServable` options of a comics read: a moderator keeps a minor hold, an owner on a
 *  session or full key (`ownerSeesHeld`) their own held image. */
const comicsView = (actsAsModerator: boolean, ownerSeesHeld: boolean) => ({
  minorHoldVisible: actsAsModerator,
  ownerSeesHeld,
});

/** Whether a comics read withholds `image` from `viewerId` (`withholdRestrictedPanelImages`'s rule). */
export const isComicImageWithheld = (
  image: RestrictableImage,
  viewerId?: number | null,
  actsAsModerator = false,
  ownerSeesHeld = false
) => !isImageServable(image, viewerId, comicsView(actsAsModerator, ownerSeesHeld));

/** `withServableImage` for a cover or hero image, also withheld where `blockLeavesMedia` is false,
 *  carrying only the review state `withReviewForViewer` gives the viewer. */
export function withServableCover<
  K extends PropertyKey,
  T extends { [P in K]: PanelImage | null | undefined }
>(row: T, key: K, viewerId?: number | null, actsAsModerator = false, ownerSeesHeld = false) {
  const servable = withServableImage(
    row,
    key,
    viewerId,
    comicsView(actsAsModerator, ownerSeesHeld)
  );
  const image = servable[key];
  if (!image) return servable;
  return {
    ...servable,
    [key]: blockLeavesMedia(image, viewerId, actsAsModerator)
      ? withReviewForViewer(image, viewerId, actsAsModerator)
      : null,
  };
}

/**
 * Withholds each panel image `viewerId` may not see, and the media of each one `blockLeavesMedia`
 * refuses them, blur hash included. A blocked panel keeps its image row so its owner still sees the
 * block.
 * Unlike a tainted panel this keeps the chapter up: only a re-rating below R lifts the restriction,
 * so holding the chapter back would never end.
 */
export function withholdRestrictedPanelImages<I extends PanelImage & { hash?: string | null }>(
  chapters: { panels: { imageUrl: string | null; image: I | null }[] }[],
  viewerId?: number,
  actsAsModerator = false,
  ownerSeesHeld = false
) {
  for (const { panels } of chapters) {
    for (const panel of panels) {
      if (!panel.image) continue;
      if (isComicImageWithheld(panel.image, viewerId, actsAsModerator, ownerSeesHeld)) {
        panel.imageUrl = null;
        panel.image = null;
        continue;
      }
      if (!blockLeavesMedia(panel.image, viewerId, actsAsModerator)) {
        panel.imageUrl = null;
        if (panel.image.hash != null) panel.image = { ...panel.image, hash: null };
      }
      // withReviewForViewer's return type omits needsReview; the cast restores I.
      panel.image = withReviewForViewer(panel.image, viewerId, actsAsModerator) as I;
    }
  }
}

type ReaderProject = {
  userId: number;
  status: string;
  tosViolation: boolean;
  publishedAt: Date | null;
  user: { bannedAt: Date | null } | null;
};

/**
 * Whether the public reader refuses this project to the viewer, before it looks at any chapter. A
 * deleted project is refused to everyone; the rest pass its owner and moderators.
 */
export async function isComicProjectHidden(
  project: ReaderProject,
  viewer: { id: number; isModerator?: boolean } | null | undefined
) {
  if (project.status === ComicProjectStatus.Deleted) return true;
  if (viewer && (viewer.id === project.userId || viewer.isModerator === true)) return false;
  if (project.tosViolation || project.user?.bannedAt || project.publishedAt == null) return true;
  const excluded = await Promise.all([
    HiddenUsers.getCached({ userId: viewer?.id }),
    BlockedByUsers.getCached({ userId: viewer?.id }),
    BlockedUsers.getCached({ userId: viewer?.id }),
  ]);
  return excluded.flat().some((u) => u.id === project.userId);
}
