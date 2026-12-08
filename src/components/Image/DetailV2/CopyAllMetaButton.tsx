import { Text } from '@mantine/core';
import { CopyButton } from '~/components/CopyButton/CopyButton';
import { useImageSidebarEvent } from '~/components/Image/DetailV2/ImageSidebarEvents';
import type { ImageSidebarCard } from '~/server/schema/track.schema';
import { encodeMetadata } from '~/utils/metadata';

/** "COPY ALL" for an image's generation metadata, in a card header. */
export function CopyAllMetaButton({
  meta,
  card,
}: {
  meta: Parameters<typeof encodeMetadata>[0];
  /** The sidebar card it sits in, for the interaction event. */
  card: ImageSidebarCard;
}) {
  const sendSidebarEvent = useImageSidebarEvent();
  return (
    <CopyButton value={() => encodeMetadata(meta)}>
      {({ copy, copied, Icon, color }) => (
        <Text
          component="button"
          type="button"
          // Padded well past the label: in the collapsible header this sits on
          // top of the collapse toggle, and a miss of a few pixels folded the
          // section away instead of copying (Freshdesk 73048).
          className="flex cursor-pointer items-center gap-1 rounded px-2 py-1.5 text-xs hover:bg-gray-1 dark:hover:bg-dark-5"
          color={color}
          onClick={() => {
            copy();
            sendSidebarEvent(card, 'copyAll');
          }}
          data-activity="copy:image-meta"
          c="blue.4"
        >
          <Icon size={14} />
          <span>{copied ? 'COPIED' : 'COPY ALL'}</span>
        </Text>
      )}
    </CopyButton>
  );
}
