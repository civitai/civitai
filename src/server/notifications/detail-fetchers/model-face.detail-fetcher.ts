import { createDetailFetcher } from '~/server/notifications/detail-fetchers/base.detail-fetcher';
import { featuredNotifications } from '~/server/notifications/featured.notifications';
import { mentionNotifications } from '~/server/notifications/mention.notifications';
import { modelNotifications } from '~/server/notifications/model.notifications';
import { getServedModelNames } from '~/server/services/model-sfw-face.service';
import { servedVersionName } from '~/shared/utils/model-sfw-face';
import { commentNotifications } from '~/server/notifications/comment.notifications';
import { minorFlagNotifications } from '~/server/notifications/minor-flag.notifications';
import { reactionNotifications } from '~/server/notifications/reaction.notifications';
import { reviewNotifications } from '~/server/notifications/review.notifications';
import { unpublishNotifications } from '~/server/notifications/unpublish.notifications';
import { textScanFlagNotifications } from '~/server/notifications/text-scan-flag.notifications';

/**
 * Renders a model's served name, and its version's, at read time. The names are stored when the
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
  fetcher: async (notifications, { site, showSfwFace }) => {
    const named = notifications.filter(
      (n) => typeof n.details.modelId === 'number' && typeof n.details.modelName === 'string'
    );
    const served = await getServedModelNames(
      named.map((n) => n.details.modelId as number),
      site,
      showSfwFace
    );
    for (const n of named) {
      const modelId = n.details.modelId as number;
      const modelName = served.models.get(modelId);
      if (!modelName) continue;
      const details: Record<string, unknown> = { ...n.details, modelName };
      if (served.neutral.has(modelId)) {
        // The sentences read "your <name> model", so the type stands in for the title.
        details.modelName = served.neutralTypes?.get(modelId) ?? modelName;
        details.modelNameHidden = true;
      }
      const versionId = (details.versionId ?? details.modelVersionId) as number | undefined;
      for (const key of ['versionName', 'modelVersionName'] as const)
        if (typeof details[key] === 'string')
          details[key] = servedVersionName(served, modelId, versionId, details[key] as string);
      n.details = details;
    }
  },
});
