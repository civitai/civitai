import { Badge, UnstyledButton } from '@mantine/core';
import { Menu } from '~/components/MantineOverlays';
import { IconDots } from '@tabler/icons-react';
import clsx from 'clsx';
import type { ReactNode } from 'react';
import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { openDialog } from '~/components/Dialog/openDialog';
import { countFittingItems } from '~/components/VotableTags/compactTagRows';
import { VotableTag } from '~/components/VotableTags/VotableTag';
import { useCurrentUser } from '~/hooks/useCurrentUser';
import { useResizeObserver } from '~/hooks/useResizeObserver';
import type { TagVotableEntityType, VotableTagModel } from '~/libs/tags';
import type { MediaType } from '~/shared/utils/prisma/enums';

const ROWS = 2;
const GAP = 4;

/**
 * Plain tag chips in at most two rows, then "+N" and a "⋯" menu that opens today's voting UI in a
 * modal. `tags` are the ones this viewer may see, so "+N" never counts a hidden one.
 *
 * Every chip stays mounted: the ones past the second row are taken out of the flow but keep their
 * width, so a wider sidebar can measure them and show more.
 */
export function CompactVotableTags({
  entityId,
  entityType,
  tags,
  ratingBadge,
  expanded,
  onToggleExpanded,
  canAdd,
  mediaType,
  onOpenTags,
}: {
  entityId: number;
  entityType: TagVotableEntityType;
  tags: VotableTagModel[];
  ratingBadge: ReactNode;
  expanded: boolean;
  onToggleExpanded: () => void;
  canAdd: boolean;
  mediaType?: MediaType;
  /** Opens today's full tag list in a modal; `startAdding` opens it with the add input showing. */
  onOpenTags: (startAdding?: boolean) => void;
}) {
  const currentUser = useCurrentUser();
  const [fitCount, setFitCount] = useState(tags.length);
  const badgeRef = useRef<HTMLDivElement>(null);
  const chipRefs = useRef<(HTMLDivElement | null)[]>([]);
  const moreRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLButtonElement>(null);

  const measure = useCallback(() => {
    const container = containerRef.current;
    if (!container) return;
    const width = (element: HTMLElement | null) => element?.offsetWidth ?? 0;
    setFitCount(
      countFittingItems({
        leadingWidths: badgeRef.current?.firstElementChild
          ? [width(badgeRef.current.firstElementChild as HTMLElement)]
          : [],
        itemWidths: tags.map((_, index) => width(chipRefs.current[index] ?? null)),
        tailWidths: [width(moreRef.current), width(menuRef.current)],
        containerWidth: container.clientWidth,
        gap: GAP,
        rows: ROWS,
      })
    );
  }, [tags]);

  const containerRef = useResizeObserver<HTMLDivElement>(measure);
  useLayoutEffect(measure, [measure]);

  const hiddenCount = expanded ? 0 : tags.length - fitCount;

  return (
    <div ref={containerRef} className="relative flex flex-wrap items-center" style={{ gap: GAP }}>
      <div ref={badgeRef} className="contents empty:hidden">
        {ratingBadge}
      </div>
      {tags.map((tag, index) => (
        <div
          key={tag.name}
          ref={(element) => {
            chipRefs.current[index] = element;
          }}
          className={clsx(!expanded && index >= fitCount && 'invisible absolute')}
          aria-hidden={!expanded && index >= fitCount ? true : undefined}
        >
          <VotableTag
            entityId={entityId}
            entityType={entityType}
            tagId={tag.id}
            name={tag.name}
            initialVote={tag.vote}
            needsReview={tag.needsReview}
            concrete={tag.concrete}
            lastUpvote={tag.lastUpvote}
            type={tag.type}
            nsfwLevel={tag.nsfwLevel}
            score={tag.score}
            mediaType={mediaType}
            voting={false}
            onChange={() => undefined}
          />
        </div>
      ))}
      <Badge
        ref={moreRef}
        component="button"
        type="button"
        radius="xs"
        variant="outline"
        color="gray"
        className={clsx('cursor-pointer', !expanded && hiddenCount === 0 && 'invisible absolute')}
        onClick={onToggleExpanded}
      >
        {expanded ? 'Show less' : `+${hiddenCount}`}
      </Badge>
      <Menu withinPortal position="bottom-end">
        <Menu.Target>
          <UnstyledButton ref={menuRef} aria-label="Tag options" className="flex items-center">
            <Badge radius="xs" variant="outline" color="gray" className="cursor-pointer">
              <IconDots size={14} />
            </Badge>
          </UnstyledButton>
        </Menu.Target>
        <Menu.Dropdown>
          {currentUser && canAdd && (
            <Menu.Item onClick={() => onOpenTags(true)}>Suggest a tag</Menu.Item>
          )}
          <Menu.Item onClick={() => onOpenTags()}>Vote on tags</Menu.Item>
          {currentUser && (
            <Menu.Item
              onClick={() => openDialog(() => import('~/components/Tags/HiddenTagsModal'))}
            >
              Hide content with a tag
            </Menu.Item>
          )}
          {currentUser?.isModerator && canAdd && (
            <Menu.Item onClick={() => onOpenTags()}>Edit tags</Menu.Item>
          )}
        </Menu.Dropdown>
      </Menu>
    </div>
  );
}
