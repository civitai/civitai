import { Alert, Button, Group, Loader, Text, Title } from '@mantine/core';
import { BackButton } from '~/components/BackButton/BackButton';
import { useBrowsingLevelDebounced } from '~/components/BrowsingLevel/BrowsingLevelProvider';
import { useState } from 'react';
import { MasonryContainer } from '~/components/MasonryColumns/MasonryContainer';
import { MasonryProvider } from '~/components/MasonryColumns/MasonryProvider';
import { StickerBookGrid } from '~/components/StickerBook/StickerBookGrid';
import { constants } from '~/server/common/constants';
import { STICKER_BOOK_MAX_COLUMNS } from '~/shared/utils/sticker-book';
import type { StickerBookSide } from '~/components/StickerBook/sticker-book.util';
import { stickerBookSectionCopy, stickerBookUrl } from '~/components/StickerBook/sticker-book.util';
import { trpc } from '~/utils/trpc';

/**
 * The "View all" behind one row of the book.
 *
 * A page rather than an expanded row, because it is the thing a creator lands on
 * from a link and has to be able to walk. Each page starts at the `nextCursor`
 * the one before it returned — a page skips past images the viewer may not see,
 * so where page N starts cannot be computed from N — and Previous goes back
 * through the cursors already walked.
 */
export function StickerBookSectionPage({
  username,
  side,
}: {
  username: string;
  side: StickerBookSide;
}) {
  // Sent for the same reason the tab sends it — see `StickerBookView`.
  const browsingLevel = useBrowsingLevelDebounced();
  // Where each page walked so far started; the last is the one on screen. The
  // offsets only mean something under the filter that produced them, so a new
  // browsing level (or section) starts the walk again from the top.
  const walkKey = `${username}:${side}:${browsingLevel}`;
  const [walk, setWalk] = useState({ key: walkKey, cursors: [0] });
  const cursors = walk.key === walkKey ? walk.cursors : [0];
  const cursor = cursors[cursors.length - 1];
  const page = cursors.length;
  const { data, isLoading, isError, isFetching } = trpc.stickerBook.getSection.useQuery(
    { username, side, cursor, browsingLevel },
    // Keep the current page on screen while the next one loads, rather than
    // blanking the grid.
    { placeholderData: (previous) => previous }
  );

  if (isLoading)
    return (
      <Group justify="center" py="xl">
        <Loader />
      </Group>
    );

  if (isError || !data)
    return (
      <Alert color="red">
        <Text size="sm">Couldn&rsquo;t load this. Refresh to try again.</Text>
      </Alert>
    );

  if (!data.access.canViewBook)
    return (
      <Alert color="gray">
        <Text size="sm">{username} keeps their sticker book private.</Text>
      </Alert>
    );

  const copy = stickerBookSectionCopy(side, { username, isOwner: data.isOwner });

  return (
    // Its own provider: this is a separate route, not rendered inside the tab.
    <MasonryProvider
      columnWidth={constants.cardSizes.image}
      maxColumnCount={STICKER_BOOK_MAX_COLUMNS}
      maxSingleColumnWidth={450}
    >
      <MasonryContainer p={0}>
        <div className="flex flex-col gap-4">
          {/* The shared back button rather than a link with an arrow glyph in it:
          it also goes back through history when there is history, so arriving
          from the tab returns to the scroll position it was left at. */}
          <div>
            <BackButton url={stickerBookUrl(username)}>
              <Text size="sm">Back to the sticker book</Text>
            </BackButton>
            <Title order={2} mt={4}>
              {copy.title}
            </Title>
          </div>

          <StickerBookGrid items={data.items} side={side} emptyMessage={copy.empty} />

          {/* Two different empty states, because the server looks a bounded
          distance past each page: page 3 of a walk whose images were all
          unpublished is legitimately empty with a working Next button, and the
          nothing-here-yet copy would tell a creator with hundreds that they have
          none. */}
          {/* Page 2 and beyond only. The first page's empty states belong to the
          grid, which is the one that knows whether the viewer's own hides
          emptied it — this page counts the server's rows and would contradict
          it. */}
          {!data.items.length && page > 1 && (
            <Text size="sm" c="dimmed">
              Nothing on this page. Try the next one.
            </Text>
          )}

          <Group>
            {page > 1 && (
              <Button
                variant="default"
                onClick={() => setWalk({ key: walkKey, cursors: cursors.slice(0, -1) })}
              >
                Previous
              </Button>
            )}
            {data.hasMore && (
              <Button
                variant="default"
                loading={isFetching}
                onClick={() => setWalk({ key: walkKey, cursors: [...cursors, data.nextCursor] })}
              >
                Next
              </Button>
            )}
          </Group>
        </div>
      </MasonryContainer>
    </MasonryProvider>
  );
}
