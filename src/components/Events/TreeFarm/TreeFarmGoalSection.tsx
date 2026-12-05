import { Button, Text } from '@mantine/core';
import { IconCheck, IconGift, IconLock, IconTree, IconTruckDelivery } from '@tabler/icons-react';
import clsx from 'clsx';
import { useEffect, useRef } from 'react';
import { EventSectionHeading } from '~/components/Events/ScoredEvent/EventSectionHeading';
import { NextLink } from '~/components/NextLink/NextLink';
import { CosmeticSample } from '~/components/Shop/CosmeticSample';
import { formatDate } from '~/utils/date-helpers';
import { showErrorNotification } from '~/utils/notifications';
import { trpc } from '~/utils/trpc';
import styles from './TreeFarm.module.scss';
import { useNameplateSampleName } from './tree-farm.data';
import type {
  TreeFarmGoal,
  TreeFarmLockedMilestone,
  TreeFarmMilestone,
  TreeFarmMyMilestone,
} from './tree-farm.types';
import { goalProgress, rewardLabel } from './tree-farm.utils';

export function TreeFarmGoalSection({
  goal,
  mine,
  signedIn,
  onClaimed,
}: {
  goal: TreeFarmGoal;
  mine: TreeFarmMyMilestone[];
  signedIn: boolean;
  onClaimed: () => void;
}) {
  // A rung that opens while the page is open: re-read whether this viewer may claim it.
  const utils = trpc.useUtils();
  const reached = goal.milestones.filter((m) => m.reached).length;
  const seenReached = useRef(reached);
  useEffect(() => {
    if (reached === seenReached.current) return;
    seenReached.current = reached;
    if (signedIn) void utils.treeFarm.getMyMilestones.invalidate();
  }, [reached, signedIn, utils]);

  const claim = trpc.user.claimCosmetic.useMutation({
    onSuccess: onClaimed,
    onError: (error) =>
      showErrorNotification({ title: 'Unable to claim', error: new Error(error.message) }),
  });
  const { next, remaining } = goalProgress(goal.treesShipped, goal.milestones);
  const targets = goal.milestones.flatMap((m) => (m.at === null ? [] : [m.at]));
  const railMax = Math.max(1, ...targets);
  const railPct = Math.min(100, (goal.treesShipped / railMax) * 100);

  return (
    <section className="flex flex-col gap-4" aria-label="Community goal">
      <EventSectionHeading
        icon={IconGift}
        color="red"
        title="Community goal"
        subtitle="Every tree shipped unlocks rewards for everyone who helped."
      />
      <div className={clsx(styles.surface, 'flex flex-col gap-3 rounded-2xl p-4 @sm:p-5')}>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
          <IconTree size={32} aria-hidden className="shrink-0 text-green-300" />
          <div className="text-5xl font-semibold leading-none tracking-tight">
            {goal.treesShipped}
            {next?.at != null && (
              <span className="ml-2 text-2xl text-gray-300">/ {next.at} trees shipped</span>
            )}
            {next?.at == null && <span className="ml-2 text-2xl text-gray-300">trees shipped</span>}
          </div>
          <div className="flex-1" />
          {remaining != null && remaining > 0 && (
            <span className="inline-flex items-center gap-2 rounded-full border border-white/20 bg-white/10 px-4 py-1.5 text-base font-semibold">
              <IconTruckDelivery size={22} aria-hidden />
              {remaining} {remaining === 1 ? 'tree' : 'trees'} to go
            </span>
          )}
        </div>
        <Rail pct={railPct} milestones={goal.milestones} railMax={railMax} />
        <div className="flex flex-col gap-2">
          {goal.milestones.map((m) => (
            <MilestoneRow
              key={m.id}
              milestone={m}
              state={mine.find((x) => x.id === m.id)}
              signedIn={signedIn}
              treesShipped={goal.treesShipped}
              claiming={
                claim.isPending &&
                claim.variables?.id === mine.find((x) => x.id === m.id)?.cosmeticId
              }
              onClaim={(cosmeticId) => claim.mutate({ id: cosmeticId })}
            />
          ))}
          {goal.lockedMilestones.map((m) => (
            <LockedMilestoneRow key={m.id} milestone={m} />
          ))}
        </div>
      </div>
    </section>
  );
}

function Rail({
  pct,
  milestones,
  railMax,
}: {
  pct: number;
  milestones: TreeFarmMilestone[];
  railMax: number;
}) {
  return (
    <div
      role="progressbar"
      aria-label="Trees shipped across the community goal"
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(pct)}
      className="relative mb-12 mt-4 h-3 rounded-full border border-white/20 bg-black/40"
    >
      <div
        className="absolute inset-y-0 left-0 rounded-full bg-gradient-to-r from-green-700 to-green-300 transition-[width] duration-700 motion-reduce:transition-none"
        style={{ width: `${Math.max(pct, 1)}%` }}
      />
      {milestones.map((m) =>
        m.at === null ? null : (
          <div
            key={m.id}
            className="absolute top-1/2 flex -translate-x-1/2 -translate-y-1/2 flex-col items-center"
            style={{ left: `${Math.min(97, (m.at / railMax) * 100)}%` }}
          >
            <span
              className={clsx(
                'flex size-8 items-center justify-center rounded-full border-2',
                m.reached ? 'border-white bg-green-600' : 'border-yellow-400 bg-yellow-900'
              )}
            >
              {m.reached ? <IconCheck size={18} aria-hidden /> : <IconGift size={18} aria-hidden />}
            </span>
            <span className="absolute top-9 text-sm font-semibold">{m.at}</span>
          </div>
        )
      )}
    </div>
  );
}

function MilestoneRow({
  milestone: m,
  state,
  signedIn,
  treesShipped,
  claiming,
  onClaim,
}: {
  milestone: TreeFarmMilestone;
  state: TreeFarmMyMilestone | undefined;
  signedIn: boolean;
  treesShipped: number;
  claiming: boolean;
  onClaim: (cosmeticId: number) => void;
}) {
  const claimable = signedIn && !!state?.claimable && state.cosmeticId != null;
  const toGo = m.at === null ? null : Math.max(0, m.at - treesShipped);
  const sampleName = useNameplateSampleName();
  const label = m.cosmetic ? rewardLabel(m.cosmetic.name, m.cosmetic.type) : null;
  return (
    <div
      className={clsx(styles.tile, 'flex items-center gap-4 rounded-xl px-4 py-2.5')}
      style={m.reached ? undefined : { opacity: 0.85 }}
    >
      <div className="flex h-16 min-w-16 max-w-[200px] shrink-0 items-center justify-center overflow-hidden [&>div]:!w-auto [&_img]:max-h-16 [&_img]:w-auto [&_img]:object-contain">
        {m.cosmetic ? (
          <CosmeticSample cosmetic={m.cosmetic as never} size="md" sampleText={sampleName} />
        ) : (
          <RewardPlaceholder type={null} />
        )}
      </div>
      <div className="flex min-w-0 flex-1 flex-col">
        <Text fw={600} className="truncate">
          {label?.title ?? 'Reward coming soon'}
        </Text>
        {label?.kind && (
          <Text size="xs" c="gray.3">
            {label.kind}
          </Text>
        )}
        <Text size="xs" c="gray.4" className="flex items-center gap-1.5">
          {m.reached ? (
            <>
              <IconCheck size={14} aria-hidden className="text-green-300" />
              Unlocked{m.at !== null && ` at ${m.at}`} · claim by{' '}
              {formatDate(m.claimsCloseAt, 'MMM D')}
            </>
          ) : (
            <>
              <IconGift size={14} aria-hidden className="text-yellow-300" />
              {m.at === null ? 'Target coming soon' : `Next unlock at ${m.at}`}
            </>
          )}
        </Text>
        {claimable && m.claimUrl && (
          <Text component={NextLink} href={m.claimUrl} size="xs" c="gray.4" td="underline">
            Open claim page
          </Text>
        )}
      </div>
      {signedIn && state?.claimed ? (
        <span className="rounded-full bg-green-600 px-3 py-1 text-sm font-semibold">Claimed</span>
      ) : claimable ? (
        <Button
          radius="xl"
          color="red"
          loading={claiming}
          onClick={() => onClaim(state!.cosmeticId!)}
        >
          Claim
        </Button>
      ) : !m.reached && toGo !== null ? (
        <span className="rounded-full border border-white/20 bg-white/10 px-3 py-1 text-sm font-semibold">
          {toGo} to go
        </span>
      ) : null}
    </div>
  );
}

/** A rung past the next one: its name and kind, a "?" in its reward's shape, and Locked. */
function LockedMilestoneRow({ milestone: m }: { milestone: TreeFarmLockedMilestone }) {
  const { title, kind } = rewardLabel(m.name, m.type);
  return (
    <div
      className={clsx(styles.tile, 'flex items-center gap-4 rounded-xl px-4 py-2.5')}
      style={{ opacity: 0.85 }}
      data-testid="locked-milestone"
    >
      <div className="flex h-16 min-w-16 shrink-0 items-center justify-center">
        <RewardPlaceholder type={m.type} />
      </div>
      <div className="flex min-w-0 flex-1 flex-col">
        <Text fw={600} className="truncate">
          {title}
        </Text>
        {kind && (
          <Text size="xs" c="gray.3">
            {kind}
          </Text>
        )}
      </div>
      <span className="inline-flex shrink-0 items-center gap-1 rounded-full border border-white/20 bg-white/10 px-3 py-1 text-sm font-semibold">
        <IconLock size={14} aria-hidden />
        Locked
      </span>
    </div>
  );
}

const STRIPE = 'repeating-linear-gradient(135deg, #a51d2d 0 8px, #c92a2a 8px 16px)';
const GOLD = '#ffe066';
const HEXAGON = 'polygon(50% 0, 100% 25%, 100% 75%, 50% 100%, 0 75%, 0 25%)';

/**
 * A holiday "?" in the shape of a reward: hexagon badge, round avatar frame, wide background.
 * Spans, not divs: MilestoneRow's art slot forces its child divs to `w-auto`.
 */
function RewardPlaceholder({ type }: { type: string | null }) {
  const mark = (
    <span
      className="text-xl font-black"
      style={{ color: GOLD, textShadow: '0 0 8px rgba(252, 196, 25, 0.55)' }}
    >
      ?
    </span>
  );
  if (type === 'Badge')
    return (
      <span
        className="block h-[58px] w-[52px] p-0.5"
        style={{ background: GOLD, clipPath: HEXAGON }}
        aria-hidden
      >
        <span
          className="grid size-full place-items-center"
          style={{ background: STRIPE, clipPath: HEXAGON }}
        >
          {mark}
        </span>
      </span>
    );
  const shape =
    type === 'ProfileDecoration'
      ? 'size-14 rounded-full'
      : type === 'ProfileBackground'
      ? 'h-[52px] w-[92px] rounded-md'
      : type === 'NamePlate'
      ? 'h-[30px] w-[92px] rounded-full'
      : 'size-[52px] rounded-lg';
  return (
    <span
      className={clsx('grid place-items-center border-2 border-solid', shape)}
      style={{
        background: STRIPE,
        borderColor: GOLD,
        boxShadow: '0 0 12px -2px rgba(252, 196, 25, 0.4)',
      }}
      aria-hidden
    >
      {mark}
    </span>
  );
}
