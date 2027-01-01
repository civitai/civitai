import { Anchor, Button, Text } from '@mantine/core';
import { IconPin } from '@tabler/icons-react';
import Link from 'next/link';
import { useAddToShowcaseAction } from '~/components/Profile/AddToShowcaseMenuItem';
import { trpc } from '~/utils/trpc';

/** Pins the author's own article to an articles section of their profile. */
export function ArticleShowcaseCard({
  articleId,
  username,
  published,
}: {
  articleId: number;
  username: string;
  published: boolean;
}) {
  const { addToShowcase, available, disabled } = useAddToShowcaseAction({
    entityType: 'Article',
    entityId: articleId,
  });
  const { data: user } = trpc.userProfile.get.useQuery({ username });
  const pinnedIn = (user?.profile?.showcaseSections ?? [])
    .filter((section) => section.type === 'Article' && section.items.includes(articleId))
    .map((section) => section.title);

  return (
    <>
      <Text size="sm" fw={600} className="flex items-center gap-2">
        <IconPin size={16} /> Profile
      </Text>
      {!published ? (
        <Text size="xs" c="dimmed">
          Publish this article to pin it to your profile.
        </Text>
      ) : available || disabled ? (
        <>
          {pinnedIn.length > 0 && (
            <Text size="xs" c="dimmed">
              Pinned in {pinnedIn.join(', ')}.
            </Text>
          )}
          <Button
            size="xs"
            variant="default"
            type="button"
            disabled={disabled}
            onClick={addToShowcase}
          >
            {pinnedIn.length ? 'Pin to another section' : 'Pin to my profile'}
          </Button>
        </>
      ) : (
        <Text size="xs" c="dimmed">
          Add an articles section to{' '}
          <Anchor component={Link} href={`/user/${username}`} target="_blank" inherit>
            your profile
          </Anchor>{' '}
          to pin this article there.
        </Text>
      )}
    </>
  );
}
