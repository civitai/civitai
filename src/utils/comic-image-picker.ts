import type { OutputUse } from '~/shared/generation/config/types';
import { dialogStore } from '~/components/Dialog/dialogStore';
import { downloadGeneratorImages } from '~/utils/generator-import';
import { showErrorNotification } from '~/utils/notifications';

/**
 * Download a generator image using the standard flow and upload it via the provided upload function.
 * Uses `downloadGeneratorImages` (same as posts/challenges) for the download step.
 */
export async function fetchAndUploadGeneratorImage(
  imageUrl: string,
  fileNameBase: string,
  uploadFn: (file: File) => Promise<{ id: string }>
): Promise<string> {
  const { files } = await downloadGeneratorImages([
    { url: imageUrl, label: fileNameBase, type: 'image' as const },
  ]);
  if (files.length === 0) throw new Error('Failed to download image from generator');
  const result = await uploadFn(files[0].file);
  return result.id;
}

type GeneratorPickOptions = {
  title: string;
  fileNameBase: string;
  uploadFn: (file: File) => Promise<{ id: string }>;
  onSuccess: (id: string) => void;
  onLoadingChange?: (loading: boolean) => void;
  ImageSelectModal: React.ComponentType<any>;
  /** Max images the user can pick. Defaults to 1 (single-pick). */
  maxSelections?: number;
  /** What the picked images are for. Defaults to a comic, which is published. */
  outputUse?: OutputUse;
};

/**
 * Open the generator image picker, download selected image(s) via standard flow,
 * upload to S3, and call onSuccess with each S3 key.
 */
export function openGeneratorImagePicker({
  title,
  fileNameBase,
  uploadFn,
  onSuccess,
  onLoadingChange,
  ImageSelectModal,
  maxSelections = 1,
  outputUse = 'post',
}: GeneratorPickOptions) {
  dialogStore.trigger({
    component: ImageSelectModal,
    props: {
      title,
      selectSource: 'generation' as const,
      videoAllowed: false,
      outputUse,
      importedUrls: [],
      onSelect: async (selected: { url: string; meta?: Record<string, unknown> }[]) => {
        if (selected.length === 0) return;
        const items = selected.slice(0, maxSelections);
        try {
          onLoadingChange?.(true);
          const results = await Promise.allSettled(
            items.map(async (item) => {
              const s3Key = await fetchAndUploadGeneratorImage(item.url, fileNameBase, uploadFn);
              onSuccess(s3Key);
            })
          );
          const failures = results.filter((r) => r.status === 'rejected');
          if (failures.length > 0) {
            console.error(
              `Failed to upload ${failures.length}/${items.length} generator image(s) for ${fileNameBase}`
            );
            showErrorNotification({
              error: new Error(
                `${failures.length} of ${items.length} image(s) failed to upload. Please try again.`
              ),
              title: 'Upload Failed',
            });
          }
        } catch (err) {
          console.error(`Failed to upload generator image(s) for ${fileNameBase}:`, err);
          showErrorNotification({
            error: new Error(`Could not upload ${fileNameBase} image(s). Please try again.`),
            title: 'Upload Failed',
          });
        } finally {
          onLoadingChange?.(false);
        }
      },
    },
  });
}
