import { ScrollArea, Text, UnstyledButton } from '@mantine/core';
import { IconCheck } from '@tabler/icons-react';
import clsx from 'clsx';
import { EdgeImage } from '~/components/EdgeMedia/EdgeImage';
import { LoginRedirect } from '~/components/LoginRedirect/LoginRedirect';
import { Popover } from '~/components/MantineOverlays';
import { StickerPreviewToggle } from '~/components/Sticker/StickerPreviewToggle';
import { useStickerCosmetics } from '~/components/Sticker/sticker.util';
import { useCurrentUser } from '~/hooks/useCurrentUser';
import { useStickerPlacementDraftStore } from '~/store/sticker-placement-draft.store';
import { formatDate } from '~/utils/date-helpers';
import styles from './TreeFarm.module.scss';
import { useTreeFarmAccess, useTreeFarmMine } from './tree-farm.data';
import type { TreeFarmTree } from './tree-farm.types';
import { startHang, useEnsureOrnamentOwned } from './tree-farm.hang';
import { orderOrnaments } from './tree-farm.utils';

const VISIBLE_TILES = 5;

export const LIST_SPACE = '--tree-farm-tray-space';
/** Floored at 120px so a popover squeezed against the screen edge still shows a row of tiles. */
export const fitListToScreen = ({
  availableHeight,
  elements,
}: {
  availableHeight: number;
  elements: { floating: HTMLElement };
}) => elements.floating.style.setProperty(LIST_SPACE, `${Math.max(120, availableHeight)}px`);

/** `label` heads the tiles; nothing else in the tray says they are the viewer's own. */
export function TreeFarmOrnamentTray({ tree, label }: { tree: TreeFarmTree; label?: string }) {
  const currentUser = useCurrentUser();
  const { data: mine } = useTreeFarmMine();
  const { canPlay } = useTreeFarmAccess();
  const placing = useStickerPlacementDraftStore(
    (s) => s.targetImageId === tree.imageId && s.drafts.some((d) => d.imageId === tree.imageId)
  );
  const ensureOwned = useEnsureOrnamentOwned();
  const ordered = orderOrnaments(mine.ornaments);
  const { sticker } = useStickerCosmetics(ordered.map((o) => o.cosmeticId));
  const available = ordered.filter((o) => !o.hungToday);

  if (tree.status === 'full')
    return (
      <Text size="sm" c="gray.3">
        Loading onto the truck
      </Text>
    );
  if (!currentUser)
    return (
      <LoginRedirect reason="perform-action">
        <UnstyledButton className="text-sm font-semibold underline">
          Sign in to hang an ornament
        </UnstyledButton>
      </LoginRedirect>
    );
  if (!canPlay)
    return (
      <Text size="sm" c="gray.3">
        Hanging is not open to you yet.
      </Text>
    );
  if (ordered.length === 0)
    return (
      <Text size="sm" c="gray.3">
        Claim a starter ornament to hang one here.
      </Text>
    );
  if (available.length === 0)
    return (
      <div className="flex justify-center">
        <span className="inline-flex items-center gap-2 rounded-full border border-white/15 bg-black/35 px-3.5 py-1.5 text-sm text-gray-2">
          <IconCheck size={14} aria-hidden className="text-gray-4" />
          All recharging
          {mine.nextReadyAt && (
            <>
              {' '}
              · next back
              <b className="text-yellow-3">{formatDate(mine.nextReadyAt, 'MMM D, h:mm A')}</b>
            </>
          )}
        </span>
      </div>
    );

  const tile = (cosmeticId: number, spent: boolean) => {
    const art = sticker.get(cosmeticId);
    return (
      <UnstyledButton
        key={cosmeticId}
        aria-label={art ? `Hang ${art.name}` : 'Hang an ornament'}
        title={art?.name}
        disabled={spent}
        onClick={async () =>
          (await ensureOwned(cosmeticId)) && startHang(tree, cosmeticId, art?.contentScale)
        }
        className={clsx(
          styles.tile,
          'relative flex aspect-square w-full items-center justify-center rounded-xl',
          spent && 'opacity-40'
        )}
      >
        {art && (
          <EdgeImage
            src={art.url}
            options={{ width: 64, anim: false }}
            style={{ width: '70%', height: '70%', objectFit: 'contain' }}
            alt=""
          />
        )}
      </UnstyledButton>
    );
  };
  const hidden = Math.max(0, available.length - VISIBLE_TILES);

  return (
    <div className="flex flex-col gap-2">
      {label && (
        <Text size="xs" c="gray.3" fw={600}>
          {label}
        </Text>
      )}
      {placing && (
        <div className="flex items-center justify-between gap-2">
          <Text size="xs" c="gray.3">
            Drag it where you like, then press Place.
          </Text>
          <StickerPreviewToggle imageId={tree.imageId} />
        </div>
      )}
      <div className="grid grid-cols-6 gap-2">
        {available.slice(0, VISIBLE_TILES).map((o) => tile(o.cosmeticId, false))}
        {hidden > 0 && (
          <Popover
            position="top"
            withArrow
            shadow="md"
            middlewares={{ flip: true, shift: true, size: { padding: 8, apply: fitListToScreen } }}
          >
            <Popover.Target>
              <UnstyledButton
                aria-label={`${hidden} more ornaments`}
                className={clsx(
                  styles.tile,
                  'flex aspect-square w-full items-center justify-center rounded-xl border-dashed text-sm font-semibold'
                )}
              >
                +{hidden}
              </UnstyledButton>
            </Popover.Target>
            {/* A set width: the default max-content collapses to a strip while the tiles' art loads.
                The card clips the dropdown (not portalled), so it is capped to the card. */}
            <Popover.Dropdown style={{ width: 'min(18.5rem, calc(100% - 1rem))' }}>
              {/* Capped to the free space: a long collection otherwise opens off the top of the screen. */}
              <ScrollArea.Autosize
                mah={`min(calc(var(${LIST_SPACE}, 50vh) - 2rem), 22rem)`}
                type="auto"
                offsetScrollbars
              >
                <div className="grid grid-cols-4 gap-2" role="list">
                  {ordered.map((o) => tile(o.cosmeticId, o.hungToday))}
                </div>
              </ScrollArea.Autosize>
            </Popover.Dropdown>
          </Popover>
        )}
      </div>
    </div>
  );
}
