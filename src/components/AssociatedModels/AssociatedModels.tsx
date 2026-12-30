import { Button, Group, LoadingOverlay, Stack, Text, ThemeIcon, Title } from '@mantine/core';
import type { AssociationType } from '~/shared/utils/prisma/enums';
import { IconRocketOff, IconSpeakerphone } from '@tabler/icons-react';
import React from 'react';
import { useQueryRecommendedResources } from '~/components/AssociatedModels/recommender.utils';

import { ArticleCard } from '~/components/Cards/ArticleCard';
import { ModelCard } from '~/components/Cards/ModelCard';
import { MasonryCarousel } from '~/components/MasonryColumns/MasonryCarousel';
import { MasonryContainer } from '~/components/MasonryColumns/MasonryContainer';
import { MasonryProvider } from '~/components/MasonryColumns/MasonryProvider';
import { useCurrentUser } from '~/hooks/useCurrentUser';
import { useFeatureFlags } from '~/providers/FeatureFlagsProvider';
import { openDialog } from '~/components/Dialog/openDialog';
import { allBrowsingLevelsFlag } from '~/shared/constants/browsingLevel.constants';
import { trpc } from '~/utils/trpc';

export function AssociatedModels({
  fromId,
  type,
  label,
  ownerId,
}: {
  fromId: number;
  type: AssociationType;
  label: React.ReactNode;
  ownerId: number;
}) {
  const currentUser = useCurrentUser();
  const features = useFeatureFlags();
  const isOwner = currentUser?.id === ownerId;
  const isOwnerOrModerator = currentUser?.isModerator || isOwner;

  const { recommendedResources, isLoading } = useQueryRecommendedResources({
    fromId,
    type,
  });

  // The card query is filtered by the viewer's settings, so an empty result can't tell
  // "none set" from "all hidden". Same key as the manage modal, so this shares its cache.
  const { data: savedResources, isLoading: loadingSaved } =
    trpc.model.getAssociatedResourcesSimple.useQuery(
      { fromId, type, browsingLevel: allBrowsingLevelsFlag },
      { enabled: isOwnerOrModerator && !isLoading && !recommendedResources.length }
    );
  const allHiddenByFilters = !!savedResources?.length;

  const { data: offer } = trpc.promotion.getModelOffer.useQuery(
    { modelId: fromId },
    { enabled: type === 'Suggested' && !!features.sponsoredModelSlots && !!currentUser && !isOwner }
  );
  const slotPrice = offer?.open ? offer.dailyPrice : null;

  const handleSponsorClick = () => {
    openDialog(() => import('~/components/Promotion/ModelPromotionModal'), 'ModelPromotionModal', {
      hostModelId: fromId,
    });
  };

  const handleManageClick = () => {
    openDialog(() => import('~/components/Modals/AssociateModelsModal'), { fromId, type, ownerId });
  };

  if (!isOwnerOrModerator && !recommendedResources.length) {
    if (isLoading || slotPrice == null) return null;
    return (
      <MasonryProvider maxColumnCount={4}>
        <MasonryContainer>
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-gray-3 bg-gray-0 px-4 py-3 dark:border-dark-4 dark:bg-dark-6">
            <div>
              <Text fw={600}>Get your model seen here</Text>
              <Text size="sm" c="dimmed">
                Sponsor a slot on this page, from {slotPrice} Buzz a day.
              </Text>
            </div>
            <Button size="xs" variant="outline" onClick={handleSponsorClick}>
              Sponsor a slot
            </Button>
          </div>
        </MasonryContainer>
      </MasonryProvider>
    );
  }

  return (
    <MasonryProvider maxColumnCount={4}>
      <MasonryContainer>
        <Stack>
          <Group>
            <Title order={2}>{label}</Title>
            {isOwnerOrModerator && (
              <Button size="xs" variant="outline" onClick={handleManageClick}>
                Manage {type} Resources
              </Button>
            )}
            {slotPrice != null && (
              <Button
                size="xs"
                variant="outline"
                leftSection={<IconSpeakerphone size={14} />}
                onClick={handleSponsorClick}
              >
                Get your model seen here
              </Button>
            )}
          </Group>
          {isLoading || loadingSaved ? (
            <div style={{ position: 'relative', height: 310 }}>
              <LoadingOverlay visible />
            </div>
          ) : recommendedResources.length ? (
            <MasonryCarousel
              itemWrapperProps={{ style: { paddingTop: 4, paddingBottom: 4 } }}
              data={recommendedResources}
              render={({ data, ...props }) =>
                data.resourceType === 'model' ? (
                  <ModelCard
                    {...props}
                    data={data}
                    sponsored={data.sponsored}
                    data-activity="follow-suggestion:model"
                    forceInView
                  />
                ) : (
                  <ArticleCard {...props} data={data} data-activity="follow-suggestion:article" />
                )
              }
              itemId={(x) => x.id}
            />
          ) : (
            <Group gap="xs" mt="xs">
              <ThemeIcon color="gray" size="xl" radius="xl">
                <IconRocketOff />
              </ThemeIcon>
              <Text size="lg" c="dimmed">
                {allHiddenByFilters
                  ? 'All suggested resources are hidden by your current content filters.'
                  : `You aren't suggesting any other resources yet...`}
              </Text>
            </Group>
          )}
        </Stack>
      </MasonryContainer>
    </MasonryProvider>
  );
}
