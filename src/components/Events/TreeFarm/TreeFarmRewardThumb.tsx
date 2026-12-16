import clsx from 'clsx';
import type { ReactNode } from 'react';
import { CosmeticSample } from '~/components/Shop/CosmeticSample';
import { isEventDecorationData } from '~/shared/constants/event-decoration.constants';
import { CosmeticType } from '~/shared/utils/prisma/enums';

type Reward = Parameters<typeof CosmeticSample>[0]['cosmetic'];

// Fits a badge or a nameplate's text to the slot height.
const FIT = '[&>div]:!w-auto [&_img]:w-auto [&_img]:object-contain';
// A background is a wide banner: it fills the slot's full height and takes its own width, so a
// square slot neither crops it to a square nor pads it with the slot's dark backing. On a phone it
// is shorter, since at full height its width squeezes the text or the goal bar beside it.
const BANNER =
  '!w-fit !bg-transparent !px-0 [&_div]:!h-full [&_div]:!w-auto [&_img]:!h-full [&_img]:!max-h-none [&_img]:!w-auto';
const BANNER_PHONE = { row: 'max-sm:!h-12', chip: 'max-sm:!h-6' } as const;

/**
 * A milestone reward in a fixed slot. A content decoration is a frame drawn around a sample card,
 * so it is zoomed down whole instead: fitted like a badge, the card collapses and only a single
 * light of the frame shows.
 */
export function TreeFarmRewardThumb({
  reward,
  slot,
  sampleText,
  className,
  imgMax,
  fallback,
}: {
  reward: Reward | null | undefined;
  /** row: the 64px goal-section and goal-card slot; chip: the 36px home-header slot. */
  slot: 'row' | 'chip';
  sampleText?: string;
  className?: string;
  /** The slot's image cap for a badge or background, e.g. `[&_img]:max-h-16`. */
  imgMax: string;
  fallback: ReactNode;
}) {
  const frame = reward?.type === CosmeticType.ContentDecoration;
  const banner = reward?.type === CosmeticType.ProfileBackground;
  // The sample card is 50px wide; a hat-style decoration adds room for the hat to hang into.
  const natural = frame && isEventDecorationData(reward.data) ? 120 : 50;
  const target = slot === 'row' ? 56 : 32;

  return (
    <div
      className={clsx(
        'flex shrink-0 items-center justify-center overflow-hidden',
        !frame && !banner && [FIT, imgMax],
        className,
        banner && [BANNER, BANNER_PHONE[slot]]
      )}
      title={reward?.name}
    >
      {!reward ? (
        fallback
      ) : frame ? (
        <div style={{ zoom: Math.min(1, target / natural) }} data-testid="reward-frame">
          <CosmeticSample cosmetic={reward} size="sm" />
        </div>
      ) : (
        <CosmeticSample
          cosmetic={reward}
          size={slot === 'row' ? 'md' : 'sm'}
          sampleText={sampleText}
        />
      )}
    </div>
  );
}
