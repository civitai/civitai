import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import {
  Alert,
  Button,
  Center,
  Divider,
  Group,
  Loader,
  Paper,
  SegmentedControl,
  Stack,
  Text,
  Title,
  UnstyledButton,
} from '@mantine/core';
import { Popover } from '~/components/MantineOverlays';
import { IconLayoutList, IconSelector } from '@tabler/icons-react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useMediaQuery } from '@mantine/hooks';
import clsx from 'clsx';
import Link from 'next/link';
import type {
  BeforeSendDetail,
  ChatMcpServer,
  ChatToolResult,
  CivitaiChat,
  QueuedMessage,
  ReplyResumeDetail,
} from '@civitai/components-chat/civitai-chat';
import { AppAssistantChat } from '~/components/Apps/AppAssistant/AppAssistantChat';
import { AppAssistantPreview } from '~/components/Apps/AppAssistant/AppAssistantPreview';
import { AppActivityBadge } from '~/components/Apps/AppAssistant/AppActivityBadge';
import { createPageActivityTools } from '~/components/Apps/AppAssistant/appActivity';
import { fetchSandboxAppBuilt } from '~/components/Apps/AppAssistant/sandboxAppBuilt';
import {
  AppExportError,
  EXPORT_FAILED,
  EXPORT_GONE,
  EXPORT_NOTE,
  exportAppZip,
  exportFileName,
  saveBlob,
} from '~/components/Apps/AppAssistant/appExport';
import type { HeldSubmit, PreparedSubmit } from '~/components/Apps/AppAssistant/assistantSubmit';
import {
  LISTING_FOLLOW_UP_MESSAGE,
  heldSubmitAfterSend,
  sendAsUser,
  sendForReview,
  submitBundleFromExport,
  submittedListingFrom,
} from '~/components/Apps/AppAssistant/assistantSubmit';
import { setFeedbackStatusVia } from '~/components/Apps/AppAssistant/assistantFeedback';
import {
  SANDBOX_RESULT_LIMIT,
  SANDBOX_SERVER_LABEL,
  WAKE_APP,
  WakeSeedError,
  LISTING_UNREADABLE,
  assistantListingAnswerOf,
  listingOfAnswer,
  chosenAppOf,
  createAppFeedbackSource,
  createSourceSaveScheduler,
  limitCardOf,
  listingManifestTextOf,
  manifestResubmitSource,
  ownVersionInReview,
  safeOldest,
  sleepingNotLive,
  startOrWakeApp,
  type ListingManifestText,
  type SubmittedListing,
  type WakeResult,
} from '@civitai/app-assistant';
import { saveAppSource } from '~/components/Apps/AppAssistant/appSourceSave';
import { appChatOf, appOfChat, rememberAppChat } from '~/components/Apps/AppAssistant/appChats';
import { isAppBlockId } from '~/components/Apps/AppAssistant/appKey';
import { mostRecentApp } from '~/components/Apps/AppAssistant/appLifecycle';
import {
  CREATE_APP,
  NO_APP_REFUSAL,
  createAppTools,
  isKeepLimitResult,
} from '~/components/Apps/AppAssistant/appTools';
import {
  SANDBOX_SERVER_ID,
  SET_CHECKLIST,
  createAssistantGate,
} from '~/components/Apps/AppAssistant/assistantGate';
import { useFillScrollParent } from '~/components/Apps/AppAssistant/useFillScrollParent';
import { useChatDock } from '~/components/Apps/AppAssistant/useChatDock';
import { useLatestReply } from '~/components/Apps/AppAssistant/useLatestReply';
import { DockedChatBar } from '~/components/Apps/AppAssistant/DockedChatBar';
import { useAppsHeaderSlot } from '~/components/Apps/appsHeaderSlot';
import { buildAssistantInstructions } from '~/components/Apps/AppAssistant/assistantInstructions';
import { APP_ASSISTANT_SUBAGENTS } from '~/components/Apps/AppAssistant/assistantSubagents';
import {
  AssistantTokenError,
  createAssistantTokenProvider,
} from '~/components/Apps/AppAssistant/assistantToken';
import {
  chatTokenOrchestration,
  createBrowserCoverDeps,
} from '~/components/Apps/AppAssistant/coverArt';
import { FreeUpSlotCard } from '~/components/Apps/AppAssistant/FreeUpSlotCard';
import { createBrowserListingMediaDeps } from '~/components/Apps/AppAssistant/listingMedia';
import { useCFImageUpload } from '~/hooks/useCFImageUpload';
import { lineageOf, rememberLineage } from '~/components/Apps/AppAssistant/sleepLineage';
import { openConfirm } from '~/components/Dialog/Common/ConfirmDialog';
import {
  WORK_RESET_CONFIRM_LABEL,
  workResetConfirmMessage,
  workResetConfirmTitle,
} from '~/shared/constants/app-work.constants';
import {
  AppActionError,
  SleepingAppRow,
  SleepingLimitCard,
} from '~/components/Apps/AppAssistant/SleepingApps';
import { PausedAppNotice } from '~/components/Apps/AppAssistant/PausedAppNotice';
import type { PreviewSession } from '~/components/Apps/AppAssistant/previewTools';
import {
  createPreviewTools,
  devServerUpOf,
  runnerPreviewAction,
} from '~/components/Apps/AppAssistant/previewTools';
import { fetchPreviewFrame } from '~/components/Apps/AppAssistant/previewFrame';
import { pingSandbox, usePreviewKeepAlive } from '~/components/Apps/AppAssistant/previewKeepAlive';
import {
  fetchSandboxDevServerStatus,
  fetchSandboxTunnelStatus,
} from '~/components/Apps/AppAssistant/previewTunnelStatus';
import {
  sandboxManifestFiles,
  versionInReviewOf,
  type ManifestFiles,
} from '~/components/Apps/AppAssistant/assistantListingText';
import {
  RESTART_PREVIEW_FAILED,
  appAssistantRemoteRunnerFor,
  createRunnerCredentials,
  restartRunnerPreview,
} from '~/components/Apps/AppAssistant/remoteRunner';
import type { Sandbox } from '~/components/Apps/AppAssistant/sandboxClient';
import {
  SandboxApiError,
  createSandboxClient,
  isRunningLimit,
  isSandboxServiceUrl,
} from '~/components/Apps/AppAssistant/sandboxClient';
import { useSandboxes } from '~/components/Apps/AppAssistant/useSandboxes';
import {
  APP_STATUS,
  AppError,
  appsError,
  confirmDeleteApp,
  runningOtherApp,
  YourAppsList,
} from '~/components/Apps/AppAssistant/YourApps';
import {
  ForkSetupCard,
  ForkStatus,
  useAppFork,
} from '~/components/Apps/AppAssistant/AppAssistantFork';
import {
  useAppWork,
  WorkArrivalCard,
  WorkStatus,
} from '~/components/Apps/AppAssistant/AppAssistantWork';
import { APP_ASSISTANT_DAILY_BUZZ_CAP } from '~/shared/constants/app-assistant.constants';
import { showErrorNotification, showSuccessNotification } from '~/utils/notifications';
import { FORK_SETUP_MESSAGE } from '~/shared/constants/app-fork.constants';
import { numberWithCommas } from '~/utils/number-helpers';
import { trpc, trpcVanilla } from '~/utils/trpc';
import { breakpoints } from '~/utils/tailwind';
import classes from './AppAssistant.module.scss';

const NO_MCP_SERVERS: ChatMcpServer[] = [];
/** The app's tools are added only once it runs, so a message sent before then would go without them. */
export const APP_STARTING_HOLD = 'Your app is starting…';

/** How long the page keeps its record of a held message: the chat's own `QUEUE_TIMEOUT_MS` (3 minutes). */
export const HELD_RECORD_MS = 3 * 60_000;

/** No Restart preview in progress, and none failed. */
const IDLE_RESTART = { pending: false, error: null } as const;

/** The held submit (`submittedRef`), while it is `app`'s: a submit of another app is told to no reply. */
function openAppSubmit(
  held: { listing: SubmittedListing } | null,
  app: string | null | undefined
): SubmittedListing | null {
  return held && held.listing.app === app ? held.listing : null;
}

function EnableCard({
  onEnable,
  pending,
  error,
}: {
  onEnable: () => void;
  pending: boolean;
  error: unknown;
}) {
  return (
    <Center className="py-10">
      <Paper withBorder radius="md" p="xl" maw={520}>
        <Stack gap="sm">
          <Title order={3}>Turn on App Assistant</Title>
          <Text size="sm">
            Describe an app in your own words and the assistant builds it for you, in a private
            workspace of your own. It can make images and other media for your app with your Buzz,
            up to {numberWithCommas(APP_ASSISTANT_DAILY_BUZZ_CAP)} Buzz a day. You can change that
            limit or turn the assistant off at any time under connected apps in your account
            settings.
          </Text>
          {!!error && (
            <Alert color="red" variant="light">
              {error instanceof Error ? error.message : 'App Assistant could not be turned on.'}
            </Alert>
          )}
          <Group justify="flex-end">
            <Button onClick={onEnable} loading={pending} className="min-h-11">
              Turn on App Assistant
            </Button>
          </Group>
        </Stack>
      </Paper>
    </Center>
  );
}

/**
 * How long the app has to run when a failed reply is asked for again (Retry, or the chat by itself),
 * and the chat as long again to take the ask once it does; past that the ask is given up. On purpose
 * the same 3 minutes as a held message's wait (`HELD_RECORD_MS`), but its own constant: it bounds the
 * page's own ask, which the chat knows nothing of.
 */
export const RESUME_ASK_TIMEOUT_MS = 3 * 60_000;

/**
 * While the open app starts, the page asks for its apps this often itself, whatever the list's own
 * polling does (a stalled poll once left the page on "Starting…" long after the app ran).
 */
export const APP_START_POLL_MS = 3_000;
/** How often the lists are read while an app the user put to sleep is being archived. */
const GOING_TO_SLEEP_POLL_MS = 5_000;
/** How long after the page starts a new chat its own focus of the message box is undone (docked). */
const NEW_CHAT_FOCUS_MS = 1_000;
/** How long the page keeps asking before it says the start is taking long and offers Check again. */
export const APP_START_TIMEOUT_MS = 5 * 60_000;

/** How long the page waits for its app list when the chat asks for a failed reply by itself. */
export const APP_LIST_REFRESH_TIMEOUT_MS = 10_000;

type RetryChat = Pick<
  CivitaiChat,
  'canSend' | 'retryReply' | 'updateComplete' | 'addEventListener' | 'removeEventListener'
>;

/**
 * Asks the chat for its failed reply again (`retryReply()`), once, as soon as it can send: tools just
 * handed to it start listing in its next update, and `canSend` reads true until then, so this waits for
 * that update first. Asks nothing once `signal` aborts or the chat goes; whether it asked.
 */
export async function retryWhenReady(
  chatRef: { current: RetryChat | null },
  signal: AbortSignal
): Promise<boolean> {
  const chat = chatRef.current;
  if (!chat || signal.aborted) return false;
  let woken = false;
  let resume: (() => void) | undefined;
  const wake = () => {
    woken = true;
    resume?.();
  };
  chat.addEventListener('can-send-change', wake);
  signal.addEventListener('abort', wake);
  try {
    await chat.updateComplete;
    while (!signal.aborted && chatRef.current === chat) {
      woken = false;
      if (chat.canSend) return await chat.retryReply();
      if (!woken) await new Promise<void>((resolve) => (resume = resolve));
      resume = undefined;
    }
    return false;
  } finally {
    chat.removeEventListener('can-send-change', wake);
    signal.removeEventListener('abort', wake);
  }
}

/**
 * App hibernate: civitai's seed for waking one of the signed-in user's sleeping apps, its one-time
 * wake ticket included. A refusal becomes a `WakeSeedError` the wake can tell apart.
 */
async function fetchWakeSeed(app: string) {
  try {
    return await trpcVanilla.appHibernation.getWakeSeed.mutate({ app });
  } catch (error) {
    const code = (error as { data?: { code?: unknown } } | null)?.data?.code;
    throw new WakeSeedError(
      error instanceof Error ? error.message : 'No wake seed',
      code === 'NOT_FOUND' ? 'not_found' : code === 'CONFLICT' ? 'changed' : 'unavailable'
    );
  }
}

/** App hibernate: the user's sleeping records as civitai has them NOW; `null` when unreadable. */
async function readSleepingNow() {
  try {
    return await trpcVanilla.appHibernation.listMine.query();
  } catch {
    return null;
  }
}

/** The app switcher chip's status dot, per state, beside `APP_STATUS`'s words for it. */
const STATUS_DOT: Record<Sandbox['state'], string> = {
  running: 'bg-green-6',
  starting: 'bg-yellow-6',
  suspended: 'bg-gray-6',
  seed_lost: 'bg-red-6',
};

export function AppAssistantWorkspace({
  canPreview,
  sandboxUrl,
  subagents = false,
  remoteRunner = false,
  userId = null,
  hibernate = false,
  workOnApp = false,
  allBuildsHref,
}: {
  canPreview: boolean;
  /** The hosted sandbox service's base URL, from the server; null when not configured. */
  sandboxUrl: string | null;
  /** The assistant may start read-only subagents. */
  subagents?: boolean;
  /**
   * Replies run on the server runner (`appAssistantRemoteRunner`), so they keep going while the user
   * is away. Off, they run in the browser exactly as before.
   */
  remoteRunner?: boolean;
  userId?: number | null;
  /**
   * App hibernate (the `app-hibernate` flag): sleeping apps in the list with Wake, Put to sleep in
   * an app's menu, and the assistant's `list_apps` and `wake_app`. Off, none of it is read or shown.
   */
  hibernate?: boolean;
  /**
   * "Work on this app" (the `app-blocks-work-on-app` flag): an arrival on `?work=<slug>` opens the
   * app's team copy (`AppAssistantWork`). Off, `?work=` is ignored.
   */
  workOnApp?: boolean;
  /**
   * Where the viewer's full app list lives (the build page's `?view=apps`), for an author. Set, the
   * app switcher always shows and its list ends with an "All builds" link there; it is the only
   * route to that list from the assistant view.
   */
  allBuildsHref?: string;
}) {
  // A revoke surfaces as `consent_required` on the next mint, for any purpose; show the turn-on card
  // rather than leaving every call failing.
  const [revoked, setRevoked] = useState(false);
  const tokens = useMemo(
    () => createAssistantTokenProvider({ onConsentRequired: () => setRevoked(true) }),
    []
  );
  // Whether the user has turned the assistant on: the sandbox token mints only against their consent.
  const access = useQuery({
    queryKey: ['app-assistant', 'access'],
    queryFn: () => tokens.getToken({ purpose: 'sandbox' }),
    enabled: !!sandboxUrl,
    retry: false,
    staleTime: Infinity,
  });
  const enable = useMutation({
    mutationFn: () => tokens.enable(),
    onSuccess: () => {
      setRevoked(false);
      void access.refetch();
    },
  });
  const sandboxClient = useMemo(
    () =>
      sandboxUrl && access.isSuccess && !revoked
        ? createSandboxClient({
            baseUrl: sandboxUrl,
            getToken: (opts) => tokens.getToken({ ...opts, purpose: 'sandbox' }),
          })
        : null,
    [sandboxUrl, tokens, access.isSuccess, revoked]
  );
  const sandboxes = useSandboxes(sandboxClient);
  const apps = sandboxes.list.data ?? [];
  const sleepingList = trpc.appHibernation.listMine.useQuery(undefined, {
    enabled: hibernate && !!sandboxClient,
    refetchInterval: 60_000,
  });
  const sleeping = useMemo(
    () => (hibernate ? sleepingNotLive(sandboxes.list.data ?? [], sleepingList.data ?? []) : []),
    [hibernate, sandboxes.list.data, sleepingList.data]
  );
  // Apps the user woke on this page: their dependencies need installing again (the instructions).
  const wokenApps = useRef(new Set<string>());
  // The last submit the user's press sent, for the reply to the next message they send (the one
  // after that no longer hears of it: `onSend`), and only while it is the open app's (in whichever
  // of its chats that message is sent).
  const submittedRef = useRef<HeldSubmit | null>(null);

  const [activeName, setActiveName] = useState<string | null>(null);
  const active = apps.find((s) => s.name === activeName) ?? null;
  const [session, setSession] = useState<PreviewSession | null>(null);
  const [tab, setTab] = useState<'chat' | 'preview'>('chat');
  const [switcherOpen, setSwitcherOpen] = useState(false);
  const switcherTitleId = useId();
  const chatRef = useRef<CivitaiChat | null>(null);
  // A message sent while the open app was paused: the chat shows it waiting (`queue()`) while the app
  // resumes, and sends it once released. `started` once the app was seen starting.
  type Held = { message: QueuedMessage; app: string; chatId: string | null; started: boolean };
  const [held, setHeld] = useState<Held | null>(null);
  // A held message let go once its app ran: the chat may still be waiting to send it (listing the
  // app's tools, or a reply ending), so it is called back if the user moves to another app, the app
  // stops running or its tools go, or the user leaves the page. (Another chat: the chat itself gives
  // it back.) Calling back one that already went does nothing.
  const released = useRef<QueuedMessage | null>(null);
  const [chatId, setChatId] = useState<string | null>(null);
  const chatIdRef = useRef(chatId);
  const previewShown = useRef(false);
  const pickedOnLoad = useRef(false);
  // The message the user sent last in this chat: the one a kept-apps refusal answered.
  const lastSent = useRef<string | null>(null);
  /**
   * `sleepingLimit` (app hibernate): the sleeping-app limit, offering to delete `oldest` (`null`:
   * none safe to offer; the user deletes a sleeping app themselves).
   */
  type Slot = {
    message: string | null;
    deleting: boolean;
    error: unknown;
    sleepingLimit?: { oldest: string | null };
  };
  const [slot, setSlot] = useState<Slot | null>(null);
  const slotRef = useRef(slot);
  slotRef.current = slot;
  // The app being started from the paused notice or a menu (its key), and why its last start failed.
  const [startingApp, setStartingApp] = useState<string | null>(null);
  const [startError, setStartError] = useState<{ app: string; error: unknown } | null>(null);
  // The sandbox being exported (its name); one export at a time.
  const [exporting, setExporting] = useState<string | null>(null);
  const exportingRef = useRef(exporting);
  // The open app was seen paused: its notice stays while it starts.
  const [pausedSeen, setPausedSeen] = useState<string | null>(null);

  // FORKABLE APPS — `?fork=<slug>`: the fork's app is created with its files (or, if it exists,
  // opened), and a fresh one gets a new chat once the chat has started. See `AppAssistantFork`.
  const [chatReady, setChatReady] = useState(false);
  // The latest reply (running, its first line, each one that lands), for the chat docked on the
  // Preview tab (`DockedChatBar`).
  const replies = useLatestReply();
  // The chat is docked on the Preview tab (set below, where the layout is known).
  const dockedRef = useRef(false);
  const dockPaneRef = useRef<HTMLDivElement | null>(null);
  /**
   * A new chat the PAGE starts (not the user): the chat then puts the cursor in its message box. Docked
   * on the Preview tab that box is on screen, and on a phone the focus opens the keyboard over the
   * preview the user is looking at, so that one focus is undone (the hidden box of the Chat tab never
   * took it).
   */
  const newChatQuietly = useCallback(() => {
    const chat = chatRef.current;
    if (!chat) return;
    const pane = dockPaneRef.current;
    const quiet = dockedRef.current && pane && !pane.contains(document.activeElement);
    chat.newChat();
    if (!quiet) return;
    const blur = (event: FocusEvent) => (event.target as HTMLElement | null)?.blur?.();
    pane.addEventListener('focusin', blur, { once: true });
    setTimeout(() => pane.removeEventListener('focusin', blur), NEW_CHAT_FOCUS_MS);
  }, []);
  const newChatFor = useRef<string | null>(null);
  const fork = useAppFork({
    sandboxes,
    active,
    onOpened: (sandbox, fresh) => {
      if (fresh) newChatFor.current = sandbox.name;
      setActiveName(sandbox.name);
    },
  });
  useEffect(() => {
    if (!chatReady || !newChatFor.current || newChatFor.current !== activeName) return;
    newChatFor.current = null;
    newChatQuietly();
  }, [chatReady, activeName, newChatQuietly]);
  const dismissForkSetup = fork.dismissSetup;

  // On a visit the chat has already opened the chat used last before the app is picked, so the app's
  // chat is applied afterwards.
  const userIdRef = useRef(userId);
  userIdRef.current = userId;
  const chatOnReady = useRef<string | null>(null);
  const chatCheckFor = useRef<string | null>(null);
  const followChat = useCallback(
    (app: string, leavingApp: boolean) => {
      chatOnReady.current = null;
      chatCheckFor.current = null;
      const chat = chatRef.current;
      if (!chat) return;
      const own = appChatOf(userIdRef.current, app);
      if (own) chat.conversationId = own;
      else if (leavingApp || appOfChat(userIdRef.current, chat.chatId) !== null) newChatQuietly();
    },
    [newChatQuietly]
  );
  const checkOpenedChat = useCallback(
    (id: string | null) => {
      const app = chatCheckFor.current;
      if (!app || !id) return;
      chatCheckFor.current = null;
      const owner = appOfChat(userIdRef.current, id);
      if (owner !== null && owner !== app) newChatQuietly();
    },
    [newChatQuietly]
  );
  useEffect(() => {
    const own = chatOnReady.current;
    if (!chatReady || !own || !chatRef.current) return;
    chatOnReady.current = null;
    chatRef.current.conversationId = own;
  }, [chatReady, activeName]);

  const startDevTunnel = trpc.blocks.startDevTunnel.useMutation();
  const stopDevTunnel = trpc.blocks.stopDevTunnel.useMutation();

  // The chat reads tools and instructions through these on every call, so neither has to be rebuilt.
  const live = useRef({
    active,
    session,
    canPreview,
    apps: sandboxes.list.data,
    sleeping: sleepingList.data,
  });
  live.current = {
    active,
    session,
    canPreview,
    apps: sandboxes.list.data,
    sleeping: hibernate ? sleepingList.data : undefined,
  };
  const sandboxesRef = useRef(sandboxes);
  sandboxesRef.current = sandboxes;
  const stopRef = useRef(stopDevTunnel.mutateAsync);
  stopRef.current = stopDevTunnel.mutateAsync;
  const startRef = useRef(startDevTunnel.mutateAsync);
  startRef.current = startDevTunnel.mutateAsync;
  /**
   * EVERY start of an app on this page (the menu's Start, a pick, an export, a submit, a message
   * sent to a paused app, a reply asked for again, the assistant's create_app): one function, so
   * none of them can start an app that sleeps NEW and EMPTY. With app hibernate on it is
   * `startOrWakeApp`: a listed app resumes with a plain open (its sleeping record, kept after a
   * wake, or not); one put to sleep since it was listed is woken, the empty sandbox the open made
   * deleted first. That delete is never `onRemoved`'s, so it never touches a sleeping record.
   */
  const openRef = useRef((app: string) => sandboxesRef.current.open.mutateAsync(app));
  openRef.current = (app: string) => {
    const plain = (key: string) => sandboxesRef.current.open.mutateAsync(key);
    if (!hibernate) return plain(app);
    const cached = (key: string) => !!live.current.sleeping?.some((s) => s.app === key);
    return startOrWakeApp(app, !!live.current.apps?.some((s) => s.app === app), {
      open: plain,
      remove: (name) => sandboxesRef.current.remove.mutateAsync(name),
      wake: (key) => wakeRef.current(key),
      // Right after an open had to create: the records as civitai has them NOW (the list here can
      // be as stale as the app list was). Unreadable, the last list answers.
      hasRecord: async (key, { fresh }) => {
        const records = fresh ? await readSleepingNow() : null;
        return records ? records.some((s) => s.app === key) : cached(key);
      },
    });
  };
  const wakeRef = useRef<(app: string) => Promise<WakeResult>>(() =>
    Promise.reject(new WakeSeedError('Not ready', 'unavailable'))
  );

  // "Work on this app" (`useAppWork`): `startByHand` is defined further down, so it is reached
  // through a ref.
  const startPausedRef = useRef<(sandbox: Sandbox) => void>(() => undefined);
  // The drift check's export and the reset's delete, defined further down with the page's own.
  const workExportRef = useRef<(sandbox: Sandbox) => Promise<Blob>>(() =>
    Promise.reject(new AppExportError(EXPORT_FAILED, 'failed'))
  );
  const workRemoveRef = useRef<(name: string) => Promise<unknown>>(() =>
    Promise.reject(new Error('Not ready'))
  );
  const work = useAppWork({
    active,
    exportApp: (sandbox) => workExportRef.current(sandbox),
    saveExport: (blob, app) => saveBlob(blob, exportFileName(app)),
    removeApp: (name) => workRemoveRef.current(name),
    // The app's sleeping record against the copy the reset would replace, read now. Only the
    // record this browser woke THAT copy from goes with it (the lineage rule `forgetSleepingOf`
    // follows); any other record may be the app's only real copy, and stops the reset.
    sleepingRecordFor: async (copy) => {
      const records = await readSleepingNow();
      if (!records) return null;
      const record = records.find((s) => s.app === copy.app);
      if (!record) return { kind: 'none' };
      return lineageOf(userIdRef.current, copy.name) === record.sha256
        ? { kind: 'woken-from', sha256: record.sha256 }
        : { kind: 'other' };
    },
    forgetSleeping: async (app, sha256) => {
      await trpcVanilla.appHibernation.deleteMine.mutate({ app, sha256 });
      void trpcUtils.current.appHibernation.listMine.invalidate();
    },
    confirmReset: ({ app, version, onConfirm }) =>
      new Promise<boolean>((resolve) => {
        let settled = false;
        const settle = (value: boolean) => {
          if (settled) return;
          settled = true;
          resolve(value);
        };
        openConfirm({
          title: workResetConfirmTitle(version),
          message: <Text size="sm">{workResetConfirmMessage(app, version)}</Text>,
          labels: { confirm: WORK_RESET_CONFIRM_LABEL, cancel: 'Keep my workspace' },
          confirmProps: { color: 'red' },
          onConfirm: () => {
            onConfirm();
            settle(true);
          },
          onCancel: () => settle(false),
          onClose: () => settle(false),
        });
      }),
    enabled: workOnApp,
    sandboxes,
    hibernate,
    readSleeping: readSleepingNow,
    wake: (app) => wakeRef.current(app),
    startPaused: (sandbox) => startPausedRef.current(sandbox),
    onOpened: (sandbox, fresh) => {
      if (fresh) newChatFor.current = sandbox.name;
      else {
        // The app's own chat, as a visit's pick of the recent app does.
        const own = appChatOf(userIdRef.current, sandbox.app);
        if (own) chatOnReady.current = own;
        else {
          chatCheckFor.current = sandbox.app;
          checkOpenedChat(chatRef.current?.chatId ?? null);
        }
      }
      setActiveName(sandbox.name);
    },
  });
  const dismissWorkArrival = work.dismissArrival;

  // On the server runner, a reload (or opening an app) shows no preview until a reply starts one, so
  // the page looks for a live one itself (`probedApp`) and, finding none, offers the runner's Restart
  // preview in the pane (`noLivePreview`); `restart` is that restart's progress for the open app.
  const [noLivePreview, setNoLivePreview] = useState(false);
  // Whether the open app has had a preview to restart: one was shown, or its project is built (the
  // sandbox has its `block.manifest.json`, `fetchSandboxAppBuilt`). A brand-new app has neither, so
  // its pane shows the placeholder rather than "isn't running" with Restart preview.
  const [previewable, setPreviewable] = useState(false);
  const [restart, setRestart] = useState<{ pending: boolean; error: string | null }>(IDLE_RESTART);
  // The app (its key) whose restart is in flight: one at a time per app, so another app's is not held up.
  const restarting = useRef<string | null>(null);
  const probedApp = useRef<string | null>(null);
  // The open app was seen paused on this page (its name): when it runs again it is looked at afresh,
  // and a preview found then leaves the user on the tab they are on (they pressed Start in the chat).
  const resumedApp = useRef<string | null>(null);
  // The app (its key) the user last pressed Start for (`startByHand`): once it runs with no live
  // preview, its preview is started too. Not for any other start (a message, export, submit), whose
  // reply or task may start its own dev server.
  const startedByHand = useRef<string | null>(null);
  // A preview the server runner started has no id here: it is hidden, and civitai lets it idle out.
  const stopPreview = useCallback(() => {
    const current = live.current.session;
    if (!current) return;
    live.current.session = null;
    setSession(null);
    if (current.sessionId) stopRef.current({ sessionId: current.sessionId }).catch(() => undefined);
  }, []);
  /**
   * Shows a preview that (re)started: the first one of an app moves a phone to the Preview tab,
   * unless `stay` (one found after the user started the app from the chat: they stay on the chat).
   */
  const showPreview = useCallback((next: PreviewSession | null, { stay = false } = {}) => {
    live.current.session = next;
    setSession(next);
    if (next) {
      setNoLivePreview(false);
      setPreviewable(true);
    }
    // A reconnect (the tunnel dropped) leaves the user on the tab they chose.
    if (next && !previewShown.current && !stay) {
      previewShown.current = true;
      setTab('preview');
    }
  }, []);
  // The pane found the preview a direct one: its session host is a bearer credential, so the
  // session keeps none (the runner sends none either; this holds if one ever did). Only for the
  // session the pane fetched it for, not one shown since.
  const forgetDirectHost = useCallback((shown: PreviewSession) => {
    if (live.current.session !== shown || !shown.host) return;
    const next = { ...shown, host: '' };
    live.current.session = next;
    setSession(next);
  }, []);
  // Each preview the server runner starts gets its own frame, even on the same host.
  const runnerViews = useRef(0);
  // How often the runner said the open app's dev server came back up while its preview was shown
  // (`devServerUpOf`): the pane reloads a frame that failed on the next one.
  const [devServerUp, setDevServerUp] = useState(0);

  const appTools = useMemo(
    () =>
      createAppTools({
        apps: () => live.current.apps,
        current: () => live.current.active,
        // A new app's tools reach this reply once it runs and the chat has them (`reopenTools`).
        toolsReady: (app) => toolsReadyRef.current(app),
        open: async (app) => {
          const opened = await openRef.current(app);
          // set_checklist can arrive before the next render, so the beforeToolCall gate reads live.current.
          live.current.active = opened.sandbox;
          setActiveName(opened.sandbox.name);
          return opened;
        },
        ...(hibernate
          ? {
              sleeping: () => live.current.sleeping,
              wake: async (app: string) => {
                const woken = await wakeRef.current(app);
                live.current.active = woken.sandbox;
                setActiveName(woken.sandbox.name);
                return woken;
              },
            }
          : {}),
      }),
    [hibernate]
  );
  // The store cover's listing refresh after a press attaches one. Read through a ref, so a new utils
  // object never rebuilds the gate (and with it, its state).
  const utils = trpc.useUtils();
  const trpcUtils = useRef(utils);
  trpcUtils.current = utils;
  // Read only when a wake runs: with the flag off nothing here touches the wake at all.
  wakeRef.current = async (app: string) => {
    try {
      const woken = await sandboxesRef.current.wake.mutateAsync({ app, getSeed: fetchWakeSeed });
      if (!woken.alreadyAwake) wokenApps.current.add(app);
      // Lineage: this sandbox came from that archive (see sleepLineage.ts).
      if (woken.sha256) rememberLineage(userIdRef.current, woken.sandbox.name, woken.sha256);
      return woken;
    } finally {
      void trpcUtils.current.appHibernation.listMine.invalidate();
    }
  };
  // Each change the assistant makes to the open app's files is committed to the app's source repo
  // (its git history) once the reply pauses. On the server runner the runner saves; the page only
  // hears of the calls, so it saves nothing then.
  const remoteRunnerRef = useRef(remoteRunner);
  remoteRunnerRef.current = remoteRunner;
  const sourceSaves = useMemo(() => createSourceSaveScheduler({ save: saveAppSource }), []);
  // The listing editor's own upload (store screenshots and icons from the App Assistant's cards).
  const { uploadToCF, resetFiles } = useCFImageUpload();
  const uploadRef = useRef({ uploadToCF, resetFiles });
  uploadRef.current = { uploadToCF, resetFiles };
  // The open app's sandbox endpoint, read by the media cards when they capture (set below).
  const mcpUrlRef = useRef<string | null>(null);
  useEffect(
    () => () => {
      void sourceSaves.flush();
    },
    [sourceSaves]
  );
  // One client for the cover and the icon: both are paid on the user's chat token.
  const orchestration = useMemo(() => chatTokenOrchestration(tokens), [tokens]);
  // The open app's block.manifest.json through its sandbox, as the user: what a listing-text card
  // reads and what its press writes. Null while no app runs (set below, once `mcpUrl` is known).
  const manifestFilesRef = useRef<ManifestFiles | null>(null);
  const gate = useMemo(() => {
    // The open app's review and user feedback, through My builds' own reads as the user.
    const feedbackSource = createAppFeedbackSource({
      listMine: () => trpcVanilla.appListings.listMine.query(),
      listingHistory: (appListingId) =>
        trpcVanilla.appListings.listingHistory.query({ appListingId }),
      listFeedback: (input) => trpcVanilla.appFeedback.listForListing.query(input),
    });
    // The open app's block.manifest.json through its sandbox, as the user.
    const manifestOfOpenApp = () => {
      const app = live.current.active?.app;
      const files = manifestFilesRef.current;
      if (!app || !files) throw new Error('the app is not running');
      return { app, files };
    };
    // The open app's store listing, as civitai reads it as the user: the listing text the next
    // submission carries is read from the app's block.manifest.json, never from the assistant.
    const readListing = async (
      app: string,
      opts: { ensure: boolean; manifest: ListingManifestText | null },
      signal?: AbortSignal
    ) => {
      const answer = assistantListingAnswerOf(
        await trpcVanilla.appListings.getMyAssistantListing.mutate(
          { app, ...opts },
          signal ? { signal } : undefined
        )
      );
      if (answer === undefined) throw new Error(LISTING_UNREADABLE);
      return answer;
    };
    const openAppListingText = async (app: string) => {
      const files = manifestFilesRef.current;
      if (!files || live.current.active?.app !== app) return null;
      return files.read(app).then(listingManifestTextOf, () => null);
    };
    return createAssistantGate({
      listing: {
        deps: {
          currentApp: () => live.current.active?.app ?? null,
          read: readListing,
          manifest: async () => {
            const app = live.current.active?.app;
            return app ? openAppListingText(app) : null;
          },
        },
        // A card read again as it is first drawn: no draft is made by just looking.
        refresh: async (app) =>
          listingOfAnswer(
            await readListing(app, { ensure: false, manifest: await openAppListingText(app) })
          ),
      },
      refuse: (name) =>
        // Features are planned for an app, so not before one exists.
        name === SET_CHECKLIST && !live.current.active ? NO_APP_REFUSAL : appTools.refusal(name),
      onReply: appTools.newReply,
      currentApp: () => live.current.active?.name ?? null,
      // Submit for review: the user's press sends the app's export to the review queue as them.
      submit: {
        prepare: (name) => prepareSubmitRef.current(name),
        send: (prepared) => sendForReview(prepared),
        // The next reply is told what the store listing still needs, and offers to fix it.
        sent: (receipt, app) => {
          const listing = submittedListingFrom(receipt, app);
          submittedRef.current = listing ? { listing, seen: false } : null;
        },
        followUp: () => sendAsUser(chatRef.current, LISTING_FOLLOW_UP_MESSAGE),
      },
      // A chat changes only the app it made or chose: a new chat never builds over the open one.
      openApp: () => live.current.active?.app ?? null,
      // A submit replaces the user's own version in review; a manifest declaring that same version
      // is bumped first. (On the server runner the runner reads and bumps it.)
      resubmit: manifestResubmitSource({
        inReview: async () => {
          const app = live.current.active?.app;
          return app ? ownVersionInReview(await feedbackSource.review(app)) : null;
        },
        readManifest: async () => {
          const { app, files } = manifestOfOpenApp();
          return files.read(app);
        },
        writeManifest: async (text) => {
          const { app, files } = manifestOfOpenApp();
          await files.write(app, text);
        },
      }),
      onAppChanged: (app) => {
        if (!remoteRunnerRef.current) sourceSaves.changed(app);
      },
      // The open app's review and user feedback, through My builds' own reads as the user; a status
      // changes only when the user presses its card. (On the server runner the runner reads it.)
      feedback: {
        source: feedbackSource,
        setStatus: setFeedbackStatusVia((input) =>
          trpcVanilla.appFeedback.setOwnerStatus.mutate(input)
        ),
      },
      // Making the open app's source public: only the user's press on its card, as them.
      sourcePublish: {
        setPublic: async ({ app, public: makePublic }) => {
          const listing = await trpcVanilla.appListings.getMyListingForApp.query({ slug: app });
          return trpcVanilla.appListings.setSourcePublic.mutate({
            appListingId: listing.appListingId,
            public: makePublic,
          });
        },
      },
      // The listing text: only the user's press on its card writes block.manifest.json; then the
      // chat tells the assistant, as the user, which offers submit for review.
      listingText: {
        openApp: () => live.current.active?.app ?? null,
        files: {
          read: (app) =>
            manifestFilesRef.current
              ? manifestFilesRef.current.read(app)
              : Promise.reject(new Error('the app is not running')),
          write: (app, text) =>
            manifestFilesRef.current
              ? manifestFilesRef.current.write(app, text)
              : Promise.reject(new Error('the app is not running')),
        },
        // A version waiting for review means no submit now (the card and the message say so).
        versionInReview: async (app) => versionInReviewOf(await feedbackSource.review(app)),
        onSaved: (app) => {
          // Saved from the page in both modes: the runner saves only after its own tool calls, so it
          // never hears of this write. A save commits the whole app as the sandbox holds it.
          sourceSaves.changed(app);
        },
      },
      // A press on a listing-text, screenshot or icon card that did its thing says so in the chat,
      // as the user, so App Assistant replies with the next step (a submit, the next listing gap).
      tell: (text) => void chatRef.current?.send(text),
      cover: createBrowserCoverDeps({
        currentApp: () => {
          const app = live.current.active?.app;
          return app && isAppBlockId(app) ? app : null;
        },
        api: {
          getMyListingForApp: (input, opts) =>
            trpcVanilla.appListings.getMyListingForApp.query(input, opts),
          ingestAssetFromUrl: (input) => trpcVanilla.appListings.ingestAssetFromUrl.mutate(input),
          setCover: (input) => trpcVanilla.appListings.setCover.mutate(input),
        },
        orchestration,
        onAttached: () => void trpcUtils.current.appListings.getMyListingForApp.invalidate(),
      }),
      // Store screenshots (captured from the open app's sandbox) and the icon (a crop of the
      // cover, or generated): only the user's press on a card puts one on the listing, as them,
      // through the listing editor's own upload and attach.
      listingMedia: createBrowserListingMediaDeps({
        currentApp: () => {
          const app = live.current.active?.app;
          return app && isAppBlockId(app) ? app : null;
        },
        api: {
          getMyListingForApp: (input, opts) =>
            trpcVanilla.appListings.getMyListingForApp.query(input, opts),
          addScreenshot: (input) => trpcVanilla.appListings.addScreenshot.mutate(input),
          setIcon: (input) => trpcVanilla.appListings.setIcon.mutate(input),
          ingestAssetFromUrl: (input) => trpcVanilla.appListings.ingestAssetFromUrl.mutate(input),
        },
        upload: {
          // The hook keeps each upload's file until reset: the cards show their own previews.
          uploadToCF: async (file) => {
            try {
              return await uploadRef.current.uploadToCF(file);
            } finally {
              uploadRef.current.resetFiles();
            }
          },
          persistAssetImage: (input) => trpcVanilla.appListings.persistAssetImage.mutate(input),
        },
        orchestration,
        mcpUrl: () => mcpUrlRef.current,
        sandboxToken: (opts) => tokens.getToken({ ...opts, purpose: 'sandbox' }),
        onAttached: () => void trpcUtils.current.appListings.getMyListingForApp.invalidate(),
      }),
    });
  }, [appTools, tokens, sourceSaves, orchestration]);
  // What was verified belongs to the sandbox it was verified in, and so does a Submit for review offer.
  useEffect(() => {
    gate.reset();
    gate.appChanged(activeName);
  }, [activeName, gate]);

  const tools = useMemo(
    () => ({
      ...createPreviewTools({
        canPreview,
        currentSandbox: () => live.current.active?.name ?? null,
        defaultBlockId: () => {
          const app = live.current.active?.app;
          return app && isAppBlockId(app) ? app : null;
        },
        startDevTunnel: (input) => startRef.current(input),
        stopDevTunnel: (input) => stopRef.current(input),
        getSession: () => live.current.session,
        setSession: showPreview,
      }),
      // A reloaded chat keeps the app it made or chose: its saved calls tell the gate as they show.
      ...gate.restoringChoices(appTools.tools, () => chatIdRef.current),
      ...gate.tools,
      // What the open app did while it ran (on the server runner, the runner reads it itself), read
      // by the block id its live preview runs under: the assistant picks another blockId when the
      // app key's is taken, and the preview's calls and errors are kept under it.
      ...createPageActivityTools(
        () => live.current.session?.blockId ?? live.current.active?.app ?? null
      ),
    }),
    [canPreview, gate, appTools, showPreview]
  );

  const instructions = useCallback(
    () =>
      buildAssistantInstructions({
        sandbox: live.current.active,
        apps: (live.current.apps ?? []).map((s) => s.app),
        canPreview: live.current.canPreview,
        previewHost: live.current.session?.host ?? null,
        ...(remoteRunner ? { runner: 'remote' as const } : {}),
        submitted: openAppSubmit(submittedRef.current, live.current.active?.app),
        ...(hibernate
          ? {
              sleeping: sleepingNotLive(live.current.apps ?? [], live.current.sleeping ?? []).map(
                (s) => s.app
              ),
              woken: !!live.current.active && wokenApps.current.has(live.current.active.app),
            }
          : {}),
      }),
    [remoteRunner, hibernate]
  );

  // The server runner holds the tools and the gate; the page tells it which app is open, and signs
  // each request (a viewer token) and each start (a run grant). Read once, as the chat starts.
  const runnerCredentials = useMemo(() => createRunnerCredentials(), []);
  const runner = useMemo(
    () =>
      appAssistantRemoteRunnerFor(
        remoteRunner,
        () => {
          const app = live.current.active?.app ?? null;
          const submitted = openAppSubmit(submittedRef.current, app);
          return {
            app,
            ...(hibernate && app && wokenApps.current.has(app) ? { woken: true as const } : {}),
            ...(submitted ? { submitted } : {}),
          };
        },
        () => runnerCredentials
      ),
    [remoteRunner, runnerCredentials, hibernate]
  );
  // On the runner, create_app opens an app the page did not: it follows, once its list has it. And
  // the runner's start_preview says only which block it shows and where (never the tunnel's id):
  // the pane fetches that block's frame, which civitai finds by the user's live tunnel.
  const onToolResult = useCallback(
    (result: ChatToolResult) => {
      gate.onToolResult(result);
      const chosen = chosenAppOf(result);
      if (chosen && chatIdRef.current)
        rememberAppChat(userIdRef.current, chosen, chatIdRef.current);
      // In the browser and from the runner alike: the card offering to free a slot.
      if (isKeepLimitResult(result))
        setSlot((shown) => shown ?? { message: lastSent.current, deleting: false, error: null });
      else if (hibernate) {
        const card = limitCardOf(result);
        if (card)
          setSlot(
            (shown) =>
              shown ?? {
                message: lastSent.current,
                deleting: false,
                error: null,
                ...(card.kind === 'sleeping' ? { sleepingLimit: { oldest: card.oldest } } : {}),
              }
          );
      }
      if (!remoteRunner || result.isError) return;
      const preview = runnerPreviewAction(result);
      if (preview && 'show' in preview)
        return showPreview({ ...preview.show, sessionId: null, view: ++runnerViews.current });
      if (preview) return stopPreview();
      if (devServerUpOf(result)) {
        // Only for a preview shown, which is always the open app's (a switch takes it down).
        if (live.current.session) setDevServerUp((n) => n + 1);
        return;
      }
      // On the runner, a wake_app (app hibernate) opens the woken app as create_app opens a new one.
      if (result.name !== CREATE_APP && result.name !== WAKE_APP) return;
      const output = result.output as { app?: unknown; sha256?: unknown } | null;
      const app = output?.app;
      if (typeof app !== 'string') return;
      void refetchRef.current().then(({ data }) => {
        const opened = data?.find((s) => s.app === app);
        if (!opened) return;
        // Lineage (sleepLineage.ts): the runner woke this sandbox FROM that archive, so deleting it
        // here takes its record with it, as for a wake on this page. No sha (already awake): none.
        if (result.name === WAKE_APP && typeof output?.sha256 === 'string' && output.sha256)
          rememberLineage(userIdRef.current, opened.name, output.sha256);
        // Being built now: its preview opens with its dev server, so there is none to look for.
        probedApp.current = opened.name;
        setActiveName(opened.name);
      });
    },
    [gate, remoteRunner, showPreview, stopPreview, hibernate]
  );

  // The token goes only to the configured sandbox service, whatever URL a response names.
  const mcpUrl =
    active?.state === 'running' && sandboxUrl && isSandboxServiceUrl(active.mcpUrl, sandboxUrl)
      ? active.mcpUrl
      : null;
  mcpUrlRef.current = mcpUrl;
  const mcpServers = useMemo<ChatMcpServer[]>(
    () =>
      mcpUrl
        ? [
            {
              id: SANDBOX_SERVER_ID,
              url: mcpUrl,
              label: SANDBOX_SERVER_LABEL,
              token: () => tokens.getToken({ purpose: 'sandbox' }),
              // As the server runner's: enough of a file or a test run that it is not read again.
              resultLimit: SANDBOX_RESULT_LIMIT,
            },
          ]
        : NO_MCP_SERVERS,
    [mcpUrl, tokens]
  );
  // Working in the preview keeps the running app from pausing as idle (previewKeepAlive.ts).
  const [previewPane, setPreviewPane] = useState<HTMLDivElement | null>(null);
  const keepAwake = useMemo(
    () =>
      mcpUrl
        ? () => pingSandbox(mcpUrl, (opts) => tokens.getToken({ ...opts, purpose: 'sandbox' }))
        : null,
    [mcpUrl, tokens]
  );
  usePreviewKeepAlive(previewPane, keepAwake);
  manifestFilesRef.current = mcpUrl
    ? sandboxManifestFiles(mcpUrl, (opts) => tokens.getToken({ ...opts, purpose: 'sandbox' }))
    : null;
  // The open app's sandbox says whether the app is built (server runner): read by the look for a preview.
  const appBuiltRef = useRef<((app: string) => Promise<boolean | null>) | null>(null);
  appBuiltRef.current =
    mcpUrl && remoteRunner
      ? (app) =>
          fetchSandboxAppBuilt(
            mcpUrl,
            (opts) => tokens.getToken({ ...opts, purpose: 'sandbox' }),
            app
          )
      : null;
  // The pane asks the open app's sandbox whether the preview's tunnel is still up (server runner).
  const tunnelStatus = useMemo(
    () =>
      mcpUrl && remoteRunner
        ? () =>
            fetchSandboxTunnelStatus(mcpUrl, (opts) =>
              tokens.getToken({ ...opts, purpose: 'sandbox' })
            )
        : undefined,
    [mcpUrl, remoteRunner, tokens]
  );
  // …and, for a direct preview (no tunnel), whether its dev server is still up.
  const devServerStatus = useMemo(
    () =>
      mcpUrl && remoteRunner
        ? () =>
            fetchSandboxDevServerStatus(mcpUrl, (opts) =>
              tokens.getToken({ ...opts, purpose: 'sandbox' })
            )
        : undefined,
    [mcpUrl, remoteRunner, tokens]
  );

  // A failed reply the chat asks for again (Retry, or by itself as the page wakes) fires no before-send,
  // so a paused app would not be woken and the reply would go on without its tools. The ask is held
  // instead, the app woken, and the reply asked for once its tools are handed to the chat.
  // - `auto`: the chat asked by itself, as the page woke or came back online. The app list did not
  //   refresh while the page slept, so the page first asks for it again (`checking`) and decides on
  //   that: running with its tools, the reply is asked for; paused, the app is woken; else none.
  // - `started` once the app was seen starting; `asking` once it runs with its tools and the ask
  //   waits on the chat.
  type ResumeAsk = {
    app: string;
    chatId: string | null;
    key: string;
    auto: boolean;
    checking: boolean;
    started: boolean;
    asking: boolean;
    stop: AbortController;
  };
  const [resumeAsk, setResumeAsk] = useState<ResumeAsk | null>(null);
  const resumeAskRef = useRef(resumeAsk);
  // Per app and chat, until the user's next message there (a new turn). The chat asks by itself again
  // on every wake until it gets through: once the page gave such an ask up, it keeps the next ones back
  // and does nothing, and it wakes the app by itself once at most, so it never loops. Retry, which the
  // user presses, is always followed.
  const autoGaveUp = useRef(new Set<string>());
  const autoWoke = useRef(new Set<string>());
  const finishResumeAsk = useCallback((asked: boolean) => {
    const ask = resumeAskRef.current;
    ask?.stop.abort();
    if (ask?.auto && !asked) autoGaveUp.current.add(ask.key);
    resumeAskRef.current = null;
    setResumeAsk(null);
  }, []);
  const endResumeAsk = useCallback(() => finishResumeAsk(false), [finishResumeAsk]);
  const refetchRef = useRef(sandboxes.list.refetch);
  refetchRef.current = sandboxes.list.refetch;
  // The page's one start (`openRef`): an app put to sleep since it was listed is woken, not made empty.
  const wakeForAsk = useCallback(
    (app: string) =>
      void openRef.current(app).then(
        // Unless the user moved on meanwhile.
        ({ sandbox }) => {
          if (resumeAskRef.current?.app === sandbox.app) setActiveName(sandbox.name);
        },
        endResumeAsk
      ),
    [endResumeAsk]
  );
  /** The chat asked by itself: decide on the app list as it is now, not as it was before the page slept. */
  const checkAutoAsk = useCallback(
    async (ask: ResumeAsk) => {
      // One refresh, bounded; one that fails or runs out gives the ask up.
      let fresh: Sandbox[] | undefined;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const result = await Promise.race([
          refetchRef.current(),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error('timed out')), APP_LIST_REFRESH_TIMEOUT_MS);
          }),
        ]);
        fresh = result.isError ? undefined : result.data;
      } catch {
        fresh = undefined;
      } finally {
        clearTimeout(timer);
      }
      // Ended meanwhile (or the page went away), or taken over by Retry, which is followed as is.
      const now = resumeAskRef.current;
      if (!now || now.stop !== ask.stop || ask.stop.signal.aborted) return;
      // Retry, pressed by the user, falls back to the list the page has when the refresh failed.
      if (!fresh && !now.auto) fresh = live.current.apps;
      const app = fresh?.find((s) => s.app === ask.app);
      const paused = app?.state === 'suspended';
      // Waking it pauses whichever other app runs: not without the user asking.
      const pausesAnother = fresh?.some((s) => s.app !== ask.app && s.state !== 'suspended');
      if (
        !app ||
        (app.state !== 'running' && !paused && (now.auto || app.state !== 'starting')) ||
        (paused && now.auto && (pausesAnother || autoWoke.current.has(ask.key)))
      )
        return endResumeAsk();
      resumeAskRef.current = { ...now, checking: false };
      setResumeAsk(resumeAskRef.current);
      if (!paused) return;
      if (now.auto) autoWoke.current.add(ask.key);
      wakeForAsk(ask.app);
    },
    [endResumeAsk, wakeForAsk]
  );
  const onReplyResume = useCallback(
    (trigger: ReplyResumeDetail['trigger']) => {
      const app = live.current.active;
      if (!app) return false;
      const auto = trigger !== 'retry';
      const current = resumeAskRef.current;
      if (current) {
        // Retry pressed while the page refreshes the list for the chat's own ask: it is the user's.
        if (!auto && current.auto) {
          resumeAskRef.current = { ...current, auto: false };
          setResumeAsk(resumeAskRef.current);
        }
        return true;
      }
      // Retry: the user pressed it now, so the list is current.
      if (!auto && app.state !== 'suspended' && app.state !== 'starting') return false;
      const key = `${app.app}\n${chatIdRef.current}`;
      if (auto && autoGaveUp.current.has(key)) return true;
      const ask: ResumeAsk = {
        app: app.app,
        chatId: chatIdRef.current,
        key,
        auto,
        checking: auto,
        started: app.state === 'starting',
        asking: false,
        stop: new AbortController(),
      };
      resumeAskRef.current = ask;
      setResumeAsk(ask);
      if (auto) void checkAutoAsk(ask);
      else if (app.state === 'suspended') wakeForAsk(app.app);
      return true;
    },
    [checkAutoAsk, wakeForAsk]
  );
  useEffect(() => {
    if (!resumeAsk) return;
    // The app was closed, another opened, or another chat opened meanwhile.
    if (!active || active.app !== resumeAsk.app || chatId !== resumeAsk.chatId)
      return endResumeAsk();
    if (resumeAsk.checking) return;
    if (resumeAsk.asking) {
      if (active.state !== 'running' || !mcpServers.length) endResumeAsk();
      return;
    }
    // Paused again once it had started.
    if (active.state === 'suspended') {
      if (resumeAsk.started) endResumeAsk();
      return;
    }
    if (active.state === 'starting') {
      if (!resumeAsk.started) {
        resumeAskRef.current = { ...resumeAsk, started: true };
        setResumeAsk(resumeAskRef.current);
      }
      return;
    }
    // Running, but its tools are not handed to the chat: asking would go on without them.
    if (!mcpServers.length) return endResumeAsk();
    const asking: ResumeAsk = { ...resumeAsk, asking: true };
    resumeAskRef.current = asking;
    setResumeAsk(asking);
    void retryWhenReady(chatRef, asking.stop.signal).then((asked) => {
      if (resumeAskRef.current === asking) finishResumeAsk(asked);
    });
  }, [resumeAsk, active, chatId, mcpServers, endResumeAsk, finishResumeAsk]);
  // The app has RESUME_ASK_TIMEOUT_MS to run, and the chat as long again to take the ask once it does.
  const resuming = !!resumeAsk;
  const waitingOnChat = !!resumeAsk?.asking;
  useEffect(() => {
    if (!resuming) return;
    const timer = setTimeout(endResumeAsk, RESUME_ASK_TIMEOUT_MS);
    return () => clearTimeout(timer);
  }, [resuming, waitingOnChat, endResumeAsk]);
  useEffect(() => () => resumeAskRef.current?.stop.abort(), []);

  // A preview belongs to the sandbox it was started from; tear it down when that changes or the
  // page goes away. The tunnel also expires on its own.
  useEffect(() => {
    previewShown.current = false;
    return stopPreview;
  }, [activeName, stopPreview]);
  // `session` too: a preview start already in flight can land after the suspend or revoke.
  useEffect(() => {
    if (session && (active?.state === 'suspended' || revoked)) stopPreview();
  }, [session, active?.state, revoked, stopPreview]);
  useEffect(() => {
    if (activeName && sandboxes.list.isSuccess && !active) setActiveName(null);
  }, [activeName, active, sandboxes.list.isSuccess]);
  // The Restart preview offer and its progress belong to the open app; a paused app has no preview.
  // Another app opens on the Chat tab: the last app's Preview tab is not carried onto its pane.
  useEffect(() => {
    setNoLivePreview(false);
    setPreviewable(false);
    setRestart(IDLE_RESTART);
    setTab('chat');
  }, [activeName]);
  useEffect(() => {
    if (active?.state === 'suspended' || revoked) setNoLivePreview(false);
    // Paused, its preview is gone: once it runs again (Start, or any other start) it is looked for
    // again, rather than the page keeping what it found before the pause.
    if (active?.state === 'suspended') {
      // Its preview is gone and the user is on the chat, where Start is: they stay there once it runs.
      setTab('chat');
      resumedApp.current = active.name;
      if (probedApp.current === active.name) probedApp.current = null;
    }
  }, [active?.state, active?.name, revoked]);
  /**
   * The runner opens the open app's preview again, with no reply: the pane's Restart preview, and
   * the start of a built app's preview once it runs after a pause (`stay`: the user started it from
   * the chat, and stays there).
   */
  const restartPreview = useCallback(
    async ({ stay = false } = {}) => {
      const app = live.current.active;
      // One restart at a time: a second click (or a click during the start after a pause) joins
      // nothing and sends nothing.
      if (!app || restarting.current === app.app) return;
      restarting.current = app.app;
      setRestart({ pending: true, error: null });
      try {
        // A paused app is started first, by the page's own start; the runner waits for it to run.
        if (app.state === 'suspended') await openRef.current(app.app);
        const shown = await restartRunnerPreview(app.app, { credentials: runnerCredentials });
        if (live.current.active?.app !== app.app) return;
        setRestart(IDLE_RESTART);
        // The start after Start does not replace a preview a reply showed meanwhile.
        if (stay && live.current.session) return;
        showPreview({ ...shown, sessionId: null, view: ++runnerViews.current }, { stay });
      } catch (error) {
        if (live.current.active?.app === app.app)
          setRestart({
            pending: false,
            error: error instanceof Error && error.message ? error.message : RESTART_PREVIEW_FAILED,
          });
      } finally {
        if (restarting.current === app.app) restarting.current = null;
      }
    },
    [runnerCredentials, showPreview]
  );
  // On the server runner, once per app opened (on a visit, or from the switcher) and seen running, and
  // again each time it runs after a pause: a live preview of it is shown at once; none (or no answer)
  // offers Restart preview, except after the user pressed Start for it, where the preview is started
  // at once for any app that offer is for (built, or not known not to be). A visit, or a start by a
  // message, export or submit, does not start one: that would start dev servers unasked.
  // civitai lists a tunnel until its idle window ends even when its sandbox side is gone, so a listed
  // one can still fail to load: the pane then offers Restart preview too (`AppAssistantPreview`).
  const runningApp = remoteRunner && canPreview && active?.state === 'running' ? active : null;
  useEffect(() => {
    if (!runningApp || probedApp.current === runningApp.name) return;
    probedApp.current = runningApp.name;
    const stay = resumedApp.current === runningApp.name;
    resumedApp.current = null;
    const pressedStart = stay && startedByHand.current === runningApp.app;
    if (startedByHand.current === runningApp.app) startedByHand.current = null;
    if (live.current.session) return;
    const { name, app } = runningApp;
    const blockId = isAppBlockId(app) ? app : null;
    void (async () => {
      let frame: Awaited<ReturnType<typeof fetchPreviewFrame>> | null = null;
      try {
        frame = blockId ? await fetchPreviewFrame(blockId) : null;
      } catch {
        frame = null;
      }
      // Unless the user moved on, or a reply showed one meanwhile.
      if (live.current.active?.name !== name || live.current.session) return;
      if (frame && blockId)
        return showPreview(
          {
            blockId,
            // A direct preview's session host is a bearer credential: framed, never kept here (the
            // assistant's instructions read this session).
            host: 'host' in frame && frame.transport !== 'direct' ? frame.host ?? '' : '',
            sessionId: null,
            view: ++runnerViews.current,
          },
          { stay }
        );
      // None live: Restart preview only for an app built far enough to have had one. No clear
      // answer (`null`) offers it, as before this check.
      const built = await (appBuiltRef.current?.(app) ?? Promise.resolve(null)).catch(() => null);
      if (live.current.active?.name !== name || live.current.session) return;
      if (built !== false) setPreviewable(true);
      setNoLivePreview(true);
      // Started by the user's Start after a pause: its preview starts too, with the pane showing
      // that, and a failure leaves the Restart preview offer with why.
      if (pressedStart && built !== false) void restartPreview({ stay });
    })();
  }, [runningApp, showPreview, restartPreview]);
  const previewRestart = useMemo(
    () =>
      remoteRunner && canPreview && previewable
        ? { onRestart: () => void restartPreview(), pending: restart.pending, error: restart.error }
        : undefined,
    [remoteRunner, canPreview, previewable, restartPreview, restart]
  );
  // Beside the chat on a wide screen, behind the Chat/Preview switch on a phone. With no live preview
  // it shows only to offer Restart preview, for an app that had one: an app never built has no pane,
  // and the chat takes the full width.
  const paneShown = !!session || (!!previewRestart && noLivePreview);
  const shownTab = paneShown ? tab : 'chat';
  // A visit opens the app worked on last, once, without starting it: starting pauses the running one.
  // Not on a visit for a fork or "Work on this app": each opens its own app, and this effect,
  // running in the same commit with the earlier `activeName`, would otherwise open the recent app
  // over it.
  const forkClaimsActiveApp = fork.claimsActiveApp || work.claimsActiveApp;
  useEffect(() => {
    if (pickedOnLoad.current || !sandboxes.list.data) return;
    pickedOnLoad.current = true;
    if (activeName || forkClaimsActiveApp) return;
    const recent = mostRecentApp(sandboxes.list.data);
    if (!recent) return;
    setActiveName(recent.name);
    const own = appChatOf(userIdRef.current, recent.app);
    if (own) chatOnReady.current = own;
    else {
      chatCheckFor.current = recent.app;
      checkOpenedChat(chatRef.current?.chatId ?? null);
    }
  }, [sandboxes.list.data, activeName, forkClaimsActiveApp, checkOpenedChat]);

  const heldRef = useRef(held);
  heldRef.current = held;
  const prepareSubmitRef = useRef<(name: string) => Promise<PreparedSubmit>>(() =>
    Promise.reject(new AppExportError(EXPORT_FAILED, 'failed'))
  );
  // The held message comes back to the user (the chat puts it back in the box, or offers it back).
  const giveBackHeld = useCallback(() => {
    const message = heldRef.current;
    heldRef.current = null;
    setHeld(null);
    message?.message.cancel();
  }, []);
  const onBeforeSend = useCallback(
    (text: string, queue: BeforeSendDetail['queue']) => {
      gate.answered();
      const app = live.current.active;
      if (app?.state !== 'suspended') return;
      // The chat shows the message at once, waiting, and holds while the app resumes (so no other
      // message reaches here meanwhile; one whose wait the chat ended by itself is simply replaced).
      heldRef.current = {
        message: queue(APP_STARTING_HOLD),
        app: app.app,
        chatId: chatIdRef.current,
        started: false,
      };
      setHeld(heldRef.current);
      // The page's one start (`openRef`), as every other: never an empty app in place of a sleeping one.
      void openRef.current(app.app).then(
        // Unless the user moved on meanwhile.
        ({ sandbox }) => {
          if (heldRef.current?.app === sandbox.app) setActiveName(sandbox.name);
        },
        giveBackHeld
      );
    },
    [gate, giveBackHeld]
  );
  // A released message belongs to the app it was written for, and to this page.
  useEffect(() => {
    released.current?.cancel();
    released.current = null;
  }, [activeName]);
  useEffect(
    () => () => {
      released.current?.cancel();
      heldRef.current?.message.cancel();
    },
    []
  );
  useEffect(() => {
    if (!held) return;
    // The app was closed, another opened, or another chat opened meanwhile.
    if (!active || active.app !== held.app || chatId !== held.chatId) return giveBackHeld();
    // Paused again once it had started (paused by hand, or from another tab).
    if (active.state === 'suspended') {
      if (held.started) giveBackHeld();
      return;
    }
    if (active.state === 'starting') {
      if (!held.started) {
        heldRef.current = { ...held, started: true };
        setHeld(heldRef.current);
      }
      return;
    }
    // Running, but its tools are not handed to the chat (an address outside the sandbox service).
    if (!mcpServers.length) return giveBackHeld();
    // Running with its tools handed over: the chat sends it once it can (after listing them).
    heldRef.current = null;
    setHeld(null);
    released.current = held.message;
    held.message.release();
  }, [held, active, chatId, mcpServers, giveBackHeld]);
  // Paused (or its tools gone) after the release but before the chat sent it: it would go without the
  // app's tools, and nothing would wake the app. It comes back to the user instead.
  const runningWithTools = active?.state === 'running' && mcpServers.length > 0;
  // create_app's `toolsReady`: a new app's tools reach the reply that made it once the app runs and
  // its tools are handed to the chat (the chat reads them as it builds the reply's tools again), or
  // not at all after APP_START_TIMEOUT_MS. One wait per app; the latest call wins.
  const toolsWaiters = useRef(new Map<string, (ready: boolean) => void>());
  const [toolsAsked, setToolsAsked] = useState(0);
  const toolsReadyRef = useRef(
    (app: string) =>
      new Promise<boolean>((resolve) => {
        toolsWaiters.current.get(app)?.(false);
        const timer = setTimeout(() => settle(false), APP_START_TIMEOUT_MS);
        const settle = (ready: boolean) => {
          clearTimeout(timer);
          if (toolsWaiters.current.get(app) === settle) toolsWaiters.current.delete(app);
          resolve(ready);
        };
        toolsWaiters.current.set(app, settle);
        setToolsAsked((n) => n + 1);
      })
  );
  useEffect(() => {
    if (!active) return;
    for (const [app, settle] of [...toolsWaiters.current]) {
      // Another app opened, or this one runs with its tools handed to the chat.
      if (app !== active.app) settle(false);
      else if (runningWithTools) settle(true);
    }
  }, [active, runningWithTools, toolsAsked]);
  useEffect(() => () => toolsWaiters.current.forEach((settle) => settle(false)), []);
  // Set up: one fixed message, as the user's, once (the card goes as it is pressed).
  const forkSetUp = () => {
    const chat = chatRef.current;
    if (!chat) return;
    dismissForkSetup();
    void chat.send(FORK_SETUP_MESSAGE);
  };
  useEffect(() => {
    if (runningWithTools || !released.current) return;
    released.current.cancel();
    released.current = null;
  }, [runningWithTools]);
  // The chat gives a held message back by itself after QUEUE_TIMEOUT_MS (or on its Edit) and says
  // nothing, so the page's record of it ends then too: the app's status stops reading "starting" if
  // the resume never got it going. Cancelling one the chat already gave back does nothing.
  const holding = !!held;
  useEffect(() => {
    if (!holding) return;
    const timer = setTimeout(giveBackHeld, HELD_RECORD_MS);
    return () => clearTimeout(timer);
  }, [holding, giveBackHeld]);

  const onChatChange = useCallback(
    (id: string | null) => {
      gate.answered();
      chatIdRef.current = id;
      setChatId(id);
    },
    [gate]
  );

  // A failed reply waiting on its app is not asked for after a message of the user's, nor in another
  // chat: at once, as the chat can say it can send before the next render.
  const onSend = useCallback(
    (text: string, queue: BeforeSendDetail['queue'], edit = false) => {
      // Before the message may be kept back: a resume ask and a waiting message never both act.
      endResumeAsk();
      lastSent.current = text;
      // A message the user sends takes the free-a-slot card away (its own re-send goes after it went).
      setSlot(null);
      // A message of the user's (or Set up itself) answers the fork's Set up card.
      dismissForkSetup();
      dismissWorkArrival();
      // A sent submit is told to the reply to this message, and to an edit of it, not after.
      submittedRef.current = heldSubmitAfterSend(submittedRef.current, edit);
      // A new turn: the chat's own asks for a reply after it start afresh.
      const chat = `\n${chatIdRef.current}`;
      for (const keys of [autoGaveUp.current, autoWoke.current])
        keys.forEach((key) => key.endsWith(chat) && keys.delete(key));
      onBeforeSend(text, queue);
    },
    [endResumeAsk, onBeforeSend, dismissForkSetup, dismissWorkArrival]
  );
  const onChatReady = useCallback(() => setChatReady(true), []);
  const onChatOpened = useCallback(
    (id: string | null) => {
      if (id !== chatIdRef.current) {
        endResumeAsk();
        setSlot(null);
        // The card re-sends a message of the chat it was sent in, never of another.
        lastSent.current = null;
      }
      onChatChange(id);
      checkOpenedChat(id);
    },
    [endResumeAsk, onChatChange, checkOpenedChat]
  );

  const starting =
    !!held ||
    (sandboxes.open.isPending && sandboxes.open.variables === active?.app) ||
    (!!active && startingApp === active.app);
  const status = active && (starting ? APP_STATUS.starting : APP_STATUS[active.state]);
  /** The switcher chip's status dot (phones show the dot; the name says the status in words). */
  const statusDot = active && (starting ? STATUS_DOT.starting : STATUS_DOT[active.state]);
  /**
   * Starts a paused app (the paused notice, the app menu's Start, a switcher pick, an export): finds,
   * creates or resumes it, pausing the one that runs. The one start a user asks for by hand.
   */
  const startApp = useCallback(async (target: Sandbox) => {
    setStartingApp(target.app);
    setStartError(null);
    try {
      const result = await openRef.current(target.app);
      const opened = result.sandbox;
      // Unless the user moved on meanwhile; a deleted app comes back under a new name.
      if (live.current.active?.app === opened.app) setActiveName(opened.name);
      return result;
    } catch (error) {
      setStartError({ app: target.app, error });
      throw error;
    } finally {
      setStartingApp((current) => (current === target.app ? null : current));
    }
  }, []);
  const startByHand = useCallback(
    (target: Sandbox) => {
      if (target.state === 'suspended') startedByHand.current = target.app;
      void startApp(target).catch(() => {
        if (startedByHand.current === target.app) startedByHand.current = null;
      });
    },
    [startApp]
  );
  startPausedRef.current = startByHand;
  // Picking a paused app starts it, which pauses the one that runs.
  const selectApp = (sandbox: Sandbox) => {
    if (sandbox.name !== activeName) followChat(sandbox.app, !!active);
    setActiveName(sandbox.name);
    setSwitcherOpen(false);
    if (sandbox.state === 'suspended') startByHand(sandbox);
  };
  const exportApp = useCallback(
    async (target: Sandbox) => {
      if (!sandboxClient || exportingRef.current) return;
      exportingRef.current = target.name;
      setExporting(target.name);
      try {
        const blob = await exportAppZip({
          client: sandboxClient,
          sandbox: target,
          start: startApp,
          discard: (name) => removeRef.current(name).then(() => onRemovedRef.current(name)),
        });
        const filename = exportFileName(target.app);
        saveBlob(blob, filename);
        showSuccessNotification({
          title: `Downloaded ${filename}`,
          message: EXPORT_NOTE,
          autoClose: 8000,
        });
      } catch (error) {
        showErrorNotification({
          error: new Error(error instanceof AppExportError ? error.message : EXPORT_FAILED),
        });
      } finally {
        exportingRef.current = null;
        setExporting(null);
      }
    },
    [sandboxClient, startApp]
  );
  const onRemoved = (name: string) => {
    // A new app deleted while its reply waits for its tools: they will not come.
    const app = live.current.apps?.find((s) => s.name === name)?.app;
    if (app) toolsWaiters.current.get(app)?.(false);
    appTools.forget(name);
    if (name === activeName) setActiveName(null);
  };
  const removeRef = useRef(sandboxes.remove.mutateAsync);
  removeRef.current = sandboxes.remove.mutateAsync;
  const onRemovedRef = useRef(onRemoved);
  onRemovedRef.current = onRemoved;
  // "Work on this app": the drift check's and the reset's export (started first if it is paused),
  // and the reset's delete, as the page's own Export and Delete do them.
  workExportRef.current = async (target: Sandbox) => {
    if (!sandboxClient) throw new AppExportError(EXPORT_GONE, 'gone');
    return exportAppZip({
      client: sandboxClient,
      sandbox: target,
      start: startApp,
      discard: (gone) => removeRef.current(gone).then(() => onRemovedRef.current(gone)),
    });
  };
  workRemoveRef.current = (name: string) =>
    removeRef.current(name).then(() => onRemovedRef.current(name));
  // The bundle a Submit for review press sends: the app's export (started first if it is paused).
  prepareSubmitRef.current = async (name: string) => {
    const target = live.current.apps?.find((s) => s.name === name);
    if (!sandboxClient || !target) throw new AppExportError(EXPORT_GONE, 'gone');
    const blob = await exportAppZip({
      client: sandboxClient,
      sandbox: target,
      start: startApp,
      discard: (gone) => removeRef.current(gone).then(() => onRemovedRef.current(gone)),
    });
    return submitBundleFromExport(blob, target.app);
  };
  /**
   * The free-a-slot card's delete, once confirmed: then the request that hit the limit carries on by
   * itself. The chat asks its latest message again (`askAgain`), replacing the refusal with a fresh
   * reply, so the message is never shown twice.
   */
  const freeSlot = (target: Sandbox) =>
    confirmDeleteApp(target.app, async () => {
      setSlot((shown) => shown && { ...shown, deleting: true, error: null });
      try {
        await sandboxes.remove.mutateAsync(target.name);
      } catch (error) {
        setSlot((shown) => shown && { ...shown, deleting: false, error });
        return;
      }
      onRemoved(target.name);
      forgetSleepingOf(target);
      // Unless the card went meanwhile (the user sent something else).
      const message = slotRef.current?.message ?? null;
      const chat = chatRef.current;
      setSlot(null);
      if (!message || !chat) return;
      // A chat that cannot ask it again now gives it back to the user to send instead.
      if (!(chat.canSend && (await chat.askAgain()))) chat.giveBack(message);
    });
  type AppIssue = {
    app: string;
    action: 'wake' | 'sleep' | 'delete';
    name?: string;
    error: unknown;
  };
  const [appIssue, setAppIssue] = useState<AppIssue | null>(null);
  const [deletingSleeping, setDeletingSleeping] = useState<string | null>(null);
  const [goingToSleep, setGoingToSleep] = useState<string[]>([]);
  const waking =
    hibernate && sandboxes.wake.isPending ? sandboxes.wake.variables?.app ?? null : null;
  /** The keys of every app awake now: never offered or deleted as "the oldest sleeping app". */
  const liveAppKeys = () => (live.current.apps ?? []).map((s) => s.app);
  const deleteSleepingApp = async (app: string, why: 'user' | 'limit') => {
    setDeletingSleeping(app);
    try {
      await trpcVanilla.appHibernation.deleteMine.mutate({ app, why });
    } finally {
      setDeletingSleeping(null);
      void utils.appHibernation.listMine.invalidate();
    }
  };
  /**
   * 🔴 ONLY after the user confirmed deleting `deleted` (its menu's Delete app, or the free-a-slot
   * card), and ONLY when this browser woke `deleted` FROM that record (lineage: sleepLineage.ts):
   * a woken app's record is kept while it is awake, so deleting the app deletes the record too,
   * or it would come back as Sleeping. NEVER from `onRemoved`, which internal cleanup also calls
   * (an export or submit discarding the empty app a start made in place of one put to sleep
   * meanwhile). Any sandbox without that lineage leaves the record alone (it may be the app's only
   * copy); the Sleeping row's own Delete removes it. civitai deletes only a record still holding
   * that archive (`sha256`).
   */
  function forgetSleepingOf(deleted: Sandbox) {
    if (!hibernate) return;
    const record = live.current.sleeping?.find((s) => s.app === deleted.app);
    const lineage = lineageOf(userIdRef.current, deleted.name);
    if (!record || !lineage || lineage !== record.sha256) return;
    void trpcVanilla.appHibernation.deleteMine
      .mutate({ app: deleted.app, sha256: lineage })
      .catch(() => undefined)
      .finally(() => void trpcUtils.current.appHibernation.listMine.invalidate());
  }
  const wakeByHand = async (app: string) => {
    setAppIssue(null);
    try {
      const woken = await wakeRef.current(app);
      // The same app key: its chat on this browser comes back with it.
      followChat(app, !!live.current.active);
      setActiveName(woken.sandbox.name);
      setSwitcherOpen(false);
    } catch (error) {
      setAppIssue({ app, action: 'wake', error });
    }
  };
  const sleepByHand = (target: Sandbox) => {
    setAppIssue(null);
    sandboxes.sleep.mutate(target.name, {
      onSuccess: () => setGoingToSleep((names) => [...names, target.name]),
      onError: (error) =>
        setAppIssue({ app: target.app, action: 'sleep', name: target.name, error }),
    });
  };
  const deleteSleepingByHand = (app: string) => {
    setAppIssue(null);
    deleteSleepingApp(app, 'user').catch((error) => setAppIssue({ app, action: 'delete', error }));
  };
  const deleteOldestThenRetry = async (oldest: string) => {
    const issue = appIssue;
    // 🔴 Never the app being woken, nor any app awake now (checked again as it runs).
    if (!safeOldest(oldest, { app: issue?.app, live: liveAppKeys() })) return;
    try {
      await deleteSleepingApp(oldest, 'limit');
    } catch (error) {
      if (issue) setAppIssue({ ...issue, error });
      return;
    }
    if (issue?.action === 'wake') return wakeByHand(issue.app);
    const target = issue?.name ? live.current.apps?.find((s) => s.name === issue.name) : null;
    if (target) sleepByHand(target);
    else setAppIssue(null);
  };
  const freeSleepingSlot = async (oldest: string) => {
    // 🔴 Never an app awake now (checked again as it runs).
    if (!safeOldest(oldest, { live: liveAppKeys() })) return;
    setSlot((shown) => shown && { ...shown, deleting: true, error: null });
    try {
      await deleteSleepingApp(oldest, 'limit');
    } catch (error) {
      setSlot((shown) => shown && { ...shown, deleting: false, error });
      return;
    }
    const message = slotRef.current?.message ?? null;
    const chat = chatRef.current;
    setSlot(null);
    if (!message || !chat) return;
    if (!(chat.canSend && (await chat.askAgain()))) chat.giveBack(message);
  };
  // An app going to sleep leaves the list once it is archived: both lists are read again until then.
  useEffect(() => {
    if (goingToSleep.length === 0) return;
    const poll = setInterval(() => {
      void refetchRef.current({ cancelRefetch: false });
      void trpcUtils.current.appHibernation.listMine.invalidate();
    }, GOING_TO_SLEEP_POLL_MS);
    return () => clearInterval(poll);
  }, [goingToSleep.length]);
  useEffect(() => {
    const listed = sandboxes.list.data;
    if (!listed) return;
    setGoingToSleep((names) => {
      const still = names.filter((name) => listed.some((s) => s.name === name));
      return still.length === names.length ? names : still;
    });
  }, [sandboxes.list.data]);

  // A failed start is told on its app's notice, until another app is opened.
  useEffect(() => setStartError(null), [activeName]);
  // The paused notice stays with an app it showed paused while that app starts.
  useEffect(() => {
    if (active?.state === 'suspended') setPausedSeen(active.name);
    else if (active?.state !== 'starting') setPausedSeen(null);
  }, [active?.name, active?.state]);
  // The open app is starting (by any path): the page asks for its apps itself until it runs, a
  // stop at APP_START_TIMEOUT_MS saying so. Check again asks afresh.
  const waitingToRun = !!sandboxClient && !!active && (active.state === 'starting' || starting);
  const [startSlow, setStartSlow] = useState<string | null>(null);
  const [checks, setChecks] = useState(0);
  useEffect(() => {
    if (!waitingToRun || !active) {
      setStartSlow(null);
      return;
    }
    const name = active.name;
    // Never cancelling a list request already on its way.
    const poll = setInterval(
      () => void refetchRef.current({ cancelRefetch: false }),
      APP_START_POLL_MS
    );
    const timeout = setTimeout(() => {
      clearInterval(poll);
      setStartSlow(name);
    }, APP_START_TIMEOUT_MS);
    return () => {
      clearInterval(poll);
      clearTimeout(timeout);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- restarts per app and per Check again
  }, [waitingToRun, active?.name, checks]);
  const checkAgain = () => {
    setStartSlow(null);
    setChecks((n) => n + 1);
    void refetchRef.current();
  };
  const slow = !!active && waitingToRun && startSlow === active.name;
  const showNotice =
    slow ||
    (!!active &&
      (active.state === 'suspended' ||
        (active.state === 'starting' && pausedSeen === active.name)));
  const noticeError = active && startError?.app === active.app ? startError.error : null;
  // An error the notice or the card already shows is not shown twice, and while the card offers to
  // free a slot the kept-apps refusal is not also told above.
  const pageError = appsError(sandboxes);
  const shownBelow =
    !!pageError &&
    (pageError === noticeError ||
      pageError === slot?.error ||
      (!!slot &&
        pageError instanceof SandboxApiError &&
        pageError.kind === 'limit' &&
        !isRunningLimit(pageError)));
  const startNewApp = () => {
    chatOnReady.current = null;
    chatCheckFor.current = null;
    setActiveName(null);
    chatRef.current?.newChat();
    setSwitcherOpen(false);
  };

  const fillRef = useFillScrollParent<HTMLDivElement>();
  /**
   * On the narrow layout the Preview tab keeps the chat at its bottom: the SAME chat pane (one
   * `<civitai-chat>`, never a second one or a copy), docked over the preview's foot (`.dock`).
   * Collapsed, it shows its bar and message box (dictation, send, the paused-app notice); open, about
   * half the screen of it, over the preview. Wide, the chat is beside the preview anyway.
   */
  const wide = useMediaQuery(`(min-width: ${breakpoints.md})`, false, {
    getInitialValueInEffect: false,
  });
  const docked = paneShown && shownTab === 'preview' && !wide;
  dockedRef.current = docked;
  const [dockOpen, setDockOpen] = useState(false);
  const [unread, setUnread] = useState(false);
  const dock = useChatDock(docked, dockPaneRef);
  const seenLanded = useRef(replies.landed);
  useEffect(() => {
    if (replies.landed === seenLanded.current) return;
    seenLanded.current = replies.landed;
    // A reply landed that the user could not see: only its bar showed.
    if (docked && !dockOpen) setUnread(true);
  }, [replies.landed, docked, dockOpen]);
  useEffect(() => {
    // Seen once the chat is open, here or on the Chat tab (or beside the preview, wide).
    if (!docked || dockOpen) setUnread(false);
    // Back on Preview, the chat starts collapsed again.
    if (!docked) setDockOpen(false);
  }, [docked, dockOpen]);
  // Inside `AppsPageLayout` with `workspace`, the switcher sits on the page title's row.
  const headerSlot = useAppsHeaderSlot();
  const inHeader = (node: ReactNode) => (headerSlot ? createPortal(node, headerSlot) : node);
  const allBuildsLink = allBuildsHref ? (
    <Button
      component={Link}
      href={allBuildsHref}
      variant="subtle"
      color="gray"
      leftSection={<IconLayoutList size={16} />}
      className="min-h-11"
      data-testid="app-assistant-all-builds"
    >
      All builds
    </Button>
  ) : null;
  // Before the workspace is ready, an author's route to their list still shows in the header.
  const allBuildsWhileNotReady = headerSlot && allBuildsLink ? inHeader(allBuildsLink) : null;

  if (!sandboxUrl)
    return (
      <>
        {allBuildsWhileNotReady}
        <Alert color="yellow" variant="light">
          App Assistant can’t build apps on this deployment yet.
        </Alert>
      </>
    );
  if (access.isPending)
    return (
      <>
        {allBuildsWhileNotReady}
        <Center className="py-10">
          <Loader size="sm" />
        </Center>
      </>
    );
  if (
    revoked ||
    (access.error instanceof AssistantTokenError && access.error.code === 'consent_required')
  )
    return (
      <>
        {allBuildsWhileNotReady}
        <EnableCard
          onEnable={() => enable.mutate()}
          pending={enable.isPending}
          error={enable.error}
        />
      </>
    );
  if (access.error)
    return (
      <>
        {allBuildsWhileNotReady}
        <Alert color="red" variant="light">
          <Group justify="space-between" wrap="nowrap" gap="sm">
            <Text size="sm">
              {access.error instanceof Error
                ? access.error.message
                : 'App Assistant is unavailable.'}
            </Text>
            <Button
              size="compact-sm"
              variant="light"
              color="red"
              className="min-h-11"
              loading={access.isFetching}
              onClick={() => void access.refetch()}
            >
              Retry
            </Button>
          </Group>
        </Alert>
      </>
    );

  const showSwitcher = !!active || apps.length > 0 || sleeping.length > 0 || !!allBuildsLink;
  const switcher = showSwitcher ? (
    <Popover
      opened={switcherOpen}
      onChange={setSwitcherOpen}
      position={headerSlot ? 'bottom-end' : 'bottom-start'}
      width="min(360px, calc(100vw - 32px))"
      trapFocus
      returnFocus
      shadow="md"
    >
      <Popover.Target>
        <UnstyledButton
          className={clsx(
            'flex min-h-11 min-w-0 max-w-full items-center gap-1.5 rounded-md px-1 md:gap-2 md:px-2',
            // On the title row it gives way to the title; in place it keeps its size.
            headerSlot ? 'shrink' : 'shrink-0 self-start'
          )}
          aria-label={`Switch app: ${active ? `${active.app}, ${status}` : 'no app open'}`}
          onClick={() => setSwitcherOpen((open) => !open)}
        >
          {/* On a phone the switcher is a chip on the one header row: a status dot and the name.
            The status in words stays in its accessible name (and in the list it opens). */}
          {statusDot && (
            <span
              aria-hidden
              className={clsx('size-2 shrink-0 rounded-full', headerSlot && 'md:hidden', statusDot)}
              data-testid="app-switcher-status-dot"
            />
          )}
          <div className="min-w-0">
            <Text fw={600} truncate>
              {active ? active.app : 'No app open'}
            </Text>
            <Text
              size="xs"
              c="dimmed"
              truncate
              className={headerSlot ? 'hidden md:block' : undefined}
            >
              {active ? status : 'Open one of yours, or describe a new one'}
            </Text>
          </div>
          <IconSelector size={16} className="shrink-0" />
        </UnstyledButton>
      </Popover.Target>
      <Popover.Dropdown aria-labelledby={switcherTitleId}>
        <Text id={switcherTitleId} size="xs" fw={600} c="dimmed" tt="uppercase" mb="xs">
          Apps
        </Text>
        <YourAppsList
          sandboxes={sandboxes}
          activeName={activeName}
          onOpen={selectApp}
          onRemoved={onRemoved}
          onNewApp={startNewApp}
          onStart={startByHand}
          onExport={(sandbox) => void exportApp(sandbox)}
          starting={startingApp}
          exporting={exporting}
          {...(hibernate
            ? {
                onSleep: sleepByHand,
                onDeleted: forgetSleepingOf,
                goingToSleep,
                sleepingRows: (
                  <>
                    {sleeping.map((app) => (
                      <SleepingAppRow
                        key={`sleeping:${app.app}`}
                        app={app}
                        waking={waking === app.app}
                        busy={deletingSleeping === app.app}
                        onWake={(key) => void wakeByHand(key)}
                        onDelete={deleteSleepingByHand}
                      />
                    ))}
                    {appIssue && (
                      <li className="list-none">
                        <AppActionError
                          action={appIssue.action}
                          app={appIssue.app}
                          error={appIssue.error}
                          deleting={deletingSleeping !== null}
                          liveApps={apps.map((s) => s.app)}
                          sleepingApps={sleeping.map((s) => s.app)}
                          onDeleteOldest={(oldest) => void deleteOldestThenRetry(oldest)}
                        />
                      </li>
                    )}
                  </>
                ),
              }
            : {})}
        />
        {allBuildsLink && (
          <>
            <Divider my="xs" />
            {/* Closes the list as it navigates, so it does not reopen over the list view. */}
            <div onClickCapture={() => setSwitcherOpen(false)} className="flex flex-col">
              {allBuildsLink}
            </div>
          </>
        )}
      </Popover.Dropdown>
    </Popover>
  ) : null;
  /**
   * Chat | Preview, on the narrow layout whenever there is a preview pane: a live preview, or the
   * pane offering Restart preview (on a phone it is reachable only through this). In the page's
   * title row it is a small control (the header is one row on a phone: title, this, the app
   * switcher); in place, a full-width one. Its labels stay 44px targets either way.
   */
  const tabs = paneShown ? (
    <SegmentedControl
      className={clsx('shrink-0 md:hidden', headerSlot && 'p-0.5')}
      fullWidth={!headerSlot}
      size={headerSlot ? 'xs' : 'md'}
      classNames={{ label: 'min-h-11 flex items-center justify-center' }}
      value={shownTab}
      onChange={(value) => setTab(value as 'chat' | 'preview')}
      data={[
        { value: 'chat', label: 'Chat' },
        { value: 'preview', label: 'Preview' },
      ]}
    />
  ) : null;

  return (
    <div ref={fillRef} className={clsx('flex flex-col gap-3', classes.workspace)}>
      {/* One portal, so the two keep their order in the title row whichever mounted first. */}
      {headerSlot
        ? createPortal(
            <>
              {tabs}
              {switcher}
            </>,
            headerSlot
          )
        : switcher}
      {!switcherOpen && !shownBelow && <AppError error={pageError} />}
      <ForkStatus
        creating={fork.creating}
        problem={fork.problem}
        retry={fork.retry}
        retrying={fork.retrying}
      />
      <WorkStatus creating={work.creating} problem={work.problem} retry={work.retry} />
      {work.arrival && active?.app === work.arrival.app && (
        <WorkArrivalCard
          arrival={work.arrival}
          drift={work.drift}
          reset={work.reset}
          resetting={work.resetting}
          resetError={work.resetError}
        />
      )}
      {fork.setup && active?.app === fork.setup.app && (
        <ForkSetupCard
          parentName={fork.setup.parentName}
          ready={runningWithTools}
          onSetUp={forkSetUp}
        />
      )}
      {!headerSlot && tabs}

      <div className="relative flex min-h-0 flex-1 gap-3">
        <Paper
          withBorder
          radius="md"
          ref={dock.paneRef}
          data-testid="app-assistant-chat-pane"
          data-docked={docked ? (dockOpen ? 'expanded' : 'collapsed') : undefined}
          className={clsx(
            'min-h-0 flex-col overflow-hidden',
            paneShown ? 'md:flex md:w-5/12 md:shrink-0' : 'w-full',
            shownTab === 'chat' || docked ? 'flex w-full' : 'hidden',
            docked && classes.dock
          )}
        >
          <AppAssistantChat
            tokens={tokens}
            tools={tools}
            instructions={instructions}
            mcpServers={mcpServers}
            holdReason={active?.state === 'starting' ? APP_STARTING_HOLD : undefined}
            beforeToolCall={gate.beforeToolCall}
            onToolResult={onToolResult}
            chatRef={chatRef}
            onBeforeSend={onSend}
            onReplyResume={onReplyResume}
            onChatChange={onChatOpened}
            onReplyChange={replies.onReplyChange}
            subagents={subagents ? APP_ASSISTANT_SUBAGENTS : undefined}
            remoteRunner={runner}
            composerTop={
              docked || (showNotice && active) ? (
                <>
                  {docked && (
                    <DockedChatBar
                      ref={dock.barRef}
                      expanded={dockOpen}
                      replying={replies.replying}
                      latest={replies.line}
                      unread={unread}
                      onToggle={() => setDockOpen((open) => !open)}
                    />
                  )}
                  {showNotice && active ? (
                    <PausedAppNotice
                      app={active.app}
                      starting={starting || active.state === 'starting'}
                      canStart={
                        active.state === 'suspended' && (!starting || startingApp === active.app)
                      }
                      pending={startingApp === active.app}
                      pauses={runningOtherApp(apps, active)?.app ?? null}
                      error={noticeError}
                      slow={slow}
                      onCheckAgain={checkAgain}
                      onStart={() => startByHand(active)}
                    />
                  ) : null}
                </>
              ) : null
            }
            threadEnd={
              slot?.sleepingLimit ? (
                <SleepingLimitCard
                  oldest={safeOldest(slot.sleepingLimit.oldest, { live: apps.map((s) => s.app) })}
                  sleepingApps={sleeping.map((s) => s.app)}
                  deleting={slot.deleting}
                  error={slot.error}
                  onDelete={(oldest) => void freeSleepingSlot(oldest)}
                />
              ) : slot ? (
                <FreeUpSlotCard
                  apps={apps}
                  deleting={slot.deleting}
                  error={slot.error}
                  exporting={exporting}
                  onExport={(sandbox) => void exportApp(sandbox)}
                  onDelete={freeSlot}
                />
              ) : null
            }
            onReady={onChatReady}
          />
        </Paper>
        {paneShown && (
          <Paper
            withBorder
            radius="md"
            ref={setPreviewPane}
            data-testid="app-assistant-preview-pane"
            className={clsx(
              'min-h-0 flex-1 flex-col overflow-hidden md:flex',
              shownTab === 'preview' ? 'flex' : 'hidden',
              docked && classes.dockedPreview
            )}
          >
            <AppAssistantPreview
              canPreview={canPreview}
              session={session}
              restart={previewRestart}
              tunnelStatus={tunnelStatus}
              devServerStatus={devServerStatus}
              devServerUp={devServerUp}
              onDirectFrame={forgetDirectHost}
              toolbarExtra={
                session ? (
                  <AppActivityBadge
                    blockId={session.blockId}
                    onTellAssistant={(text) => {
                      // The message box is on screen with the preview: docked under it on a phone,
                      // beside it when wide. So the user stays on the preview.
                      void chatRef.current?.compose(text);
                    }}
                  />
                ) : null
              }
            />
          </Paper>
        )}
      </div>
    </div>
  );
}
