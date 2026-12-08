import { ActionIcon, UnstyledButton } from '@mantine/core';
import { IconDots } from '@tabler/icons-react';
import clsx from 'clsx';
import type { ReactNode } from 'react';
import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { TagFeedLink } from '~/components/VotableTags/TagFeedLink';
import { countFittingItems } from '~/components/VotableTags/tagLineFit';
import { useResizeObserver } from '~/hooks/useResizeObserver';
import type { VotableTagModel } from '~/libs/tags';
import type { MediaType } from '~/shared/utils/prisma/enums';

// Between links the comma's own space separates them; the gap only spaces the badge and controls.
const GAP = 2;

/**
 * The tags as one line of links: the rating badge, then the names, cut to the width with "+N"
 * (which expands the line in place), then "⋯" for whoever may edit them. `tags` are the ones this
 * viewer may see, so "+N" never counts a hidden one.
 *
 * Every link stays mounted: the ones past the width are taken out of the flow but keep their width,
 * so a wider sidebar can measure them and show more.
 */
export function VotableTagsLine({
  tags,
  ratingBadge,
  expanded,
  onToggleExpanded,
  mediaType,
  onEdit,
}: {
  tags: VotableTagModel[];
  ratingBadge: ReactNode;
  expanded: boolean;
  onToggleExpanded: () => void;
  mediaType?: MediaType;
  /** Opens the tag editor; only passed to the image's owner and mods. */
  onEdit?: () => void;
}) {
  const [fitCount, setFitCount] = useState(tags.length);
  const badgeRef = useRef<HTMLDivElement>(null);
  const linkRefs = useRef<(HTMLSpanElement | null)[]>([]);
  const moreRef = useRef<HTMLButtonElement>(null);
  const editRef = useRef<HTMLButtonElement>(null);

  const measure = useCallback(() => {
    const container = containerRef.current;
    if (!container) return;
    const width = (element: Element | null | undefined) =>
      (element as HTMLElement | null | undefined)?.offsetWidth ?? 0;
    const badge = badgeRef.current?.firstElementChild;
    setFitCount(
      countFittingItems({
        leadingWidths: badge ? [width(badge)] : [],
        itemWidths: tags.map((_, index) => width(linkRefs.current[index])),
        tailWidths: [width(moreRef.current), ...(onEdit ? [width(editRef.current)] : [])],
        containerWidth: container.clientWidth,
        gap: GAP,
      })
    );
  }, [tags, onEdit]);

  const containerRef = useResizeObserver<HTMLDivElement>(measure);
  useLayoutEffect(measure, [measure]);

  const hidden = (index: number) => !expanded && index >= fitCount;
  const hiddenCount = expanded ? 0 : tags.length - fitCount;

  return (
    <div
      ref={containerRef}
      data-testid="image-tags-line"
      className="relative flex flex-wrap items-center text-sm"
      style={{ gap: GAP }}
    >
      <div ref={badgeRef} className="contents empty:hidden">
        {ratingBadge}
      </div>
      {tags.map((tag, index) => (
        <span
          key={tag.name}
          ref={(element) => {
            linkRefs.current[index] = element;
          }}
          className={clsx('shrink-0 whitespace-pre', hidden(index) && 'invisible absolute')}
          aria-hidden={hidden(index) ? true : undefined}
        >
          <TagFeedLink tagId={tag.id} name={tag.name} mediaType={mediaType} className="text-dimmed">
            {/* Inside the link's own box, so the flex gap cannot swallow the space, and fixed so
                a link's width does not depend on where the line is cut. */}
            {index < tags.length - 1 && ', '}
          </TagFeedLink>
        </span>
      ))}
      <UnstyledButton
        ref={moreRef}
        className={clsx(
          'shrink-0 whitespace-nowrap text-sm font-semibold text-blue-6 dark:text-blue-4',
          !expanded && hiddenCount === 0 && 'invisible absolute'
        )}
        onClick={onToggleExpanded}
      >
        {expanded ? 'Show less' : `+${hiddenCount}`}
      </UnstyledButton>
      {onEdit && (
        <ActionIcon
          ref={editRef}
          variant="subtle"
          color="gray"
          size="sm"
          aria-label="Edit tags"
          className="shrink-0"
          onClick={onEdit}
        >
          <IconDots size={16} />
        </ActionIcon>
      )}
    </div>
  );
}
