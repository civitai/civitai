import { useEffect, useRef, useState, type ReactNode } from 'react';
import { ActionIcon, Alert, Button, Center, Group, Loader, Stack, Text } from '@mantine/core';
import { IconInfoCircle, IconPlayerPlay, IconRefresh } from '@tabler/icons-react';
import { useQuery } from '@tanstack/react-query';
import { Popover } from '~/components/MantineOverlays';
import { DevTunnelBlockHost } from '~/components/AppBlocks/DevTunnelBlockHost';
import { DevTunnelDnsGate } from '~/components/AppBlocks/DevTunnelDnsGate';
import { useIframeAwareMenu } from '~/components/AppBlocks/useIframeAwareMenu';
import {
  fetchPreviewEntryUrl,
  fetchPreviewFrame,
  PreviewGoneError,
} from '~/components/Apps/AppAssistant/previewFrame';
import type {
  SandboxDevServerStatus,
  SandboxTunnelStatus,
} from '~/components/Apps/AppAssistant/previewTunnelStatus';
import type { PreviewSession } from '~/components/Apps/AppAssistant/previewTools';

function EmptyState({ children }: { children: React.ReactNode }) {
  return (
    <Center className="h-full p-6">
      <Text size="sm" c="dimmed" ta="center" maw={360}>
        {children}
      </Text>
    </Center>
  );
}

/** The server runner's Restart preview, as the workspace offers it for the open app. */
export interface PreviewRestart {
  onRestart: () => void;
  pending: boolean;
  /** Why the last restart failed, in words for the user. */
  error: string | null;
}

/**
 * How often a shown preview on the server runner is checked for still being live (and again when
 * the tab comes back into view): civitai reaps an idle tunnel, and a frame already loaded never
 * notices its host is gone.
 */
export const PREVIEW_LIVE_CHECK_MS = 60_000;

/** What the pane says when no preview of the open app is live (after a reload, say). */
export const NO_LIVE_PREVIEW = 'The live preview isn’t running.';
/** …and when the app's frame would not load. */
export const PREVIEW_NOT_LOADING = 'The preview isn’t loading.';
/** The preview notes (`PreviewNotes`): a new preview's first load is slow… */
export const PREVIEW_FIRST_LOAD = 'New previews can take a minute to appear.';
/** …and what the app saves there does not last. */
export const PREVIEW_DATA_RESETS = 'Data saved in the preview resets when it reloads.';

/**
 * Phones get 44px targets; the side-by-side layout (`md`, as the workspace's panes) the bar's own
 * resting size. Unlayered utilities, so they win over Mantine's `--ai-size`.
 */
const TOOLBAR_TARGET = 'min-h-11 min-w-11 md:min-h-7 md:min-w-7';

/**
 * The preview's notes, behind an info button: they used to be a row of their own over the frame.
 * Over the app's cross-origin frame, so `useIframeAwareMenu` closes it on a click into the app.
 */
function PreviewNotes() {
  const menu = useIframeAwareMenu();
  return (
    <Popover
      opened={menu.opened}
      onChange={menu.onChange}
      position="bottom-end"
      width="min(320px, calc(100vw - 32px))"
      shadow="md"
      withinPortal
    >
      <Popover.Target>
        <ActionIcon
          variant="subtle"
          color="gray"
          size="md"
          className={TOOLBAR_TARGET}
          aria-label="About the preview"
          onClick={() => menu.onChange(!menu.opened)}
        >
          <IconInfoCircle size={16} />
        </ActionIcon>
      </Popover.Target>
      <Popover.Dropdown p="sm">
        <Stack gap={4} data-testid="preview-notes">
          <Text size="xs">{PREVIEW_FIRST_LOAD}</Text>
          {/* The SDK keeps a preview's `app.storage` in memory in this tab (`local-preview`). */}
          <Text size="xs">{PREVIEW_DATA_RESETS}</Text>
        </Stack>
      </Popover.Dropdown>
    </Popover>
  );
}

function RestartPreview({ restart, reason }: { restart: PreviewRestart; reason: string }) {
  return (
    <Stack gap="xs" align="center" p="md" data-testid="preview-restart">
      <Text size="sm" c="dimmed" ta="center">
        {reason}
      </Text>
      <Button
        size="compact-sm"
        variant="light"
        className="min-h-11"
        leftSection={<IconPlayerPlay size={14} />}
        loading={restart.pending}
        onClick={restart.onRestart}
      >
        Restart preview
      </Button>
      {restart.error && (
        <Alert color="yellow" variant="light" role="alert">
          {restart.error}
        </Alert>
      )}
    </Stack>
  );
}

/** Sets `flag` while it is mounted: where the frame's host shows a fallback the pane hands it. */
function WhileShown({ flag }: { flag: { current: boolean } }) {
  useEffect(() => {
    flag.current = true;
    return () => {
      flag.current = false;
    };
  }, [flag]);
  return null;
}

export function AppAssistantPreview({
  canPreview,
  session,
  restart,
  liveCheckMs = PREVIEW_LIVE_CHECK_MS,
  tunnelStatus,
  devServerStatus,
  devServerUp = 0,
  onDirectFrame,
  toolbarExtra,
}: {
  canPreview: boolean;
  session: PreviewSession | null;
  /** On the server runner: the pane offers it when no preview is live, or the app will not load. */
  restart?: PreviewRestart;
  /** How often a shown preview is checked for still being live (`PREVIEW_LIVE_CHECK_MS`). */
  liveCheckMs?: number;
  /**
   * Asks the open app's sandbox whether its tunnel is up (`fetchSandboxTunnelStatus`); `null` when it
   * would not say. Given, a check made when the tab comes back into view asks it too.
   */
  tunnelStatus?: () => Promise<SandboxTunnelStatus | null>;
  /**
   * Asks the open app's sandbox whether its dev server is up (`fetchSandboxDevServerStatus`); `null`
   * when it would not say. Asked in place of `tunnelStatus` for a direct preview (the frame's
   * `transport: 'direct'`), which has no tunnel: its sandbox side is the dev server itself.
   */
  devServerStatus?: () => Promise<SandboxDevServerStatus | null>;
  /** Counts the times the open app's dev server came back up (`devServerUpOf`). */
  devServerUp?: number;
  /**
   * The frame fetched for `session` is a direct preview, while the session still names a host: a
   * direct preview's session host is a bearer credential, which the caller must not keep.
   */
  onDirectFrame?: (session: PreviewSession) => void;
  /** The workspace's own controls for the preview's toolbar, after Reload (the app activity). */
  toolbarExtra?: ReactNode;
}) {
  const frame = useQuery({
    // A new start (the page's own tunnel id, or the runner's next start) fetches a fresh frame.
    queryKey: ['app-assistant', 'preview', session?.blockId, session?.sessionId, session?.view],
    queryFn: () => fetchPreviewFrame((session as PreviewSession).blockId),
    enabled: !!session,
    // The entry token in `iframeSrc` is short-lived and used once, on load; never reuse an old one.
    staleTime: Infinity,
    gcTime: 0,
    retry: false,
  });
  const direct = !!frame.data && 'transport' in frame.data && frame.data.transport === 'direct';
  const onDirectFrameRef = useRef(onDirectFrame);
  onDirectFrameRef.current = onDirectFrame;
  useEffect(() => {
    if (direct && session?.host) onDirectFrameRef.current?.(session);
  }, [direct, session]);
  // The frame reached its host's terminal fallback (never ready, its token failed, a fatal error).
  const [failed, setFailed] = useState(false);
  useEffect(() => setFailed(false), [frame.data]);
  // The host shows its own sign-in failure (`tokenErrorFallback`) without reporting it.
  const tokenFailed = useRef(false);
  // A new `devServerUp` reloads a failed frame, as Reload does. A frame that loads is left alone: a
  // reload resets the data the app saved in it. Only a count above the last one seen is new, so one
  // counted before the frame failed reloads nothing.
  const seenUp = useRef(devServerUp);
  useEffect(() => {
    const up = devServerUp > seenUp.current;
    seenUp.current = devServerUp;
    if (up && (failed || tokenFailed.current)) void frame.refetch();
  }, [devServerUp, failed, frame]);
  // Whether the next check asks the sandbox too (see `live`): on the first check of a page, after
  // the tab comes back into view, and after the user works in the pane (whose keep-awake already
  // sends the sandbox a request then, so asking adds nothing to its idle clock).
  const askSandbox = useRef(true);
  // The preview (`view`) the sandbox said was down: that answer stands for it, whatever civitai says.
  const sandboxDownView = useRef<string | null>(null);
  useEffect(() => {
    const onVisibility = () => {
      if (document.visibilityState === 'visible') askSandbox.current = true;
    };
    // On `document`, so it runs before react-query's own refetch on the same event (on `window`).
    document.addEventListener('visibilitychange', onVisibility);
    return () => document.removeEventListener('visibilitychange', onVisibility);
  }, []);
  // On the server runner, while the frame is up: whether the preview is still live. Down when civitai
  // has no live tunnel for it (`PreviewGoneError`), or when the app's sandbox says its tunnel is not
  // running, or runs to another host than civitai's. A direct preview has no tunnel: its sandbox is
  // asked whether its dev server runs instead, and there is no host to compare (the session host is
  // civitai's alone). The check is sent as `check=1`, so it never counts as preview activity. A
  // sandbox's "down" stands for that preview, as civitai lists a session until its idle expiry.
  // civitai is asked every `liveCheckMs` and when the tab comes back into view; the sandbox only on
  // the occasions above, because every request to it counts as activity and a visible tab nobody
  // works in must still let the app pause. Any other failure, and a sandbox that does not answer
  // (`null`: a timeout, an error status), leaves the preview shown: an unreachable sandbox says
  // nothing about the preview, and showing a live preview as stopped would be the worse mistake.
  // Each preview (`view`) is checked afresh, so an old answer never ends a new one.
  const live = useQuery({
    queryKey: [
      'app-assistant',
      'preview-live',
      session?.blockId,
      session?.sessionId,
      session?.view,
    ],
    queryFn: async () => {
      const { blockId, sessionId, view: shownView } = session as PreviewSession;
      const view = `${blockId}\n${sessionId}\n${shownView}`;
      if (sandboxDownView.current === view) return false;
      let shown;
      try {
        shown = await fetchPreviewFrame((session as PreviewSession).blockId, undefined, {
          check: true,
        });
      } catch (error) {
        if (error instanceof PreviewGoneError) return false;
        throw error;
      }
      if ('transport' in shown && shown.transport === 'direct') {
        if (!devServerStatus || !askSandbox.current) return true;
        askSandbox.current = false;
        const devServer = await devServerStatus().catch(() => null);
        if (!devServer || devServer.running) return true;
        sandboxDownView.current = view;
        return false;
      }
      if (!tunnelStatus || !askSandbox.current) return true;
      askSandbox.current = false;
      const sandbox = await tunnelStatus().catch(() => null);
      if (!sandbox) return true;
      const host = 'host' in shown ? shown.host : null;
      if (sandbox.running && !(host && sandbox.host && sandbox.host !== host)) return true;
      sandboxDownView.current = view;
      return false;
    },
    enabled: !!session && !!restart && !!frame.data,
    // The frame's own fetch just said it is live.
    initialData: true,
    staleTime: liveCheckMs,
    refetchInterval: liveCheckMs,
    refetchOnWindowFocus: true,
    gcTime: 0,
    retry: false,
  });
  // A direct preview's sandbox side is its dev server, which the assistant restarts while it builds:
  // one that came back up (`devServerUp`) ends a "down" the sandbox gave meanwhile, so the preview
  // shows again with no click. A tunnel's "down" is about its tunnel and still stands.
  const seenUpDirect = useRef(devServerUp);
  useEffect(() => {
    const up = devServerUp > seenUpDirect.current;
    seenUpDirect.current = devServerUp;
    if (!up || !sandboxDownView.current) return;
    if (!direct) return;
    sandboxDownView.current = null;
    void live.refetch();
  }, [devServerUp, direct, live]);
  const gone = !!restart && live.data === false;

  if (!canPreview)
    return (
      <EmptyState>
        Live preview isn’t enabled for your account yet. The assistant can still build and test your
        app.
      </EmptyState>
    );
  if ((!session || gone) && restart)
    return (
      <Center className="h-full">
        <RestartPreview restart={restart} reason={NO_LIVE_PREVIEW} />
      </Center>
    );
  // The workspace shows the pane only with a preview, or with Restart preview for one that went.
  if (!session) return null;

  // The preview's controls. They sit in the app's chrome bar (`chromeActions`), so the frame gets
  // every row the pane has; while no bar is up (loading, an error, a host not resolvable yet) they
  // take a slim row of their own, so Reload is always there.
  const actions = (
    <Group gap={2} wrap="nowrap" className="shrink-0" data-testid="preview-actions">
      <PreviewNotes />
      <ActionIcon
        variant="subtle"
        color="gray"
        size="md"
        className={TOOLBAR_TARGET}
        aria-label="Reload preview"
        loading={frame.isFetching}
        onClick={() => frame.refetch()}
      >
        <IconRefresh size={16} />
      </ActionIcon>
      {toolbarExtra}
    </Group>
  );
  const actionsRow = (
    <Group justify="flex-end" px={4} wrap="nowrap" className="shrink-0">
      {actions}
    </Group>
  );
  const hostShown =
    !frame.isLoading && !frame.error && !!frame.data && !('preparing' in frame.data);

  return (
    <div
      className="flex h-full min-h-0 flex-col"
      onPointerDownCapture={() => (askSandbox.current = true)}
      onFocusCapture={() => (askSandbox.current = true)}
    >
      {!hostShown && actionsRow}
      {restart && failed && <RestartPreview restart={restart} reason={PREVIEW_NOT_LOADING} />}
      {/* 🔴 `overflow-y-auto` CONTAINS THE FRAME. The page host never shrinks below its floor
          (`FILL_MIN_HEIGHT_PX`); in a shorter pane it overflowed this box, and its frame wrapper is
          positioned, so it painted OVER the row below it and the pane clipped the rest. Here the
          overflow scrolls inside this box instead. */}
      <div
        className="flex min-h-0 flex-1 flex-col overflow-y-auto"
        data-testid="preview-frame-region"
      >
        {frame.isLoading ? (
          <Center className="h-full">
            <Loader size="sm" />
          </Center>
        ) : frame.error || !frame.data ? (
          <Stack p="md">
            <Alert color="yellow" variant="light">
              {frame.error instanceof Error ? frame.error.message : 'The preview is unavailable'}
            </Alert>
            {restart && <RestartPreview restart={restart} reason={NO_LIVE_PREVIEW} />}
          </Stack>
        ) : 'preparing' in frame.data ? (
          <DevTunnelDnsGate blockId={session.blockId} onSettled={() => frame.refetch()} />
        ) : (
          <DevTunnelBlockHost
            onFallbackChange={(reason) => setFailed(!!reason)}
            // Each fetch of the frame is a fresh mount, so the host re-runs its handshake. Keyed on
            // the fetch, not only the URL: a direct preview's URL is the same for its whole session,
            // and a tunnel's entry URL repeats for fetches within the same second.
            key={`${frame.data.iframeSrc}\n${frame.dataUpdatedAt}`}
            {...frame.data}
            fit="fill"
            // The app reloaded itself (Vite live reload): the Reload button's own path. Not
            // `cancelRefetch`, so reports arriving mid-fetch join it rather than restart it.
            onGuestReloaded={() => void frame.refetch({ cancelRefetch: false })}
            // The frame's Retry: the same signed-URL fetch, but handed to the host rather than to
            // this query, so the host keeps its mount (and its bounded auto-retry budget) and only
            // the frame reloads — on a URL whose entry token has not expired.
            refreshEntryUrl={() => fetchPreviewEntryUrl(session.blockId)}
            chromeActions={actions}
            tokenErrorFallback={
              <Stack p="md">
                {actionsRow}
                <WhileShown flag={tokenFailed} />
                <Alert color="red" variant="light">
                  The preview couldn’t sign in to your app. Reload, or ask the assistant to restart
                  the preview.
                </Alert>
                {restart && <RestartPreview restart={restart} reason={PREVIEW_NOT_LOADING} />}
              </Stack>
            }
          />
        )}
      </div>
    </div>
  );
}
