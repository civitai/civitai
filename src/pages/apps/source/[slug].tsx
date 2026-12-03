import {
  Alert,
  Anchor,
  Button,
  Card,
  Center,
  Code,
  Group,
  Loader,
  Stack,
  Text,
  Title,
} from '@mantine/core';
import Link from 'next/link';
import { useRouter } from 'next/router';
import { NotFound } from '~/components/AppLayout/NotFound';
import { AppsPageLayout } from '~/components/Apps/AppsPageLayout';
import { APPS_PAGE_MEASURES } from '~/components/Apps/appsPageWidths';
import { resolveStorePageGate } from '~/components/Apps/resolveStorePageGate';
import { Meta } from '~/components/Meta/Meta';
import { createServerSideProps } from '~/server/utils/server-side-helpers';
import { trpc } from '~/utils/trpc';

/**
 * The read-only source view of an app whose owner published it (`/apps/source/<slug>`): the file
 * list and one file of the published commit, and a zip download. Gated like the store detail: the
 * page by `resolveStorePageGate`, the data by `appListings.getPublishedSource`, which serves only
 * where the app's store detail is visible and only a published source; anything else is NotFound.
 */
export const getServerSideProps = createServerSideProps({
  useSession: true,
  resolver: async (args) => {
    return resolveStorePageGate({
      features: args.features,
      user: args.session?.user,
      resolvedUrl: args.ctx.resolvedUrl,
    });
  },
});

export default function AppSourcePage() {
  const router = useRouter();
  const slug = typeof router.query.slug === 'string' ? router.query.slug : '';
  const path =
    typeof router.query.path === 'string' && router.query.path ? router.query.path : undefined;
  const view = trpc.appListings.getPublishedSource.useQuery(
    { slug, path },
    { enabled: !!slug, retry: false }
  );
  const download = trpc.appListings.getPublishedSourceDownload.useMutation({
    onSuccess: ({ url }) => {
      window.location.href = url;
    },
  });

  if (view.error) return <NotFound />;
  const data = view.data;

  return (
    <>
      <Meta title={`Source of ${slug}`} deIndex />
      <AppsPageLayout measure={APPS_PAGE_MEASURES['/apps/source/[slug]']}>
        {!data ? (
          <Center py="xl">
            <Loader />
          </Center>
        ) : (
          <Stack gap="md">
            <div>
              <Title order={2}>Source of {data.slug}</Title>
              <Text size="sm" c="dimmed">
                Commit <Code>{data.sha.slice(0, 10)}</Code>, published{' '}
                {new Date(data.publishedAt).toLocaleDateString()}. Read only.
              </Text>
            </div>
            <Group>
              <Button
                size="xs"
                loading={download.isPending}
                onClick={() => download.mutate({ slug: data.slug })}
              >
                Download zip
              </Button>
            </Group>
            {download.error ? <Alert color="red">{download.error.message}</Alert> : null}

            {data.file ? (
              <Card withBorder data-testid="app-source-file">
                <Stack gap="xs">
                  <Group justify="space-between">
                    <Text fw={600}>{data.file.path}</Text>
                    <Anchor component={Link} href={`/apps/source/${data.slug}`} size="sm">
                      All files
                    </Anchor>
                  </Group>
                  {data.file.kind === 'text' ? (
                    <Code block style={{ whiteSpace: 'pre', overflowX: 'auto' }}>
                      {data.file.content}
                    </Code>
                  ) : (
                    <Text size="sm" c="dimmed">
                      {data.file.kind === 'binary'
                        ? 'A binary file: it is in the zip download.'
                        : 'Too large to show here: it is in the zip download.'}
                    </Text>
                  )}
                </Stack>
              </Card>
            ) : null}

            <Card withBorder data-testid="app-source-files">
              <Stack gap={4}>
                {data.paths.map((p) => (
                  <Anchor
                    key={p}
                    component={Link}
                    href={{ pathname: `/apps/source/${data.slug}`, query: { path: p } }}
                    size="sm"
                    ff="monospace"
                  >
                    {p}
                  </Anchor>
                ))}
              </Stack>
            </Card>
          </Stack>
        )}
      </AppsPageLayout>
    </>
  );
}
