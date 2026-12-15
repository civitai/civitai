import { IconBrandWechat } from '@tabler/icons-react';
import type { ComponentProps } from 'react';
import { ImageDetailComments } from '~/components/Image/Detail/ImageDetailComments';
import { CollapsibleCard } from '~/components/Image/DetailV2/CollapsibleCard';
import { TabbedCollapsibleCard } from '~/components/Image/DetailV2/TabbedCollapsibleCard';
import { ImageReactorsList } from '~/components/Reaction/ImageReactorsPreview';

/**
 * The Discussion card. For the image's owner (`likedBy`), also a Liked by tab with who reacted; the
 * card always opens on Comments, so the reactors are read only when the owner asks.
 */
export function ImageDiscussionCard({
  linkedTo,
  likedBy,
  ...comments
}: ComponentProps<typeof ImageDetailComments> & {
  /** A link into the comments: opens a folded card. */
  linkedTo?: number;
  likedBy: boolean;
}) {
  const body = <ImageDetailComments {...comments} />;
  if (!likedBy)
    return (
      <CollapsibleCard
        title="Discussion"
        icon={<IconBrandWechat />}
        storageKey="discussion"
        expandFor={linkedTo}
      >
        {body}
      </CollapsibleCard>
    );

  return (
    <TabbedCollapsibleCard
      title="Discussion"
      icon={<IconBrandWechat />}
      storageKey="discussion"
      expandFor={linkedTo}
      defaultTab="comments"
      tabs={[
        // Kept mounted so a comment being written survives a look at Liked by.
        { value: 'comments', label: 'Comments', keepMounted: true, content: body },
        {
          value: 'likedBy',
          label: 'Liked by',
          remember: false,
          content: <ImageReactorsList imageId={comments.imageId} />,
        },
      ]}
    />
  );
}
