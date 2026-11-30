import { useEffect, useRef, useState } from 'react';
import { Badge, Button, Group, Stack, Text, UnstyledButton } from '@mantine/core';
import { IconActivity, IconMessageCircle } from '@tabler/icons-react';
import { useQuery } from '@tanstack/react-query';
import clsx from 'clsx';
import {
  errorCount,
  relativeTime,
  type AppActivity,
  type AppActivityItem,
} from '@civitai/app-assistant';
import { Popover } from '~/components/MantineOverlays';
import { useIframeAwareMenu } from '~/components/AppBlocks/useIframeAwareMenu';
import { humaniseScopeInvocation } from '~/components/Apps/AppActivityPanel';
import { fetchAppActivity, tellAssistantText } from '~/components/Apps/AppAssistant/appActivity';

/** How often the badge reads the activity again while it is on screen. */
export const APP_ACTIVITY_POLL_MS = 10_000;

/** True while `ref`'s element is on screen: in the viewport, not inside a hidden pane. */
function useOnScreen(ref: React.RefObject<HTMLElement | null>): boolean {
  const [onScreen, setOnScreen] = useState(false);
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver((entries) =>
      setOnScreen(entries.some((entry) => entry.isIntersecting))
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [ref]);
  return onScreen;
}

/** One item's line in the list, in words for the user; call labels are `humaniseScopeInvocation`'s. */
function itemText(item: AppActivityItem): { label: string; detail: string | null; bad: boolean } {
  switch (item.kind) {
    case 'generation':
      return {
        label: `Generation ${item.status}`,
        detail:
          item.error ??
          `${item.imageCount} image${item.imageCount === 1 ? '' : 's'}${
            item.cost !== null ? ` · ${item.cost} Buzz` : ''
          }`,
        bad: item.status === 'failed' || item.status === 'expired',
      };
    case 'call':
      return {
        label: `${humaniseScopeInvocation(item.scope, item.endpoint)}${
          item.count > 1 ? ` ×${item.count}` : ''
        }`,
        detail: item.statusCode >= 400 ? `Refused (${item.statusCode})` : null,
        bad: item.statusCode >= 400,
      };
    case 'error':
      return {
        label: `${item.fatal ? 'App crashed' : 'App error'}${
          errorCount(item) > 1 ? ` ×${errorCount(item)}` : ''
        }`,
        detail: item.message,
        bad: true,
      };
  }
}

/**
 * The preview's "App activity" badge, in the preview's toolbar: a count (the app's errors, in red,
 * when it has any; else what it did) that opens the list of what the app did (generations, calls to
 * Civitai, errors its code threw) and "Tell the assistant". It reads the activity every
 * {@link APP_ACTIVITY_POLL_MS} only while it is on screen (and on open), and "Tell the assistant"
 * puts a short message with the recent activity in the chat's message box for the user to edit
 * and send.
 *
 * It sits over the app's cross-origin frame, whose clicks the page never sees, so its open state is
 * `useIframeAwareMenu`'s (a click into the app closes it).
 */
export function AppActivityBadge({
  blockId,
  onTellAssistant,
  pollMs = APP_ACTIVITY_POLL_MS,
  fetchActivity = fetchAppActivity,
  now = Date.now,
}: {
  blockId: string;
  /** Puts text in the chat's message box (the chat's `compose`); never sends it. */
  onTellAssistant: (text: string) => void;
  pollMs?: number;
  fetchActivity?: (blockId: string) => Promise<AppActivity | null>;
  now?: () => number;
}) {
  const ref = useRef<HTMLButtonElement>(null);
  const onScreen = useOnScreen(ref);
  const activity = useQuery({
    queryKey: ['app-assistant', 'app-activity', blockId],
    queryFn: () => fetchActivity(blockId),
    enabled: onScreen,
    refetchInterval: onScreen ? pollMs : false,
    // A hidden tab reads nothing; coming back reads again.
    refetchIntervalInBackground: false,
    retry: false,
  });
  // Escape and an outside click hand focus back to the badge. "Tell the assistant" must not: it sent
  // the user to the message box (the chat's `compose` focuses it), and Mantine returns focus 10ms
  // after the close, which would pull them out of it.
  const [returnFocus, setReturnFocus] = useState(true);
  // Opening reads it again, so the list is fresh even between polls; it also re-arms the focus return.
  const menu = useIframeAwareMenu(() => {
    setReturnFocus(true);
    void activity.refetch();
  });
  const data = activity.data ?? null;
  // Every occurrence: a folded run of one error counts each.
  const errors =
    data?.items.reduce((n, item) => n + (item.kind === 'error' ? errorCount(item) : 0), 0) ?? 0;
  const count = errors > 0 ? errors : data ? data.items.length + data.omitted : null;
  const summary = data
    ? data.summary
    : activity.isError
    ? 'Activity could not be read just now'
    : activity.isFetching
    ? 'Reading…'
    : 'No activity read yet';

  return (
    <Popover
      opened={menu.opened}
      onChange={menu.onChange}
      position="bottom-end"
      width="min(360px, calc(100vw - 32px))"
      shadow="md"
      trapFocus
      returnFocus={returnFocus}
      // Out of the pane, whose `overflow: hidden` would clip it.
      withinPortal
    >
      <Popover.Target>
        <UnstyledButton
          ref={ref}
          onClick={() => menu.onChange(!menu.opened)}
          aria-label={`App activity: ${summary}`}
          className={clsx(
            'flex min-h-11 min-w-11 shrink-0 items-center justify-center gap-1 rounded-md px-1.5',
            'hover:bg-gray-2 md:min-h-7 md:min-w-7 dark:hover:bg-dark-5',
            errors > 0 ? 'text-red-6' : 'text-gray-7 dark:text-dark-1'
          )}
          data-testid="app-activity-badge"
        >
          <IconActivity size={16} aria-hidden />
          <Text
            span
            size="xs"
            fw={600}
            c="inherit"
            data-testid={errors > 0 ? 'app-activity-error-count' : 'app-activity-count'}
          >
            {count ?? '–'}
          </Text>
        </UnstyledButton>
      </Popover.Target>
      <Popover.Dropdown p="sm">
        <Stack gap="xs">
          <Group gap="xs" wrap="nowrap">
            <Text size="sm" fw={600}>
              App activity
            </Text>
            {errors > 0 && (
              <Badge size="xs" color="red" variant="filled">
                {errors} error{errors === 1 ? '' : 's'}
              </Badge>
            )}
          </Group>
          <Text size="xs" c="dimmed" data-testid="app-activity-summary">
            {summary}
          </Text>
          <Stack gap={4} className="max-h-56 overflow-y-auto" data-testid="app-activity-list">
            {!data || data.items.length === 0 ? (
              <Text size="xs" c="dimmed">
                Nothing in the last 2 hours.
              </Text>
            ) : (
              data.items.map((item, index) => {
                const text = itemText(item);
                return (
                  <Group
                    key={`${item.kind}-${item.at}-${index}`}
                    gap="xs"
                    wrap="nowrap"
                    align="start"
                  >
                    <Text size="xs" c="dimmed" className="w-20 shrink-0">
                      {relativeTime(Date.parse(item.at), now())}
                    </Text>
                    <Stack gap={0} className="min-w-0">
                      <Text size="xs" c={text.bad ? 'red' : undefined}>
                        {text.label}
                      </Text>
                      {text.detail && (
                        <Text size="xs" c="dimmed" className="break-words" lineClamp={3}>
                          {text.detail}
                        </Text>
                      )}
                    </Stack>
                  </Group>
                );
              })
            )}
            {data && data.omitted > 0 && (
              <Text size="xs" c="dimmed">
                {data.omitted} older not shown
              </Text>
            )}
          </Stack>
          <Button
            size="compact-sm"
            variant="light"
            className="min-h-11 self-start md:min-h-0"
            leftSection={<IconMessageCircle size={14} />}
            disabled={!data}
            onClick={() => {
              if (!data) return;
              // Read on the render that closes the list, so this close returns no focus.
              setReturnFocus(false);
              menu.onChange(false);
              onTellAssistant(tellAssistantText(data, now()));
            }}
          >
            Tell the assistant
          </Button>
        </Stack>
      </Popover.Dropdown>
    </Popover>
  );
}
