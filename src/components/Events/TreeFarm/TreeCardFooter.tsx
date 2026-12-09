import { Avatar, Button, Text } from '@mantine/core';
import clsx from 'clsx';
import cardClasses from '~/components/Cards/Cards.module.css';
import {
  getImagesCardFooterHeight,
  isImagesCardFooterOneRow,
} from '~/components/Image/Infinite/images-card-footer';
import { NextLink } from '~/components/NextLink/NextLink';
import { UserAvatar } from '~/components/UserAvatar/UserAvatar';
import type { TreeCard } from '~/server/events/tree-farm/tree-card';
import { TREE_FARM_EVENT } from './tree-farm.types';

// UserAvatar is an Avatar or a Paper depending on the picture, and Avatar.Group's overlap reaches
// only the Avatar: the wrapper overlaps both alike (as CollectionCollaboratorsSummary does).
const stackEntry = '-ml-2 rounded-full ring-2 ring-[var(--mantine-color-body)] first:ml-0';

/**
 * A shipped tree's footer in place of reactions and the tip: both would go to the official account.
 * The height is the reactions footer's, which the masonry reserved.
 */
export function TreeCardFooter({ tree, width }: { tree: TreeCard; width?: number }) {
  const oneRow = isImagesCardFooterOneRow(width);
  const more = tree.people - tree.faces.length;
  return (
    <div
      // Not ImagesCard's actionsFooter: that hides itself when it holds no <button>, and this holds a link.
      className={clsx(cardClasses.footer, 'box-border flex flex-col justify-center px-2 py-1.5')}
      style={{ height: getImagesCardFooterHeight(width) }}
      data-tree-footer
      onClick={(e) => {
        // As the reactions footer: the padding must not open the card's image link.
        e.stopPropagation();
        if (!(e.target as HTMLElement).closest('a')) e.preventDefault();
      }}
    >
      <div
        className={clsx(
          'flex gap-1 px-1',
          oneRow ? 'flex-nowrap items-center justify-between' : 'flex-col items-start'
        )}
      >
        {tree.people > 0 && (
          <div className="flex min-w-0 items-center gap-2">
            <Avatar.Group spacing="xs" data-tree-faces>
              {tree.faces.map((face) => (
                <div key={face.id} className={stackEntry}>
                  <UserAvatar user={face} size="xs" withDecorations={false} />
                </div>
              ))}
            </Avatar.Group>
            <Text size="xs" c="dimmed" truncate>
              {more > 0 ? `+${more} decorated this tree` : 'decorated this tree'}
            </Text>
          </div>
        )}
        <Button
          component={NextLink}
          href={`/events/${TREE_FARM_EVENT}`}
          size="compact-xs"
          radius="xl"
          color="yellow"
          autoContrast
          className="shrink-0"
        >
          Hang an ornament →
        </Button>
      </div>
    </div>
  );
}
