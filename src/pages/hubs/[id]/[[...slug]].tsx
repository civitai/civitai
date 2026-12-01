import { Badge, Button, Card, Center, Group, Loader, Text, Title } from '@mantine/core';
import { Menu, Popover, Tooltip } from '~/components/MantineOverlays';
import { useClipboard } from '@mantine/hooks';
import { IconCopy, IconDotsVertical, IconPencil, IconShare3, IconTrash } from '@tabler/icons-react';
import type { NextApiRequest } from 'next';
import { useRouter } from 'next/router';
import { useEffect } from 'react';
import { NotFound } from '~/components/AppLayout/NotFound';
import {
  BrowsingLevelProviderOptional,
  useBrowsingLevelDebounced,
} from '~/components/BrowsingLevel/BrowsingLevelProvider';
import { Page } from '~/components/AppLayout/Page';
import { dialogStore } from '~/components/Dialog/dialogStore';
import { HubsLayout } from '~/components/Hubs/HubsLayout';
import { HubPageNav } from '~/components/Hubs/HubPageNav';
import HubUpsertModal from '~/components/Hubs/HubUpsertModal';
import {
  useHubExcludedSources,
  useHubSessionBrowsingLevel,
  useHubSessionFeedFilters,
} from '~/components/Hubs/hub-session.store';
import { FollowHubButton } from '~/components/Hubs/FollowHubButton';
import {
  buildDuplicateHubInput,
  canPublishHub,
  hubEffectiveLevel,
  hubLocksViewerOut,
  hubUrl,
  LAST_HUB_COOKIE,
  toEditorSources,
  useInvalidateHub,
} from '~/components/Hubs/hub.utils';
import { useHubSort } from '~/components/Hubs/useHubSort';
import ImagesInfinite from '~/components/Image/Infinite/ImagesInfinite';
import { LegacyActionIcon } from '~/components/LegacyActionIcon/LegacyActionIcon';
import { LoginRedirect } from '~/components/LoginRedirect/LoginRedirect';
import { MasonryContainer } from '~/components/MasonryColumns/MasonryContainer';
import { Meta } from '~/components/Meta/Meta';
import { BrowsingModeMenu } from '~/components/BrowsingMode/BrowsingMode';
import { NoContent } from '~/components/NoContent/NoContent';
import { useBrowsingSettings } from '~/providers/BrowserSettingsProvider';
import { useFeatureFlags } from '~/providers/FeatureFlagsProvider';
import { ShareButton } from '~/components/ShareButton/ShareButton';
import { UserAvatar } from '~/components/UserAvatar/UserAvatar';
import { useCurrentUser } from '~/hooks/useCurrentUser';
import { getUserHubForRoute, hubRouteIsDark } from '~/server/services/user-hub.service';
import { decodeHubId } from '~/server/utils/hub-id';
import { isFullScopeSession } from '~/server/utils/require-full-scope-session';
import { removeTags } from '~/utils/string-helpers';
import { truncate } from 'lodash-es';
import { createServerSideProps } from '~/server/utils/server-side-helpers';
import { Availability } from '~/shared/utils/prisma/enums';
import { getCanonicalSlugDestination } from '~/utils/canonical-slug';
import { buildPassthroughQuery } from '~/utils/query-string-helpers';
import { showErrorNotification, showSuccessNotification } from '~/utils/notifications';
import { setCookie } from '~/utils/cookies-helpers';
import { trpc } from '~/utils/trpc';
import { openConfirm } from '~/components/Dialog/Common/ConfirmDialog';
import { HubFeedFilters } from '~/components/Filters/FeedFilters/HubFeedFilters';
import { SubNav2 } from '~/components/AppLayout/SubNav';

export const getServerSideProps = createServerSideProps({
  useSession: true,
  resolver: async ({ ctx, session, features }) => {
    // No session check: a public hub opens for anyone holding the link, signed out
    // included. The visibility check is the same one the tRPC read uses, done here
    // so that a link whose hub went back to private is a real 404 rather than a 200
    // carrying a not-found component. A private hub and a hub that never existed
    // are the same answer, so this confirms nothing to a stranger.
    // The path carries the ENCODED id. A bare integer decodes to null on purpose:
    // accepting the pre-encoding format back would leave every public hub walkable by
    // counting, which is the whole reason the encoding exists.
    const key = Array.isArray(ctx.params?.id) ? ctx.params?.id[0] : ctx.params?.id;
    const id = decodeHubId(key);
    if (!id) return { notFound: true };

    const hub = await getUserHubForRoute({
      id,
      userId: session?.user?.id,
      isModerator:
        !!session?.user?.isModerator && isFullScopeSession(ctx.req as unknown as NextApiRequest),
    });
    if (!hub) return { notFound: true };

    // The flag gate runs AFTER the lookup and spares a public hub, because a link
    // unfurler fetches this URL signed out and a 404 gives it nothing to preview.
    // It gets a 200 carrying the meta tags below; the body still needs the flag,
    // since the hub and its feed both arrive through flag-gated tRPC reads.
    if (hubRouteIsDark({ hubsEnabled: !!features?.userHubs, availability: hub.availability }))
      return { notFound: true };

    // Same canonicalisation both other `[[...slug]]` routes use, including its
    // empty-slug redirect-loop guard. Without it a hub renders at any slug and the
    // links people share never converge on one URL.
    const slug = ctx.params?.slug;
    const destination = getCanonicalSlugDestination({
      basePath: '/hubs',
      id: key as string,
      title: hub.name,
      currentSlug: Array.isArray(slug) ? slug.join('/') : slug,
      // Every other `[[...slug]]` route passes this. Without it the redirect strips
      // whatever a share surface appended to the link it just handed out.
      queryString: buildPassthroughQuery(ctx.query),
    });
    if (destination) return { redirect: { destination, permanent: false } };

    return {
      props: { hubMeta: { key: hub.key, name: hub.name, description: hub.description } },
    };
  },
});

// Centred in the feed's own column and only as wide as it needs to be, so an empty
// hub reads as a state rather than as a page that failed to load.
function HubEmptyState({ message, children }: { message: string; children?: React.ReactNode }) {
  return (
    <div className="my-6 flex justify-center">
      <Card withBorder radius="md" p="xl" className="max-w-md">
        <NoContent message={message} iconSize={72}>
          {children}
        </NoContent>
      </Card>
    </div>
  );
}

/**
 * The way out of a hub whose cap you cannot see past. It opens the browsing-level
 * menu rather than linking to account settings — that page is enormous and the level
 * picker is one control on it.
 *
 * Offered only when that menu would actually contain the picker: `BrowsingModeMenu`
 * renders it under `showNsfw && canViewNsfw`, so on green, or with mature content
 * switched off, the button would open a menu that cannot change the answer. Those
 * viewers get the explanation and nothing to press.
 */
function AdjustBrowsingLevelButton() {
  const features = useFeatureFlags();
  const showNsfw = useBrowsingSettings((state) => state.showNsfw);
  if (!features.canViewNsfw || !showNsfw) return null;

  return (
    // No `width`: the menu carries its own `sm:min-w-96`, so any fixed width below
    // that overflows the dropdown. Same configuration the header's browsing-mode
    // popover uses to render this menu.
    <Popover withArrow withinPortal position="top">
      <Popover.Target>
        <Button variant="light">Adjust your browsing level</Button>
      </Popover.Target>
      <Popover.Dropdown p="md">
        <BrowsingModeMenu />
      </Popover.Dropdown>
    </Popover>
  );
}

type HubMeta = { key: string; name: string; description: string | null };

/**
 * Rendered from the SERVER's copy of the hub, above every early return, because the
 * hub the rest of the page uses arrives through a client query — nothing read off
 * that appears in the HTML a link unfurler fetches. It collapses back into that query
 * the day `user-hubs` opens to everyone, since the prefetch will then succeed for a
 * signed-out request and hydrate the client copy at SSR.
 */
function HubMetaTags({ meta }: { meta?: HubMeta }) {
  if (!meta) return null;
  return (
    <Meta
      title={`${meta.name} | Civitai`}
      // Truncated and stripped the way every sibling `[[...slug]]` page does it: a
      // hub description is user-authored and goes out to whatever unfurls the link.
      description={
        meta.description ? truncate(removeTags(meta.description), { length: 150 }) : undefined
      }
      ogEndpoint={`/api/og?type=hub&id=${meta.key}`}
      canonical={hubUrl(meta)}
      deIndex
    />
  );
}

export default Page(
  function HubFeedPage({ hubMeta }: { hubMeta?: HubMeta }) {
    const router = useRouter();
    // The URL carries the encoded key; only the server can turn it back into an id,
    // so everything numeric below comes off the hub this returns.
    const hubKey = typeof router.query.id === 'string' ? router.query.id : '';
    const utils = trpc.useUtils();

    const { data: hub, isLoading } = trpc.userHub.getById.useQuery(
      { key: hubKey },
      { enabled: !!hubKey }
    );
    // Session state is keyed by the numeric id, which is not known until the hub
    // loads. Nothing writes to the store before then — every write is a user action
    // on a rendered hub — so the placeholder is only ever read, and reads an empty
    // slot.
    const hubId = hub?.id ?? 0;

    const sessionBrowsingLevel = useHubSessionBrowsingLevel(hubId);
    const sessionFilters = useHubSessionFeedFilters(hubId);
    const excludedSources = useHubExcludedSources(hubId);
    const currentUser = useCurrentUser();
    const invalidateHub = useInvalidateHub();

    // A viewer's sort and filter choices are session state; the owner's are the row.
    const isOwner = !!hub?.isOwner;

    // Where /hubs sends this person next time. Own hubs only: landing on someone
    // else's shared hub because you opened it once is not what "my hubs" means.
    const ownedHubKey = isOwner ? hub?.key : undefined;
    useEffect(() => {
      if (ownedHubKey) setCookie(LAST_HUB_COOKIE, ownedHubKey);
    }, [ownedHubKey]);
    const feed = {
      sort: isOwner ? hub?.sort : sessionFilters.sort ?? hub?.sort,
      period: isOwner ? hub?.period : sessionFilters.period ?? hub?.period,
      types: isOwner ? hub?.mediaTypes : sessionFilters.types ?? hub?.mediaTypes,
      filters: isOwner ? hub?.filters : sessionFilters.filters ?? hub?.filters,
    };
    const sort = useHubSort(feed.sort);
    // What this viewer is actually allowed, after their account setting and the
    // domain cap. Compared against the hub's own cap below so a viewer who would see
    // an empty feed is told why rather than shown nothing.
    const viewerAllowedLevel = useBrowsingLevelDebounced();

    const clipboard = useClipboard();
    const shareMutation = trpc.userHub.upsert.useMutation({
      onSuccess: async (saved) => {
        await invalidateHub(saved.id);
        // Copied on the spot: the reason to press this was to hand someone a link,
        // and making them press Share again for it is a second step for nothing.
        clipboard.copy(`${window.location.origin}${hubUrl(saved)}`);
        showSuccessNotification({
          title: 'Sharing is on',
          message: 'The link is on your clipboard. Anyone you give it to can view this hub.',
        });
      },
      onError: (error) =>
        showErrorNotification({ title: 'Could not share hub', error: new Error(error.message) }),
    });

    const deleteMutation = trpc.userHub.delete.useMutation({
      onSuccess: async () => {
        const remaining = await utils.userHub.getAll.fetch(undefined, { staleTime: 0 });
        await router.replace(remaining.length ? hubUrl(remaining[0]) : '/hubs');
      },
      onError: (error) =>
        showErrorNotification({ title: 'Could not delete hub', error: new Error(error.message) }),
    });

    if (isLoading)
      return (
        <>
          <HubMetaTags meta={hubMeta} />
          <Center py="xl">
            <Loader />
          </Center>
        </>
      );
    if (!hub)
      return (
        <>
          <HubMetaTags meta={hubMeta} />
          <NotFound />
        </>
      );

    const hasSources = hub.sources.some((s) => s.enabled);
    const isPublic = hub.availability === Availability.Public;
    const canManage = hub.isOwner || !!currentUser?.isModerator;
    // Copying someone else's curation is a write, so it stays off a private hub a
    // moderator opened to look at — 868kwp5kc scopes that access to viewing.
    const canDuplicate = !hub.isOwner && isPublic;
    // Only on a hub you do not own. The owner's own level is their account setting,
    // and the hub's stored cap is applied server-side for everyone regardless.
    const viewerBrowsingLevel = hub.isOwner ? undefined : sessionBrowsingLevel;
    // The hub allows only levels this viewer cannot see. The feed would come back
    // empty and read as broken, so say what is actually happening.
    // The level the FEED will actually run at — session override if the viewer set
    // one, otherwise their own. Computing the banner from a different number than
    // the query is how it ends up disagreeing with what is on screen.
    const effectiveLevel = hubEffectiveLevel(viewerBrowsingLevel, viewerAllowedLevel);
    const levelLocksViewerOut = hubLocksViewerOut(hub.forcedBrowsingLevel, effectiveLevel);

    return (
      <>
        {/* The client copy WINS here: it is the fresher of the two, so a rename or a
            new description shows up without a full reload. The server copy is only
            the answer in the two early returns above, where there is no client hub. */}
        <HubMetaTags meta={{ key: hub.key, name: hub.name, description: hub.description }} />
        {/* Same container the feed itself renders in, so the title lines up with
            the first card instead of hugging the rail. */}
        <MasonryContainer className="min-h-full">
          <div className="flex flex-col gap-3 py-3">
            <div className="flex flex-col gap-1">
              {/* The actions sit on the TITLE's row rather than beside the whole
                  block, so they stay centred on it however many lines the
                  description and the owner's avatar add below. */}
              <Group justify="space-between" wrap="nowrap" align="center">
                <Group gap="xs" wrap="nowrap" className="min-w-0">
                  <Title order={1} lineClamp={2}>
                    {hub.name}
                  </Title>
                  {hub.isOwner && isPublic && (
                    <Badge variant="light" color="green">
                      Public
                    </Badge>
                  )}
                </Group>

                <Group gap={4} wrap="nowrap" className="shrink-0">
                  {/* ShareButton is given a PATH, not an absolute URL: it prefixes
                    `location.protocol//location.host` itself. */}
                  {isPublic ? (
                    <ShareButton url={hubUrl(hub)} title={hub.name}>
                      <Tooltip label="Share" withinPortal>
                        <LegacyActionIcon variant="subtle" aria-label="Share hub">
                          <IconShare3 size={18} />
                        </LegacyActionIcon>
                      </Tooltip>
                    </ShareButton>
                  ) : (
                    // Sharing is the point of the button, so it is here rather than
                    // behind Edit. On a private hub it asks first, because pressing it
                    // is what makes the hub readable by anyone holding the link.
                    canPublishHub(hub) && (
                      <Tooltip label="Share" withinPortal>
                        <LegacyActionIcon
                          variant="subtle"
                          aria-label="Share hub"
                          loading={shareMutation.isPending}
                          onClick={() =>
                            openConfirm({
                              title: 'Share this hub?',
                              message: (
                                <Text size="sm">
                                  This hub is private. Sharing it makes it viewable by anyone you
                                  give the link to. You can turn sharing back off at any time, and
                                  every link you handed out stops working.
                                </Text>
                              ),
                              labels: { cancel: 'Cancel', confirm: 'Turn on sharing' },
                              onConfirm: () =>
                                shareMutation.mutate({
                                  id: hub.id,
                                  availability: Availability.Public,
                                }),
                            })
                          }
                        >
                          <IconShare3 size={18} />
                        </LegacyActionIcon>
                      </Tooltip>
                    )
                  )}

                  {/* Not on a private hub a moderator opened to look at it: copying
                    someone's curation into your own account is a write, and 868kwp5kc
                    scopes moderator access to viewing. */}
                  {/* Following is the alternative to keeping the link somewhere: it
                    puts the hub in your own sidebar. Hidden for the owner, whose hubs
                    are already listed above it. */}
                  <FollowHubButton hub={hub} iconOnly />

                  {/* Moderators get the context menu on any hub — Justin's call, and it
                    answers the question 868kwp5kc parked. Deliberate acts only: their
                    source toggles and level picks stay session state, so opening a
                    hub to look at it cannot quietly rewrite it. */}
                  {(canManage || canDuplicate) && (
                    <Menu withinPortal position="bottom-end">
                      <Menu.Target>
                        <LegacyActionIcon variant="subtle" aria-label="Hub options">
                          <IconDotsVertical size={20} />
                        </LegacyActionIcon>
                      </Menu.Target>
                      <Menu.Dropdown>
                        {canDuplicate && (
                          <LoginRedirect reason="duplicate-hub">
                            <Menu.Item
                              leftSection={<IconCopy size={16} />}
                              onClick={() =>
                                dialogStore.trigger({
                                  component: HubUpsertModal,
                                  props: { duplicateOf: buildDuplicateHubInput(hub) },
                                })
                              }
                            >
                              Duplicate this hub
                            </Menu.Item>
                          </LoginRedirect>
                        )}
                        {canManage && (
                          <>
                            <Menu.Item
                              leftSection={<IconPencil size={16} />}
                              onClick={() =>
                                dialogStore.trigger({
                                  component: HubUpsertModal,
                                  props: { hub: { ...hub, sources: toEditorSources(hub.sources) } },
                                })
                              }
                            >
                              Edit hub
                            </Menu.Item>
                            <Menu.Item
                              color="red"
                              leftSection={<IconTrash size={16} />}
                              onClick={() =>
                                openConfirm({
                                  title: `Delete "${hub.name}"?`,
                                  message: (
                                    <Text size="sm">
                                      Its sources go with it and this cannot be undone. The images
                                      stay where they are.
                                    </Text>
                                  ),
                                  labels: { cancel: 'Cancel', confirm: 'Delete hub' },
                                  confirmProps: { color: 'red' },
                                  onConfirm: () => deleteMutation.mutate({ id: hub.id }),
                                })
                              }
                            >
                              Delete hub
                            </Menu.Item>
                          </>
                        )}
                      </Menu.Dropdown>
                    </Menu>
                  )}
                </Group>
              </Group>

              {!!hub.description && (
                <Text c="dimmed" size="sm">
                  {hub.description}
                </Text>
              )}
              {!hub.isOwner && !!hub.user && (
                <Group gap={8} wrap="nowrap" mt={4}>
                  <UserAvatar user={hub.user} withUsername linkToProfile size="sm" />
                </Group>
              )}
            </div>

            {levelLocksViewerOut ? (
              <HubEmptyState message="Its owner limited this hub to content ratings you have not enabled.">
                {currentUser ? (
                  <AdjustBrowsingLevelButton />
                ) : (
                  <LoginRedirect reason="view-content">
                    <Button>Sign in to change your content settings</Button>
                  </LoginRedirect>
                )}
              </HubEmptyState>
            ) : !hasSources ? (
              <HubEmptyState
                message={
                  hub.sources.length === 0
                    ? hub.isOwner
                      ? 'This hub is empty. Add a creator or a model from the sidebar to start filling it.'
                      : 'This hub has no sources yet.'
                    : 'Every source in this hub is switched off.'
                }
              />
            ) : (
              // The same mechanism a collection uses for its forced level
              // (Collection.tsx) — an entity carrying a content level for its own feed
              // and nowhere else. Passing it as a feed filter does NOT work:
              // `ImagesInfinite` spreads its own computed level over the caller's.
              <BrowsingLevelProviderOptional browsingLevel={viewerBrowsingLevel}>
                <ImagesInfinite
                  showEof
                  // Keeps the global image-filter store out of a hub: the hub's own
                  // sort and period are what the user configured for it.
                  disableStoreFilters
                  filters={{
                    hubId: hub.id,
                    // What this viewer muted in the sidebar, for this session only.
                    // The server reads it as a subtraction from what `hubId` resolves
                    // to, so it can only narrow the feed in front of them.
                    hubExcludedSources: excludedSources.length ? excludedSources : undefined,
                    sort,
                    period: feed.period,
                    // Enumerated so a key added to `hubFeedFiltersSchema` is a
                    // deliberate addition here too — `hubId` may only be combined
                    // with filters the index can serve (`requiresImageDbPath`).
                    baseModels: feed.filters?.baseModels,
                    tools: feed.filters?.tools,
                    techniques: feed.filters?.techniques,
                    withMeta: feed.filters?.withMeta,
                    fromPlatform: feed.filters?.fromPlatform,
                    remixesOnly: feed.filters?.remixesOnly,
                    nonRemixesOnly: feed.filters?.nonRemixesOnly,
                    hideChallenges: feed.filters?.hideChallenges,
                    // Through `feed`, like every other filter: for the owner that is
                    // their stored value, for a viewer it is their own session choice
                    // and never the owner's. Handing a viewer the owner's opt-in would
                    // lift that viewer's green-domain cap on someone else's say-so.
                    includePG13: feed.filters?.includePG13,
                    // Omitted rather than sent empty: the hub stores [] to mean
                    // "no restriction", and the feed's filter does not.
                    types: feed.types?.length ? feed.types : undefined,
                  }}
                />
              </BrowsingLevelProviderOptional>
            )}
          </div>
        </MasonryContainer>
      </>
    );
  },
  {
    InnerLayout: HubsLayout,
    pageNav: <HubPageNav />,
    // Desktop only: below `sm` these are full width (`FeedFilters.module.scss`) and would sit under
    // the site tabs as a band belonging to nothing, so the hub row carries them there instead.
    subNav: (
      <SubNav2
        filters={
          <div className="ml-auto @max-sm:hidden">
            <HubFeedFilters />
          </div>
        }
      />
    ),
  }
);
