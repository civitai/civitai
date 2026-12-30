import {
  DndContext,
  KeyboardSensor,
  PointerSensor,
  closestCenter,
  useSensor,
  useSensors,
} from '@dnd-kit/core';
import {
  SortableContext,
  rectSortingStrategy,
  sortableKeyboardCoordinates,
  verticalListSortingStrategy,
} from '@dnd-kit/sortable';
import { ActionIcon, Badge, Button, Text } from '@mantine/core';
import { IconGripVertical, IconX } from '@tabler/icons-react';
import { SortableItem, SortableItemHandle } from '~/components/ImageUpload/SortableItem';
import { FeedSongListProvider, FeedSongsProvider } from '~/components/Music/FeedSongList';
import { songTextDimmed } from '~/components/Music/song-styles';
import type { ImagesInfiniteModel } from '~/server/services/image.service';
import { SHOWCASE_SONGS } from '~/shared/constants/version-showcase.constants';
import { MediaType } from '~/shared/utils/prisma/enums';
import { ShowcaseSong, ShowcaseTile } from './ShowcaseMedia';
import { feedItem, itemName, type Item, type ShowcaseKind } from './version-showcase.utils';

const overlayControl = 'rounded-full bg-black/60 text-white hover:bg-black/80';

type Props = {
  kind: ShowcaseKind;
  picks: Item[];
  cover: number | null;
  canCover: (item: Item) => boolean;
  onMove: (activeId: number, overId: number) => void;
  onRemove: (imageId: number) => void;
  onCover: (imageId: number) => void;
};

export function ShowcasePicks({ kind, picks, onMove, ...actions }: Props) {
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 4 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates })
  );
  const audio = kind === 'audio';

  if (!picks.length)
    return (
      <Text size="sm" c="dimmed" py="md">
        {audio ? 'No picks yet. Add a song to choose what comes first.' : 'No picks yet.'}
      </Text>
    );

  return (
    <DndContext
      sensors={sensors}
      collisionDetection={closestCenter}
      onDragEnd={({ active, over }) => {
        if (over && over.id !== active.id) onMove(Number(active.id), Number(over.id));
      }}
    >
      <SortableContext
        items={picks.map((item) => item.imageId)}
        strategy={audio ? verticalListSortingStrategy : rectSortingStrategy}
      >
        {audio ? (
          <SongPicks picks={picks} onRemove={actions.onRemove} />
        ) : (
          <VisualPicks picks={picks} {...actions} />
        )}
      </SortableContext>
    </DndContext>
  );
}

function SongPicks({ picks, onRemove }: Pick<Props, 'picks' | 'onRemove'>) {
  return (
    <FeedSongsProvider images={picks.map((item) => ({ id: item.imageId, type: MediaType.audio }))}>
      <div className="flex flex-col">
        {picks.map((item, index) => {
          const name = itemName(item);
          return (
            <SortableItem key={item.imageId} id={item.imageId} withHandle>
              <div className="flex h-14 items-center gap-2 rounded-md bg-white hover:bg-gray-1 dark:bg-dark-7 dark:hover:bg-dark-6">
                <SortableItemHandle
                  label={`Reorder ${name}`}
                  className={`h-11 w-6 ${songTextDimmed}`}
                >
                  <IconGripVertical size={16} />
                </SortableItemHandle>
                <span className={`w-4 shrink-0 text-center text-xs tabular-nums ${songTextDimmed}`}>
                  {index + 1}
                </span>
                <ShowcaseSong item={item} />
                <ActionIcon
                  size="lg"
                  variant="subtle"
                  color="gray"
                  aria-label={`Remove ${name}`}
                  onClick={() => onRemove(item.imageId)}
                >
                  <IconX size={16} />
                </ActionIcon>
              </div>
            </SortableItem>
          );
        })}
        {picks.length > SHOWCASE_SONGS && (
          <Text size="xs" c="dimmed" mt={4}>
            The page lists the first {SHOWCASE_SONGS}.
          </Text>
        )}
      </div>
    </FeedSongsProvider>
  );
}

function VisualPicks({
  picks,
  cover,
  canCover,
  onRemove,
  onCover,
}: Omit<Props, 'kind' | 'onMove'>) {
  return (
    <div className="grid grid-cols-3 gap-2">
      {picks.map((item) => {
        const name = itemName(item);
        return (
          <SortableItem key={item.imageId} id={item.imageId} withHandle>
            <div>
              <ShowcaseTile item={item}>
                <SortableItemHandle
                  label={`Reorder ${name}`}
                  className={`absolute left-1 top-1 z-10 size-7 ${overlayControl}`}
                >
                  <IconGripVertical size={14} />
                </SortableItemHandle>
                <ActionIcon
                  size={28}
                  variant="transparent"
                  className={`absolute right-1 top-1 z-10 ${overlayControl}`}
                  aria-label={`Remove ${name}`}
                  onClick={() => onRemove(item.imageId)}
                >
                  <IconX size={14} />
                </ActionIcon>
                {item.imageId === cover ? (
                  <Badge
                    size="sm"
                    variant="filled"
                    color="blue"
                    className="absolute bottom-1 left-1 z-10"
                  >
                    Cover
                  </Badge>
                ) : (
                  canCover(item) && (
                    <button
                      type="button"
                      className={`absolute bottom-1 left-1 z-10 px-2 py-1 text-xs font-semibold focus-visible:opacity-100 group-hover:opacity-100 [@media(hover:hover)]:opacity-0 ${overlayControl}`}
                      aria-label={`Make ${name} the cover`}
                      onClick={() => onCover(item.imageId)}
                    >
                      Make cover
                    </button>
                  )
                )}
              </ShowcaseTile>
            </div>
          </SortableItem>
        );
      })}
    </div>
  );
}

/** The songs the page adds after the picks, up to the ones it lists. */
export function ShowcaseFilledIn({
  songs,
  onKeep,
}: {
  songs: ImagesInfiniteModel[];
  onKeep: (item: Item) => void;
}) {
  return (
    <FeedSongListProvider name="Showcase" images={songs}>
      <div className="flex flex-col">
        {songs.map((song) => {
          const item = feedItem(song);
          return (
            <div key={song.id} className="flex h-14 items-center gap-2 pl-8">
              <div className="flex min-w-0 flex-1 items-center gap-2 opacity-70">
                <ShowcaseSong item={item} song={song} />
              </div>
              <Button
                size="compact-sm"
                variant="subtle"
                aria-label={`Keep ${itemName(item)}`}
                onClick={() => onKeep(item)}
              >
                Keep
              </Button>
            </div>
          );
        })}
      </div>
    </FeedSongListProvider>
  );
}
