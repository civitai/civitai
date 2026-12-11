import { Text } from '@mantine/core';
import { IconArrowRight } from '@tabler/icons-react';
import clsx from 'clsx';
import {
  HISTORY_FIELD_LABELS,
  PRIOR_REVIEW_LABELS,
  type PriorReview,
} from '~/components/CreatorShop/review-history';
import { EdgeMedia } from '~/components/EdgeMedia/EdgeMedia';
import { formatDate } from '~/utils/date-helpers';

function ArtThumb({ url, label, alt }: { url: string; label: string; alt: string }) {
  return (
    <div className="flex flex-col items-center gap-0.5">
      <div className="flex size-[76px] items-center justify-center overflow-hidden rounded-md bg-dark-8">
        <EdgeMedia
          src={url}
          width={152}
          alt={alt}
          className="max-h-full max-w-full object-contain"
        />
      </div>
      <Text size="xs" c="dimmed">
        {label}
      </Text>
    </div>
  );
}

/**
 * The unanswered verdict this item already carries, above the fold in the review
 * panel. The history has the same facts, but a reviewer can approve without ever
 * reaching it.
 */
export function PriorReviewCard({
  prior,
  usernameOf = (userId) => `user #${userId}`,
  currentArtUrl,
}: {
  prior: PriorReview;
  usernameOf?: (userId: number) => string;
  currentArtUrl?: string | null;
}) {
  const swapped = prior.artworkSwaps > 0;
  const editedLabels = prior.editedFields.map((f) => HISTORY_FIELD_LABELS[f] ?? f).join(', ');
  return (
    <div
      className={clsx(
        'flex flex-wrap items-center gap-x-5 gap-y-3 rounded-lg border px-3.5 py-3',
        swapped
          ? 'border-orange-7 bg-orange-0 dark:bg-orange-9/10'
          : 'border-yellow-7 bg-yellow-0 dark:bg-yellow-9/10'
      )}
    >
      <div className="flex min-w-0 flex-[1_1_320px] flex-col gap-0.5">
        <Text fw={700} c={swapped ? 'orange' : 'yellow'}>
          Previously: {PRIOR_REVIEW_LABELS[prior.action].toLowerCase()}
        </Text>
        {!!prior.note && <Text size="sm">“{prior.note}”</Text>}
        <Text size="xs" c="dimmed">
          {usernameOf(prior.reviewerId)} · {formatDate(prior.at, 'MMM D, YYYY h:mm A')}
        </Text>
        <Text size="sm">
          {swapped
            ? `Artwork replaced ${prior.artworkSwaps} time${
                prior.artworkSwaps === 1 ? '' : 's'
              } since. Check it is a revision of what was reviewed, not a different piece in the same paid slot.`
            : 'Artwork not changed since.'}
          {!!editedLabels && ` Also changed since: ${editedLabels}.`}
        </Text>
      </div>
      {swapped && !!prior.reviewedArtworkUrl && !!currentArtUrl && (
        <div className="flex items-center gap-2.5">
          <ArtThumb
            url={prior.reviewedArtworkUrl}
            label="Reviewed"
            alt="Artwork that was reviewed"
          />
          <IconArrowRight size={18} className="text-gray-6" />
          <ArtThumb url={currentArtUrl} label="Now" alt="Artwork submitted now" />
        </div>
      )}
    </div>
  );
}
