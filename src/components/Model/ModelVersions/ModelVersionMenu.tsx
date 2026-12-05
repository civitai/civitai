import { Button, Loader, useComputedColorScheme } from '@mantine/core';
import { Menu } from '~/components/MantineOverlays';
import {
  IconBan,
  IconDotsVertical,
  IconEdit,
  IconPhotoEdit,
  IconPhotoPlus,
  IconTrash,
  IconFileSettings,
  IconCloudX,
  IconAi,
  IconShieldHalf,
  IconPlaylistX,
  IconPin,
  IconLock,
  IconCloudComputing,
  IconCoinOff,
  IconDatabaseShare,
} from '@tabler/icons-react';
import { useCurrentUser } from '~/hooks/useCurrentUser';
import { NextLink as Link } from '~/components/NextLink/NextLink';
import { trpc } from '~/utils/trpc';
import { triggerRoutedDialog } from '~/components/Dialog/RoutedDialogLink';
import { useRouter } from 'next/router';
import { showErrorNotification, showSuccessNotification } from '~/utils/notifications';
import { dialogStore } from '~/components/Dialog/dialogStore';
import { openConfirm } from '~/components/Dialog/Common/ConfirmDialog';
import { useToggleCheckpointCoverageMutation } from '~/components/Model/model.utils';
import { useFeatureFlags } from '~/providers/FeatureFlagsProvider';
import { openUnpublishModal } from '~/components/Dialog/triggers/unpublish';
import { getModelUrl } from '~/utils/string-helpers';
import { PAID_ACCESS_REFUND_WINDOW_DAYS } from '~/server/utils/early-access-helpers';
import { moderatorModelVersionLookupPath } from '~/shared/constants/moderator-app';
import { ModeratorLookupMenuItem } from '~/components/Moderation/ModeratorLookupMenuItem';
import { getEvictableAction } from '~/components/Model/ModelVersions/evictable-action';
import {
  getPartnerServiceAction,
  getPartnerTrainsAction,
} from '~/components/Model/ModelVersions/partner-disclosure-action';
import type { PartnerDisclosure } from '~/shared/constants/model-version-flags.constants';
import { getAdditionalResourceFeeAction } from '~/components/Model/ModelVersions/additional-resource-fee-action';

export function ModelVersionMenu({
  modelVersionId,
  modelId,
  postId,
  canDelete,
  active,
  published,
  canGenerate,
  generationDisabled,
  evictable,
  weightsLocked,
  additionalResourceFeeWaived,
  partnerDisclosure,
  showToggleCoverage,
}: {
  modelVersionId: number;
  modelId: number;
  postId?: number;
  canDelete: boolean;
  active: boolean;
  published: boolean;
  canGenerate: boolean;
  generationDisabled: boolean;
  evictable: boolean;
  weightsLocked: boolean;
  additionalResourceFeeWaived: boolean;
  partnerDisclosure: PartnerDisclosure;
  showToggleCoverage: boolean;
}) {
  const router = useRouter();
  const currentUser = useCurrentUser();
  const colorScheme = useComputedColorScheme('dark');
  const queryUtils = trpc.useUtils();
  const features = useFeatureFlags();

  const bustModelVersionCacheMutation = trpc.modelVersion.bustCache.useMutation({
    onSuccess: () => showSuccessNotification({ message: 'Cache busted' }),
  });
  function handleBustCache() {
    bustModelVersionCacheMutation.mutate({ id: modelVersionId });
  }

  const enqueuNsfwLevelUpdateMutation = trpc.modelVersion.enqueueNsfwLevelUpdate.useMutation({
    onSuccess: () => showSuccessNotification({ message: 'Nsfw level update queued' }),
  });
  function handleEnqueueNsfwLevelUpdate() {
    enqueuNsfwLevelUpdateMutation.mutate({ id: modelVersionId });
  }

  const toggleGenerationDisabledMutation = trpc.generation.toggleGenerationDisabled.useMutation({
    onSuccess: () => queryUtils.model.getById.invalidate({ id: modelId }),
    onError: (error) =>
      showErrorNotification({
        title: 'Error updating resource availability',
        error: new Error(error.message),
      }),
  });

  // "Unblock" rather than "enable": clearing the flag only removes the moderator
  // block — coverage, status and base-model support still decide whether the
  // version can actually generate.
  const handleToggleGeneration = () => {
    const label = generationDisabled ? 'Unblock generation' : 'Block generation';
    openConfirm({
      title: label,
      message: generationDisabled
        ? 'Removes the moderator block on this version. Whether it can actually generate still depends on coverage and base-model support.'
        : 'This version will be blocked from the generator for everyone. Existing generations are unaffected.',
      labels: { cancel: 'Cancel', confirm: label },
      confirmProps: { color: generationDisabled ? 'blue' : 'red' },
      // Error is surfaced by the mutation's onError — swallow the rejection so
      // the dialog still closes and clears its loading state.
      onConfirm: () =>
        toggleGenerationDisabledMutation.mutateAsync({ id: modelVersionId }).catch(() => null),
      id: 'toggle-generation-blocked',
    });
  };

  const setEvictableMutation = trpc.generation.setEvictable.useMutation({
    onSuccess: () => queryUtils.model.getById.invalidate({ id: modelId }),
    onError: (error) =>
      showErrorNotification({
        title: 'Error updating eviction setting',
        error: new Error(error.message),
      }),
  });

  const evictableAction = getEvictableAction(evictable);
  const handleToggleEvictable = () => {
    openConfirm({
      title: evictableAction.label,
      message: evictableAction.message,
      labels: { cancel: 'Cancel', confirm: evictableAction.label },
      onConfirm: () =>
        setEvictableMutation
          .mutateAsync({ id: modelVersionId, evictable: evictableAction.next })
          .catch(() => null),
      id: 'toggle-evictable',
    });
  };

  const setWeightsLockedMutation = trpc.generation.setWeightsLocked.useMutation({
    onSuccess: () => queryUtils.model.getById.invalidate({ id: modelId }),
    onError: (error) =>
      showErrorNotification({
        title: 'Error updating weights lock',
        error: new Error(error.message),
      }),
  });

  const weightsLockLabel = weightsLocked ? 'Unlock weights' : 'Lock weights';
  const handleToggleWeightsLocked = () => {
    openConfirm({
      title: weightsLockLabel,
      message: weightsLocked
        ? 'Moderators and the owner can download this version again, under its usual download settings.'
        : "Only Civitai's generation service will be able to fetch this version's files. Moderators and the owner are refused at every download, and the version still generates.",
      labels: { cancel: 'Cancel', confirm: weightsLockLabel },
      confirmProps: { color: weightsLocked ? 'blue' : 'red' },
      onConfirm: () =>
        setWeightsLockedMutation
          .mutateAsync({ id: modelVersionId, locked: !weightsLocked })
          .catch(() => null),
      id: 'toggle-weights-locked',
    });
  };

  const setFeeWaivedMutation = trpc.generation.setAdditionalResourceFeeWaived.useMutation({
    onSuccess: () => queryUtils.model.getById.invalidate({ id: modelId }),
    onError: (error) =>
      showErrorNotification({
        title: 'Error updating additional resource fee',
        error: new Error(error.message),
      }),
  });

  const feeAction = getAdditionalResourceFeeAction(additionalResourceFeeWaived);
  const handleToggleFeeWaived = () => {
    openConfirm({
      title: feeAction.label,
      message: feeAction.message,
      labels: { cancel: 'Cancel', confirm: feeAction.label },
      onConfirm: () =>
        setFeeWaivedMutation
          .mutateAsync({ id: modelVersionId, waived: feeAction.next })
          .catch(() => null),
      id: 'toggle-additional-resource-fee',
    });
  };

  const setPartnerDisclosureMutation = trpc.generation.setPartnerDisclosure.useMutation({
    onSuccess: () => queryUtils.model.getById.invalidate({ id: modelId }),
    onError: (error) =>
      showErrorNotification({
        title: 'Error updating partner disclosure',
        error: new Error(error.message),
      }),
  });

  const partnerActions = [
    { id: 'partner-service', ...getPartnerServiceAction(partnerDisclosure) },
    { id: 'partner-trains', ...getPartnerTrainsAction(partnerDisclosure) },
  ];
  const handlePartnerAction = (action: (typeof partnerActions)[number]) => {
    openConfirm({
      title: action.label,
      message: action.message,
      labels: { cancel: 'Cancel', confirm: action.label },
      onConfirm: () =>
        setPartnerDisclosureMutation
          .mutateAsync({ id: modelVersionId, ...action.next })
          .catch(() => null),
      id: `toggle-${action.id}`,
    });
  };

  const { toggle, isPending: isLoading } = useToggleCheckpointCoverageMutation();
  const handleToggleCoverage = async ({
    modelId,
    versionId,
  }: {
    modelId: number;
    versionId: number;
  }) => {
    // Error is handled at the hook level
    await toggle({ id: modelId, versionId }).catch(() => null);
  };

  const deleteVersionMutation = trpc.modelVersion.delete.useMutation({
    async onMutate(payload) {
      await queryUtils.model.getById.cancel({ id: modelId });

      const previousData = queryUtils.model.getById.getData({ id: modelId });
      if (previousData) {
        const filteredVersions = previousData.modelVersions.filter((v) => v.id !== payload.id);

        queryUtils.model.getById.setData(
          { id: modelId },
          { ...previousData, modelVersions: filteredVersions }
        );
      }

      return { previousData };
    },
    async onSuccess() {
      const modelData = queryUtils.model.getById.getData({ id: modelId });
      const nextLatestVersion = modelData?.modelVersions[0];
      if (nextLatestVersion)
        router.replace(
          getModelUrl({
            modelId,
            modelName: modelData?.name,
            modelVersionId: nextLatestVersion.id,
          })
        );
      dialogStore.closeById('delete-version');
    },
    onError(error, _variables, context) {
      showErrorNotification({
        error: new Error(error.message),
        title: 'Unable to delete version',
        reason: error.message ?? 'An unexpected error occurred, please try again',
      });
      if (context?.previousData?.id)
        queryUtils.model.getById.setData({ id: context?.previousData?.id }, context?.previousData);
    },
  });

  const unpublishVersionMutation = trpc.modelVersion.unpublish.useMutation({
    async onSuccess() {
      await queryUtils.model.getById.invalidate({ id: modelId });
    },
    onError(error) {
      showErrorNotification({
        error: new Error(error.message),
        title: 'Unable to unpublish version',
      });
    },
  });

  const handleUnpublishVersion = async () => {
    try {
      // staleTime 0: the cached figure is what the owner is consenting to move Buzz over, and a
      // purchase can land between opening the menu twice. The server prices this at the scope the
      // unpublish will actually run at — taking down the last published version takes the model —
      // so `scope` decides the wording rather than the caller assuming.
      const impact = await queryUtils.modelVersion.getUnpublishImpact.fetch(
        { id: modelVersionId },
        { staleTime: 0 }
      );
      const cascades = impact.scope === 'model';
      const subject = cascades ? 'this model' : 'this version';
      const exemptNote =
        impact.exemptBuyerCount > 0
          ? ` ${impact.exemptBuyerCount} earlier buyer(s) bought more than ${PAID_ACCESS_REFUND_WINDOW_DAYS} days ago; they lose access and are not refunded.`
          : '';
      // Said before the money, because it is the part that surprises: the creator opened a menu on
      // one version.
      const cascadeNote = cascades
        ? 'This is the only published version, so unpublishing it takes the whole model down with it — every version, its posts, and any active auction bids. '
        : '';

      if (impact.purchaseCount > 0) {
        openConfirm({
          title: cascades ? 'Unpublish model & refund buyers' : 'Refund early access buyers',
          message: `${cascadeNote}${
            impact.buyerCount
          } member(s) bought access to ${subject} in the last ${PAID_ACCESS_REFUND_WINDOW_DAYS} days. Unpublishing now will refund them a total of ${impact.totalBuzz.toLocaleString()} Buzz from your account and revoke their access.${exemptNote} Do you want to continue?`,
          labels: { cancel: 'Cancel', confirm: 'Refund & Unpublish' },
          confirmProps: { color: 'yellow' },
          // Echo back what this dialog priced. The server refuses if the scope widened or the
          // debit grew while the dialog was open, rather than acting on a stale yes.
          onConfirm: () =>
            unpublishVersionMutation.mutate({
              id: modelVersionId,
              refundEarlyAccess: true,
              expected: { scope: impact.scope, totalBuzz: impact.totalBuzz },
            }),
          id: 'unpublish-version-refund',
        });
        return;
      }

      openConfirm({
        title: cascades ? 'Unpublish model' : 'Unpublish version',
        message:
          impact.exemptBuyerCount > 0
            ? `${cascadeNote}${impact.exemptBuyerCount} member(s) bought access to ${subject}, all more than ${PAID_ACCESS_REFUND_WINDOW_DAYS} days ago. They lose access and are not refunded, and nothing is taken from your account. Do you want to continue?`
            : cascades
            ? `${cascadeNote}Do you want to continue?`
            : 'This version will be hidden from the model page and can be published again later. Do you want to continue?',
        labels: { cancel: 'Cancel', confirm: 'Unpublish' },
        confirmProps: { color: 'yellow' },
        onConfirm: () =>
          unpublishVersionMutation.mutate({
            id: modelVersionId,
            expected: { scope: impact.scope, totalBuzz: impact.totalBuzz },
          }),
        id: 'unpublish-version',
      });
    } catch (error) {
      showErrorNotification({
        error: error as Error,
        title: 'Unable to check early access purchases',
      });
    }
  };

  const handleDeleteVersion = () => {
    openConfirm({
      title: 'Delete Version',
      message:
        'Are you sure you want to delete this version? This action is destructive and cannot be reverted.',
      labels: { cancel: `No, don't delete it`, confirm: 'Delete Version' },
      confirmProps: { color: 'red', loading: deleteVersionMutation.isPending },
      onConfirm: () => deleteVersionMutation.mutate({ id: modelVersionId }),
      id: 'delete-version',
    });
  };

  return (
    <Menu withinPortal>
      <Menu.Target>
        <Button
          variant={active ? 'filled' : colorScheme === 'dark' ? 'filled' : 'light'}
          px={4}
          color={active ? 'blue' : 'gray'}
          onClick={(e: React.MouseEvent) => {
            e.stopPropagation();
            e.preventDefault();
          }}
          size="compact-sm"
        >
          <IconDotsVertical size={14} />
        </Button>
      </Menu.Target>

      <Menu.Dropdown>
        {canDelete && (
          <Menu.Item
            color="red"
            leftSection={<IconTrash size={14} stroke={1.5} />}
            onClick={(e: React.MouseEvent) => {
              e.stopPropagation();
              e.preventDefault();
              handleDeleteVersion();
            }}
          >
            Delete version
          </Menu.Item>
        )}
        {!currentUser?.isModerator && published && (
          <Menu.Item
            color="yellow"
            leftSection={<IconPlaylistX size={14} stroke={1.5} />}
            onClick={(e: React.MouseEvent) => {
              e.stopPropagation();
              e.preventDefault();
              handleUnpublishVersion();
            }}
          >
            Unpublish version
          </Menu.Item>
        )}
        <Menu.Item
          component={Link}
          href={`/models/${modelId}/model-versions/${modelVersionId}/edit`}
          leftSection={<IconEdit size={14} stroke={1.5} />}
          className={!features.canWrite ? 'pointer-events-none' : undefined}
        >
          Edit details
        </Menu.Item>
        <Menu.Item
          leftSection={<IconFileSettings size={14} stroke={1.5} />}
          onClick={(e: React.MouseEvent) => {
            e.stopPropagation();
            triggerRoutedDialog({
              name: 'filesEdit',
              state: {
                modelVersionId: modelVersionId,
              },
            });
          }}
        >
          Manage files
        </Menu.Item>
        {postId ? (
          <Menu.Item
            component={Link}
            leftSection={<IconPhotoEdit size={14} stroke={1.5} />}
            onClick={(e: React.MouseEvent) => e.stopPropagation()}
            href={`/posts/${postId}/edit`}
            className={!features.canWrite ? 'pointer-events-none' : undefined}
          >
            Manage images
          </Menu.Item>
        ) : (
          <Menu.Item
            component={Link}
            leftSection={<IconPhotoPlus size={14} stroke={1.5} />}
            onClick={(e: React.MouseEvent) => e.stopPropagation()}
            href={`/models/${modelId}/model-versions/${modelVersionId}/wizard?step=3`}
          >
            Add images
          </Menu.Item>
        )}

        {currentUser?.isModerator && (
          <>
            <Menu.Label>Moderation</Menu.Label>
            <ModeratorLookupMenuItem path={moderatorModelVersionLookupPath(modelVersionId)}>
              Lookup Version
            </ModeratorLookupMenuItem>
            {published && (
              <Menu.Item
                color="yellow"
                leftSection={<IconBan size={14} stroke={1.5} />}
                onClick={() =>
                  openUnpublishModal({
                    props: {
                      modelId: modelId,
                      versionId: modelVersionId,
                    },
                  })
                }
              >
                Unpublish as Violation
              </Menu.Item>
            )}
            <Menu.Item
              leftSection={<IconShieldHalf size={14} stroke={1.5} />}
              color="yellow"
              onClick={(e: React.MouseEvent) => {
                e.stopPropagation();
                e.preventDefault();
                handleEnqueueNsfwLevelUpdate();
              }}
            >
              Enqueue NsfwLevel Update
            </Menu.Item>
            <Menu.Item
              leftSection={<IconCloudX size={14} stroke={1.5} />}
              color="yellow"
              onClick={(e: React.MouseEvent) => {
                e.stopPropagation();
                e.preventDefault();
                handleBustCache();
              }}
            >
              Bust Cache
            </Menu.Item>
            {showToggleCoverage && features.impersonation && (
              <Menu.Item
                disabled={isLoading}
                leftSection={isLoading ? <Loader size="xs" /> : <IconAi size={14} stroke={1.5} />}
                color="yellow"
                onClick={() =>
                  handleToggleCoverage({
                    modelId: modelId,
                    versionId: modelVersionId,
                  })
                }
                closeMenuOnClick={false}
              >
                {canGenerate ? 'Remove from generation' : 'Add to generation'}
              </Menu.Item>
            )}
            <Menu.Item
              disabled={toggleGenerationDisabledMutation.isPending}
              leftSection={
                toggleGenerationDisabledMutation.isPending ? (
                  <Loader size="xs" />
                ) : (
                  <IconPlaylistX size={14} stroke={1.5} />
                )
              }
              color="yellow"
              onClick={(e: React.MouseEvent) => {
                e.stopPropagation();
                e.preventDefault();
                handleToggleGeneration();
              }}
            >
              {generationDisabled ? 'Unblock generation' : 'Block generation'}
            </Menu.Item>
            <Menu.Item
              disabled={setEvictableMutation.isPending}
              leftSection={
                setEvictableMutation.isPending ? (
                  <Loader size="xs" />
                ) : (
                  <IconPin size={14} stroke={1.5} />
                )
              }
              color="yellow"
              onClick={(e: React.MouseEvent) => {
                e.stopPropagation();
                e.preventDefault();
                handleToggleEvictable();
              }}
            >
              {evictableAction.label}
            </Menu.Item>
            <Menu.Item
              disabled={setWeightsLockedMutation.isPending}
              leftSection={
                setWeightsLockedMutation.isPending ? (
                  <Loader size="xs" />
                ) : (
                  <IconLock size={14} stroke={1.5} />
                )
              }
              color="yellow"
              onClick={(e: React.MouseEvent) => {
                e.stopPropagation();
                e.preventDefault();
                handleToggleWeightsLocked();
              }}
            >
              {weightsLockLabel}
            </Menu.Item>
            <Menu.Item
              disabled={setFeeWaivedMutation.isPending}
              leftSection={
                setFeeWaivedMutation.isPending ? (
                  <Loader size="xs" />
                ) : (
                  <IconCoinOff size={14} stroke={1.5} />
                )
              }
              color="yellow"
              onClick={(e: React.MouseEvent) => {
                e.stopPropagation();
                e.preventDefault();
                handleToggleFeeWaived();
              }}
            >
              {feeAction.label}
            </Menu.Item>
            {partnerActions.map((action) => (
              <Menu.Item
                key={action.id}
                disabled={setPartnerDisclosureMutation.isPending}
                leftSection={
                  setPartnerDisclosureMutation.isPending ? (
                    <Loader size="xs" />
                  ) : action.id === 'partner-service' ? (
                    <IconCloudComputing size={14} stroke={1.5} />
                  ) : (
                    <IconDatabaseShare size={14} stroke={1.5} />
                  )
                }
                color="yellow"
                onClick={(e: React.MouseEvent) => {
                  e.stopPropagation();
                  e.preventDefault();
                  handlePartnerAction(action);
                }}
              >
                {action.label}
              </Menu.Item>
            ))}
          </>
        )}
      </Menu.Dropdown>
    </Menu>
  );
}
