import { Anchor, Button, Loader, Stack, Text } from '@mantine/core';
import NextLink from 'next/link';
import type { ReactElement } from 'react';
import { useState } from 'react';
import { useFeedBrowsingLevel } from '~/components/BrowsingLevel/useFeedBrowsingLevel';
import { EdgeMedia } from '~/components/EdgeMedia/EdgeMedia';
import { ImageGuard2 } from '~/components/ImageGuard/ImageGuard2';
import { HoverCard } from '~/components/MantineOverlays';
import { HOVER_CARD_Z_INDEX, useHoverCapable } from '~/components/UserAvatar/UserHoverCard';
import { useFiltersContext } from '~/providers/FiltersProvider';
import { trpc } from '~/utils/trpc';
import type { MediaType } from '~/shared/utils/prisma/enums';

export const PREVIEW_OPEN_DELAY_MS = 650;

export function SimilarImagesHoverCard({
  imageId,
  children,
}: {
  imageId: number;
  children: ReactElement;
}) {
  const hoverCapable = useHoverCapable();
  const [opened, setOpened] = useState(false);
  if (!hoverCapable) return children;

  return (
    <HoverCard
      width={310}
      position="right-start"
      openDelay={PREVIEW_OPEN_DELAY_MS}
      closeDelay={150}
      withinPortal
      withArrow
      withRoles={false}
      zIndex={HOVER_CARD_Z_INDEX}
      onOpen={() => setOpened(true)}
      onClose={() => setOpened(false)}
    >
      <HoverCard.Target>{children}</HoverCard.Target>
      <HoverCard.Dropdown onClick={(event) => event.stopPropagation()}>
        {opened && <SimilarImagesPreview key={imageId} imageId={imageId} />}
      </HoverCard.Dropdown>
    </HoverCard>
  );
}

export function SimilarImagesPreview({ imageId }: { imageId: number }) {
  const browsingLevel = useFeedBrowsingLevel(
    useFiltersContext((state) => state.images.includePG13)
  );
  const { data, isPending, isError, refetch } = trpc.semanticImageSearch.search.useQuery(
    {
      imageId,
      limit: 6,
      browsingLevel,
    },
    {
      staleTime: 60_000,
      retry: false,
      refetchOnWindowFocus: false,
      trpc: { context: { skipBatch: true }, abortOnUnmount: true },
    }
  );

  return (
    <SimilarImagesGrid
      items={data?.items}
      isPending={isPending}
      isError={isError}
      refetch={() => void refetch()}
      heading="Similar images"
    />
  );
}

type SimilarImage = { id: number; url: string; type: MediaType; nsfwLevel: number } & Parameters<
  typeof ImageGuard2
>[0]['image'];

/** Similar images as a grid of guarded tiles, with its loading, error and empty states. */
export function SimilarImagesGrid({
  items,
  isPending,
  isError,
  refetch,
  heading,
  columns = 3,
  onTileClick,
}: {
  items: SimilarImage[] | undefined;
  isPending: boolean;
  isError: boolean;
  refetch: () => void;
  heading?: string;
  columns?: 3 | 4;
  onTileClick?: (imageId: number) => void;
}) {
  return (
    <Stack gap="sm">
      {heading && <Text fw={600}>{heading}</Text>}
      {isError ? (
        <>
          <Text size="sm">Similar images are unavailable.</Text>
          <Button size="xs" variant="light" onClick={refetch}>
            Try again
          </Button>
        </>
      ) : isPending ? (
        <div
          className="flex h-24 items-center justify-center"
          role="status"
          aria-label="Finding similar images"
        >
          <Loader size="sm" />
        </div>
      ) : !items?.length ? (
        <Text size="sm" c="dimmed">
          No similar images found.
        </Text>
      ) : (
        <div className={columns === 4 ? 'grid grid-cols-4 gap-2' : 'grid grid-cols-3 gap-2'}>
          {items.map((item) => (
            <Anchor
              component={NextLink}
              href={`/images/${item.id}`}
              key={item.id}
              aria-label={`Open similar image ${item.id}`}
              onClick={onTileClick ? () => onTileClick(item.id) : undefined}
            >
              <ImageGuard2 image={item}>
                {(safe) => (
                  <div className="relative aspect-square overflow-hidden rounded bg-gray-8">
                    {safe ? (
                      <EdgeMedia
                        src={item.url}
                        width={180}
                        type={item.type}
                        anim={false}
                        className="size-full object-cover"
                        alt="Similar image"
                      />
                    ) : (
                      <div className="flex h-full items-center justify-center text-xs text-gray-4">
                        Hidden
                      </div>
                    )}
                  </div>
                )}
              </ImageGuard2>
            </Anchor>
          ))}
        </div>
      )}
    </Stack>
  );
}
