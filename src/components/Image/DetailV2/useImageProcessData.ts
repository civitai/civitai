import { useImageGenerationData } from '~/components/Image/DetailV2/useImageGenerationData';
import { trpc } from '~/utils/trpc';

type ProcessData = Pick<
  NonNullable<ReturnType<typeof useImageGenerationData>['data']>,
  'tools' | 'techniques' | 'external' | 'remixOfIds'
>;

/**
 * An image's tools, techniques, external source and remix sources, for every viewer.
 *
 * Read from the full generation data whenever the viewer may have it (flag off, or signed in), so
 * those viewers send no second request. A signed-out viewer while `generationDataRequiresLogin` is
 * on reads `image.getPublicProcessData` instead, which carries only these fields.
 */
export function useImageProcessData(imageId: number): { data: ProcessData | undefined } {
  const full = useImageGenerationData(imageId);
  const publicRead = trpc.image.getPublicProcessData.useQuery(
    { id: imageId },
    { enabled: full.signInRequired }
  );
  if (full.signInRequired) return { data: publicRead.data };
  const { data } = full;
  return {
    data: data && {
      tools: data.tools,
      techniques: data.techniques,
      external: data.external,
      remixOfIds: data.remixOfIds,
    },
  };
}
