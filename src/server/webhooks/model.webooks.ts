import { getEdgeUrl } from '~/client-utils/edge-url';
import { createModelFileDownloadUrl } from '~/server/common/model-helpers';
import { modelTagCache } from '~/server/redis/caches';
import { getAllModelsWithVersionsSelect } from '~/server/selectors/model.selector';
import { getImagesForModelVersion } from '~/server/services/image.service';
import { servedModelDescriptions } from '~/server/services/model-description-images.service';
import { getPrimaryFile } from '~/server/utils/model-helpers';
import { withoutEpochFields } from '~/server/utils/owner-only-file-urls';
import { getBaseUrl } from '~/server/utils/url-helpers';
import { createWebhookProcessor } from '~/server/webhooks/base.webhooks';
import { publicBrowsingLevelsFlag } from '~/shared/constants/browsingLevel.constants';

const baseUrl = getBaseUrl();

/** Each model's description as a signed-out reader is served it (`servedModelDescriptions`). */
const readerDescriptions = (
  models: { id: number; userId: number; description: string | null }[]
): Promise<(string | null)[]> =>
  servedModelDescriptions(
    models.map((model) => ({
      id: model.id,
      ownerId: model.userId,
      field: 'description' as const,
      text: model.description,
    })),
    { reportListed: { seesReportListed: false }, browsingLevel: publicBrowsingLevelsFlag }
  );

// Subscribers get a non-Public file's download link, never its storage url (see ownerOnlyFileUrls).
// Training data files are left out: their availability is decided per viewer and host at download.
export const modelWebhooks = createWebhookProcessor({
  'new-model': {
    displayName: 'New Models',
    getData: async ({ lastSent, prisma }) => {
      const now = new Date();
      const models = await prisma.model.findMany({
        where: {
          OR: [
            {
              publishedAt: {
                gt: lastSent,
                lte: now,
              },
              status: 'Published',
            },
            {
              publishedAt: {
                lt: lastSent,
              },
              status: 'Scheduled',
            },
          ],
          deletedAt: null,
        },
        select: { ...getAllModelsWithVersionsSelect, userId: true },
      });
      if (!models.length) return [];
      const descriptions = await readerDescriptions(models);

      const modelIds = models.map((x) => x.id);
      const modelVersionIds = models.flatMap((model) => model.modelVersions.map((v) => v.id));
      const images = await getImagesForModelVersion({ modelVersionIds });
      const tagsOnModels = await modelTagCache.fetch(modelIds);

      const results = models?.map(({ modelVersions, user, userId: _userId, ...model }, index) => ({
        ...model,
        description: descriptions[index],
        creator: {
          username: user.username,
          image: user.image ? getEdgeUrl(user.image, { width: 96 }) : null,
        },
        tags: tagsOnModels[model.id]?.tags.map((x) => x.name) ?? [],
        modelVersions: modelVersions
          .map(({ files, ...version }) => {
            const castedFiles = files as Array<
              Omit<(typeof files)[number], 'metadata'> & { metadata: FileMetadata }
            >;
            const primaryFile = getPrimaryFile(castedFiles);
            if (!primaryFile) return null;

            return {
              ...version,
              files: castedFiles
                .filter((file) => file.type !== 'Training Data')
                .map((file) => ({
                  ...file,
                  url: file.visibility === 'Public' ? file.url : undefined,
                  metadata: withoutEpochFields(file.metadata),
                  downloadUrl: `${baseUrl}${createModelFileDownloadUrl({
                    versionId: version.id,
                    type: file.type,
                    meta: file.metadata,
                    primary: primaryFile.id === file.id,
                  })}`,
                })),
              images: images
                .filter((x) => x.modelVersionId === version.id)
                .map(({ url, ...image }) => ({
                  url: getEdgeUrl(url, { width: 450 }),
                  ...image,
                })),
              downloadUrl: `${baseUrl}${createModelFileDownloadUrl({
                versionId: version.id,
                primary: true,
              })}`,
            };
          })
          .filter((x) => x),
      }));

      return results;
    },
  },
  'updated-model': {
    displayName: 'Updated Models',
    getData: async ({ lastSent, prisma }) => {
      const models = await prisma.model.findMany({
        where: {
          lastVersionAt: {
            gt: lastSent,
          },
          publishedAt: {
            lt: lastSent,
          },
          deletedAt: null,
        },
        select: { ...getAllModelsWithVersionsSelect, userId: true },
      });
      if (!models.length) return [];
      const descriptions = await readerDescriptions(models);

      const modelIds = models.map((x) => x.id);
      const modelVersionIds = models.flatMap((model) => model.modelVersions.map((v) => v.id));
      const images = await getImagesForModelVersion({ modelVersionIds });
      const tagsOnModels = await modelTagCache.fetch(modelIds);

      const results = models.map(({ modelVersions, user, userId: _userId, ...model }, index) => ({
        ...model,
        description: descriptions[index],
        creator: {
          username: user.username,
          image: user.image ? getEdgeUrl(user.image, { width: 96 }) : null,
        },
        tags: tagsOnModels[model.id]?.tags.map((x) => x.name) ?? [],
        modelVersions: modelVersions
          .map(({ files, ...version }) => {
            const castedFiles = files as Array<
              Omit<(typeof files)[number], 'metadata'> & { metadata: FileMetadata }
            >;
            const primaryFile = getPrimaryFile(castedFiles);
            if (!primaryFile) return null;

            return {
              ...version,
              files: castedFiles
                .filter((file) => file.type !== 'Training Data')
                .map((file) => ({
                  ...file,
                  url: file.visibility === 'Public' ? file.url : undefined,
                  metadata: withoutEpochFields(file.metadata),
                  downloadUrl: `${baseUrl}${createModelFileDownloadUrl({
                    versionId: version.id,
                    type: file.type,
                    meta: file.metadata,
                    primary: primaryFile.id === file.id,
                  })}`,
                })),
              images: images
                .filter((x) => x.modelVersionId === version.id)
                .map(({ url, ...image }) => ({
                  url: getEdgeUrl(url, { width: 450 }),
                  ...image,
                })),
              downloadUrl: `${baseUrl}${createModelFileDownloadUrl({
                versionId: version.id,
                primary: true,
              })}`,
            };
          })
          .filter((x) => x),
      }));

      return results;
    },
  },
});
