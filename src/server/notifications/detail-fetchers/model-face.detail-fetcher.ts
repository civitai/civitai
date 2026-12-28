import {
  createDetailFetcher,
  type DetailFetcherContext,
} from '~/server/notifications/detail-fetchers/base.detail-fetcher';
import { featuredNotifications } from '~/server/notifications/featured.notifications';
import { mentionNotifications } from '~/server/notifications/mention.notifications';
import { modelNotifications } from '~/server/notifications/model.notifications';
import { getServedModelNames, servesOwnNames } from '~/server/services/model-sfw-face.service';
import { commentNotifications } from '~/server/notifications/comment.notifications';
import { minorFlagNotifications } from '~/server/notifications/minor-flag.notifications';
import { reactionNotifications } from '~/server/notifications/reaction.notifications';
import { reviewNotifications } from '~/server/notifications/review.notifications';
import { unpublishNotifications } from '~/server/notifications/unpublish.notifications';
import { textScanFlagNotifications } from '~/server/notifications/text-scan-flag.notifications';

/**
 * Renders a model's served name at read time. The names are stored when the
 * notification is written, for a recipient whose site is unknown, and a face set later would never
 * reach them.
 */
export const modelFaceDetailFetcher = createDetailFetcher({
  types: [
    ...Object.keys(modelNotifications),
    ...Object.keys(featuredNotifications),
    ...Object.keys(mentionNotifications),
    ...Object.keys(commentNotifications),
    ...Object.keys(reviewNotifications),
    ...Object.keys(reactionNotifications),
    ...Object.keys(unpublishNotifications),
    ...Object.keys(minorFlagNotifications),
    ...Object.keys(textScanFlagNotifications),
  ],
  fetcher: async (notifications, { db, site, showSfwFace }) => {
    if (!notifications.length || servesOwnNames(site, showSfwFace)) return;

    // Stored with names only: an image milestone lists the image's models, and a new-post-comment
    // written before it stored `modelId` names the post's model.
    const milestones = notifications.filter(
      (n) =>
        n.type === 'image-reaction-milestone' &&
        typeof n.details.imageId === 'number' &&
        Array.isArray(n.details.models)
    );
    const postComments = notifications.filter(
      (n) =>
        n.type === 'new-post-comment' &&
        typeof n.details.modelId !== 'number' &&
        typeof n.details.modelName === 'string' &&
        typeof n.details.postId === 'number'
    );
    const [imageModels, postModels] = await Promise.all([
      readImageModels(
        db,
        milestones.map((n) => n.details.imageId as number)
      ),
      readPostModelIds(
        db,
        postComments.map((n) => n.details.postId as number)
      ),
    ]);
    for (const n of postComments) {
      const modelId = postModels.get(n.details.postId as number);
      if (modelId != null) n.details = { ...n.details, modelId };
    }

    const named = notifications.filter(
      (n) => typeof n.details.modelId === 'number' && typeof n.details.modelName === 'string'
    );
    const served = await getServedModelNames(
      [
        ...named.map((n) => n.details.modelId as number),
        ...[...imageModels.values()].flatMap((models) => models.map((m) => m.id)),
      ],
      site,
      showSfwFace
    );
    for (const n of named) {
      const modelName = served.models.get(n.details.modelId as number);
      if (modelName) n.details = { ...n.details, modelName };
    }
    for (const n of milestones) {
      const models = imageModels.get(n.details.imageId as number);
      if (!models?.length) continue;
      n.details = {
        ...n.details,
        models: models.map((m) => served.models.get(m.id) ?? m.name),
      };
    }
  },
});

async function readImageModels(db: DetailFetcherContext['db'], imageIds: number[]) {
  const byImage = new Map<number, { id: number; name: string }[]>();
  if (!imageIds.length) return byImage;
  const rows = await db.imageResourceNew.findMany({
    // An orphaned row (its version hard-deleted) would make the required relation throw.
    where: { imageId: { in: [...new Set(imageIds)] }, modelVersion: { is: {} } },
    select: {
      imageId: true,
      modelVersion: { select: { model: { select: { id: true, name: true } } } },
    },
  });
  for (const { imageId, modelVersion } of rows) {
    const models = byImage.get(imageId) ?? [];
    if (!models.some((m) => m.id === modelVersion.model.id)) models.push(modelVersion.model);
    byImage.set(imageId, models);
  }
  return byImage;
}

async function readPostModelIds(db: DetailFetcherContext['db'], postIds: number[]) {
  const byPost = new Map<number, number>();
  if (!postIds.length) return byPost;
  const posts = await db.post.findMany({
    where: { id: { in: [...new Set(postIds)] }, modelVersionId: { not: null } },
    select: { id: true, modelVersion: { select: { modelId: true } } },
  });
  for (const { id, modelVersion } of posts) {
    if (modelVersion) byPost.set(id, modelVersion.modelId);
  }
  return byPost;
}
