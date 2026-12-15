import {
  Alert,
  Anchor,
  Button,
  Chip,
  FileButton,
  Pill,
  Progress,
  Text,
  ThemeIcon,
  Title,
} from '@mantine/core';
import { useCurrentUser } from '~/hooks/useCurrentUser';
import { IconCloudOff, IconPhotoOff, IconUpload, IconX } from '@tabler/icons-react';
import { useRouter } from 'next/router';
import type { ReactNode } from 'react';
import { NextLink } from '~/components/NextLink/NextLink';
import { Tooltip } from '~/components/MantineOverlays';
import type { ImagesQueryParamSchema } from '~/components/Image/image-query-params';
import {
  IMAGE_FEED_SEARCH_UNAVAILABLE_REASON,
  ignoredWhileSearching,
  imageFeedFilterLabels,
} from '~/components/Image/Infinite/image-feed-search';
import useIsClient from '~/hooks/useIsClient';
import { useFeatureFlags } from '~/providers/FeatureFlagsProvider';
import { useFiltersContext } from '~/providers/FiltersProvider';
import { removeEmpty } from '~/utils/object-helpers';
import { MetricTimeframe } from '~/shared/utils/prisma/enums';
import { SEARCH_AS_TYPED_PARAM } from '~/components/Search/useSearchAsTyped';
import { CorrectedQueryNote } from '~/components/Search/FeedSearchSummary';
import type {
  SearchUpload,
  SearchUploadErrorKind,
} from '~/components/Search/ImageSearchUpload/search-upload.store';
import {
  SEARCH_UPLOAD_ACCEPT,
  clearSearchUpload,
} from '~/components/Search/ImageSearchUpload/search-upload.store';
import { startSearchWithFiles } from '~/components/Search/ImageSearchUpload/search-upload-drop';
import { SEARCH_UPLOAD_RETENTION_NOTICE } from '~/components/Search/ImageSearchUpload/SearchUploadDropNotice';
import type { SearchUploadRefusal } from '~/components/Search/ImageSearchUpload/search-upload-refusal';
import { searchUploadRefusedTitle } from '~/components/Search/ImageSearchUpload/search-upload-refusal';

/** Under the upload's chip, by what went wrong; `refused` has its own fixed line above. */
export const SEARCH_UPLOAD_ERROR_MESSAGES: Record<
  Exclude<SearchUploadErrorKind, 'refused'>,
  string
> = {
  busy: 'A search is already running, or you have reached a limit. Try again shortly.',
  expired: 'This upload has expired. Drop the image again to search with it.',
  unavailable: 'Search by image isn’t answering right now. Try again later.',
  'check-failed': 'We couldn’t check this image. Please try again.',
};

const isEmptyFilter = (value: unknown) =>
  value === undefined || (Array.isArray(value) && value.length === 0);

type Props = {
  query: string;
  /** "More like this": the image matched while no query is set. */
  similarTo?: number;
  /** "More like this" steering, for a viewer who may steer (`MoreLikeThisPrefer`). */
  preferRow?: ReactNode;
  correctedQuery?: string;
  filters: Parameters<typeof ignoredWhileSearching>[0];
  failed: boolean;
  /** "More like this" from an image it can't search: told plainly, not as an outage. */
  unavailable?: boolean;
  /** The image dropped to search with, in place of a query or `similarTo`. */
  upload?: SearchUpload;
  uploadError?: SearchUploadErrorKind;
  /** Why the server refused the upload's search, when it says. */
  uploadRefusal?: SearchUploadRefusal;
  onRetry: () => void;
};

export function ImageFeedSearchSummary({
  query,
  similarTo,
  preferRow,
  correctedQuery,
  filters,
  failed,
  unavailable,
  upload,
  uploadError,
  uploadRefusal,
  onRetry,
}: Props) {
  const currentUser = useCurrentUser();
  const features = useFeatureFlags();
  const router = useRouter();
  // The saved feed filters load in the browser, so the server can't render their chips.
  const isClient = useIsClient();
  const setStoreFilters = useFiltersContext((state) => state.setImageFilters);
  const storeFilters = useFiltersContext((state) => state.images) as
    | Record<string, unknown>
    | undefined;

  // A filter set by the URL is changed there, one from the saved feed filters in the store. Emptying
  // a URL filter would uncover the saved one under it, so that is cleared too.
  const update = (patch: Partial<ImagesQueryParamSchema>) => {
    const inUrl = Object.keys(patch).filter(
      (key) => key in router.query || key === 'query' || key === 'similarTo'
    );
    const uncovered = inUrl.filter(
      (key) =>
        isEmptyFilter(patch[key as keyof typeof patch]) && !isEmptyFilter(storeFilters?.[key])
    );
    // A new search is a history entry, so Back returns to the previous one; a filter tweak is not.
    const method = 'query' in patch || 'similarTo' in patch ? 'push' : 'replace';
    if (inUrl.length)
      void router[method](
        {
          pathname: router.pathname,
          query: removeEmpty({
            ...router.query,
            ...Object.fromEntries(inUrl.map((key) => [key, patch[key as keyof typeof patch]])),
            // A changed or cleared query is corrected again.
            ...('query' in patch && { [SEARCH_AS_TYPED_PARAM]: undefined }),
            // A preference and steer texts belong to their anchor.
            ...(('query' in patch || 'similarTo' in patch) && {
              prefer: undefined,
              steer: undefined,
              steerNot: undefined,
            }),
          }),
        },
        undefined,
        { shallow: true }
      );
    const inStore = Object.fromEntries(
      Object.entries(patch).filter(([key]) => !inUrl.includes(key) || uncovered.includes(key))
    );
    if (Object.keys(inStore).length) setStoreFilters(inStore);
  };

  const clearSearch = () => {
    if (upload) clearSearchUpload();
    if (query || similarTo) update({ query: undefined, similarTo: undefined });
  };

  const ignored = ignoredWhileSearching(filters, { resources: features.imageSearchResources });

  return (
    <div className="flex flex-col gap-2 pb-2">
      {upload ? (
        <SearchUploadHero upload={upload} error={uploadError} refusal={uploadRefusal} />
      ) : (
        <Title order={2} size="h3">
          {similarTo ? (
            <>
              Images like{' '}
              <Anchor component={NextLink} href={`/images/${similarTo}`} inherit>
                this image
              </Anchor>
            </>
          ) : (
            <>Images matching &ldquo;{query}&rdquo;</>
          )}
        </Title>
      )}
      <CorrectedQueryNote query={query} correctedQuery={correctedQuery} />
      {unavailable ? (
        <Alert color="gray" p="xs">
          <Text size="sm">
            More like this isn&rsquo;t available for this image, so this is the feed without it.
          </Text>
        </Alert>
      ) : (
        failed && (
          <Alert color="yellow" icon={<IconCloudOff size={18} />} p="xs">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <Text size="sm">
                Search isn&rsquo;t answering right now, so this is the feed without your search.
              </Text>
              <Button size="compact-sm" variant="light" onClick={onRetry}>
                Retry search
              </Button>
            </div>
          </Alert>
        )
      )}
      <div className="flex flex-wrap items-center gap-2">
        {upload ? null : similarTo ? (
          <>
            <Pill withRemoveButton onRemove={() => update({ similarTo: undefined })}>
              Similar to this image
            </Pill>
            {currentUser && (
              <Chip
                size="xs"
                checked={router.query.excludeOwn === 'true'}
                onChange={(checked) =>
                  void router.replace(
                    {
                      pathname: router.pathname,
                      query: removeEmpty({
                        ...router.query,
                        excludeOwn: checked ? 'true' : undefined,
                      }),
                    },
                    undefined,
                    { shallow: true }
                  )
                }
              >
                Hide my images
              </Chip>
            )}
          </>
        ) : (
          <Pill withRemoveButton onRemove={() => update({ query: undefined })}>
            &ldquo;{query}&rdquo;
          </Pill>
        )}
        {isClient && filters.period && filters.period !== MetricTimeframe.AllTime && (
          <Pill withRemoveButton onRemove={() => update({ period: MetricTimeframe.AllTime })}>
            Posted: past {filters.period.toLowerCase()}
          </Pill>
        )}
        {isClient &&
          filters.baseModels?.map((baseModel) => (
            <Pill
              key={baseModel}
              withRemoveButton
              onRemove={() =>
                update({ baseModels: filters.baseModels?.filter((x) => x !== baseModel) })
              }
            >
              {baseModel}
            </Pill>
          ))}
        {isClient && filters.username && (
          <Pill withRemoveButton onRemove={() => update({ username: undefined })}>
            @{filters.username}
          </Pill>
        )}
        {isClient && filters.fromPlatform && (
          <Pill withRemoveButton onRemove={() => update({ fromPlatform: undefined })}>
            Made On-site
          </Pill>
        )}
        {isClient && filters.withMeta && (
          <Pill withRemoveButton onRemove={() => update({ withMeta: undefined })}>
            Metadata only
          </Pill>
        )}
        <Anchor component="button" size="sm" onClick={clearSearch}>
          Clear search
        </Anchor>
      </div>
      {similarTo && !unavailable && preferRow}
      {isClient && !failed && ignored.length > 0 && (
        <Tooltip label={IMAGE_FEED_SEARCH_UNAVAILABLE_REASON} multiline w={280} withArrow>
          <Text size="xs" c="dimmed" className="w-fit">
            Not applied while searching:{' '}
            {ignored.map((key) => imageFeedFilterLabels[key]).join(', ')}
          </Text>
        </Tooltip>
      )}
    </div>
  );
}

/**
 * The dropped image, large, with where its search stands. Fixed sizes: on a wide screen it keeps
 * its size rather than growing with the page.
 */
export function SearchUploadHero({
  upload,
  error,
  refusal,
}: {
  upload: SearchUpload;
  error?: SearchUploadErrorKind;
  refusal?: SearchUploadRefusal;
}) {
  const pending = upload.step === 'uploading' || upload.step === 'checking';

  // Never the server's text: only a level the viewer's filters leave out is named. The image is not
  // shown back either.
  if (error === 'refused')
    return (
      <div className="flex max-w-xl flex-col items-center gap-2 rounded-xl border border-gray-3 bg-white p-6 text-center dark:border-dark-4 dark:bg-dark-6">
        <ThemeIcon size={64} radius="xl" color="red" variant="light">
          <IconPhotoOff size={32} />
        </ThemeIcon>
        <Title order={2} size="h4">
          {searchUploadRefusedTitle(refusal)}
        </Title>
        <Text size="sm" c="dimmed">
          Try a different image. You can still search by text in the box above.
        </Text>
        <Text size="xs" c="dimmed">
          {SEARCH_UPLOAD_RETENTION_NOTICE}
        </Text>
        <div className="mt-1 flex flex-wrap justify-center gap-2">
          <ChooseImageButton variant="filled">Choose another image</ChooseImageButton>
          <Button size="compact-sm" variant="subtle" color="gray" onClick={clearSearchUpload}>
            Cancel
          </Button>
        </div>
      </div>
    );

  return (
    <div className="flex flex-col gap-4 sm:flex-row sm:items-start">
      <div className="relative size-40 shrink-0 overflow-hidden rounded-lg border border-gray-3 bg-gray-1 dark:border-dark-4 dark:bg-dark-6">
        {/* eslint-disable-next-line @next/next/no-img-element -- a local object URL */}
        <img src={upload.previewUrl} alt="Your image" className="size-full object-cover" />
      </div>
      <div className="flex min-w-0 max-w-xl flex-1 flex-col gap-1">
        <Text size="xs" fw={600} tt="uppercase" c="blue.6" className="tracking-wide">
          Searching by your image
        </Text>
        <Title order={2} size="h3">
          {upload.step === 'uploading'
            ? 'Uploading your image…'
            : upload.step === 'checking'
            ? 'Checking your image…'
            : 'Images like your image'}
        </Title>
        <Text size="sm" c="dimmed">
          {pending
            ? 'This usually takes a few seconds.'
            : 'Ranked by how alike they look. Your filters still apply.'}
        </Text>
        <Text size="xs" c="dimmed">
          {SEARCH_UPLOAD_RETENTION_NOTICE}
        </Text>
        {pending && <Progress value={100} animated striped size="sm" className="mt-1 max-w-xs" />}
        {error && (
          <Alert color="yellow" p="xs" className="mt-1">
            <Text size="sm">{SEARCH_UPLOAD_ERROR_MESSAGES[error]}</Text>
          </Alert>
        )}
        <div className="mt-2 flex flex-wrap gap-2">
          <Button
            size="compact-sm"
            variant="default"
            leftSection={<IconX size={14} />}
            onClick={clearSearchUpload}
          >
            Remove image
          </Button>
          {!pending && <ChooseImageButton variant="subtle">Replace image</ChooseImageButton>}
        </div>
      </div>
    </div>
  );
}

function ChooseImageButton({
  variant,
  children,
}: {
  variant: 'filled' | 'subtle';
  children: ReactNode;
}) {
  const userId = useCurrentUser()?.id;
  if (!userId) return null;
  return (
    <FileButton
      accept={SEARCH_UPLOAD_ACCEPT.join(',')}
      onChange={(file) => file && startSearchWithFiles({ files: [file] }, userId)}
    >
      {(props) => (
        <Button
          {...props}
          size="compact-sm"
          variant={variant}
          leftSection={<IconUpload size={14} />}
        >
          {children}
        </Button>
      )}
    </FileButton>
  );
}
