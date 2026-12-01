import { Button, Text } from '@mantine/core';
import { IconWand } from '@tabler/icons-react';
import { useBrowsingLevelDebounced } from '~/components/BrowsingLevel/BrowsingLevelProvider';
import { EdgeMedia2 } from '~/components/EdgeMedia/EdgeMedia';
import { ImageGuard2 } from '~/components/ImageGuard/ImageGuard2';
import { startRemix } from '~/components/Image/Remix/remix.utils';
import { MediaType } from '~/shared/utils/prisma/enums';
import { getCrucibleEditEngine } from '~/utils/crucible-helpers';
import { trpc } from '~/utils/trpc';

/**
 * The images an entrant must edit one of, at their browsing level. The edit runs on the first
 * required model that can edit, else (or for a mature image) the default edit engine. `canEdit` is false when the viewer
 * can't enter (their own crucible, entries closed), which leaves the strip as information.
 */
export function CrucibleStartingImagesStrip({
  crucibleId,
  canEdit,
  requiredVersionIds,
}: {
  crucibleId: number;
  canEdit: boolean;
  requiredVersionIds: number[];
}) {
  const browsingLevel = useBrowsingLevelDebounced();
  const { data: resources, isLoading: engineLoading } =
    trpc.generation.getResourceDataByIds.useQuery(
      { ids: requiredVersionIds },
      { enabled: canEdit && requiredVersionIds.length > 0 }
    );
  const editModels = (resources ?? [])
    .filter((resource) => resource.canGenerate || resource.substitute?.canGenerate)
    .map((resource) => ({ baseModel: resource.baseModel, modelVersionId: resource.id }));
  const { data } = trpc.crucible.getStartingImages.useQuery({ crucibleId, browsingLevel });
  if (!data || (!data.images.length && !data.hiddenCount)) return null;

  return (
    <div data-testid="crucible-starting-images">
      <Text size="xs" c="dimmed" tt="uppercase" mb={4}>
        Starting Images
      </Text>
      <Text size="sm" fw={600} c="white" mb="xs">
        Your entry must edit one of these
      </Text>
      <div className="grid grid-cols-2 gap-2">
        {data.images.map((image) => (
          <div key={image.id} className="flex flex-col gap-1">
            <div className="relative aspect-square overflow-hidden rounded-lg bg-[#373a40]">
              <ImageGuard2 image={image}>
                {(safe) =>
                  safe ? (
                    <EdgeMedia2
                      src={image.url}
                      type="image"
                      width={300}
                      style={{ width: '100%', height: '100%', objectFit: 'cover' }}
                      wrapperProps={{ className: 'size-full' }}
                    />
                  ) : null
                }
              </ImageGuard2>
            </div>
            {canEdit && (
              <Button
                size="compact-xs"
                variant="light"
                leftSection={<IconWand size={12} />}
                // Until the required models load, a click would open the default edit engine.
                loading={engineLoading}
                onClick={() => {
                  const source = { ...image, type: MediaType.image };
                  startRemix({
                    kind: 'edit',
                    image: source,
                    engine: getCrucibleEditEngine(editModels, source),
                  });
                }}
              >
                Edit this image
              </Button>
            )}
          </div>
        ))}
      </div>
      {data.hiddenCount > 0 && (
        <Text size="xs" c="dimmed" mt="xs">
          {data.hiddenCount} hidden at your browsing level
        </Text>
      )}
    </div>
  );
}
