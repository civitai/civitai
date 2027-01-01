import type { AspectRatio, CardProps } from '@mantine/core';
import { useMergedRef } from '@mantine/hooks';
import React, { forwardRef } from 'react';
import type { ContentDecorationCosmetic } from '~/server/selectors/cosmetic.selector';
import { CosmeticCard } from '~/components/CardTemplates/CosmeticCard';
import type { EventDecorationEntity } from '~/components/Cosmetics/EventDecoration/WornHatPopover';
import type { EventDecorationData } from '~/shared/constants/event-decoration.constants';
import { useTrackImpression } from '~/components/TrackView/useTrackImpression';
import type { ImpressionTarget } from '~/components/TrackView/useTrackImpression';

type AspectRatio = 'portrait' | 'landscape' | 'square' | 'flat';
const aspectRatioValues: Record<
  AspectRatio,
  { ratio: number; height: number; cssRatio: number; stringRatio: string }
> = {
  portrait: {
    ratio: 7 / 9,
    height: 430,
    // CSS Ratio should be opposite to ratio as it will rely on width.
    cssRatio: 9 / 7,
    stringRatio: '7/9',
  },
  landscape: {
    ratio: 9 / 7,
    height: 300,
    cssRatio: 7 / 9,
    stringRatio: '9/7',
  },
  flat: {
    ratio: 15 / 7,
    height: 300,
    cssRatio: 7 / 15,
    stringRatio: '15/7',
  },
  square: {
    ratio: 1,
    height: 332,
    cssRatio: 1,
    stringRatio: '1',
  },
};

export const FeedCard = forwardRef<HTMLElement, Props>(
  (
    {
      href,
      children,
      aspectRatio = 'portrait',
      className,
      frameDecoration,
      eventDecoration,
      eventDecorationOn,
      onClick,
      impressions,
    },
    ref
  ) => {
    // 'fill' takes its parent's height, for a tile whose height the layout sets. The hat-only wrapper
    // gets it too, or the card's 100% would resolve against an auto height.
    const fill = aspectRatio === 'fill';
    const wrapperStyle = fill
      ? { height: '100%' }
      : { aspectRatio: aspectRatioValues[aspectRatio].stringRatio };
    const impressionRef = useTrackImpression<HTMLElement>(impressions);
    const mergedRef = useMergedRef(impressionRef, ref);

    return (
      <CosmeticCard
        cosmetic={frameDecoration?.data}
        eventDecoration={eventDecoration}
        eventDecorationOn={eventDecorationOn}
        cosmeticStyle={frameDecoration?.data || fill ? wrapperStyle : undefined}
        ref={mergedRef}
        style={!frameDecoration?.data ? wrapperStyle : undefined}
        onClick={onClick}
        href={href}
        className={className}
      >
        {children}
      </CosmeticCard>
    );
  }
);

FeedCard.displayName = 'FeedCard';

type Props = CardProps & {
  children: React.ReactNode;
  href?: string;
  aspectRatio?: AspectRatio | 'fill';
  onClick?: React.MouseEventHandler;
  useCSSAspectRatio?: boolean;
  frameDecoration?: ContentDecorationCosmetic | null;
  eventDecoration?: EventDecorationData | null;
  /** The content wearing the event decoration, so a click on it can open its stats. */
  eventDecorationOn?: EventDecorationEntity;
  /** Entities this card presents, reported once it has been half visible for a second. */
  impressions?: ImpressionTarget[];
};
