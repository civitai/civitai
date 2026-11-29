import {
  ActionIcon,
  Anchor,
  Avatar,
  Button,
  CloseButton,
  Group,
  Paper,
  Skeleton,
  Stack,
  Text,
  Title,
} from '@mantine/core';
import { Menu, Tooltip } from '~/components/MantineOverlays';
import {
  IconBuildingStore,
  IconDotsVertical,
  IconExternalLink,
  IconEye,
  IconEyeOff,
  IconPlus,
  IconShieldLock,
} from '@tabler/icons-react';
import Link from 'next/link';
import type { CSSProperties, KeyboardEvent, PointerEvent, ReactNode } from 'react';
import { useEffect, useMemo, useRef, useState } from 'react';

import { chromeRecentAppIconSrc } from '~/components/AppBlocks/chromeRecentAppIconSrc';
import { useChromeListingDetail } from '~/components/AppBlocks/useChromeListingDetail';
import {
  homeEmptyKind,
  mergeHomeApps,
  type AppsHomeTile as AppsHomeTileModel,
} from '~/components/Apps/appsHomeMerge';
import {
  getRecentlyOpenedApps,
  recordRecentlyOpenedApp,
  type RecentApp,
} from '~/components/Apps/recentlyOpenedAppsStore';
import { useCurrentUser } from '~/hooks/useCurrentUser';
import { activityTabQuery, isActivityTabVisible } from '~/components/Apps/appsActivityTabs';
import { getListingDetailHref } from '~/components/Apps/appListingCardView';
import { useFeatureFlags } from '~/providers/FeatureFlagsProvider';
import {
  appInitial,
  listingPlaceholderGradient,
} from '~/shared/constants/app-listing-placeholder.constants';
import { APPS_STORE_HREF } from '~/shared/constants/apps-routes.constants';
import { canAccessAppsActivity, hasAppsStoreAccess } from '~/shared/utils/app-blocks-access';
import { showErrorNotification } from '~/utils/notifications';
import { trpc } from '~/utils/trpc';

import styles from './AppsHomeBody.module.scss';

/**
 * `/apps` — the signed-in viewer's "My apps" launcher grid (`listMyApps` merged with this
 * browser's recents by `mergeHomeApps`). The page owns the store-access gate for the whole
 * body; the "Get apps" entry re-reads the same predicate so it can never point a viewer at a
 * store they cannot open.
 *
 * The grid reads like a phone's home screen: icons only, no names under them (a name is the
 * tile's accessible name and its hover/focus tooltip), the tile's menu on long-press,
 * right-click, the context-menu key or Shift+F10, and the store as a "Get apps" tile at the end.
 */

const APPS_HOME_SKELETON_TILES = 8;
const APPS_HOME_UNDO_MS = 8000;
/** How long a touch must be held, without moving, to open a tile's menu instead of launching. */
const APPS_HOME_LONG_PRESS_MS = 450;
/** How far a held touch may drift (px) and still count as a press rather than a scroll. */
const APPS_HOME_LONG_PRESS_SLOP_PX = 10;
/**
 * How long after a fired long-press's release its click is still swallowed. Long enough for the
 * browser's synthetic click to arrive; after that a click or Enter on the tile launches again.
 */
const APPS_HOME_LONG_PRESS_CLICK_WINDOW_MS = 600;

/** The deep link to the viewer's permissions for their apps. */
export const APPS_HOME_PERMISSIONS_HREF = {
  pathname: '/apps/activity',
  query: activityTabQuery('permissions'),
};

/** The grid; its columns are in `AppsHomeBody.module.scss`. */
function TileGrid({ children, testId }: { children: ReactNode; testId: string }) {
  return (
    <div data-testid={testId} className={styles.grid}>
      {children}
    </div>
  );
}

/** `--tile-index` drives the staggered mount animation (`.tile` in the stylesheet). */
const tileIndexStyle = (index: number) => ({ '--tile-index': index } as CSSProperties);

type IconProps = { app: Pick<AppsHomeTileModel, 'name' | 'slug' | 'category'>; src: string | null };

/** The app icon — the same seeded letter avatar the store card and detail page use when an
 *  app has no icon (`listingPlaceholderGradient` + `appInitial`). It fills its grid column. */
function AppIcon({ app, src }: IconProps) {
  return (
    <Avatar
      src={src ?? undefined}
      data-testid="apps-home-tile-icon"
      // The resolved source, readable even after a failed image load swaps in the monogram.
      data-icon-src={src ?? ''}
      alt=""
      radius="22%"
      size="100%"
      className={styles.avatar}
      styles={{
        placeholder: {
          background: listingPlaceholderGradient({
            slug: app.slug,
            category: app.category,
            surface: 'icon',
          }),
          color: 'var(--mantine-color-white)',
          fontWeight: 700,
          fontSize: 28,
        },
      }}
    >
      {appInitial(app.name, app.slug)}
    </Avatar>
  );
}

/**
 * A recents-only tile's icon, resolved LIVE: the recents store never persists an icon url, so
 * this asks the server for the listing exactly as the app chrome's "Recently run" menu does
 * (`useChromeListingDetail` + `chromeRecentAppIconSrc`) and falls back to the monogram while
 * loading, on error, and whenever the media gate hides the icon from this viewer.
 */
function LiveAppIcon({ app }: { app: IconProps['app'] }) {
  return <AppIcon app={app} src={chromeRecentAppIconSrc(useChromeListingDetail(app.slug))} />;
}

/**
 * Long-press on touch (or pen): opens the tile's menu after `APPS_HOME_LONG_PRESS_MS` held
 * still, and swallows the click that the release would otherwise turn into a launch. Moving
 * further than the slop (a scroll) cancels it. A mouse never long-presses; it right-clicks.
 */
function useLongPress(onLongPress: () => void) {
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const origin = useRef<{ x: number; y: number } | null>(null);
  const fired = useRef(false);
  const clearFired = useRef<ReturnType<typeof setTimeout> | null>(null);

  function cancel() {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
    origin.current = null;
  }
  /** Stop swallowing clicks: the next click or Enter on the tile launches. */
  function reset() {
    if (clearFired.current) clearTimeout(clearFired.current);
    clearFired.current = null;
    fired.current = false;
  }
  /** The touch sequence of a fired press ended: swallow only the click it produces. */
  function endSequence() {
    cancel();
    if (fired.current && !clearFired.current) {
      clearFired.current = setTimeout(reset, APPS_HOME_LONG_PRESS_CLICK_WINDOW_MS);
    }
  }
  useEffect(
    () => () => {
      cancel();
      reset();
    },
    []
  );

  const handlers = {
    onPointerDown(e: PointerEvent) {
      reset();
      if (e.pointerType === 'mouse' || e.button !== 0) return;
      // React bubbles events from the portalled menu through this tile: a slow tap on a menu
      // item is not a long-press on the tile.
      if (!(e.currentTarget as Node).contains(e.target as Node)) return;
      cancel();
      origin.current = { x: e.clientX, y: e.clientY };
      timer.current = setTimeout(() => {
        timer.current = null;
        fired.current = true;
        onLongPress();
      }, APPS_HOME_LONG_PRESS_MS);
    },
    onPointerMove(e: PointerEvent) {
      const o = origin.current;
      if (!o) return;
      if (Math.hypot(e.clientX - o.x, e.clientY - o.y) > APPS_HOME_LONG_PRESS_SLOP_PX) cancel();
    },
    onPointerUp: endSequence,
    onPointerCancel: endSequence,
    /** A release after the press fired: no click, so no launch and no compat mouse events. */
    onTouchEnd(e: { preventDefault: () => void }) {
      if (fired.current) e.preventDefault();
    },
    /** Belt and braces for a browser that still delivers the click. */
    onClickCapture(e: { preventDefault: () => void; stopPropagation: () => void }) {
      if (!fired.current) return;
      reset();
      e.preventDefault();
      e.stopPropagation();
    },
  };
  return { handlers, reset };
}

export function AppsHomeTile({
  app,
  index = 0,
  canManagePermissions,
  onLaunchExternal,
  onRemove,
}: {
  app: AppsHomeTileModel;
  /** Position in the grid, for the staggered mount animation. */
  index?: number;
  canManagePermissions: boolean;
  /** Records an off-site launch — following the link leaves the SPA, so this is the only chance. */
  onLaunchExternal?: (recent: RecentApp) => void;
  /** "Remove from My apps". */
  onRemove?: (app: AppsHomeTileModel) => void;
}) {
  const [menuOpen, setMenuOpen] = useState(false);
  const openMenu = () => setMenuOpen(true);
  const longPress = useLongPress(openMenu);
  function handleMenuChange(opened: boolean) {
    setMenuOpen(opened);
    // A closed menu ends the long-press: the tile must launch on its next click or Enter.
    if (!opened) longPress.reset();
  }

  function handleKeyDown(e: KeyboardEvent) {
    if (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10')) {
      e.preventDefault();
      openMenu();
    }
  }

  // The primary click LAUNCHES: an in-site link for a page app, a new tab for an off-site
  // one. The link's accessible name is the app's full name (no visible title: it truncated on
  // a phone), and the tooltip shows it on hover or keyboard focus. The ⋮ menu is a sibling of
  // the link, never inside it, so the tile nests no controls.
  const launchBody = (
    <span className={styles.icon}>
      {app.iconFromServer ? <AppIcon app={app} src={app.iconUrl} /> : <LiveAppIcon app={app} />}
      {app.external && (
        <span
          aria-hidden
          data-testid="apps-home-tile-external"
          className={`${styles.external} flex size-5 items-center justify-center rounded-full border border-solid border-gray-3 bg-white text-gray-7 dark:border-dark-4 dark:bg-dark-6 dark:text-dark-0`}
        >
          <IconExternalLink size={12} />
        </span>
      )}
    </span>
  );
  const launch = app.external ? (
    <Anchor
      href={app.launchHref}
      target="_blank"
      rel="noopener noreferrer"
      underline="never"
      c="inherit"
      aria-label={`${app.name} (opens in a new tab)`}
      data-testid="apps-home-tile-launch"
      onClick={() => onLaunchExternal?.(app.recent)}
      className={styles.launch}
    >
      {launchBody}
    </Anchor>
  ) : (
    <Anchor
      component={Link}
      href={app.launchHref}
      underline="never"
      c="inherit"
      aria-label={app.name}
      data-testid="apps-home-tile-launch"
      className={styles.launch}
    >
      {launchBody}
    </Anchor>
  );

  return (
    <div
      data-testid="apps-home-tile"
      data-source={app.source}
      className={styles.tile}
      style={tileIndexStyle(index)}
      onContextMenu={(e) => {
        e.preventDefault();
        openMenu();
      }}
      onKeyDown={handleKeyDown}
      {...longPress.handlers}
    >
      <Tooltip
        label={app.name}
        openDelay={250}
        events={{ hover: true, focus: true, touch: false }}
        disabled={menuOpen}
        withinPortal
      >
        {launch}
      </Tooltip>
      <Menu
        position="bottom-end"
        withinPortal
        returnFocus
        opened={menuOpen}
        onChange={handleMenuChange}
      >
        <Menu.Target>
          <ActionIcon
            variant="default"
            radius="xl"
            size="sm"
            aria-label={`More options for ${app.name}`}
            data-testid="apps-home-tile-menu"
            className={styles.menuButton}
          >
            <IconDotsVertical size={14} />
          </ActionIcon>
        </Menu.Target>
        <Menu.Dropdown>
          <Menu.Label data-testid="apps-home-tile-menu-name" className="max-w-64 truncate">
            {app.name}
          </Menu.Label>
          {canManagePermissions && (
            <Menu.Item
              component={Link}
              href={APPS_HOME_PERMISSIONS_HREF}
              leftSection={<IconShieldLock size={14} />}
              data-testid="apps-home-tile-permissions"
            >
              Manage permissions
            </Menu.Item>
          )}
          <Menu.Item
            component={Link}
            href={getListingDetailHref(app.slug)}
            leftSection={<IconEye size={14} />}
            data-testid="apps-home-tile-store"
          >
            View in store
          </Menu.Item>
          {onRemove && (
            <Menu.Item
              leftSection={<IconEyeOff size={14} />}
              onClick={() => onRemove(app)}
              data-testid="apps-home-tile-remove"
            >
              Remove from My apps
            </Menu.Item>
          )}
        </Menu.Dropdown>
      </Menu>
    </div>
  );
}

/**
 * The store entry: the last tile in the grid, a dashed "+" the size of an icon. It is the one
 * tile with a visible label, because it is not an app and a bare "+" does not say where it goes.
 */
function GetAppsTile({ index }: { index: number }) {
  return (
    <div
      className={styles.tile}
      style={tileIndexStyle(index)}
      data-testid="apps-home-get-apps-tile"
    >
      <Link href={APPS_STORE_HREF} className={styles.launch} data-testid="apps-home-get-apps">
        <span className={`${styles.icon} ${styles.getApps}`} aria-hidden>
          <IconPlus size={28} stroke={1.75} />
        </span>
        <span className={styles.getAppsLabel}>Get apps</span>
      </Link>
    </div>
  );
}

/**
 * The empty home. `all-removed` — the viewer has apps but removed every one — must not claim
 * "No apps yet"; it says what happened and how they come back (`homeEmptyKind`). With nothing
 * else on the page, the store entry is a button here rather than a lone tile.
 */
function EmptyState({
  kind,
  canSeeStore,
}: {
  kind: 'no-apps' | 'all-removed';
  canSeeStore: boolean;
}) {
  return (
    <Paper p="xl" radius="md" withBorder data-testid="apps-home-empty" data-empty-kind={kind}>
      <Stack align="center" gap="sm">
        <IconBuildingStore size={40} stroke={1.5} />
        <Title order={3} ta="center">
          {kind === 'all-removed' ? "You've removed all your apps from this page" : 'No apps yet'}
        </Title>
        <Text c="dimmed" ta="center" maw={480}>
          {kind === 'all-removed'
            ? 'Apps you open again will come back here.'
            : 'Apps you open, connect or buy show up here, so you can get back to them in one click. Find something to try in the store.'}
        </Text>
        {canSeeStore && (
          <Button
            component={Link}
            href={APPS_STORE_HREF}
            leftSection={<IconPlus size={16} />}
            data-testid="apps-home-empty-get-apps"
          >
            Get apps
          </Button>
        )}
      </Stack>
    </Paper>
  );
}

/**
 * The "Removed … from My apps · Undo" bar. Rendered INSIDE the home's always-mounted
 * `role="status"` region (a live region inserted together with its content is not reliably
 * announced). The Undo button takes focus when it appears: the menu item that was focused is
 * gone with its tile, so this is where a keyboard user's focus lands instead of the page body.
 */
function RemovedBar({
  name,
  onUndo,
  onDismiss,
}: {
  name: string;
  onUndo: () => void;
  onDismiss: () => void;
}) {
  const undoRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    undoRef.current?.focus();
  }, [name]);
  return (
    <Paper p="xs" radius="md" withBorder data-testid="apps-home-removed">
      <Group justify="space-between" wrap="nowrap" gap="sm">
        <Text size="sm" lineClamp={1} style={{ minWidth: 0 }}>
          Removed {name} from My apps
        </Text>
        <Group gap={4} wrap="nowrap" style={{ flexShrink: 0 }}>
          <Button
            ref={undoRef}
            size="xs"
            variant="subtle"
            onClick={onUndo}
            aria-label={`Undo removing ${name}`}
            data-testid="apps-home-undo"
          >
            Undo
          </Button>
          <CloseButton size="sm" aria-label="Dismiss" onClick={onDismiss} />
        </Group>
      </Group>
    </Paper>
  );
}

/** Local hide state layered over the server's: an ISO time = hidden, `null` = un-hidden. */
type HiddenOverrides = Record<string, string | null>;

export function AppsHomeBody() {
  const features = useFeatureFlags();
  const currentUser = useCurrentUser();
  const utils = trpc.useUtils();
  const myApps = trpc.appListings.listMyApps.useQuery();
  const hideMutation = trpc.appListings.hideMyApp.useMutation();
  const unhideMutation = trpc.appListings.unhideMyApp.useMutation();
  // "Manage permissions" deep-links to a tab only the slot flag shows, on a page only the
  // activity gate admits. Offer it only where both would render it.
  const canManagePermissions =
    canAccessAppsActivity(features) &&
    isActivityTabVisible('permissions', { canSeeSlotGatedTabs: !!features.appBlocks });
  const canOpenPage = !!features.appBlocksPages;
  // The same predicate as the page's gate, so "Get apps" never leads to a store that 404s.
  const canSeeStore = hasAppsStoreAccess(features);

  // "Recently opened" (client-only, from localStorage), read the way the store used to:
  // SEEDED EMPTY so the server render and the first client render match — reading
  // localStorage during render is a hydration mismatch — and loaded after mount. Keyed by
  // ACCOUNT: the store returns only what the current viewer wrote, and `ownerId` is a dep so
  // an in-SPA sign-in / switch re-reads rather than showing the previous account's apps.
  const ownerId = currentUser?.id ?? null;
  const [recents, setRecents] = useState<RecentApp[]>([]);
  useEffect(() => {
    setRecents(getRecentlyOpenedApps(ownerId));
  }, [ownerId]);
  // Following an off-site link leaves the SPA, so the click is the only chance to record it
  // (an on-site launch is recorded by the run page itself). Moves the app to the front.
  function handleLaunchExternal(recent: RecentApp) {
    setRecents(recordRecentlyOpenedApp(recent, ownerId));
  }

  // ── "Remove from My apps", optimistic ────────────────────────────────────────
  // A removal hides the tile at once (a local override), then persists. On failure the
  // override is dropped, so the grid falls back to the cached server state — which never had
  // the hide — and the tile returns. A failed Undo instead re-applies the hide (see below).
  //
  // Don't refetch while an Undo is offered: the server drops hidden rows from `listMyApps`, so
  // a refetch would evict the row Undo restores. The owed refetch runs once the bar closes.
  const [overrides, setOverrides] = useState<HiddenOverrides>({});
  const [removed, setRemoved] = useState<{ slug: string; name: string; hiddenAt: string } | null>(
    null
  );
  // An Undo waits for its own hide to settle, and a re-remove for the Undo's unhide, so the
  // writes for one slug reach the server in the order they were made.
  const pendingHides = useRef(new Map<string, Promise<unknown>>());
  const pendingUnhides = useRef(new Map<string, Promise<unknown>>());
  // Every hide/unhide still in flight (settled-only, never rejecting); the refetch waits on them.
  const inFlight = useRef(new Set<Promise<unknown>>());
  const refetchOwed = useRef(false);
  const barOpen = useRef(false);
  barOpen.current = removed !== null;

  function track(write: Promise<unknown>) {
    const settled = write.then(
      () => undefined,
      () => undefined
    );
    inFlight.current.add(settled);
    void settled.then(() => inFlight.current.delete(settled));
    refetchOwed.current = true;
    return settled;
  }

  /** Run the owed refetch, unless a bar (an open Undo window) still needs the cached rows. */
  function flushRefetch() {
    if (!refetchOwed.current) return;
    refetchOwed.current = false;
    void Promise.all([...inFlight.current]).then(() => {
      // A removal made while the writes settled reopened a window: wait for that one instead.
      if (barOpen.current) refetchOwed.current = true;
      else void utils.appListings.listMyApps.invalidate();
    });
  }
  const flushRef = useRef(flushRefetch);
  flushRef.current = flushRefetch;

  useEffect(() => {
    if (!removed) flushRef.current();
  }, [removed]);
  // Leaving mid-window still owes the refetch: the cache outlives this page, and the next
  // visit would otherwise show the removed app again. (`invalidate` is not component state.)
  useEffect(
    () => () => {
      barOpen.current = false;
      flushRef.current();
    },
    []
  );

  /** Drop `slug`'s override, but only if it still holds the value this action set. */
  function dropOverride(slug: string, expected: string | null) {
    setOverrides((prev) => {
      if (!(slug in prev) || prev[slug] !== expected) return prev;
      const next = { ...prev };
      delete next[slug];
      return next;
    });
  }

  async function handleRemove(app: AppsHomeTileModel) {
    const optimistic = new Date().toISOString();
    setOverrides((prev) => ({ ...prev, [app.slug]: optimistic }));
    setRemoved({ slug: app.slug, name: app.name, hiddenAt: optimistic });
    // Remove → Undo → remove again before the unhide settles: sent at once, the hide could
    // land first and the unhide after it, leaving the server unhidden under a removed tile.
    const unhide = pendingUnhides.current.get(app.slug);
    const write = unhide
      ? unhide.then(() => hideMutation.mutateAsync({ slug: app.slug }))
      : hideMutation.mutateAsync({ slug: app.slug });
    pendingHides.current.set(app.slug, track(write));
    try {
      await write;
    } catch (error) {
      dropOverride(app.slug, optimistic);
      closeRemovedBar(app.slug);
      showErrorNotification({
        title: `Couldn't remove ${app.name}`,
        error: error instanceof Error ? error : { message: 'Please try again.' },
      });
    }
  }

  async function handleUndo() {
    if (!removed) return;
    const { slug, name, hiddenAt } = removed;
    // No refetch has run, so the row is still cached: clearing the hide puts the tile back
    // at once, in its place.
    setOverrides((prev) => ({ ...prev, [slug]: null }));
    const write = (async () => {
      await pendingHides.current.get(slug);
      return unhideMutation.mutateAsync({ slug });
    })();
    const settled = track(write);
    pendingUnhides.current.set(slug, settled);
    void settled.then(() => {
      if (pendingUnhides.current.get(slug) === settled) pendingUnhides.current.delete(slug);
    });
    // Closing the bar flushes the owed refetch, which waits for this unhide to settle.
    closeRemovedBar();
    try {
      await write;
    } catch (error) {
      // The server still holds the hide. Restore it rather than fall back to the cached
      // state, which predates the hide and would keep showing the app.
      setOverrides((prev) => (prev[slug] === null ? { ...prev, [slug]: hiddenAt } : prev));
      showErrorNotification({
        title: `Couldn't restore ${name}`,
        error: error instanceof Error ? error : { message: 'Please try again.' },
      });
    }
  }

  // The bar's auto-dismiss PAUSES while the pointer is over it or focus is inside it (a timed
  // control must not vanish under the user), and restarts in full when they leave. Focus lands
  // on Undo when the bar appears, so a keyboard user's bar stays until they move on.
  const statusRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const [barHovered, setBarHovered] = useState(false);
  const [barFocused, setBarFocused] = useState(false);
  const barPaused = barHovered || barFocused;
  // Set when the bar closes with focus inside it, so focus goes back into the grid rather
  // than falling to <body> with the unmounted button. (The page title belongs to the layout,
  // `AppsPageLayout`'s `title`, so this body has no heading of its own to focus.)
  const refocusBody = useRef(false);

  /**
   * Close the bar (only if it is showing `onlyFor`, when given); if focus was inside it, hand
   * focus back to the body once it is gone (`focusBody`). The ref write in the updater is idempotent, so a
   * double-invoked updater is harmless.
   */
  function closeRemovedBar(onlyFor?: string) {
    const active = typeof document === 'undefined' ? null : document.activeElement;
    const focusInside = !!active && !!statusRef.current?.contains(active);
    setRemoved((prev) => {
      if (!prev || (onlyFor !== undefined && prev.slug !== onlyFor)) return prev;
      if (focusInside) refocusBody.current = true;
      return null;
    });
  }

  useEffect(() => {
    if (removed) return;
    setBarHovered(false);
    setBarFocused(false);
    if (refocusBody.current) {
      refocusBody.current = false;
      focusBody();
    }
  }, [removed]);

  /**
   * Where focus goes when the removal bar closes under it: the first app tile, else the store
   * entry (grid tile or empty-state button), else the body itself (`tabIndex={-1}`).
   */
  function focusBody() {
    const root = bodyRef.current;
    if (!root) return;
    const target = root.querySelector<HTMLElement>(
      '[data-testid="apps-home-tile-launch"], [data-testid="apps-home-get-apps"], [data-testid="apps-home-empty-get-apps"]'
    );
    (target ?? root).focus();
  }

  useEffect(() => {
    if (!removed || barPaused) return;
    const timer = setTimeout(() => setRemoved(null), APPS_HOME_UNDO_MS);
    return () => clearTimeout(timer);
  }, [removed, barPaused]);

  const serverHidden = myApps.data?.hidden;
  const hidden = useMemo(() => {
    const merged: Record<string, string> = { ...(serverHidden ?? {}) };
    for (const [slug, value] of Object.entries(overrides)) {
      if (value === null) delete merged[slug];
      else merged[slug] = value;
    }
    return merged;
  }, [serverHidden, overrides]);

  const tiles = useMemo(
    () =>
      mergeHomeApps({
        server: myApps.data?.apps ?? [],
        recents,
        canOpenPage,
        hidden,
        removedSlugsByListingId: myApps.data?.removedSlugsByListingId,
      }),
    [myApps.data?.apps, myApps.data?.removedSlugsByListingId, recents, canOpenPage, hidden]
  );

  return (
    <div ref={bodyRef} tabIndex={-1} className="outline-none">
      {/* Always mounted, empty when idle, so the removal message is announced. It sits outside
          the content stack and spaces itself only while the bar shows, so the idle (empty)
          region adds no gap above the grid. */}
      <div
        ref={statusRef}
        role="status"
        data-testid="apps-home-removed-status"
        style={{ marginBottom: removed ? 'var(--mantine-spacing-lg)' : 0 }}
        onMouseEnter={() => setBarHovered(true)}
        onMouseLeave={() => setBarHovered(false)}
        onFocus={() => setBarFocused(true)}
        onBlur={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setBarFocused(false);
        }}
      >
        {removed && (
          <RemovedBar
            name={removed.name}
            onUndo={() => void handleUndo()}
            onDismiss={() => closeRemovedBar()}
          />
        )}
      </div>

      <Stack gap="lg">
        {myApps.isError && (
          <Paper p="lg" radius="md" withBorder data-testid="apps-home-error">
            <Stack gap="xs" align="flex-start">
              <Text>We couldn&apos;t load all of your apps.</Text>
              <Button variant="default" size="xs" onClick={() => void myApps.refetch()}>
                Try again
              </Button>
            </Stack>
          </Paper>
        )}

        {myApps.isLoading ? (
          <TileGrid testId="apps-home-skeleton">
            {Array.from({ length: APPS_HOME_SKELETON_TILES }, (_, i) => (
              <Skeleton key={i} radius="22%" className={styles.skeleton} />
            ))}
            {/* The store stays one tap away while the list loads. */}
            {canSeeStore && <GetAppsTile index={0} />}
          </TileGrid>
        ) : tiles.length === 0 ? (
          // Empty only when BOTH sources are: nothing from the server AND no local recents.
          // A failed load with nothing to show still offers the store.
          myApps.isError ? (
            canSeeStore ? (
              <TileGrid testId="apps-home-grid">
                <GetAppsTile index={0} />
              </TileGrid>
            ) : null
          ) : (
            <EmptyState
              canSeeStore={canSeeStore}
              kind={homeEmptyKind({
                server: myApps.data?.apps ?? [],
                recents,
                canOpenPage,
                hidden,
                removedSlugsByListingId: myApps.data?.removedSlugsByListingId,
                removedCount: myApps.data?.removedCount,
              })}
            />
          )
        ) : (
          <TileGrid testId="apps-home-grid">
            {tiles.map((app, index) => (
              <AppsHomeTile
                key={app.key}
                app={app}
                index={index}
                canManagePermissions={canManagePermissions}
                onLaunchExternal={handleLaunchExternal}
                onRemove={(a) => void handleRemove(a)}
              />
            ))}
            {canSeeStore && <GetAppsTile index={tiles.length} />}
          </TileGrid>
        )}
      </Stack>
    </div>
  );
}
