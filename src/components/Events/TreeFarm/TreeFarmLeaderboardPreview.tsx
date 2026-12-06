import { Button, Skeleton, Switch, Text } from '@mantine/core';
import { IconConfetti } from '@tabler/icons-react';
import clsx from 'clsx';
import { useRouter } from 'next/router';
import type { ReactNode } from 'react';
import { useState } from 'react';
import { EdgeMedia } from '~/components/EdgeMedia/EdgeMedia';
import { EventSectionHeading } from '~/components/Events/ScoredEvent/EventSectionHeading';
import { NextLink } from '~/components/NextLink/NextLink';
import { getLoginLink } from '~/utils/login-helpers';
import { trpc } from '~/utils/trpc';
import styles from './TreeFarm.module.scss';
import { TreeFarmBoardTabs, TreeFarmCelebrationBoard } from './TreeFarmCelebrationBoard';
import { CheerList, useSetCheerOptIn } from './TreeFarmCheerBoard';
import type { TreeFarmBoard } from './tree-farm.types';
import { TREE_FARM_CELEBRATION_ART, TREE_FARM_EVENT } from './tree-farm.types';

const BOARDS_COPY =
  "who has the most ornaments, who's hung the most and who's helped ship the most trees";

/**
 * The event page's celebration board. The competitive part is optional: until the viewer opts in,
 * the card is only an invitation, with no names or ranks.
 */
export function TreeFarmLeaderboardPreview({ signedIn }: { signedIn: boolean }) {
  const { data: status } = trpc.treeFarm.getMyRosterOptIn.useQuery(undefined, {
    enabled: signedIn,
  });
  const optedIn = !!status?.optedIn;

  return (
    <section className="flex flex-col gap-4" aria-label="Celebration board">
      <EventSectionHeading icon={IconConfetti} color="yellow" title="Celebration board">
        {optedIn && (
          <Button
            component={NextLink}
            href={`/events/${TREE_FARM_EVENT}/leaderboard`}
            variant="subtle"
            size="compact-sm"
          >
            View all
          </Button>
        )}
      </EventSectionHeading>
      <div
        className={clsx(
          styles.surface,
          'flex flex-col gap-3 overflow-hidden rounded-2xl p-4 @container'
        )}
      >
        <CelebrationOptInGate signedIn={signedIn}>
          <CheerList preview />
          <Button
            component={NextLink}
            href={`/events/${TREE_FARM_EVENT}/cheer-board`}
            variant="light"
            size="compact-sm"
            className="self-center"
          >
            See everyone
          </Button>
          <BoardSwitch on />
        </CelebrationOptInGate>
      </div>
    </section>
  );
}

/** `children` for a viewer who opted in; the invitation for everyone else, signed out included. */
export function CelebrationOptInGate({
  signedIn,
  children,
}: {
  signedIn: boolean;
  children: ReactNode;
}) {
  const { data: status, isError } = trpc.treeFarm.getMyRosterOptIn.useQuery(undefined, {
    enabled: signedIn,
  });
  if (signedIn && !status && !isError) return <Skeleton h={240} radius="md" />;
  return status?.optedIn ? <>{children}</> : <Invitation signedIn={signedIn} />;
}

/** The full celebration boards page body: hidden behind the opt-in like the event-page card. */
export function TreeFarmFullBoards({ signedIn, limit }: { signedIn: boolean; limit: number }) {
  const [board, setBoard] = useState<TreeFarmBoard>('ornaments');
  return (
    <CelebrationOptInGate signedIn={signedIn}>
      <TreeFarmBoardTabs board={board} onChange={setBoard} />
      <TreeFarmCelebrationBoard board={board} limit={limit} signedIn={signedIn} />
    </CelebrationOptInGate>
  );
}

function BoardSwitch({ on }: { on: boolean }) {
  const { mutate, isPending } = useSetCheerOptIn();
  return (
    <div className="self-start rounded-xl border border-solid border-white/15 bg-black/25 px-3 py-2.5">
      <Switch
        label="Show me the celebration board"
        description={
          on
            ? "You're on it. Turn off to hide the board and your name."
            : "You'll be listed too. Turn it off anytime."
        }
        checked={on}
        disabled={isPending}
        onChange={(e) => mutate({ optIn: e.currentTarget.checked })}
        labelPosition="left"
        classNames={{ body: 'items-center gap-3' }}
        data-testid="celebration-opt-in"
      />
    </div>
  );
}

function Invitation({ signedIn }: { signedIn: boolean }) {
  const router = useRouter();
  return (
    <>
      {TREE_FARM_CELEBRATION_ART && (
        <div className="relative -mx-4 -mt-4 h-48 overflow-hidden @md:h-64">
          {/* 70% down, not centre: the characters sit below the middle of the art. */}
          <EdgeMedia
            src={TREE_FARM_CELEBRATION_ART}
            width={1200}
            alt=""
            className="size-full object-cover object-[50%_70%]"
          />
          <span className="absolute left-3 top-3 rounded-full bg-black/60 px-2.5 py-0.5 text-xs font-bold text-white">
            Hidden until you join
          </span>
        </div>
      )}
      <Text fw={800} size="lg">
        Want a spot on the celebration board?
      </Text>
      <Text size="sm" c="gray.3">
        {signedIn
          ? `It's optional. Turn it on to see ${BOARDS_COPY}, and to put your name up there with them.`
          : `It's optional. Sign in and turn it on to see ${BOARDS_COPY}.`}
      </Text>
      {signedIn ? (
        <>
          <BoardSwitch on={false} />
          <Text size="xs" c="dimmed">
            Your ornaments help every tree ship either way.
          </Text>
        </>
      ) : (
        <Button
          component={NextLink}
          href={getLoginLink({ returnUrl: router.asPath })}
          className="self-start"
        >
          Sign in to join
        </Button>
      )}
    </>
  );
}
