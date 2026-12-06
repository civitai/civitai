// DO NOT MERGE. The FP live read preview demo page: renders on a dev-database preview (or next dev).
import {
  Alert,
  Badge,
  Button,
  Card,
  Container,
  Group,
  Stack,
  Text,
  TextInput,
  Title,
} from '@mantine/core';
import type { GetServerSideProps } from 'next';
import { useState } from 'react';
import { trpc } from '~/utils/trpc';

export const getServerSideProps: GetServerSideProps = async () => {
  const { isFpDemoStubEnabled } = await import('~/server/services/feature-pages/demo-stub-relay');
  if (process.env.NODE_ENV === 'production' && !isFpDemoStubEnabled()) return { notFound: true };
  return { props: {} };
};

const DEFAULT_SUBJECT = 'urn:data.civitai.com:feature-pages/features/demo-live-read';

export default function FpLiveDemo() {
  const [input, setInput] = useState(DEFAULT_SUBJECT);
  const [subject, setSubject] = useState(DEFAULT_SUBJECT);
  const list = trpc.featurePages.comments.list.useQuery({ subject, limit: 20 }, { retry: false });
  const count = trpc.featurePages.comments.count.useQuery({ subject }, { retry: false });

  const refetch = () => {
    list.refetch();
    count.refetch();
  };
  const setTamper = async (on: boolean) => {
    await fetch(`/api/dev/fp-stub-relay/control/tamper?on=${on ? 1 : 0}`);
    refetch();
  };

  return (
    <Container size="sm" py="xl">
      <Stack>
        <Title order={2}>Feature Pages: live comment read (demo)</Title>
        <Text size="sm" c="dimmed">
          Comments come from the connector relay (here the in-app test stub), are signature-checked,
          then filtered by civitai&apos;s own comment state. Text renders as plain text nodes.
        </Text>
        <Group align="end">
          <TextInput
            style={{ flex: 1 }}
            label="Subject URN"
            value={input}
            onChange={(e) => setInput(e.currentTarget.value)}
          />
          <Button onClick={() => (input === subject ? refetch() : setSubject(input))}>Load</Button>
        </Group>
        <Group>
          <Text size="sm">Stub relay signature:</Text>
          <Button size="xs" color="red" variant="light" onClick={() => setTamper(true)}>
            Tamper
          </Button>
          <Button size="xs" variant="light" onClick={() => setTamper(false)}>
            Restore
          </Button>
        </Group>

        <Group>
          <Text fw={600}>Relay count:</Text>
          {count.isLoading ? (
            <Text>…</Text>
          ) : count.error ? (
            <Badge color="red">{count.error.message}</Badge>
          ) : (
            <Badge size="lg">{count.data?.count}</Badge>
          )}
          <Text fw={600}>Shown after backstop:</Text>
          <Badge size="lg" color="green">
            {list.data?.items.length ?? '–'}
          </Badge>
        </Group>

        {list.error && (
          <Alert color="red" title="Live read failed closed">
            {list.error.message} ({list.error.data?.code})
          </Alert>
        )}
        {list.data?.items.map((c) => (
          <Card key={c.id} withBorder>
            <Group justify="space-between">
              <Text fw={600}>{c.authorName}</Text>
              <Text size="xs" c="dimmed">
                #{c.id} · {c.at}
              </Text>
            </Group>
            <Text mt="xs">{c.text}</Text>
          </Card>
        ))}
        {list.data && !list.data.items.length && <Text c="dimmed">No comments.</Text>}
        {list.data?.nextCursor && <Text size="xs">nextCursor: {list.data.nextCursor}</Text>}
      </Stack>
    </Container>
  );
}
