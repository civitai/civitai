import { Alert, Badge, Skeleton, Stack, Text } from '@mantine/core';
import { useSessionStorage } from '@mantine/hooks';
import { openConfirm } from '~/components/Dialog/Common/ConfirmDialog';
import { IconX } from '@tabler/icons-react';
import { uniqBy } from 'lodash-es';
import { useMemo } from 'react';
import { GenerationDataSignIn } from '~/components/Image/DetailV2/GenerationDataSignIn';
import { LegacyActionIcon } from '~/components/LegacyActionIcon/LegacyActionIcon';
import { ModeratorLookupIcon } from '~/components/Moderation/ModeratorLookupMenuItem';
import { NextLink as Link } from '~/components/NextLink/NextLink';
import { moderatorModelVersionLookupPath } from '~/shared/constants/moderator-app';
import { useCurrentUser } from '~/hooks/useCurrentUser';
import { sortByModelTypes } from '~/utils/array-helpers';
import { showErrorNotification, showSuccessNotification } from '~/utils/notifications';
import { getDisplayName, getModelUrl } from '~/utils/string-helpers';
import { trpc } from '~/utils/trpc';
import { useImageGenerationData } from '~/components/Image/DetailV2/useImageGenerationData';

const LIMIT = 3;

export function ImageResources({
  imageId,
  limit = LIMIT,
}: {
  imageId: number;
  /** How many show before "Show more"; `null` shows every one. */
  limit?: number | null;
}) {
  const currentUser = useCurrentUser();
  const [showAll, setShowAll] = useSessionStorage<boolean>({
    key: 'showAllImageResources',
    defaultValue: false,
  });

  const { data, isLoading, signInRequired } = useImageGenerationData(imageId);

  const resources = useMemo(() => {
    return (
      uniqBy(data?.resources ?? [], 'versionId')
        .map((resource) => {
          const isAvailable = resource.versionId !== null;
          return {
            ...resource,
            isAvailable,
          };
        })
        .sort((a, b) => {
          if (a.isAvailable && !b.isAvailable) return -1;
          if (!a.isAvailable && b.isAvailable) return 1;
          return 0;
        }) ?? []
    );
  }, [data]);

  if (signInRequired)
    return (
      <div className="flex flex-col gap-1.5">
        <Text className="text-lg font-semibold">Resources used</Text>
        <GenerationDataSignIn />
      </div>
    );

  if (!resources.length) return null;

  const resourcesSorted = sortByModelTypes(resources);

  return (
    <div className="flex flex-col gap-1.5">
      <Text className="text-lg font-semibold">Resources used</Text>
      {isLoading ? (
        <Stack gap="xs">
          <Skeleton height={16} radius="md" />
          <Skeleton height={16} radius="md" />
        </Stack>
      ) : !resources.length ? (
        <Alert>There are no resources associated with this image</Alert>
      ) : (
        <ul className="flex list-none flex-col gap-0.5">
          {(showAll || limit === null ? resourcesSorted : resourcesSorted.slice(0, limit)).map(
            (resource) => {
              return (
                <li
                  key={`${resource.imageId}_${resource.modelVersionId}`}
                  className="flex flex-col"
                >
                  <div className="flex items-center justify-between gap-3">
                    <div className="min-w-0">
                      <Wrapper resource={resource}>
                        <Text
                          lineClamp={1}
                          className={`${resource.modelId ? 'cursor-pointer underline' : ''}`}
                        >
                          {resource.modelName}
                        </Text>
                      </Wrapper>
                    </div>
                    {resource.modelType && (
                      <div className="flex shrink-0 gap-1">
                        <Badge color="blue">{getDisplayName(resource.modelType)}</Badge>
                        {!!resource.strength && (
                          <Badge color="gray" variant="filled">
                            {resource.strength}
                          </Badge>
                        )}
                        {currentUser?.isModerator && (
                          <>
                            {/* Version-scoped, not model-scoped: an image names the exact version that
                              produced it, and that is the row a report about this image is about. */}
                            <ModeratorLookupIcon
                              path={moderatorModelVersionLookupPath(resource.modelVersionId)}
                              label="Lookup version"
                            />
                            <RemoveResource
                              imageId={imageId}
                              modelVersionId={resource.modelVersionId}
                            />
                          </>
                        )}
                      </div>
                    )}
                  </div>
                  {resource.versionName && (
                    <Wrapper resource={resource}>
                      <Text
                        lineClamp={1}
                        c="dimmed"
                        className={`text-xs ${resource.modelId ? 'cursor-pointer' : ''}`}
                      >
                        {resource.versionName}
                      </Text>
                    </Wrapper>
                  )}
                </li>
              );
            }
          )}
        </ul>
      )}
      {limit !== null && resources.length > limit && (
        <div className="flex justify-start">
          <Text c="blue.4" className="cursor-pointer text-xs" onClick={() => setShowAll((x) => !x)}>
            {!showAll ? `Show ${resources.length - limit} more` : 'Show less'}
          </Text>
        </div>
      )}
    </div>
  );
}

const Wrapper = ({
  resource,
  children,
}: {
  resource: { modelId: number | null; modelName: string | null; versionId: number | null };
  children: React.ReactElement;
}) => {
  if (!resource.modelId) return children;
  return (
    <Link
      href={getModelUrl({
        modelId: resource.modelId,
        modelName: resource.modelName,
        modelVersionId: resource.versionId,
      })}
    >
      {children}
    </Link>
  );
};

function RemoveResource({ imageId, modelVersionId }: { imageId: number; modelVersionId: number }) {
  const queryUtils = trpc.useUtils();
  const { mutate, isPending: isLoading } = trpc.image.removeResource.useMutation();
  const handleRemoveResource = () => {
    openConfirm({
      title: 'Remove Resource',
      message:
        'Are you sure you want to remove this resource from this image? This action is destructive and cannot be reverted.',
      labels: { confirm: 'Yes, remove it', cancel: 'Cancel' },
      confirmProps: { color: 'red' },
      onConfirm: () =>
        mutate(
          { imageId, modelVersionId },
          {
            async onSuccess() {
              showSuccessNotification({
                title: 'Successfully removed resource',
                message: 'The resource was removed from the image',
              });
              await queryUtils.image.getGenerationData.setData({ id: imageId }, (old) => {
                if (!old) return;
                return {
                  ...old,
                  resources: old.resources.filter((x) => x.modelVersionId !== modelVersionId),
                };
              });
            },
            onError(error) {
              showErrorNotification({
                title: 'Unable to remove resource',
                error: new Error(error.message),
              });
            },
          }
        ),
    });
  };

  return (
    <LegacyActionIcon
      size="xs"
      color="red"
      variant="light"
      onClick={handleRemoveResource}
      disabled={isLoading}
      h={20}
      w={20}
    >
      <IconX size={14} stroke={1.5} />
    </LegacyActionIcon>
  );
}
