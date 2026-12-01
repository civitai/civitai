import { useMysteryBoxesShown } from '~/components/MysteryBox/useMysteryBoxesShown';
import { useOptionalFeatureFlags } from '~/providers/FeatureFlagsProvider';
import { trpc } from '~/utils/trpc';

/**
 * An event's mystery boxes as the viewer sees them. Fetches nothing with the `mysteryBox` flag off,
 * or outside the flags provider (it fails closed there rather than throwing). For a viewer who hid
 * boxes the server leaves out what is on sale and returns only the boxes they hold.
 */
export function useEventMysteryBoxes(event: string) {
  const features = useOptionalFeatureFlags();
  const { data } = trpc.mysteryBox.getForEvent.useQuery(
    { event },
    { enabled: !!features?.mysteryBox }
  );
  return data ?? [];
}

/**
 * An event's mystery boxes on sale, with base odds, for a viewer not on a team (signed out, or not
 * joined). Fetches nothing with the `mysteryBox` flag off, boxes hidden in settings, or until
 * `enabled`; a cached answer is not shown once boxes are hidden.
 */
export function useEventMysteryBoxCatalog(event: string, enabled = true) {
  const shown = useMysteryBoxesShown();
  const { data } = trpc.mysteryBox.getCatalogForEvent.useQuery(
    { event },
    { enabled: enabled && shown }
  );
  return shown ? data ?? [] : [];
}
