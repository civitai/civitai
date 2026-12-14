import { Alert, Group, Text } from '@mantine/core';
import { EdgeMedia } from '~/components/EdgeMedia/EdgeMedia';
import { trpc } from '~/utils/trpc';

export function UnshownImagesAlert({ urls }: { urls: string[] | undefined }) {
  if (!urls?.length) return null;
  return (
    <Alert color="yellow" data-testid="article-unshown-images">
      <Text size="sm">
        Some images in this article aren&apos;t shown to readers. Re-upload them to show them.
      </Text>
      <Group gap="xs" mt="xs">
        {urls.map((url) => (
          <div
            key={url}
            className="size-12 shrink-0 overflow-hidden rounded bg-gray-1 dark:bg-gray-8"
          >
            <EdgeMedia src={url} width={48} className="size-full object-cover" alt="" />
          </div>
        ))}
      </Group>
    </Alert>
  );
}

/** For the article's owner only: the server refuses anyone else. */
export function ArticleUnshownImagesAlert({ articleId }: { articleId: number }) {
  const { data } = trpc.article.getUnshownContentImages.useQuery(
    { id: articleId },
    { staleTime: Infinity, retry: false }
  );
  return <UnshownImagesAlert urls={data} />;
}
