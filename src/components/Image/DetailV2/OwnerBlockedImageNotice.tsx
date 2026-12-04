import { IconAlertTriangle } from '@tabler/icons-react';
import { AlertWithIcon } from '~/components/AlertWithIcon/AlertWithIcon';
import { AppealRemovalPrompt } from '~/components/Dialog/Common/AppealRemovalPrompt';
import { isAppealableImage } from '~/shared/utils/appeal';
import { EntityType } from '~/shared/utils/prisma/enums';
import { formatDate } from '~/utils/date-helpers';
import { trpc } from '~/utils/trpc';

export const IMAGE_REMOVED_TITLE = 'Removed from public view';
export const IMAGE_REMOVED_TEXT = "This image isn't visible to other users.";

type NoticeImage = {
  id: number;
  blockedFor?: string | null;
  /** image.get's verdict for the owner, whose reason it withholds; absent elsewhere. */
  ownerBlock?: { appealable: boolean } | null;
  needsReview?: string | null;
  createdAt?: Date | string | null;
};

/**
 * Rendered for the owner; shows only on a blocked image. The appeal link appears only when the server would
 * accept one; every other block, whatever its cause, gets the same notice.
 */
export function OwnerBlockedImageNotice({ image }: { image: NoticeImage }) {
  // `needsReview` is read again because filing an appeal sets it in the cache.
  const appealable = image.ownerBlock
    ? image.ownerBlock.appealable && !image.needsReview
    : isAppealableImage(image);
  const { data, isError } = trpc.image.getAppealState.useQuery(
    { id: image.id },
    { enabled: appealable }
  );

  if (appealable && data?.canAppeal)
    return (
      <AlertWithIcon
        icon={<IconAlertTriangle />}
        color="yellow"
        iconColor="yellow"
        title="Blocked by moderators"
        radius={0}
        px="md"
      >
        This image has been blocked by our moderators.{' '}
        <AppealRemovalPrompt entityId={image.id} entityType={EntityType.Image} />
        <WhichImage image={image} />
      </AlertWithIcon>
    );

  if (!image.blockedFor && !image.ownerBlock) return null;
  // An error can't rule out that the appeal would be refused, so it reads as a refusal.
  if (!appealable || data || isError)
    return (
      <AlertWithIcon
        icon={<IconAlertTriangle />}
        color="yellow"
        iconColor="yellow"
        title={IMAGE_REMOVED_TITLE}
        radius={0}
        px="md"
      >
        {IMAGE_REMOVED_TEXT}
        <WhichImage image={image} />
      </AlertWithIcon>
    );

  return null;
}

/**
 * Tells the owner which image the notice is about, since its media is withheld from them too: its
 * upload date, the same line whatever the block.
 */
function WhichImage({ image: { createdAt } }: { image: NoticeImage }) {
  if (!createdAt) return null;
  return <span className="mt-1 block text-xs">Uploaded {formatDate(createdAt)}</span>;
}
