import pLimit from 'p-limit';
import { getEdgeUrl } from '~/client-utils/edge-url';
import type { SelectedImage } from '~/components/Training/Form/ImageSelectModal';
import { IMAGE_MIME_TYPE, MIME_TYPES, VIDEO_MIME_TYPE } from '~/shared/constants/mime-types';
import { generatedMediaFile } from '~/store/post-image-transmitter.store';
import { fetchMediaFiles } from '~/utils/fetch-media-files';
import { showErrorNotification } from '~/utils/notifications';

const importLimit = pLimit(5);

type GeneratorImport = {
  file: File;
  meta?: Record<string, unknown>;
  generationWorkflowId?: string;
} & Pick<SelectedImage, 'mediaType' | 'audioMetadata' | 'generatedOutput'>;

export function notifyGeneratorImportFailures(
  failedCount: number,
  hint = 'Try Import from Generator again, or download the file and upload it.'
) {
  if (!failedCount) return;
  showErrorNotification({
    title: `${failedCount} file${failedCount !== 1 ? 's' : ''} from the generator didn't load`,
    error: { message: hint },
    autoClose: false,
  });
}

/**
 * Downloads generator images from orchestrator edge URLs and converts them
 * into File objects with preserved metadata.
 *
 * Used by both PostImageDropzone (post creation) and ChallengeSubmitModal (challenge entries).
 */
export async function downloadGeneratorImages(
  assets: SelectedImage[]
): Promise<{ files: GeneratorImport[]; failedCount: number }> {
  return fetchMediaFiles(assets, {
    limit: importLimit,
    getUrl: (asset) => getEdgeUrl(asset.url),
    toFile: (asset, blob, idx) =>
      asset.mediaType === 'audio'
        ? {
            // Typed as the Post button types it: an audio name and mime, never an image's.
            file: generatedMediaFile(asset.url, blob, 'audio'),
            meta: asset.meta ?? { prompt: asset.label },
            generationWorkflowId: asset.generationWorkflowId,
            mediaType: 'audio',
            audioMetadata: asset.audioMetadata,
            generatedOutput: asset.generatedOutput,
          }
        : {
            file: new File(
              [blob],
              `generator_import_${Date.now()}_${idx}.${asset.type === 'video' ? 'mp4' : 'jpg'}`,
              {
                type: [...IMAGE_MIME_TYPE, ...VIDEO_MIME_TYPE].includes(blob.type as never)
                  ? blob.type
                  : asset.type === 'video'
                  ? MIME_TYPES.mp4
                  : MIME_TYPES.jpeg,
              }
            ),
            meta: asset.meta ?? { prompt: asset.label },
            generationWorkflowId: asset.generationWorkflowId,
          },
  });
}

/** One generator image as a `File`; throws when it can't be fetched. */
export async function downloadGeneratorImage(asset: SelectedImage): Promise<File> {
  const { files } = await downloadGeneratorImages([asset]);
  if (files.length === 0) throw new Error('Failed to download image from generator');
  return files[0].file;
}
