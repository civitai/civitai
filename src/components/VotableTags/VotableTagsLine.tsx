import { Badge, Text } from '@mantine/core';
import clsx from 'clsx';
import type { ReactNode } from 'react';
import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { TagFeedLink } from '~/components/VotableTags/TagFeedLink';
import { countFittingItems } from '~/components/VotableTags/tagLineFit';
import { useResizeObserver } from '~/hooks/useResizeObserver';
import type { VotableTagModel } from '~/libs/tags';
import type { MediaType } from '~/shared/utils/prisma/enums';

const GAP = 6;

/**
 * The tags as one row of pills linking to their feeds: the rating badge, then the tags, cut to the
 * width with "+N". `tags` are the ones this viewer may see, so "+N" never counts a hidden one.
 *
 * Every pill stays mounted: the ones past the width are taken out of the flow but keep their width,
 * so a wider sidebar can measure them and show more.
 */
export function VotableTagsLine({
  tags,
  ratingBadge,
  mediaType,
}: {
  tags: VotableTagModel[];
  ratingBadge: ReactNode;
  mediaType?: MediaType;
}) {
  const [fitCount, setFitCount] = useState(tags.length);
  const badgeRef = useRef<HTMLDivElement>(null);
  const pillRefs = useRef<(HTMLDivElement | null)[]>([]);
  const moreRef = useRef<HTMLSpanElement>(null);

  const measure = useCallback(() => {
    const container = containerRef.current;
    if (!container) return;
    const width = (element: Element | null | undefined) =>
      (element as HTMLElement | null | undefined)?.offsetWidth ?? 0;
    const badge = badgeRef.current?.firstElementChild;
    setFitCount(
      countFittingItems({
        leadingWidths: badge ? [width(badge)] : [],
        itemWidths: tags.map((_, index) => width(pillRefs.current[index])),
        tailWidths: [width(moreRef.current)],
        containerWidth: container.clientWidth,
        gap: GAP,
      })
    );
  }, [tags]);

  const containerRef = useResizeObserver<HTMLDivElement>(measure);
  useLayoutEffect(measure, [measure]);

  const hiddenCount = tags.length - fitCount;

  return (
    <div
      ref={containerRef}
      data-testid="image-tags-line"
      className="relative flex flex-wrap items-center"
      style={{ gap: GAP }}
    >
      <div ref={badgeRef} className="contents empty:hidden">
        {ratingBadge}
      </div>
      {tags.map((tag, index) => (
        <Badge
          key={tag.name}
          ref={(element) => {
            pillRefs.current[index] = element;
          }}
          size="lg"
          radius="sm"
          color="gray"
          variant="light"
          tt="none"
          fw={500}
          className={clsx('shrink-0', index >= fitCount && 'invisible absolute')}
          aria-hidden={index >= fitCount ? true : undefined}
        >
          <TagFeedLink tagId={tag.id} name={tag.name} mediaType={mediaType} />
        </Badge>
      ))}
      <Text
        ref={moreRef}
        component="span"
        size="sm"
        fw={600}
        className={clsx(
          'shrink-0 whitespace-nowrap text-blue-6 dark:text-blue-4',
          hiddenCount === 0 && 'invisible absolute'
        )}
      >
        +{hiddenCount}
      </Text>
    </div>
  );
}
