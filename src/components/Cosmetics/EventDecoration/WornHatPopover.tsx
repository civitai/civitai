import { Badge, Button, Group, Skeleton, Stack, Text } from '@mantine/core';
import { Popover } from '~/components/MantineOverlays';
import { IconArrowsMove } from '@tabler/icons-react';
import type { ReactNode } from 'react';
import { openDialog } from '~/components/Dialog/openDialog';
import { teamRosterHref } from '~/components/Events/event-promos';
import { useEventPromos } from '~/components/Events/useEventPromos';
import { useTeamColor } from '~/components/Events/events.utils';
import { WornHatLivePoints } from '~/components/Events/ScoredEvent/event-points-live';
import { HatStats } from '~/components/Events/ScoredEvent/HatStats';
import { NextLink } from '~/components/NextLink/NextLink';
import { UserAvatar } from '~/components/UserAvatar/UserAvatar';
import { useCurrentUser } from '~/hooks/useCurrentUser';
import { getEventDecorationDefinition } from '~/shared/constants/event-decoration.constants';
import type { CosmeticEntity } from '~/shared/utils/prisma/enums';
import type { RouterOutput } from '~/types/router';
import { showErrorNotification } from '~/utils/notifications';
import { trpc } from '~/utils/trpc';

/** The content a worn event decoration sits on. */
export type EventDecorationEntity = { entityType: CosmeticEntity; entityId: number };

type WornHat = NonNullable<RouterOutput['event']['getWornHat']>;

/**
 * The popover a click on a card's hat opens: which hat it is, who wears it, what it has earned on
 * every piece of content it has been worn on, and a way to the event. Its read waits for the first open, so a
 * feed of hatted cards costs no request.
 */
export function WornHatPopover({
  event,
  wornOn,
  opened,
  onChange,
  children,
}: {
  event: string;
  wornOn: EventDecorationEntity;
  opened: boolean;
  onChange: (opened: boolean) => void;
  /** The hat itself, which the popover hangs from. */
  children: ReactNode;
}) {
  const { data, isLoading, isError } = trpc.event.getWornHat.useQuery(
    { event, ...wornOn },
    { enabled: opened }
  );
  const definition = getEventDecorationDefinition(event);

  return (
    <Popover
      opened={opened}
      onChange={onChange}
      position="bottom-start"
      width={300}
      radius="md"
      shadow="md"
      withArrow
      // The app theme defaults Popover to in-place, where a clipping parent (the home block) crops it.
      withinPortal
      // The arrow points at the hat. Mantine's default pins it 5px from the dropdown's start edge.
      arrowPosition="center"
      arrowSize={10}
    >
      <Popover.Target>{children}</Popover.Target>
      {/* Portalled, but React still bubbles its clicks to the card underneath. */}
      <Popover.Dropdown
        onClick={(e) => e.stopPropagation()}
        data-testid="worn-hat-popover"
        // A click inside focuses the dropdown; a Mantine Modal around the hat would then close on
        // Escape along with the popover.
        data-mantine-stop-propagation
      >
        {/* While open, the hat's total follows the live points. */}
        {opened && data?.topicId && (
          <WornHatLivePoints event={event} {...wornOn} topicId={data.topicId} />
        )}
        <Stack gap="xs">
          {isLoading ? (
            <Stack gap={8}>
              <Skeleton height={18} width="70%" />
              <Skeleton height={14} width="50%" />
              <Skeleton height={36} />
            </Stack>
          ) : isError ? (
            <Text size="sm" c="dimmed">
              Stats unavailable
            </Text>
          ) : !data ? (
            // The card was drawn before its hat moved, or the content is not public.
            <Text size="sm" c="dimmed">
              No stats to show here.
            </Text>
          ) : (
            <WornHatDetails event={event} hat={data} wornOn={wornOn} />
          )}
          <Button
            component={NextLink}
            href={`/events/${event}`}
            radius="xl"
            fullWidth
            onClick={() => onChange(false)}
          >
            {definition?.eventLinkLabel ?? 'See the event'}
          </Button>
          <TeamRostersButton event={event} onClick={() => onChange(false)} />
          {/* Totals are kept per hat, not per content: a moved hat brings what it earned before. */}
          {data?.topicId && (
            <Text size="xs" c="dimmed" ta="center" data-testid="hat-stats-scope">
              This hat&apos;s totals from everywhere it has been worn
            </Text>
          )}
          {data?.team && (
            <Text size="xs" c="dimmed" ta="center">
              Scores for Team {data.team} while it&apos;s worn
            </Text>
          )}
        </Stack>
      </Popover.Dropdown>
    </Popover>
  );
}

// Rendered only inside the open dropdown, so a feed of hatted cards holds no subscription for it.
export function TeamRostersButton({ event, onClick }: { event: string; onClick: () => void }) {
  const href = teamRosterHref(useEventPromos(), event);
  if (!href) return null;
  return (
    <Button
      component={NextLink}
      href={href}
      radius="xl"
      variant="light"
      fullWidth
      onClick={onClick}
    >
      Team rosters
    </Button>
  );
}

function WornHatDetails({
  event,
  hat,
  wornOn,
}: {
  event: string;
  hat: WornHat;
  wornOn: EventDecorationEntity;
}) {
  const currentUser = useCurrentUser();
  const utils = trpc.useUtils();
  const teamColor = useTeamColor();
  const mine = !!currentUser && hat.owner?.id === currentUser.id;

  // The hat-centric picker needs the caller's own hats, read only when they ask to move one.
  const move = async () => {
    try {
      const myHats = await utils.event.getMyHats.fetch({ event });
      const mineHere = myHats.find(
        (h) =>
          h.cosmeticId === hat.cosmeticId &&
          h.placedOn?.entityType === wornOn.entityType &&
          h.placedOn.entityId === wornOn.entityId
      );
      if (!mineHere) throw new Error('This hat has already moved.');
      openDialog(() => import('~/components/Events/ScoredEvent/PlaceHatModal'), {
        event,
        hat: mineHere,
        myHats,
      });
    } catch (error) {
      showErrorNotification({ title: "Couldn't move this hat", error: error as Error });
    }
  };

  return (
    <>
      <Group gap="xs" wrap="nowrap">
        <Text fw={700} truncate>
          {hat.name}
        </Text>
        {hat.team && (
          <Badge color={teamColor(hat.team)} variant="light" radius="sm" className="shrink-0">
            {hat.team}
          </Badge>
        )}
      </Group>
      {mine ? (
        <Group gap={6}>
          <Badge color="gray" variant="light" radius="sm">
            Your hat
          </Badge>
          <Badge
            component="button"
            type="button"
            onClick={move}
            variant="light"
            radius="xl"
            leftSection={<IconArrowsMove size={12} />}
            className="cursor-pointer"
          >
            Move
          </Badge>
        </Group>
      ) : hat.owner ? (
        <Group gap={6} wrap="nowrap">
          <Text size="sm" c="dimmed" className="shrink-0">
            Worn by
          </Text>
          <UserAvatar
            userId={hat.owner.id}
            user={{ ...hat.owner, deletedAt: null }}
            avatarSize="xs"
            withUsername
            linkToProfile
          />
        </Group>
      ) : null}
      {hat.topicId && (
        <>
          <HatStats stats={hat} color={hat.team ? teamColor(hat.team) : undefined} />
          {/* A post's reaction total counts every emoji, the owner's own included, so it runs
              ahead of this one; without saying so, the gap reads as lost reactions. On a model
              the hearts are thumbs-up reviews, not reactions. */}
          {wornOn.entityType !== 'Model' && (
            <Text size="xs" c="dimmed" data-testid="hat-stats-note">
              Counts reactions that scored while this hat was worn: one per person, never the
              creator&apos;s own.
            </Text>
          )}
        </>
      )}
    </>
  );
}
