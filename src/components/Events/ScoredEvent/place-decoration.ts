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

/** The copy of a cosmetic to offer for placing: one not on anything yet, else the first. */
export function heldCopy<T extends HeldDecoration>(held: T[] | undefined, cosmeticId: number) {
  const copies = (held ?? []).filter((h) => h.id === cosmeticId && !h.forId && !h.withheld);
  return copies.find((h) => !h.equippedToId) ?? copies[0];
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
