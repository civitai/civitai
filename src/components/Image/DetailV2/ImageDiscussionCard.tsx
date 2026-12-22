import { IconBrandWechat } from '@tabler/icons-react';
import type { ComponentProps } from 'react';
import { ImageDetailComments } from '~/components/Image/Detail/ImageDetailComments';
import { CollapsibleCard } from '~/components/Image/DetailV2/CollapsibleCard';

export function ImageDiscussionCard({
  linkedTo,
  ...comments
}: ComponentProps<typeof ImageDetailComments> & {
  /** A link into the comments: opens a folded card. */
  linkedTo?: number;
}) {
  return (
    <CollapsibleCard
      title="Discussion"
      icon={<IconBrandWechat />}
      storageKey="discussion"
      expandFor={linkedTo}
    >
      <ImageDetailComments {...comments} />
    </CollapsibleCard>
  );
}
