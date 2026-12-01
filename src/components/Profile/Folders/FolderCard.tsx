import { ActionIcon, Button, Loader, Text } from '@mantine/core';
import {
  IconChevronLeft,
  IconChevronRight,
  IconDotsVertical,
  IconEye,
  IconEyeOff,
  IconFolder,
  IconPencil,
  IconPlus,
  IconTrash,
} from '@tabler/icons-react';
import clsx from 'clsx';
import { useEffect, useRef, useState } from 'react';
import { ArticleCard } from '~/components/Cards/ArticleCard';
import { ImageCard } from '~/components/Cards/ImageCard';
import { ModelCard } from '~/components/Cards/ModelCard';
import { ImagesProvider } from '~/components/Image/Providers/ImagesProvider';
import { useInViewDynamic } from '~/components/IntersectionObserver/IntersectionObserverProvider';
import { Menu } from '~/components/MantineOverlays';
import { NextLink } from '~/components/NextLink/NextLink';
import type { FolderItem } from '~/components/Profile/Folders/folder.utils';
import {
  folderItemKey,
  folderUrl,
  useFolderItems,
} from '~/components/Profile/Folders/folder.utils';
import type { ProfileFolder } from '~/server/services/profile-folders.service';
import { FolderPrivacyBadges } from '~/components/Profile/Folders/FolderPrivacyBadges';
import { FolderThumb } from '~/components/Profile/Folders/FolderThumb';

export type FolderCardActions = {
  onEdit: (folder: ProfileFolder) => void;
  onToggleHidden: (folder: ProfileFolder) => void;
  onDelete: (folder: ProfileFolder) => void;
};

export function FolderCard({
  folder,
  user,
  isOwner,
  actions,
}: {
  folder: ProfileFolder;
  user: { id: number; username: string };
  isOwner: boolean;
  actions?: FolderCardActions;
}) {
  const [ref, inView] = useInViewDynamic({ id: `profile-folder-${folder.id}` });
  const { items, isLoading } = useFolderItems(folder.preview, {
    userId: user.id,
    username: user.username,
    enabled: inView,
  });
  const [index, setIndex] = useState(0);
  const shownAt = Math.max(0, Math.min(index, items.length - 1));
  const current = items[shownAt];
  const sheets =
    items.length > 2
      ? [items[(shownAt + 1) % items.length], items[(shownAt + 2) % items.length]]
      : items.length === 2
      ? [items[(shownAt + 1) % 2]]
      : [];
  const direction = useRef<1 | -1>(1);
  const go = (to: number) => {
    direction.current = to < shownAt && !(shownAt === items.length - 1 && to === 0) ? -1 : 1;
    setIndex(to);
  };
  const step = (by: 1 | -1) => {
    direction.current = by;
    setIndex((shownAt + by + items.length) % items.length);
  };
  const topCard = useRef<HTMLDivElement>(null);
  const strip = useRef<HTMLDivElement>(null);
  const currentKey = current ? folderItemKey(current) : undefined;
  const lastKey = useRef(currentKey);
  useEffect(() => {
    const changed = lastKey.current !== undefined && lastKey.current !== currentKey;
    lastKey.current = currentKey;
    // The strip has no visible scrollbar, so it follows the card to the current thumbnail.
    const thumb = strip.current?.children[shownAt] as HTMLElement | undefined;
    if (changed && thumb && strip.current)
      strip.current.scrollTo({
        left: thumb.offsetLeft - (strip.current.clientWidth - thumb.offsetWidth) / 2,
        behavior: 'smooth',
      });
    if (!changed || !topCard.current) return;
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    // Forward lifts the next sheet off the pile; back slides the previous card in from the left.
    const from =
      direction.current === 1
        ? { transform: 'rotate(-6deg) scale(0.94)', opacity: 0.7 }
        : { transform: 'translateX(-40px) rotate(-4deg)', opacity: 0 };
    topCard.current.animate([from, { transform: 'none', opacity: 1 }], {
      duration: 280,
      easing: 'cubic-bezier(0.2, 0.8, 0.2, 1)',
    });
  }, [currentKey, shownAt]);
  const href = folderUrl(user.username, folder.id);

  return (
    <div
      ref={ref}
      data-profile-card
      className={clsx(
        'flex w-[320px] shrink-0 snap-start flex-col overflow-visible rounded-lg border border-gray-3 dark:border-dark-4',
        folder.hidden && 'opacity-60'
      )}
      style={{
        background: 'var(--profile-card-bg, var(--mantine-color-body))',
        backdropFilter: 'var(--profile-card-blur, none)',
      }}
    >
      <div className="flex items-start gap-2 p-4 pb-3">
        <div className="min-w-0 flex-1">
          <NextLink href={href} className="block">
            <Text fw={700} size="lg" lineClamp={1} c="var(--mantine-color-bright)">
              {folder.name}
            </Text>
          </NextLink>
          {folder.description && (
            <Text size="sm" c="dimmed" lineClamp={2}>
              {folder.description}
            </Text>
          )}
          {isOwner && (
            <div className="mt-1.5">
              <FolderPrivacyBadges read={folder.read} hidden={folder.hidden} />
            </div>
          )}
        </div>
        {isOwner && actions && (
          <Menu position="bottom-end" withinPortal>
            <Menu.Target>
              <ActionIcon variant="subtle" color="gray" radius="xl" aria-label="Folder options">
                <IconDotsVertical size={16} />
              </ActionIcon>
            </Menu.Target>
            <Menu.Dropdown>
              <Menu.Item
                leftSection={<IconPencil size={14} />}
                onClick={() => actions.onEdit(folder)}
              >
                Edit folder
              </Menu.Item>
              <Menu.Item
                leftSection={folder.hidden ? <IconEye size={14} /> : <IconEyeOff size={14} />}
                onClick={() => actions.onToggleHidden(folder)}
              >
                {folder.hidden ? 'Show on profile' : 'Hide from profile'}
              </Menu.Item>
              <Menu.Item
                color="red"
                leftSection={<IconTrash size={14} />}
                onClick={() => actions.onDelete(folder)}
              >
                Delete folder
              </Menu.Item>
            </Menu.Dropdown>
          </Menu>
        )}
      </div>

      <div className="relative px-4">
        {folder.counts.total === 0 ? (
          <EmptyPreview
            isOwner={isOwner}
            onAdd={actions ? () => actions.onEdit(folder) : undefined}
          />
        ) : !current ? (
          <div className="flex aspect-[7/9] items-center justify-center rounded-md bg-gray-2 dark:bg-dark-5">
            {isLoading || !inView ? (
              <Loader size="sm" />
            ) : (
              <NextLink href={href} className="flex flex-col items-center gap-1 text-center">
                <IconFolder size={32} className="text-gray-5" />
                <Text size="sm" c="dimmed">
                  Open the folder
                </Text>
              </NextLink>
            )}
          </div>
        ) : (
          <>
            <div className="relative">
              {sheets.map((sheet, i) => (
                <div
                  key={folderItemKey(sheet)}
                  aria-hidden
                  className={clsx(
                    'absolute inset-0 overflow-hidden rounded-lg border border-white/35 shadow-[0_2px_8px_rgba(0,0,0,0.55)] transition-transform duration-300 ease-out motion-reduce:transition-none',
                    i === 0 ? '-rotate-6' : 'rotate-[4deg]'
                  )}
                >
                  <FolderThumb item={sheet} width={320} aspect={7 / 9} />
                </div>
              ))}
              <div ref={topCard} className="relative z-10">
                <PreviewCard item={current} />
              </div>
            </div>
            <span className="pointer-events-none absolute right-6 top-2 z-20 rounded bg-black/70 px-1.5 text-[11px] font-bold text-white">
              {shownAt + 1} / {items.length}
            </span>
            {items.length > 1 && (
              <>
                <ActionIcon
                  className="absolute left-1 top-1/2 z-20 -translate-y-1/2"
                  radius="xl"
                  size="lg"
                  variant="filled"
                  color="dark"
                  aria-label="Previous item"
                  onClick={() => step(-1)}
                >
                  <IconChevronLeft size={18} />
                </ActionIcon>
                <ActionIcon
                  className="absolute right-1 top-1/2 z-20 -translate-y-1/2"
                  radius="xl"
                  size="lg"
                  variant="filled"
                  color="dark"
                  aria-label="Next item"
                  onClick={() => step(1)}
                >
                  <IconChevronRight size={18} />
                </ActionIcon>
              </>
            )}
          </>
        )}
      </div>

      <div className="mt-auto px-4 pb-4 pt-3">
        <div className="mb-1.5 flex items-center justify-between">
          <Text size="10px" fw={700} tt="uppercase" c="dimmed" className="tracking-wider">
            {folder.counts.total} {folder.counts.total === 1 ? 'item' : 'items'}
          </Text>
          <Button
            component={NextLink}
            href={href}
            variant="subtle"
            size="compact-xs"
            rightSection={<IconChevronRight size={12} />}
          >
            Open
          </Button>
        </div>
        {items.length > 1 && (
          <div ref={strip} className="relative flex gap-1.5 overflow-x-auto pb-1 scrollbar-none">
            {items.map((item, i) => (
              <button
                key={folderItemKey(item)}
                type="button"
                onClick={() => go(i)}
                aria-label={`Show item ${i + 1}`}
                aria-current={i === shownAt}
                className={clsx(
                  'relative size-11 shrink-0 overflow-hidden rounded border-2',
                  i === shownAt
                    ? 'border-blue-5'
                    : 'border-transparent opacity-70 hover:opacity-100'
                )}
              >
                <FolderThumb item={item} />
              </button>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

function PreviewCard({ item }: { item: FolderItem }) {
  if (item.type === 'Image')
    return (
      <ImagesProvider images={[item.data]}>
        <ImageCard data={item.data} hideCreator />
      </ImagesProvider>
    );
  if (item.type === 'Model') return <ModelCard data={item.data} />;
  return <ArticleCard data={item.data} aspectRatio="portrait" />;
}

function EmptyPreview({ isOwner, onAdd }: { isOwner: boolean; onAdd?: () => void }) {
  return (
    <div className="flex aspect-[7/9] flex-col items-center justify-center gap-2 rounded-md border border-dashed border-gray-4 p-4 text-center dark:border-dark-3">
      <IconFolder size={32} className="text-gray-5" />
      <Text size="sm" c="dimmed">
        {isOwner ? 'Nothing in this folder yet.' : 'This folder is empty.'}
      </Text>
      {isOwner && onAdd && (
        <Button
          size="compact-sm"
          variant="light"
          leftSection={<IconPlus size={14} />}
          onClick={onAdd}
        >
          Add items
        </Button>
      )}
    </div>
  );
}
