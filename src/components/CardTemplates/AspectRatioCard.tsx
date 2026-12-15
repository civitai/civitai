import clsx from 'clsx';
import React from 'react';
import { CosmeticCard } from '~/components/CardTemplates/CosmeticCard';
import { ElementInView, useElementInView } from '~/components/IntersectionObserver/ElementInView';
import type { ImpressionTarget } from '~/components/TrackView/useTrackImpression';
import type { ContentDecorationCosmetic } from '~/server/selectors/cosmetic.selector';
import styles from './AspectRatioCard.module.scss';
import type { EventDecorationEntity } from '~/components/Cosmetics/EventDecoration/WornHatPopover';
import type { EventDecorationData } from '~/shared/constants/event-decoration.constants';

type AspectRatio = keyof typeof aspectRatioMap;
export const aspectRatioMap = {
  portrait: '7/9',
  landscape: '9/7',
  square: '1',
} as const;

export type AspectRatioCardProps = {
  /**
   * A named ratio, or a raw width/height number to follow the media's own shape.
   *
   * The number form exists so a card can stop cropping. Its caller is the
   * remix-of card, which passes the source image's ratio UNCLAMPED and bounds
   * the height with a square wrapper instead. Clamping the number was tried
   * (`Math.max(ratio, 1)`) and is wrong: it re-squares every portrait source,
   * which is most of them, silently and with nothing to show for it. Cap the
   * box, never the ratio.
   */
  aspectRatio?: AspectRatio | number;
  cosmetic?: ContentDecorationCosmetic['data'];
  eventDecoration?: EventDecorationData | null;
  /** The content wearing the event decoration, so a click on it can open its stats. */
  eventDecorationOn?: EventDecorationEntity;
  className?: string;
  header?: React.ReactNode;
  footer?: React.ReactNode;
  footerGradient?: boolean;
  render: (props: { inView: boolean }) => React.ReactNode;
  /** Entities this card presents, reported once it has been half visible for a second. */
  impressions?: ImpressionTarget[];
  /**
   * On screen at first paint: shown at once, without the fade-in that waits for the visibility
   * observer, so its image paints as soon as it has loaded.
   */
  priority?: boolean;
};

export function AspectRatioCard({
  aspectRatio = 'portrait',
  cosmetic,
  eventDecoration,
  eventDecorationOn,
  className,
  header,
  footer,
  footerGradient,
  render,
  impressions,
  priority,
}: AspectRatioCardProps) {
  const wrapperStyle = {
    aspectRatio: typeof aspectRatio === 'number' ? aspectRatio : aspectRatioMap[aspectRatio],
  };

  return (
    <ElementInView
      impressions={impressions}
      component={CosmeticCard}
      cosmetic={cosmetic}
      eventDecoration={eventDecoration}
      eventDecorationOn={eventDecorationOn}
      cosmeticStyle={cosmetic ? wrapperStyle : undefined}
      style={!cosmetic ? wrapperStyle : undefined}
      className={clsx(className)}
    >
      <AspectRatioCardContent
        render={render}
        header={header}
        footer={footer}
        footerGradient={footerGradient}
        priority={priority}
      />
    </ElementInView>
  );
}

function AspectRatioCardContent({
  render,
  header,
  footer,
  footerGradient,
  priority,
}: Pick<AspectRatioCardProps, 'render' | 'header' | 'footer' | 'footerGradient' | 'priority'>) {
  const inView = useElementInView() ?? false;
  return (
    <div
      data-card-hover
      // `.inView` is what lifts the content's opacity: from the start for a priority card.
      className={clsx(styles.content, { [styles.inView]: inView || priority })}
    >
      {render({ inView })}
      {header && <div className={styles.header}>{header}</div>}
      {footer && (
        <div className={clsx(styles.footer, { [styles.gradient]: footerGradient })}>{footer}</div>
      )}
    </div>
  );
}
