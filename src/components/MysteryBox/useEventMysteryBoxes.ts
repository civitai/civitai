import { useMysteryBoxesShown } from '~/components/MysteryBox/useMysteryBoxesShown';
import { trpc } from '~/utils/trpc';

/**
 * An event's mystery boxes as the viewer sees them. Fetches nothing with the `mysteryBox` flag off or
 * boxes hidden in settings, or outside the flags provider (it fails closed there rather than throwing).
 */
export function useEventMysteryBoxes(event: string) {
  const shown = useMysteryBoxesShown();
  const { data } = trpc.mysteryBox.getForEvent.useQuery({ event }, { enabled: shown });
  return data ?? [];
}

/**
 * An event's mystery boxes on sale, with base odds, for a viewer not on a team (signed out, or not
 * joined). Fetches nothing with the `mysteryBox` flag off, boxes
 * hidden in settings, or until `enabled`.
 */
export function useEventMysteryBoxCatalog(event: string, enabled = true) {
  const shown = useMysteryBoxesShown();
  const { data } = trpc.mysteryBox.getCatalogForEvent.useQuery(
    { event },
    { enabled: enabled && shown }
  );
  return data ?? [];
}
