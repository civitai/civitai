import type { MantineSize } from '@mantine/core';
import { Center, Group, Paper, SimpleGrid, Stack, Text, ThemeIcon } from '@mantine/core';
import { IconAward, IconBell, IconSpeakerphone } from '@tabler/icons-react';
import { useRouter } from 'next/router';
import type { MouseEvent } from 'react';
import React, { useMemo } from 'react';

import { DaysFromNow } from '~/components/Dates/DaysFromNow';
import { NotificationThumbnail } from '~/components/Notifications/NotificationThumbnail';
import {
  notificationImageId,
  useNotificationThumbnails,
} from '~/components/Notifications/notification-thumbnails';
import { markModelViewSource, tagNotificationUrl } from '~/components/TrackView/model-view-source';
import { UserAvatar } from '~/components/UserAvatar/UserAvatar';
import { useViewerBrowsingLevelDebounced } from '~/components/BrowsingLevel/BrowsingLevelProvider';
import { withArticleVisibility } from '~/server/notifications/article.notifications';
import { getNotificationMessage } from '~/server/notifications/utils.notifications';
import type { NotificationGetAll } from '~/types/router';
import { QS } from '~/utils/qs';
import { isDefined } from '~/utils/type-guards';
import classes from './NotificationList.module.css';
import { match } from 'path-to-regexp';

type RouteMatch = {
  pathname: string;
  query: Record<string, string>;
};

// this make it so that clicking on images in your notifications can user router.replace when appropriate.
const ROUTES = ['/images/[imageId]'];
const LEAVE_SITE_WAIT_MS = 1500;

function matchRoute(inputUrl: string): RouteMatch | null {
  const url = new URL(inputUrl, 'http://localhost'); // base doesn't matter
  const path = url.pathname;

  for (const route of ROUTES) {
    const pattern = route.replace(/\[([^\]]+)\]/g, ':$1');
    const matcher = match(pattern, { decode: decodeURIComponent });
    const matched = matcher(path);

    if (matched) {
      const query = Object.fromEntries(url.searchParams.entries());
      return {
        pathname: route,
        query: {
          ...query,
          ...Object.fromEntries(Object.entries(matched.params).map(([k, v]) => [k, String(v)])),
        },
      };
    }
  }

  return null;
}

export function NotificationList({
  items,
  textSize = 'sm',
  truncate = true,
  onItemClick,
  searchText,
}: Props) {
  const router = useRouter();
  const thumbnails = useNotificationThumbnails(items);
  const browsingLevel = useViewerBrowsingLevelDebounced();

  const fullItems = useMemo(() => {
    return items
      .map((item) => {
        const notificationDetails = item.details;
        const details =
          notificationDetails.type !== 'announcement'
            ? getNotificationMessage({
                type: item.type,
                details: withArticleVisibility(item, browsingLevel),
              })
            : notificationDetails;
        if (!details) return null;

        if (searchText && searchText.length > 0) {
          if (!details.message.toLowerCase().includes(searchText.toLowerCase())) return null;
        }
        return { ...item, fullDetails: details };
      })
      .filter(isDefined);
  }, [items, searchText, browsingLevel]);

  if (!fullItems.length) {
    return (
      <Center p="sm">
        <Text>No results found.</Text>
      </Center>
    );
  }

  return (
    <SimpleGrid cols={1} spacing={0}>
      {fullItems.map((notification) => {
        const notificationDetails = notification.details;
        const details = notification.fullDetails;

        // Through the same normaliser the ids were collected with. Reading the
        // id a second way here is how the map ends up keyed on one thing and
        // looked up with another, silently, with no test red.
        const imageId = notificationImageId(notificationDetails);
        const thumbnail = imageId ? thumbnails.get(imageId) : undefined;
        const announcementNotification = notification.type === 'system-announcement';
        const milestoneNotification = notification.type.includes('milestone');

        const handleClick = (e: MouseEvent<HTMLAnchorElement>) => {
          e.preventDefault();
          const leavesSite =
            !!details.url &&
            details.target !== '_blank' &&
            new URL(details.url, window.location.href).origin !== window.location.origin;
          // The url is derived here by `getNotificationMessage`; the raw `notification.details`
          // carries one for announcements only, so a consumer reading it off there sees
          // `undefined` for every other type.
          const clicked = onItemClick(notification, {
            keepOpened: details.target === '_blank',
            url: details.url,
          });
          if (!details.url) return;
          if (leavesSite) {
            // Another host (a mature item's result links to .red) is a full navigation, which cancels
            // the mark-read request still in flight: let it land first, but never hold the click long.
            const url = tagNotificationUrl(details.url);
            return void Promise.race([
              Promise.resolve(clicked).catch(() => undefined),
              new Promise((resolve) => setTimeout(resolve, LEAVE_SITE_WAIT_MS)),
            ]).then(() => window.open(url, '_self'));
          }
          if (details.target === '_blank')
            return window.open(tagNotificationUrl(details.url), '_blank');
          markModelViewSource(details.url, 'notifications');
          const toModal = details.url.includes('?dialog=');
          if (toModal) {
            const [pathname] = router.asPath.split('?');
            const [notificationPathname, query] = details.url.split('?');
            if (pathname !== notificationPathname) {
              router.push(notificationPathname).then(() =>
                router.push(
                  { pathname: notificationPathname, query: QS.parse(query) as any } //eslint-disable-line
                )
              );
            } else {
              router.push(details.url);
            }
          } else {
            const match = matchRoute(details.url);
            if (match?.pathname === router.pathname) router.replace(details.url);
            else router.push(details.url);
          }
        };

        const handleMiddleClick = () => {
          onItemClick(notification, { keepOpened: true, url: details.url });
        };

        return (
          <Paper<'a'>
            component={(details.url ? 'a' : 'div') as any}
            href={details.url ? tagNotificationUrl(details.url) : ''}
            key={notification.id}
            onClick={handleClick}
            onAuxClick={handleMiddleClick}
            radius={0}
            data-unread={!notification.read}
            className={classes.listItem}
          >
            <Group gap="xl" justify="space-between" align="start" wrap="nowrap">
              <Group gap="md" align="start" wrap="nowrap" className="min-w-0">
                {announcementNotification ? (
                  <ThemeIcon variant="light" size="xl" radius="xl" color="blue">
                    <IconSpeakerphone stroke={1.5} />
                  </ThemeIcon>
                ) : milestoneNotification ? (
                  <ThemeIcon variant="light" size="xl" radius="xl" color="green">
                    <IconAward stroke={1.5} />
                  </ThemeIcon>
                ) : notificationDetails?.actor ? (
                  <UserAvatar user={notificationDetails.actor} size="md" linkToProfile />
                ) : (
                  <ThemeIcon variant="light" size="xl" radius="xl" color="yellow">
                    <IconBell stroke={1.5} />
                  </ThemeIcon>
                )}
                <Stack gap={0} className="min-w-0">
                  <Text
                    size={textSize}
                    fw="bold"
                    lineClamp={truncate ? 3 : undefined}
                    className="[overflow-wrap:anywhere]"
                  >
                    {details.message}
                  </Text>
                  {'byline' in details && details.byline ? (
                    <Text size="xs" c="dimmed" data-testid="notification-byline">
                      {details.byline}
                    </Text>
                  ) : null}
                  <Group gap={2} wrap="nowrap">
                    {notificationDetails?.content && (
                      <>
                        <Text
                          size="xs"
                          c="dimmed"
                          lineClamp={1}
                          className="min-w-0 [overflow-wrap:anywhere]"
                        >
                          {notificationDetails.content}
                        </Text>
                        ・
                      </>
                    )}
                    <Text size="xs" c="dimmed" className="shrink-0 whitespace-nowrap" span>
                      <DaysFromNow date={notification.createdAt} />
                    </Text>
                  </Group>
                </Stack>
              </Group>
              {thumbnail && <NotificationThumbnail image={thumbnail} />}
            </Group>
          </Paper>
        );
      })}
    </SimpleGrid>
  );
}

type Props = {
  items: NotificationGetAll['items'];
  onItemClick: (
    notification: NotificationGetAll['items'][number],
    options: { keepOpened: boolean; url?: string }
  ) => void | Promise<unknown>;
  textSize?: MantineSize;
  truncate?: boolean;
  searchText: string;
};
