import { ActionIcon, Button, Loader, Text, TextInput } from '@mantine/core';
import { IconCheck, IconPlus, IconSearch } from '@tabler/icons-react';
import clsx from 'clsx';
import { useMemo, useState } from 'react';
import { FeedSongListProvider } from '~/components/Music/FeedSongList';
import { trpc } from '~/utils/trpc';
import type { useShowcaseCandidates } from './useShowcaseCandidates';
import { ShowcaseSong, ShowcaseTile } from './ShowcaseMedia';
import {
  feedItem,
  isSong,
  itemName,
  parseImageId,
  type Item,
  type ShowcaseKind,
} from './version-showcase.utils';

type Props = {
  kind: ShowcaseKind;
  feed: ReturnType<typeof useShowcaseCandidates>;
  /** The creator's own items taken out of the showcase, offered first. */
  takenOut: Item[];
  isPicked: (imageId: number) => boolean;
  /** Why an item can't be added, if it can't. */
  refusal: (item: Item) => string | null;
  onToggle: (item: Item) => void;
};

export function ShowcaseBrowse({ kind, feed, takenOut, isPicked, refusal, onToggle }: Props) {
  const audio = kind === 'audio';
  const noun = audio ? 'song' : 'image';
  const [search, setSearch] = useState('');
  const linkedId = parseImageId(search);
  const linked = trpc.image.get.useQuery({ id: linkedId ?? 0 }, { enabled: !!linkedId, retry: 0 });

  const items = useMemo(() => {
    const out = new Set(takenOut.map((item) => item.imageId));
    const all = [
      ...takenOut,
      ...feed.candidates.filter((image) => !out.has(image.id)).map(feedItem),
    ];
    const text = search.trim().toLowerCase();
    return text
      ? all.filter((item) => `${itemName(item)} ${item.author ?? ''}`.toLowerCase().includes(text))
      : all;
  }, [takenOut, feed.candidates, search]);

  const linkedItem = linkedId && linked.data ? feedItem(linked.data) : null;
  const shown = linkedId ? (linkedItem ? [linkedItem] : []) : items;
  const linkRefusal = linkedItem && !isPicked(linkedItem.imageId) ? refusal(linkedItem) : null;
  const loading = linkedId ? linked.isLoading : feed.isLoading;
  const failed = linkedId ? linked.isError : feed.isError;
  const songById = new Map(feed.candidates.map((image) => [image.id, image]));

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <TextInput
        className="shrink-0 px-4 pb-3"
        aria-label={`Search ${noun}s or paste a link`}
        placeholder={audio ? 'Search songs or paste a link' : 'Search by creator or paste a link'}
        leftSection={<IconSearch size={16} />}
        value={search}
        onChange={(event) => setSearch(event.currentTarget.value)}
      />
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 pb-4 scrollbar-thin">
        {loading ? (
          <div className="flex justify-center p-6">
            <Loader size="sm" />
          </div>
        ) : failed ? (
          <div className="flex flex-col items-start gap-2">
            <Text size="sm" c="dimmed">
              {linkedId ? `That ${noun} can't be opened.` : `Couldn't load the ${noun}s.`}
            </Text>
            {!linkedId && (
              <Button size="xs" variant="default" onClick={() => feed.refetch()}>
                Try again
              </Button>
            )}
          </div>
        ) : !shown.length ? (
          <Text size="sm" c="dimmed">
            {search.trim()
              ? feed.hasNextPage
                ? `No match in the ${noun}s loaded so far.`
                : 'No match.'
              : `No ${noun}s made with this version yet.`}
          </Text>
        ) : linkedItem ? (
          isSong(linkedItem) ? (
            <SongRow
              item={linkedItem}
              picked={isPicked(linkedItem.imageId)}
              disabled={!!linkRefusal}
              onToggle={onToggle}
            />
          ) : (
            <div className="grid grid-cols-3 gap-2">
              <Tile
                item={linkedItem}
                picked={isPicked(linkedItem.imageId)}
                disabled={!!linkRefusal}
                onToggle={onToggle}
              />
            </div>
          )
        ) : audio ? (
          <FeedSongListProvider name="Showcase" images={feed.candidates}>
            {shown.map((item) => (
              <SongRow
                key={item.imageId}
                item={item}
                song={songById.get(item.imageId)}
                picked={isPicked(item.imageId)}
                disabled={!isPicked(item.imageId) && !!refusal(item)}
                onToggle={onToggle}
              />
            ))}
          </FeedSongListProvider>
        ) : (
          <div className="grid grid-cols-3 gap-2">
            {shown.map((item) => (
              <Tile
                key={item.imageId}
                item={item}
                picked={isPicked(item.imageId)}
                disabled={!isPicked(item.imageId) && !!refusal(item)}
                onToggle={onToggle}
              />
            ))}
          </div>
        )}
        {linkRefusal && (
          <Text size="xs" c="red" mt="xs">
            {linkRefusal}
          </Text>
        )}
        {!linkedId && feed.hasNextPage && !loading && !failed && (
          <Button
            fullWidth
            variant="default"
            size="xs"
            mt="sm"
            loading={feed.isFetchingNextPage}
            onClick={() => feed.fetchNextPage()}
          >
            Load more
          </Button>
        )}
      </div>
    </div>
  );
}

type RowProps = {
  item: Item;
  picked: boolean;
  disabled: boolean;
  onToggle: (item: Item) => void;
};

const toggleLabel = (item: Item, picked: boolean) =>
  `${picked ? 'Remove' : 'Add'} ${itemName(item)}`;

function SongRow({
  item,
  song,
  picked,
  disabled,
  onToggle,
}: RowProps & { song?: Parameters<typeof ShowcaseSong>[0]['song'] }) {
  return (
    <div className="flex h-14 items-center gap-2">
      <ShowcaseSong item={item} song={song} />
      <ActionIcon
        size="lg"
        radius="xl"
        variant={picked ? 'filled' : 'default'}
        color="blue"
        aria-label={toggleLabel(item, picked)}
        aria-pressed={picked}
        disabled={disabled}
        onClick={() => onToggle(item)}
      >
        {picked ? <IconCheck size={16} /> : <IconPlus size={16} />}
      </ActionIcon>
    </div>
  );
}

function Tile({ item, picked, disabled, onToggle }: RowProps) {
  const Icon = picked ? IconCheck : IconPlus;
  return (
    <ShowcaseTile item={item} className={clsx(disabled && 'opacity-50')}>
      <button
        type="button"
        className={clsx(
          'absolute inset-0 rounded-md',
          picked && 'border-2 border-solid border-blue-6'
        )}
        aria-label={toggleLabel(item, picked)}
        aria-pressed={picked}
        disabled={disabled}
        onClick={() => onToggle(item)}
      >
        <span
          className={clsx(
            'absolute bottom-1 right-1 flex size-7 items-center justify-center rounded-full text-white',
            picked ? 'bg-blue-6' : 'bg-black/60'
          )}
        >
          <Icon size={16} />
        </span>
      </button>
    </ShowcaseTile>
  );
}
