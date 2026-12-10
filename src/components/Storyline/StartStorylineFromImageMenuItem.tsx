import { Menu } from '~/components/MantineOverlays';
import { IconBook2 } from '@tabler/icons-react';
import { useViewerBrowsingLevelDebounced } from '~/components/BrowsingLevel/BrowsingLevelProvider';
import { LoginRedirect } from '~/components/LoginRedirect/LoginRedirect';
import type { StorylineSparkImage } from '~/components/Storyline/StartStorylineModal';
import { openStartStorylineFromImageModal } from '~/components/Storyline/StartStorylineModal';
import { useFeatureFlags } from '~/providers/FeatureFlagsProvider';
import { trpc } from '~/utils/trpc';

function useStorylineGate(imageId: number) {
  const features = useFeatureFlags();
  const enabled = !!features.storylines && !!features.remixGallery;
  const browsingLevel = useViewerBrowsingLevelDebounced();
  return { enabled, input: { imageId, browsingLevel } };
}

/**
 * Handlers for the menu's trigger that start this item's query before the menu opens, so it renders
 * on the menu's first frame. Not run on card mount: that would be one query per card in a feed.
 */
export function useStorylineItemPrefetch(imageId: number, eligible: boolean) {
  const { enabled, input } = useStorylineGate(imageId);
  const utils = trpc.useUtils();
  if (!enabled || !eligible) return {};
  const prefetch = () => void utils.placement.getRemixGalleryVisibility.prefetch(input);
  return { onPointerEnter: prefetch, onFocus: prefetch, onPointerDown: prefetch };
}

/**
 * "Start a story from this image" in an image's menu. Offered only where the image's remix gallery
 * is not switched off, since that is its creator's remix opt-out, and only with both the storylines
 * and remix gallery flags on. The server makes the same checks on create.
 *
 * Its query runs when the menu opens: `Menu.Dropdown` renders nothing until then (see
 * `RemixGalleryMenuItems`). `useStorylineItemPrefetch` can start it earlier.
 */
export function StartStorylineFromImageMenuItem({ image }: { image: StorylineSparkImage }) {
  const { enabled, input } = useStorylineGate(image.id);
  const { data: visibility } = trpc.placement.getRemixGalleryVisibility.useQuery(input, {
    enabled,
  });

  if (!enabled || !visibility?.open) return null;

  return (
    <LoginRedirect reason="perform-action">
      <Menu.Item
        leftSection={<IconBook2 size={14} stroke={1.5} />}
        onClick={() => openStartStorylineFromImageModal(image)}
      >
        Start a story from this image
      </Menu.Item>
    </LoginRedirect>
  );
}
