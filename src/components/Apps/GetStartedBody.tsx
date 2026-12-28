import { Badge, Card, Group, SimpleGrid, Stack, Text, ThemeIcon, Title } from '@mantine/core';
import { IconMessageChatbot, IconPhoto, IconServer, IconUser } from '@tabler/icons-react';
import type { ReactNode } from 'react';

/**
 * "App builders" get-started body — the Scope-A soft-launch funnel.
 *
 * This is not a page and is not gated on its own. It is mounted by `AppsBuildBody`
 * as state A of `/apps/build`, whose gate is `canAccessAppsBuild` =
 * `hasAppsStoreAccess(features) && (isAppDeveloper(user, …) || appBlocksGetStarted)`
 * (`~/shared/utils/app-blocks-access`). `appBlocksGetStarted` is STAGED MOD-ONLY today,
 * but it is one disjunct UNDER a store AND, not the gate — so widening it alone is NOT
 * a one-line flag change and does not launch this: the widened cohort gets a `notFound`
 * from `/apps/build`. See the flag's own comment in `feature-flags.service.ts` for what
 * else has to move. (The earlier version of this note said "one-line flag change" and
 * pointed at `/apps/get-started`, a page this consolidation deletes.)
 *
 * NO BUILD ROUTES HERE. This body is what a viewer WITHOUT builder access sees (the pitch,
 * around the Request access panel), so it does not carry the agent-onboarding prompt: it
 * needs access to be useful. The prompt lives in the `first-app` state and the workbench's
 * "Developer resources" strip, which only authors reach. (`/apps/build` shows no manual CLI
 * steps in any state, and no developer toolkit links either.)
 *
 * LAYOUT: a text-only hero (no image, so the call to action is above the fold at every
 * width), then the `cta` slot, then "What you get". The call to action is a slot rather than
 * an import so this stays pure presentational (no tRPC, no network) and renders in isolation
 * in component tests; `AppsBuildBody` passes the Request access panel.
 */
export function GetStartedBody({ cta }: { cta?: ReactNode }) {
  return (
    <Stack gap="xl">
      {/* Hero — headline, one-line pitch, then the call to action */}
      <Stack gap="md" align="flex-start">
        <Badge color="blue" variant="light" radius="sm">
          Beta
        </Badge>
        <Title order={1}>Build your own AI app, no code needed</Title>
        <Text size="lg" c="dimmed">
          Describe your idea in chat and the App Assistant builds it with you, on Civitai&apos;s
          models and infrastructure. You don&apos;t need to be a developer.
        </Text>
        {cta}
      </Stack>

      {/* What you get — the assistant first, then three plain-language points */}
      <Stack gap="md">
        <Title order={2}>What you get</Title>
        <Card withBorder radius="md" padding="lg" data-testid="get-started-assistant-feature">
          <Group gap="md" align="flex-start" wrap="nowrap">
            <ThemeIcon size={48} radius="md" variant="light" color="blue">
              <IconMessageChatbot size={28} />
            </ThemeIcon>
            <Stack gap={4}>
              <Title order={3}>An AI-powered app builder assistant</Title>
              <Text size="md">
                Describe your app in chat. The App Assistant builds it, shows you a live preview,
                and submits it for review when you&apos;re happy with it.
              </Text>
            </Stack>
          </Group>
        </Card>
        <SimpleGrid cols={{ base: 1, sm: 3 }} spacing="md">
          <Group gap="xs" align="flex-start" wrap="nowrap">
            <ThemeIcon size="md" radius="md" variant="light" color="grape">
              <IconPhoto size={16} />
            </ThemeIcon>
            <Text size="sm">
              <b>Civitai&apos;s models</b>: use the model catalog and AI generation in your app,
              paid in Buzz.
            </Text>
          </Group>
          <Group gap="xs" align="flex-start" wrap="nowrap">
            <ThemeIcon size="md" radius="md" variant="light" color="teal">
              <IconServer size={16} />
            </ThemeIcon>
            <Text size="sm">
              <b>Hosting handled</b>: we run your app for you, no servers to set up.
            </Text>
          </Group>
          <Group gap="xs" align="flex-start" wrap="nowrap">
            <ThemeIcon size="md" radius="md" variant="light" color="blue">
              <IconUser size={16} />
            </ThemeIcon>
            <Text size="sm">
              <b>Sign-in and storage built in</b>: your app knows who&apos;s using it and can save
              their work.
            </Text>
          </Group>
        </SimpleGrid>
      </Stack>
    </Stack>
  );
}
