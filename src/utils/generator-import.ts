import pLimit from 'p-limit';
import { getEdgeUrl } from '~/client-utils/edge-url';
import type { SelectedImage } from '~/components/Training/Form/ImageSelectModal';
import { IMAGE_MIME_TYPE, MIME_TYPES, VIDEO_MIME_TYPE } from '~/shared/constants/mime-types';
import { reportFetchFailure } from '~/store/post-image-transmitter.store';
import { fetchBlob, MEDIA_IDLE_TIMEOUT_MS } from '~/utils/file-utils';
import { showErrorNotification } from '~/utils/notifications';

const importLimit = pLimit(5);

type GeneratorImport = {
  file: File;
  meta?: Record<string, unknown>;
  generationWorkflowId?: string;
};

/** Tells the user how many generator files did not load; no-op when none failed. */
export function notifyGeneratorImportFailures(failedCount: number) {
  if (!failedCount) return;
  showErrorNotification({
    title: `${failedCount} file${failedCount !== 1 ? 's' : ''} from the generator didn't load`,
    error: { message: 'Try Import from Generator again, or download the file and upload it.' },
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
  const results = await Promise.allSettled(
    assets.map((asset, idx) =>
      importLimit(async () => {
        // requireOk: an expired or refused URL's error body is not an image.
        const blob = await fetchBlob(getEdgeUrl(asset.url), undefined, {
          requireOk: true,
          idleTimeoutMs: MEDIA_IDLE_TIMEOUT_MS,
        });
        if (!blob) throw Object.assign(new Error('no blob'), { name: 'NoBlob' });
        return {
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
        };
      })
    )
  );

  const files: GeneratorImport[] = [];
  for (const [i, result] of results.entries()) {
    if (result.status === 'fulfilled') files.push(result.value);
    else reportFetchFailure(assets[i].url, result.reason);
  }
  return { files, failedCount: results.length - files.length };
}
