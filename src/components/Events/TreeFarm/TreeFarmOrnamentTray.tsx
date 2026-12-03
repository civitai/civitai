import { Text, UnstyledButton } from '@mantine/core';
import clsx from 'clsx';
import { EdgeImage } from '~/components/EdgeMedia/EdgeImage';
import { LoginRedirect } from '~/components/LoginRedirect/LoginRedirect';
import { Popover } from '~/components/MantineOverlays';
import { useStickerCosmetics } from '~/components/Sticker/sticker.util';
import { useCurrentUser } from '~/hooks/useCurrentUser';
import { useStickerPlacementDraftStore } from '~/store/sticker-placement-draft.store';
import { formatDate } from '~/utils/date-helpers';
import styles from './TreeFarm.module.scss';
import { useTreeFarmAccess, useTreeFarmMine } from './tree-farm.data';
import type { TreeFarmTree } from './tree-farm.types';
import { defaultSpot, orderOrnaments } from './tree-farm.utils';

/** Tiles that fit one row of a tree card before the rest move behind "+N". */
const VISIBLE_TILES = 5;

/**
 * The ornaments under a tree. Pressing one drops it on the tree at a default spot, as a draft the
 * placer can drag; the draft's own Place button commits it. There is no dialog.
 */
export function TreeFarmOrnamentTray({ tree }: { tree: TreeFarmTree }) {
  const currentUser = useCurrentUser();
  const { data: mine } = useTreeFarmMine();
  const { canPlay } = useTreeFarmAccess();
  const open = useStickerPlacementDraftStore((s) => s.open);
  const begin = useStickerPlacementDraftStore((s) => s.begin);
  const closeTray = useStickerPlacementDraftStore((s) => s.closeTray);
  const placing = useStickerPlacementDraftStore(
    (s) => s.targetImageId === tree.imageId && s.drafts.some((d) => d.imageId === tree.imageId)
  );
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
  if (!canPlay || ordered.length === 0) return null;
  if (available.length === 0)
    return (
      <Text size="sm" c="gray.3">
        All hung today. Back {formatDate(mine.nextResetAt, 'MMM D, h:mm A')}.
      </Text>
    );

  const hang = (cosmeticId: number) => {
    open(tree.imageId);
    begin(cosmeticId, defaultSpot(tree.ornaments));
    // `open` raises the sticker tray; the ornaments here are the picker.
    closeTray();
  };
  const tile = (cosmeticId: number, spent: boolean) => {
    const art = sticker.get(cosmeticId);
    return (
      <UnstyledButton
        key={cosmeticId}
        aria-label={art ? `Hang ${art.name}` : 'Hang an ornament'}
        title={art?.name}
        disabled={spent}
        onClick={() => hang(cosmeticId)}
        className={clsx(
          styles.tile,
          'relative flex size-12 items-center justify-center rounded-xl',
          spent && 'opacity-40'
        )}
      >
        {art && (
          <EdgeImage
            src={art.url}
            options={{ width: 64, anim: false }}
            style={{ width: 34, height: 34, objectFit: 'contain' }}
            alt=""
          />
        )}
      </UnstyledButton>
    );
  };
  const hidden = Math.max(0, available.length - VISIBLE_TILES);

  return (
    <div className="flex flex-col gap-2">
      {placing && (
        <Text size="xs" c="gray.3">
          Drag it where you like, then press Place.
        </Text>
      )}
      <div className="flex flex-wrap items-center gap-2">
        {available.slice(0, VISIBLE_TILES).map((o) => tile(o.cosmeticId, false))}
        {hidden > 0 && (
          <Popover position="top" withArrow shadow="md">
            <Popover.Target>
              <UnstyledButton
                aria-label={`${hidden} more ornaments`}
                className={clsx(
                  styles.tile,
                  'flex size-12 items-center justify-center rounded-xl border-dashed text-sm font-semibold'
                )}
              >
                +{hidden}
              </UnstyledButton>
            </Popover.Target>
            <Popover.Dropdown>
              <div className="grid grid-cols-4 gap-2" role="list">
                {ordered.map((o) => tile(o.cosmeticId, o.hungToday))}
              </div>
            </Popover.Dropdown>
          </Popover>
        )}
      </div>
    </div>
  );
}
