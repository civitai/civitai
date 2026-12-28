import { openDialog } from '~/components/Dialog/openDialog';
import type { Placeable } from '~/components/Events/ScoredEvent/PlaceHatModal';
import { isEventDecorationData } from '~/shared/constants/event-decoration.constants';

/** A copy as `user.getCosmetics` lists it under contentDecorations. */
type HeldDecoration = {
  id: number;
  claimKey: string;
  name: string;
  data: unknown;
  equippedToType?: string | null;
  equippedToId?: number | null;
  /** Bound to one entity, or held back for review: the equip refuses it anywhere else. */
  forId?: number | null;
  withheld?: boolean;
};

const toPlaceable = (h: HeldDecoration): Placeable => ({
  cosmeticId: h.id,
  claimKey: h.claimKey,
  name: h.name,
  data: h.data,
  placedOn:
    h.equippedToType && h.equippedToId
      ? { entityType: h.equippedToType, entityId: h.equippedToId }
      : null,
});

/**
 * The copy of a cosmetic to offer for placing: a free one not on anything yet, else a free one, else
 * any. Never none while one is held, so the button always opens the picker and a refusal shows.
 */
export function heldCopy<T extends HeldDecoration>(held: T[] | undefined, cosmeticId: number) {
  const copies = (held ?? []).filter((h) => h.id === cosmeticId);
  const free = copies.filter((h) => !h.forId && !h.withheld);
  return free.find((h) => !h.equippedToId) ?? free[0] ?? copies[0];
}

/** Open the picker for one held hat or frame, from wherever the viewer holds it. */
export function openPlaceDecoration(item: HeldDecoration, held: HeldDecoration[]) {
  const event = isEventDecorationData(item.data) ? item.data.event : undefined;
  const kin = held.filter((h) => (isEventDecorationData(h.data) ? h.data.event === event : !event));
  openDialog(() => import('~/components/Events/ScoredEvent/PlaceHatModal'), {
    event,
    hat: toPlaceable(item),
    myHats: kin.map(toPlaceable),
  });
}
