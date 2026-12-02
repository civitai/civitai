import { Anchor } from '@mantine/core';
import { Menu } from '~/components/MantineOverlays';
import { IconSearch, IconSearchOff } from '@tabler/icons-react';
import { useCurrentUser } from '../../hooks/useCurrentUser';
import type { SupportedAvailabilityResources } from '../../server/schema/base.schema';
import { trpc } from '~/utils/trpc';
import { Availability } from '~/shared/utils/prisma/enums';
import { showWarningNotification } from '~/utils/notifications';

export function ToggleSearchableMenuItem({ entityType, entityId }: Props) {
  const currentUser = useCurrentUser();
  const utils = trpc.useUtils();
  const { data: entities = [], isLoading: isLoadingAccess } = trpc.common.getEntityAccess.useQuery(
    {
      entityId: [entityId],
      entityType: entityType,
    },
    {
      enabled: currentUser?.isModerator,
    }
  );
  const [entity] = entities ?? [];
  const { mutateAsync: onUpdateAvailability } = trpc.common.updateAvailability.useMutation({
    onSuccess: ({ changedVersions }, { availability }) => {
      // A Model's change carries on to its versions, and can lift a version hidden on its own.
      if (changedVersions.length > 0)
        showWarningNotification({
          title: `${changedVersions.length} ${
            changedVersions.length === 1 ? 'version' : 'versions'
          } changed with this model`,
          message: (
            <ul className="m-0 pl-4">
              {changedVersions.map((v) => (
                <li key={v.id}>
                  <Anchor href={`/models/${v.modelId}?modelVersionId=${v.id}`} target="_blank">
                    {v.name}
                  </Anchor>{' '}
                  (#{v.id}): {v.from} to {v.to}
                </li>
              ))}
            </ul>
          ),
          autoClose: false,
        });
      utils.common.getEntityAccess.setData(
        {
          entityId: [entityId],
          entityType: entityType,
        },
        (prev) => {
          if (!prev) {
            return prev;
          }

          return [
            {
              ...prev[0],
              availability: availability,
            },
          ];
        }
      );
    },
  });

  if (!currentUser?.isModerator || !entity) {
    return null;
  }

  const isSearchable = entity.availability === Availability.Public;

  if (isLoadingAccess) {
    return (
      <Menu.Item leftSection={<IconSearch size={14} stroke={1.5} />} disabled>
        &hellip;Loading&hellip;
      </Menu.Item>
    );
  }

  return (
    <Menu.Item
      leftSection={
        isSearchable ? (
          <IconSearchOff size={14} stroke={1.5} />
        ) : (
          <IconSearch size={14} stroke={1.5} />
        )
      }
      onClick={(e: React.MouseEvent) => {
        e.preventDefault();
        e.stopPropagation();
        onUpdateAvailability({
          entityId: entityId,
          entityType: entityType,
          availability: isSearchable ? Availability.Unsearchable : Availability.Public,
        });
      }}
    >
      {isSearchable ? `Remove ${entityType} from search` : `Add ${entityType} to search`}
    </Menu.Item>
  );
}

type Props = { entityType: SupportedAvailabilityResources; entityId: number };
