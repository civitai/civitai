import { Text } from '@mantine/core';
import React from 'react';
import { AnnouncementCard } from '~/components/Announcements/AnnouncementCard';
import { useTrackEvent } from '~/components/TrackView/track.utils';
import type { CreatorAnnouncement as CreatorAnnouncementModel } from '~/components/Announcements/creator-announcement.types';
import { DaysFromNow } from '~/components/Dates/DaysFromNow';
import { UserAvatar } from '~/components/UserAvatar/UserAvatar';
import {
  ANNOUNCEMENT_CLICK_LINK_MAX,
  ANNOUNCEMENT_CLICK_LINK_TEXT_MAX,
} from '~/shared/constants/announcement.constants';

export const DEFAULT_ANNOUNCEMENT_TITLE = 'Creator Announcement';
export const CREATOR_ANNOUNCEMENT_LABEL = 'Creator announcement';

/**
 * A creator-authored announcement. Layout lives in `AnnouncementCard`, shared with the
 * sitewide variant; what is specific here is the cover coming from a real `Image` row, the
 * fallback title, and the posted-at line.
 *
 * `withAuthor` is off by default because the surface decides, not the row: on the author's
 * own profile the byline is noise, while in the notifications panel creator and Civitai
 * cards are interleaved in one list and a reader has to be able to tell them apart. The
 * author sits in the card's top bar rather than beside the title so that identity is part
 * of the frame, not of the content the author wrote.
 */
export function CreatorAnnouncement({
  announcement,
  actions,
  withAuthor = false,
  onNavigate,
  ...props
}: {
  announcement: CreatorAnnouncementModel;
  actions?: React.ReactNode;
  withAuthor?: boolean;
  onNavigate?: () => void;
} & React.HTMLAttributes<HTMLDivElement>) {
  const { cover, user } = announcement;
  const postedAt = announcement.startsAt ?? announcement.createdAt;
  const { trackAction } = useTrackEvent();

  // Only creator announcements are instrumented, and that is structural rather than a check:
  // the sitewide surface renders `AnnouncementCard` directly and passes neither of these
  // props, so there is no condition here for anyone to get wrong later.
  //
  // Null only for a platform row, which cannot reach this component; narrowed rather than
  // asserted so a future caller that does pass one records nothing rather than a row keyed
  // to nobody.
  const creatorId = announcement.userId;

  // The backfill stores this title on migrated banners, so this fallback is for the case
  // it does not cover: a creator writing a body-only announcement. Same wording, so the two
  // paths cannot disagree about what an untitled announcement is called.
  const title =
    [announcement.emoji, announcement.title].filter(Boolean).join(' ').trim() ||
    DEFAULT_ANNOUNCEMENT_TITLE;

  return (
    <AnnouncementCard
      title={title}
      content={announcement.content}
      color={announcement.color}
      cover={
        cover
          ? {
              kind: 'image',
              ...cover,
              // The announcement is never safer than its cover; the service already maxes
              // these, and passing the resolved level keeps the guard consistent with the
              // level the feed filtered on.
              nsfwLevel: announcement.nsfwLevel ?? cover.nsfwLevel,
            }
          : null
      }
      actions={announcement.metadata?.actions ?? []}
      onNavigate={onNavigate}
      impressions={[{ entityType: 'Announcement', entityId: announcement.id }]}
      // `creatorId` rides along because the Creator Studio read is a ClickHouse query with
      // no announcement table to join against.
      onActionClick={
        creatorId
          ? ({ link, linkText }) =>
              trackAction({
                type: 'Announcement_Click',
                details: {
                  announcementId: announcement.id,
                  creatorId,
                  link: link.slice(0, ANNOUNCEMENT_CLICK_LINK_MAX),
                  linkText: linkText.slice(0, ANNOUNCEMENT_CLICK_LINK_TEXT_MAX),
                },
              }).catch(() => undefined)
          : undefined
      }
      // With a top bar the controls belong up there beside the author, not indented into
      // the content; without one there is nowhere else for them to go.
      controls={withAuthor ? undefined : actions}
      topBar={
        withAuthor ? (
          <div className="flex items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-2">
              {user ? (
                <UserAvatar
                  user={user}
                  size="sm"
                  withUsername
                  linkToProfile
                  withHoverCard={false}
                />
              ) : (
                // Fails CLOSED. An author-less row cannot reach this today, but if one ever
                // does, dropping the bar would render a creator announcement in the exact
                // shape of an official Civitai one — the confusion this exists to prevent.
                <Text size="sm" fw={500}>
                  {CREATOR_ANNOUNCEMENT_LABEL}
                </Text>
              )}
              <Text c="dimmed" size="xs" className="whitespace-nowrap">
                <DaysFromNow date={postedAt} />
              </Text>
            </div>
            {actions}
          </div>
        ) : null
      }
      footer={
        withAuthor ? null : (
          <Text c="dimmed" size="xs">
            <DaysFromNow date={postedAt} />
          </Text>
        )
      }
      {...props}
    />
  );
}
