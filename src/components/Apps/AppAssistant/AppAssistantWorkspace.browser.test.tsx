import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { DialogProvider } from '~/components/Dialog/DialogProvider';
import { dialogStore } from '~/components/Dialog/dialogStore';
import type { ReactNode } from 'react';
import type { ChatTool } from '@civitai/components-chat/civitai-chat';
import { gateToolSet } from '@civitai/components-chat/core';
import { openAppNotChosen } from '@civitai/app-assistant';
import type * as TrpcMod from '~/utils/trpc';
import type * as TokenMod from '~/components/Apps/AppAssistant/assistantToken';
import type * as NotificationsMod from '~/utils/notifications';
import type { Sandbox } from '~/components/Apps/AppAssistant/sandboxClient';
import { fakeSandboxFiles } from '~/components/Apps/AppAssistant/__tests__/fakeSandboxFiles';
import type * as SandboxAppBuiltMod from '~/components/Apps/AppAssistant/sandboxAppBuilt';
import { SandboxApiError } from '~/components/Apps/AppAssistant/sandboxClient';
import { firstReplyLine } from '~/components/Apps/AppAssistant/useLatestReply';
import type * as RemoteRunnerMod from '~/components/Apps/AppAssistant/remoteRunner';
// `test/` lives outside `src`, so the `~` alias doesn't reach it — relative import.
import { renderWithProviders } from '../../../../test/component-setup';
import { makeTrpcProxy } from '../../../../test/trpcProxyStub';

const BASE = 'https://sandbox.example';
const sandbox = (name: string, overrides: Partial<Sandbox> = {}): Sandbox => ({
  name,
  app: `app-${name.slice(-4)}`,
  state: 'running',
  mcpUrl: `${BASE}/s/${name}/mcp`,
  createdAt: null,
  lastActivityAt: null,
  expiresAt: null,
  ...overrides,
});

const m = vi.hoisted(() => ({
  chat: null as null | {
    tools: Record<string, ChatTool>;
    instructions: () => string;
    mcpServers: {
      id: string;
      url: string;
      label?: string;
      resultLimit?: { head?: number; tail?: number } | false;
    }[];
    holdReason?: string;
    beforeToolCall?: (
      name: string,
      input: unknown,
      context: { conversationId: string; reply: number }
    ) => { allow: true } | { refuse: string; stop?: boolean; message?: string };
    onToolResult?: (result: {
      name: string;
      input: unknown;
      output: unknown;
      isError: boolean;
    }) => void;
    chatRef?: { current: unknown };
    onBeforeSend?: (
      text: string,
      queue: (waiting?: string) => { text: string; release(): void; cancel(): void }
    ) => void;
    onReplyResume?: (trigger: 'retry' | 'visible' | 'online') => boolean;
    onChatChange?: (chatId: string | null) => void;
    onReplyChange?: (reply: { chatId: string | null; running: boolean; text: string }) => void;
    onReady?: () => void;
    subagents?: unknown;
    composerTop?: ReactNode;
    threadEnd?: ReactNode;
  },
  list: [] as Sandbox[],
  /**
   * The apps as the service has them now, when that differs from the list the page last fetched (the
   * page slept): its list's refetch brings them in.
   */
  service: null as null | Sandbox[],
  /** The list's refetch fails, or never answers. */
  refetchFails: false,
  refetchHangs: false,
  refetches: 0,
  /** The page's own list asks while its open app starts. */
  startPolls: 0,
  open: vi.fn(),
  openReject: null as unknown,
  start: vi.fn(),
  stop: vi.fn(),
  suspend: vi.fn(),
  remove: vi.fn(),
  newChat: vi.fn(),
  chatId: null as string | null,
  /** Each saved chat the page asked the chat to open (`conversationId`), in order. */
  opened: [] as string[],
  /** The chat's message box. */
  box: '',
  /** The chat is listing a just-added app's tools, so it holds as it does for `holdReason`. */
  listing: false,
  /** A saved chat is opening: the chat holds until it is open, as it does for `holdReason`. */
  opening: false,
  /** A message the chat took is on its way to its agent (say, asking for the viewer's grant): it holds. */
  sending: false,
  /** The chat is starting again for a new app: it holds. */
  starting: false,
  /** A reply is running. */
  running: false,
  /**
   * The chat's `dictating`: the user is recording, has just stopped, or what they said is being
   * turned into text. The box keeps what it held until the words are joined to it.
   */
  dictating: false,
  /** What the chat actually sent to the assistant. */
  delivered: [] as string[],
  /** The chat element as the page holds it (`chatRef.current`). */
  element: null as null | EventTarget,
  /** What the chat's `can-send-change` last said. */
  announced: false,
  /**
   * The message the page keeps back with `queue()`, as 0.15.0 shows it: waiting, with `waiting` as its
   * words, until released (then it goes once the chat can send) or cancelled (then it comes back).
   */
  queued: null as null | { text: string; waiting: string; held: boolean },
  /** How many times the page released a kept-back message. */
  releases: 0,
  /** "This message was not sent" notices the chat shows (0.15.0's `giveBack` when the box is taken). */
  notices: [] as string[],
  /** 0.15.0's `giveBack`: into an empty box when the user is not dictating, else a notice (one per text). */
  giveBack: vi.fn((text: string) => {
    if (m.box === text) return true;
    if (!m.box.trim() && !m.dictating) m.box = text;
    else if (!m.notices.includes(text)) m.notices.push(text);
    return true;
  }),
  /** A released message goes once nothing holds the chat but itself and no reply runs. */
  flush: () => {
    const q = m.queued;
    if (!q || q.held || m.running || m.holdsOther()) return;
    m.queued = null;
    m.delivered.push(q.text);
    // A new turn: the failed reply is no longer the latest.
    m.failed = false;
  },
  /**
   * Whether the element holds, as 0.13.0 does, keeping a send in an EMPTY box: the page's
   * `holdReason`, the chat starting again for a new app, a saved chat opening, a message on its way,
   * or a just-added app's tools being listed.
   */
  holds: () => m.holdsOther() || m.queued !== null,
  holdsOther: () =>
    Boolean(m.chat?.holdReason) || m.starting || m.opening || m.sending || m.listing,
  /**
   * The element's `canSend` as 0.13.0 has it: a send would go now (no reply running, nothing holding;
   * the fake chat is always signed in), and its `can-send-change`, fired once each time that changes.
   */
  canSend: () => !m.running && !m.holds(),
  announce: () => {
    m.flush();
    const canSend = m.canSend();
    if (canSend === m.announced) return;
    m.announced = canSend;
    m.element?.dispatchEvent(new CustomEvent('can-send-change', { detail: { canSend } }));
  },
  /**
   * The element's own send, as 0.13.0 has it: nothing while a reply runs; while it holds, the text
   * fills an EMPTY box and nothing fires; otherwise `before-send`, and it goes unless the page cancels
   * it. It never empties the box: the box empties itself when the user presses Send.
   */
  chatSend: async (text: string) => {
    if (m.running) return;
    if (m.holds()) {
      if (!m.box) m.box = text;
      return;
    }
    let open = true;
    let queued = false;
    const queue = (waiting = '') => {
      if (!open) throw new Error('queue() after before-send');
      const q = (m.queued ??= { text, waiting, held: true });
      queued = true;
      return {
        text,
        release: () => {
          if (m.queued !== q || !q.held) return;
          q.held = false;
          m.releases++;
          m.announce();
        },
        cancel: () => {
          if (m.queued !== q) return;
          m.queued = null;
          m.giveBack(text);
          m.announce();
        },
      };
    };
    m.chat?.onBeforeSend?.(text, queue);
    open = false;
    if (queued) {
      m.announce();
      return;
    }
    m.delivered.push(text);
    // The failed reply is no longer the latest: nothing asks for it again.
    m.failed = false;
  },
  send: vi.fn(async (text: string) => m.chatSend(text)),
  /** Each fresh reply `askAgain` asked for, by the message it answers (no new message is delivered). */
  reasked: [] as string[],
  /**
   * As components-chat's `askAgain()`: the latest message asked again, as an edit (`before-send`, which
   * the page may queue), its reply replaced by a fresh one and no second copy of the message added.
   * Nothing while a reply runs, while the chat holds, or with no message.
   */
  askAgain: vi.fn(async () => {
    const text = m.delivered.at(-1);
    if (text === undefined || !m.canSend()) return false;
    let queued = false;
    m.chat?.onBeforeSend?.(text, () => {
      queued = true;
      return { text, release: () => undefined, cancel: () => undefined };
    });
    if (!queued) m.reasked.push(text);
    m.failed = false;
    return true;
  }),
  /** The latest reply lost its connection and can be asked for again (it has a resume point). */
  failed: false,
  /** The chat already asked for the failed reply again by itself: at most once, as 0.14.0 does. */
  autoResumed: false,
  /** The page cancelled the chat's ask by itself (`reply-resume`): its own `retryReply()` then counts as that one ask. */
  autoCancelled: false,
  /** Each time the chat asked for the failed reply again: the `reply-resume` trigger, or `retryReply`. */
  retried: [] as string[],
  /**
   * Whether a just-added server lists its tools as 0.14.0 does: in the element's NEXT update, so
   * `canSend` still reads true until `updateComplete` resolves.
   */
  listsOnUpdate: false,
  /** The element's pending update, as its `updateComplete`. */
  update: null as null | Promise<boolean>,
  /** As 0.14.0's `#retryable()`: a failed reply with a resume point, and the chat can send. */
  retryable: () => m.failed && m.canSend(),
  /** As 0.14.0's `#resumeReply()`: fires `reply-resume`, and asks again unless the page cancels it. */
  resumeReply: (trigger: 'retry' | 'visible' | 'online') => {
    if (m.chat?.onReplyResume?.(trigger)) return false;
    m.failed = false;
    m.retried.push(trigger);
    return true;
  },
  /**
   * As 0.14.0's `#autoResume()`: the page came back into view (or online); the failed reply is asked for
   * again, once, unless the page cancels the ask, which then does not count as the one ask.
   */
  pageWakes: (trigger: 'visible' | 'online' = 'visible') => {
    if (!m.retryable() || m.autoResumed) return;
    if (!m.resumeReply(trigger)) {
      m.autoCancelled = true;
      return;
    }
    m.autoResumed = true;
  },
  /** As 0.14.0's `retryReply()`: asks again, without `reply-resume`, only where Retry would be offered. */
  retryReply: vi.fn(async () => {
    if (!m.retryable()) return false;
    if (m.autoCancelled) m.autoResumed = true;
    m.failed = false;
    m.retried.push('retryReply');
    return true;
  }),
  /** Set to keep the next resume pending until the test settles it. */
  deferOpen: false,
  resume: vi.fn(),
  settleOpen: null as null | (() => void),
  compose: vi.fn(async (text: string) => {
    m.box = text;
  }),
  getToken: vi.fn<(opts?: unknown) => Promise<string>>(async () => 'sandbox-token'),
  enable: vi.fn(async () => 'chat-token'),
  sandboxClient: null as null | { list: () => Promise<unknown> },
  onConsentRequired: null as null | (() => void),
  openError: null as unknown,
  listError: null as unknown,
  listNeverLoaded: true,
  /** The session the preview pane was last rendered with. */
  previewSession: undefined as unknown,
  /** A delete the service refuses. */
  removeReject: null as unknown,
  /** Toasts the page showed. */
  toasts: [] as { kind: 'success' | 'error'; title?: string; message: unknown }[],
  /** Starts, export requests and downloads, in the order they happened. */
  events: [] as string[],
  /** How the gateway answers each export request in turn: a status, or a zip (200) once they run out. */
  exportAnswers: [] as number[],
  /** The bearer each export request carried. */
  exportAuth: [] as (string | null)[],
  /** Files the page handed the browser to save. */
  downloads: [] as { name: string; href: string }[],
  /** How many times the chat stand-in mounted: once per page, as `<civitai-chat>` must be. */
  mounts: 0,
}));

vi.mock('~/components/Apps/AppAssistant/AppAssistantChat', async () => {
  const { useLayoutEffect } = await import('react');
  return {
    AppAssistantChat: (props: NonNullable<typeof m.chat>) => {
      m.chat = props;
      useLayoutEffect(() => {
        // The element's public surface as 0.13.0 has it: `draft`, `dictating` and `canSend` are
        // read-only getters, and `can-send-change` fires on the element.
        if (!props.chatRef) return;
        m.element ??= Object.defineProperties(new EventTarget(), {
          newChat: { value: m.newChat },
          chatId: { get: () => m.chatId },
          conversationId: {
            get: () => m.opened.at(-1),
            set: (id: string) => m.opened.push(id),
          },
          send: { value: m.send },
          compose: { value: m.compose },
          draft: { get: () => m.box },
          dictating: { get: () => m.dictating },
          canSend: { get: () => m.canSend() },
          replying: { get: () => m.running },
          giveBack: { value: m.giveBack },
          retryReply: { value: m.retryReply },
          askAgain: { value: m.askAgain },
          updateComplete: { get: () => m.update ?? Promise.resolve(true) },
        });
        props.chatRef.current = m.element;
      });
      // As the real one, once it has started (`chatRef` set).
      useLayoutEffect(() => props.onReady?.(), []);
      useLayoutEffect(() => {
        m.mounts++;
      }, []);
      // A new `holdReason` re-renders the element, which announces a change of `canSend`.
      useLayoutEffect(() => m.announce(), [props.holdReason]);
      // 0.14.0 starts listing a new server's tools in its next update: `canSend` reads true until then.
      useLayoutEffect(() => {
        if (!m.listsOnUpdate || !props.mcpServers.length) return;
        m.update = new Promise((resolve) =>
          setTimeout(() => {
            m.listing = true;
            m.announce();
            resolve(true);
          }, 0)
        );
      }, [props.mcpServers]);
      // As the real one: the page's content in the chat element's named slots, `thread-end` in the
      // thread and `composer-top` right above the message box, whose Send sends what the box holds.
      return (
        <div data-testid="chat">
          {props.threadEnd ? <div slot="thread-end">{props.threadEnd}</div> : null}
          {props.composerTop ? <div slot="composer-top">{props.composerTop}</div> : null}
          <button
            type="button"
            data-testid="chat-send"
            onClick={() => {
              const text = m.box;
              m.box = '';
              void m.chatSend(text);
            }}
          >
            Send (stand-in)
          </button>
        </div>
      );
    },
  };
});
// The server runner's Restart preview: the page's look for a live preview, the runner's restart,
// and what the pane is handed (`restart`).
/** App hibernate: the sleeping list, civitai's procedures and the wake/sleep the page asks for. */
/**
 * The store listing civitai reads for the open app (`appListings.getMyAssistantListing`): complete,
 * so the listing gate lets a submit through; a test about the listing sets its own.
 */
const listingRead = vi.hoisted(() => ({
  mutate: vi.fn(async ({ app }: { app: string }) => ({
    app,
    listingId: 'apl_workspace',
    name: app,
    tagline: null,
    status: 'draft',
    iconImage: null,
    coverImage: null,
    problems: [] as { code: string; blocking: boolean }[],
  })),
}));

const hib = vi.hoisted(() => ({
  sleeping: [] as {
    app: string;
    sha256: string;
    bytes: number;
    lastActivityAt: string | null;
    hibernatedAt: string;
  }[],
  /** `enabled` of every listMine read the page made. */
  listReads: [] as unknown[],
  getWakeSeed: vi.fn(async (input: { app: string }) => ({
    app: input.app,
    url: `https://archive.example/${input.app}.zip`,
    sha256: 'd'.repeat(64),
    bytes: 512,
    ticket: `ticket-for-${input.app}-0123456789`,
    expiresAt: '2026-11-13T12:10:00.000Z',
  })),
  deleteMine: vi.fn(async (input: { app: string }) => ({ deleted: input.app })),
  /** The page's FRESH read of the records (`listMine.query`), right after an open had to create. */
  listMineQuery: vi.fn(async () => hib.sleeping),
  /** Each wake the page asked for, with the seed it fetched for it. */
  wakes: [] as { app: string; seed: unknown }[],
  /** The next wakes throw these, in turn. */
  wakeRejects: [] as unknown[],
  sleeps: [] as string[],
  sleepReject: null as unknown,
}));
const r = vi.hoisted(() => ({
  /** `fetchPreviewFrame`: unanswered unless a test says otherwise, so no pane appears by itself. */
  probe: vi.fn<(blockId: string) => Promise<unknown>>(),
  restart: vi.fn<(app: string, options: unknown) => Promise<unknown>>(),
  /** `fetchSandboxAppBuilt`: whether the app's sandbox has its project's manifest (built). */
  built:
    vi.fn<
      (
        app: string,
        mcpUrl: string,
        getToken: (opts?: { refresh?: boolean }) => Promise<string>
      ) => Promise<boolean | null>
    >(),
  pane: undefined as undefined | { onRestart: () => void; pending: boolean; error: string | null },
  /** How many times the pane was told the dev server came back up (`devServerUp`). */
  devServerUp: undefined as number | undefined,
  /** What the pane calls when the frame it fetched for a session is a direct preview. */
  onDirectFrame: undefined as undefined | ((session: unknown) => void),
}));
vi.mock('~/components/Apps/AppAssistant/AppAssistantPreview', () => ({
  AppAssistantPreview: ({
    session,
    restart,
    devServerUp,
    onDirectFrame,
    toolbarExtra,
  }: {
    session: unknown;
    restart?: { onRestart: () => void; pending: boolean; error: string | null };
    devServerUp?: number;
    onDirectFrame?: (session: unknown) => void;
    toolbarExtra?: ReactNode;
  }) => {
    m.previewSession = session;
    r.pane = restart;
    r.devServerUp = devServerUp;
    r.onDirectFrame = onDirectFrame;
    // The real pane renders the workspace's `toolbarExtra` in the frame's toolbar.
    return <div data-testid="preview">{toolbarExtra}</div>;
  },
}));
// The preview's App activity badge reads this instead of the network.
const act = vi.hoisted(() => ({
  asked: [] as string[],
  activity: {
    app: 'app-aaaa',
    summary: '6 generations: 6 succeeded (last 3 min ago); 0 failed; 0 in progress; 0 errors',
    items: [],
    omitted: 0,
    unavailable: [],
  },
}));
vi.mock('~/components/Apps/AppAssistant/appActivity', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  fetchAppActivity: async (blockId: string) => {
    act.asked.push(blockId);
    return act.activity;
  },
}));
vi.mock('~/components/Apps/AppAssistant/previewFrame', () => ({
  fetchPreviewFrame: (blockId: string) => r.probe(blockId),
}));
vi.mock('~/components/Apps/AppAssistant/sandboxAppBuilt', () => ({
  fetchSandboxAppBuilt: (
    mcpUrl: string,
    getToken: (opts?: { refresh?: boolean }) => Promise<string>,
    app: string
  ) => r.built(app, mcpUrl, getToken),
}));
vi.mock('~/components/Apps/AppAssistant/remoteRunner', async (importOriginal) => ({
  ...(await importOriginal<typeof RemoteRunnerMod>()),
  restartRunnerPreview: (app: string, options: unknown) => r.restart(app, options),
}));
beforeEach(() => {
  r.probe.mockReset().mockImplementation(() => new Promise(() => undefined));
  r.restart.mockReset();
  // Built unless a test says otherwise: an app opened on a visit has had a preview.
  r.built.mockReset().mockResolvedValue(true);
  r.pane = undefined;
  r.devServerUp = undefined;
  r.onDirectFrame = undefined;
});
vi.mock('~/components/Apps/AppAssistant/useSandboxes', async () => {
  const { useReducer } = await import('react');
  return {
    useSandboxes: (client: { list: () => Promise<unknown> } | null) => {
      m.sandboxClient = client;
      // React Query re-renders its observer when a refetch brings new data.
      const [, rerender] = useReducer((n: number) => n + 1, 0);
      /** The service: finds the app's sandbox, or creates one, which the next list then includes. */
      const serve = (app: string) => {
        m.open(app);
        if (m.openReject) throw m.openReject;
        m.events.push(`start ${app}`);
        const found = m.list.find((s) => s.app === app);
        if (found) return { sandbox: found, created: false };
        const made = sandbox(`sbx-new-${app}`, { app, state: 'starting' });
        m.list = [...m.list, made];
        return { sandbox: made, created: true };
      };
      return {
        list: {
          // A list that never loaded has no data; one whose later poll failed keeps it.
          data: client && !(m.listError && m.listNeverLoaded) ? m.list : undefined,
          // As React Query's: resolves with the result (never throws); a failed one keeps the old data.
          // The page's own asks while its app starts pass `cancelRefetch: false`; they are counted apart,
          // and re-render with what they brought (the tests' other refetches read the result directly).
          refetch: async (opts?: { cancelRefetch?: boolean }) => {
            const startPoll = opts?.cancelRefetch === false;
            if (startPoll) m.startPolls++;
            else m.refetches++;
            await new Promise((resolve) => setTimeout(resolve, 0));
            if (m.refetchHangs) await new Promise<never>(() => undefined);
            if (m.refetchFails) return { isError: true, data: m.list };
            if (m.service) m.list = m.service;
            if (startPoll) rerender();
            return { isError: false, data: m.list };
          },
          isSuccess: !!client,
          isLoading: false,
          error: m.listError,
        },
        open: {
          mutate: (
            app: string,
            opts?: { onSuccess?: (r: { sandbox: Sandbox }) => void; onError?: (e: unknown) => void }
          ) => {
            const settle = () => {
              let served;
              try {
                served = serve(app);
              } catch (error) {
                return opts?.onError?.(error);
              }
              opts?.onSuccess?.(served);
            };
            m.resume(app);
            // The service answers later, never inside the call.
            if (m.deferOpen) m.settleOpen = settle;
            else setTimeout(settle, 0);
          },
          // As `mutate`: the service answers later (or when the test settles it).
          mutateAsync: (app: string) =>
            new Promise((resolve, reject) => {
              const settle = () => {
                try {
                  resolve(serve(app));
                } catch (error) {
                  reject(error);
                }
              };
              m.resume(app);
              if (m.deferOpen) m.settleOpen = settle;
              else setTimeout(settle, 0);
            }),
          isPending: false,
          error: m.openError,
        },
        suspend: { mutate: m.suspend, isPending: false, error: null },
        // App hibernate: the wake asks civitai for its seed as the real one does, then creates.
        wake: {
          mutateAsync: async ({
            app,
            getSeed,
          }: {
            app: string;
            getSeed: (app: string) => Promise<unknown>;
          }) => {
            const seed = await getSeed(app);
            hib.wakes.push({ app, seed });
            const reject = hib.wakeRejects.shift();
            if (reject) throw reject;
            const made = sandbox(`sbx-woken-${app}`, { app, state: 'starting' });
            // A seeded create succeeds only when the app has no sandbox: none other is listed.
            m.list = [...m.list.filter((s) => s.app !== app), made];
            hib.sleeping = hib.sleeping.filter((s) => s.app !== app);
            rerender();
            return {
              sandbox: made,
              created: true,
              alreadyAwake: false,
              sha256: (seed as { sha256: string }).sha256,
            };
          },
          isPending: false,
          variables: undefined,
        },
        sleep: {
          mutate: (
            name: string,
            opts?: { onSuccess?: () => void; onError?: (error: unknown) => void }
          ) => {
            hib.sleeps.push(name);
            if (hib.sleepReject) opts?.onError?.(hib.sleepReject);
            else opts?.onSuccess?.();
          },
          isPending: false,
        },
        remove: {
          mutate: (name: string, opts?: { onSuccess?: () => void }) => {
            m.remove(name);
            m.list = m.list.filter((s) => s.name !== name);
            opts?.onSuccess?.();
          },
          mutateAsync: async (name: string) => {
            m.remove(name);
            await new Promise((resolve) => setTimeout(resolve, 0));
            if (m.removeReject) throw m.removeReject;
            m.list = m.list.filter((s) => s.name !== name);
          },
          isPending: false,
          error: null,
        },
      };
    },
  };
});
vi.mock('~/components/Apps/AppAssistant/assistantToken', async (importOriginal) => ({
  ...(await importOriginal<typeof TokenMod>()),
  createAssistantTokenProvider: (opts?: { onConsentRequired?: () => void }) => {
    m.onConsentRequired = opts?.onConsentRequired ?? null;
    return { getToken: m.getToken, enable: m.enable };
  },
}));
vi.mock('~/utils/notifications', async (importOriginal) => ({
  ...(await importOriginal<typeof NotificationsMod>()),
  showSuccessNotification: ({ title, message }: { title?: string; message: unknown }) =>
    m.toasts.push({ kind: 'success', title, message }),
  showErrorNotification: ({
    title,
    error,
    reason,
  }: {
    title?: string;
    error: { message: string };
    reason?: unknown;
  }) => m.toasts.push({ kind: 'error', title, message: reason ?? error.message }),
}));
vi.mock('~/utils/trpc', async (importOriginal) => {
  const real = await importOriginal<typeof TrpcMod>();
  const appHibernation = {
    getWakeSeed: { mutate: hib.getWakeSeed },
    deleteMine: { mutate: hib.deleteMine },
    listMine: { query: hib.listMineQuery },
  };
  return {
    ...real,
    trpc: makeTrpcProxy({
      'blocks.startDevTunnel': { useMutation: () => ({ mutateAsync: m.start }) },
      'blocks.stopDevTunnel': { useMutation: () => ({ mutateAsync: m.stop }) },
      'appHibernation.listMine': {
        useQuery: (_input: unknown, opts?: { enabled?: boolean }) => {
          hib.listReads.push(opts?.enabled);
          return { data: opts?.enabled ? hib.sleeping : undefined };
        },
      },
    }),
    trpcVanilla: new Proxy(real.trpcVanilla, {
      get: (target, key) =>
        key === 'appHibernation'
          ? appHibernation
          : key === 'appListings'
          ? new Proxy(Reflect.get(target, key, target) as object, {
              get: (listings, name) =>
                name === 'getMyAssistantListing' ? listingRead : Reflect.get(listings, name),
            })
          : Reflect.get(target, key, target),
    }),
  };
});

const {
  APP_LIST_REFRESH_TIMEOUT_MS,
  APP_START_POLL_MS,
  APP_START_TIMEOUT_MS,
  AppAssistantWorkspace,
  HELD_RECORD_MS,
  RESUME_ASK_TIMEOUT_MS,
} = await import('./AppAssistantWorkspace');
const { AssistantTokenError } = await import('~/components/Apps/AppAssistant/assistantToken');

const KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIExampleExample sandbox-dev-tunnel';
const ctx = { signal: new AbortController().signal, conversationId: 'c', files: [] };
const conv = { conversationId: 'c', reply: 1 };

const Workspace = () => (
  <>
    <AppAssistantWorkspace canPreview sandboxUrl={BASE} />
    <DialogProvider />
  </>
);

async function mount() {
  await page.viewport(1440, 900);
  const screen = renderWithProviders(<Workspace />);
  await expect.element(page.getByTestId('chat')).toBeInTheDocument();
  return screen;
}

const switcher = () => page.getByRole('button', { name: /^Switch app:/ });

/** Opens `app` from the app switcher, as a user does. */
async function openFromSwitcher(app: string) {
  await switcher().click();
  await page
    .getByRole('dialog', { name: 'Apps' })
    .getByRole('button', { name: new RegExp(`^${app}`) })
    .click();
  await expect.element(page.getByRole('dialog')).not.toBeInTheDocument();
  await expect.element(switcher()).toHaveAccessibleName(new RegExp(`^Switch app: ${app},`));
}

async function openFirst() {
  await openFromSwitcher('app-aaaa');
}

/**
 * The user edits a field in the chat. Outside the chat's shadow root that is an `input` event
 * retargeted to the element itself, whichever field it came from.
 */
function fireInput() {
  document
    .querySelector('[data-testid="chat"]')!
    .dispatchEvent(new InputEvent('input', { bubbles: true, composed: true }));
}

/** The user edits the message box. */
function type(text: string) {
  m.box = text;
  fireInput();
}

/** The chat starts or stops listing a just-added app's tools, and says so if that changes `canSend`. */
function setListing(listing: boolean) {
  m.listing = listing;
  m.announce();
}

/** The user types `text` and presses Send, which does nothing while the chat holds or replies. */
async function userSends(text: string) {
  type(text);
  // Send is off while the chat holds, a reply runs, or a message waits in it.
  if (m.chat?.holdReason || m.listing || m.running || m.queued) return;
  m.box = '';
  await m.chatSend(text);
}

/**
 * Dictation ends as 0.12.0 ends it: what was said is joined to whatever is in the box, and only then
 * does `dictating` read false.
 */
function endDictation(words: string) {
  m.box = [m.box.trim(), words].filter(Boolean).join(' ');
  m.dictating = false;
}

const settle = (ms = 50) => new Promise((resolve) => setTimeout(resolve, ms));

async function startPreview(blockId: string) {
  await m.chat!.tools.start_preview.execute({ public_key: KEY, block_id: blockId }, ctx);
}

afterEach(() => {
  vi.useRealTimers();
});

beforeEach(() => {
  m.chat = null;
  m.list = [sandbox('sbx-aaaaaaaaaaaa'), sandbox('sbx-bbbbbbbbbbbb')];
  m.service = null;
  m.refetchFails = false;
  m.refetchHangs = false;
  m.refetches = 0;
  m.startPolls = 0;
  m.open.mockReset();
  m.openReject = null;
  m.start.mockReset().mockResolvedValue({
    sessionId: 'bki_1',
    host: 'dev-0123456789abcdef.civit.ai',
    sshHostPublicKey: 'ssh-ed25519 AAAAhostkey',
  });
  m.stop.mockReset().mockResolvedValue({ ok: true });
  m.suspend.mockReset();
  m.remove.mockReset();
  m.newChat.mockReset();
  m.chatId = null;
  m.opened = [];
  m.send.mockClear();
  m.askAgain.mockClear();
  m.reasked = [];
  m.box = '';
  m.listing = false;
  m.opening = false;
  m.sending = false;
  m.starting = false;
  m.running = false;
  m.dictating = false;
  m.delivered = [];
  m.failed = false;
  m.autoResumed = false;
  m.autoCancelled = false;
  m.retried = [];
  m.listsOnUpdate = false;
  m.update = null;
  m.retryReply.mockClear();
  m.element = null;
  m.announced = false;
  m.queued = null;
  m.releases = 0;
  m.notices = [];
  m.giveBack.mockClear();
  m.deferOpen = false;
  m.resume.mockClear();
  m.settleOpen = null;
  m.compose.mockClear();
  localStorage.clear();
  m.getToken.mockReset().mockResolvedValue('sandbox-token');
  m.enable.mockClear();
  m.sandboxClient = null;
  m.onConsentRequired = null;
  m.openError = null;
  m.listError = null;
  m.listNeverLoaded = true;
  m.previewSession = undefined;
  m.removeReject = null;
  m.toasts = [];
  m.events = [];
  m.exportAnswers = [];
  m.exportAuth = [];
  m.downloads = [];
  m.mounts = 0;
});

// Each test renders its own DialogProvider; the store is global, so empty it between tests.
afterEach(() => dialogStore.closeAll());

describe('AppAssistantWorkspace with no apps', () => {
  test('shows only the chat: no app switcher, no preview and no Chat/Preview switch', async () => {
    m.list = [];
    await mount();
    expect(document.body.textContent).not.toMatch(/No app open|sandbox|Preview/i);
    expect(document.querySelector('[aria-label^="Switch app"]')).toBeNull();
    expect(document.querySelector('[data-testid="app-assistant-preview-pane"]')).toBeNull();
    expect(document.querySelector('[role="radiogroup"]')).toBeNull();
  });

  test('NEGATIVE CONTROL: with apps, the switcher says none is open, and a started preview brings the preview and the switch', async () => {
    await mount();
    await expect.element(switcher()).toHaveAccessibleName('Switch app: no app open');
    await expect.element(page.getByText('No app open')).toBeVisible();
    await openFirst();
    await startPreview('my-app');
    await expect.element(page.getByTestId('preview')).toBeInTheDocument();
    expect(document.querySelector('[role="radiogroup"]')).not.toBeNull();
  });

  test('a later poll that fails keeps the apps listed, without an alarm', async () => {
    m.listError = new SandboxApiError('Sandbox service error (503)', 503, 'unavailable');
    m.listNeverLoaded = false;
    await mount();
    await expect.element(switcher()).toBeVisible();
    expect(document.body.textContent).not.toMatch(/could not be reached/);
    await switcher().click();
    await expect.element(page.getByRole('dialog').getByText('New app')).toBeVisible();
    expect(document.body.textContent).not.toMatch(/could not be reached/);
  });

  test('a list that fails to load is reported, not shown as having no apps', async () => {
    m.list = [];
    m.listError = new SandboxApiError('Sandbox service error (503)', 503, 'unavailable');
    await mount();
    await expect
      .element(page.getByText('Your apps could not be reached right now. Try again in a moment.'))
      .toBeVisible();
    expect(document.body.textContent).not.toMatch(/Sandbox service error/);
  });
});

describe('AppAssistantWorkspace create_app (the first build request makes an app)', () => {
  test('creates an app named from the request, opens it and holds the chat until it runs', async () => {
    m.list = [];
    const screen = await mount();
    // It answers once the app runs and its tools are the chat's (`reopenTools`), below.
    const made = Promise.resolve(m.chat!.tools.create_app.execute({ name: 'Tip Calculator' }, ctx));
    await vi.waitFor(() => expect(m.open).toHaveBeenCalledWith('tip-calculator'));
    await expect.element(page.getByText('tip-calculator', { exact: true })).toBeVisible();
    await expect.element(page.getByText('Starting…')).toBeVisible();
    expect(m.chat!.holdReason).toBe('Your app is starting…');
    expect(m.chat!.instructions()).toMatch(/for the app "tip-calculator"/);

    // Once it runs, its tools are handed to the chat.
    m.list = [{ ...m.list[0], state: 'running' }];
    screen.rerender(<Workspace />);
    await vi.waitFor(() => expect(m.chat!.holdReason).toBeUndefined());
    expect(m.chat!.mcpServers).toEqual([
      expect.objectContaining({
        id: 'sandbox',
        label: 'your app',
        // As the runner's: enough of a file or a test run that it is not read again.
        resultLimit: { head: 6000, tail: 18000 },
      }),
    ]);
    expect(await made).toMatchObject({
      app: 'tip-calculator',
      state: 'starting',
      reopenTools: true,
    });
  });

  test('after a limit, create_app is refused for the rest of the reply without asking the service again', async () => {
    m.list = [
      sandbox('sbx-aaaaaaaaaaaa', { state: 'suspended' }),
      sandbox('sbx-bbbbbbbbbbbb', { state: 'suspended' }),
      sandbox('sbx-cccccccccccc', { state: 'suspended' }),
    ];
    await mount();
    m.openReject = new SandboxApiError('sandbox limit (3) reached; delete one first', 409, 'limit');
    expect(m.chat!.beforeToolCall!('create_app', {}, conv)).toEqual({ allow: true });
    await expect(
      Promise.resolve(m.chat!.tools.create_app.execute({ name: 'Fourth app' }, ctx))
    ).rejects.toThrow(/Choose one to delete in the card under the chat/);
    expect(m.open).toHaveBeenCalledTimes(1);

    expect(m.chat!.beforeToolCall!('create_app', {}, conv)).toEqual({
      refuse: expect.stringMatching(/^You already have as many apps as you can keep\./),
    });
    // The next reply may try again (the user may have deleted one).
    expect(m.chat!.beforeToolCall!('create_app', {}, { ...conv, reply: 2 })).toEqual({
      allow: true,
    });
  });

  test('an app create_app made and the page then deleted is not reused by name', async () => {
    m.list = [sandbox('sbx-aaaaaaaaaaaa', { app: 'game', state: 'suspended' })];
    await mount();
    // Not awaited: it answers only once the app runs (`toolsReady`).
    void m.chat!.tools.create_app.execute({ name: 'Game' }, ctx);
    await vi.waitFor(() => expect(m.open).toHaveBeenLastCalledWith('game-2'));
    const made = m.list.find((s) => s.app === 'game-2')!;
    await switcher().click();
    await page.getByRole('button', { name: 'Actions for game-2' }).click();
    await page.getByRole('menuitem', { name: 'Delete app' }).click();
    await page.getByRole('button', { name: 'Delete app' }).click();
    expect(m.remove).toHaveBeenCalledWith(made.name);

    // The same app shows up again (listed late) and is opened from the list.
    m.list = [...m.list, made];
    await openFromSwitcher('game-2');
    m.open.mockClear();
    void m.chat!.tools.create_app.execute({ name: 'Game' }, ctx);
    await vi.waitFor(() => expect(m.open).toHaveBeenCalledWith('game-3'));
  });

  test('a refused set_checklist still counts against the per-reply tool-call limit', async () => {
    m.list = [];
    await mount();
    for (let i = 0; i < 300; i++)
      expect(m.chat!.beforeToolCall!('set_checklist', {}, conv)).toHaveProperty('refuse');
    expect(m.chat!.beforeToolCall!('set_checklist', {}, conv)).toMatchObject({ stop: true });
  });

  test('numbers a name the user already has', async () => {
    m.list = [sandbox('sbx-aaaaaaaaaaaa', { app: 'tip-calculator', state: 'suspended' })];
    await mount();
    void m.chat!.tools.create_app.execute({ name: 'tip calculator' }, ctx);
    await vi.waitFor(() => expect(m.open).toHaveBeenCalledWith('tip-calculator-2'));
  });

  test('at the app limit, tells the assistant to have the user delete one, and shows why', async () => {
    m.list = [
      sandbox('sbx-aaaaaaaaaaaa', { state: 'suspended' }),
      sandbox('sbx-bbbbbbbbbbbb', { state: 'suspended' }),
      sandbox('sbx-cccccccccccc', { state: 'suspended' }),
    ];
    const screen = await mount();
    m.openReject = new SandboxApiError('sandbox limit (3) reached; delete one first', 409, 'limit');
    await expect(
      Promise.resolve(m.chat!.tools.create_app.execute({ name: 'Fourth app' }, ctx))
    ).rejects.toThrow(/Choose one to delete in the card under the chat/);
    m.openError = m.openReject;
    screen.rerender(<Workspace />);
    await expect.element(page.getByText('You have as many apps as you can keep')).toBeVisible();
    await expect.element(page.getByText('No app open')).toBeVisible();
  });

  test('refuses set_checklist until an app is open, then lets it through', async () => {
    m.list = [];
    await mount();
    expect(m.chat!.beforeToolCall!('set_checklist', {}, conv)).toEqual({
      refuse: expect.stringMatching(/^There is no app yet to plan features for\./),
    });
    void m.chat!.tools.create_app.execute({ name: 'Quiz' }, ctx);
    await vi.waitFor(() =>
      expect(m.chat!.beforeToolCall!('set_checklist', {}, conv)).toEqual({ allow: true })
    );
  });
});

describe('AppAssistantWorkspace app switcher', () => {
  test('lists the apps in plain words, and picking a paused one starts it', async () => {
    m.list = [sandbox('sbx-aaaaaaaaaaaa'), sandbox('sbx-bbbbbbbbbbbb', { state: 'suspended' })];
    await mount();
    await switcher().click();
    const dialog = page.getByRole('dialog', { name: 'Apps' });
    await expect.element(dialog.getByText('Running', { exact: true })).toBeVisible();
    await expect.element(dialog.getByText('Paused', { exact: true })).toBeVisible();
    expect(dialog.getByText(/^(running|suspended|starting)$/).elements()).toHaveLength(0);
    expect(document.querySelector('[role="dialog"]')!.textContent).not.toMatch(
      /suspended|sbx-|sandbox/
    );

    await dialog.getByRole('button', { name: /^app-bbbb/ }).click();
    expect(m.open).toHaveBeenCalledWith('app-bbbb');
    await expect.element(switcher()).toHaveAccessibleName(/^Switch app: app-bbbb,/);
  });

  test('INVARIANT: picking an app from the switcher puts focus back on it', async () => {
    await mount();
    await switcher().click();
    // Focus is trapped in the list while it is open, so it has to be given back.
    await vi.waitFor(() => expect(switcher().element()).not.toBe(document.activeElement));
    await page
      .getByRole('dialog', { name: 'Apps' })
      .getByRole('button', { name: /^app-aaaa/ })
      .click();
    await expect.element(page.getByRole('dialog')).not.toBeInTheDocument();
    await expect.element(switcher()).toHaveFocus();
  });

  test('NEGATIVE CONTROL: picking a running app does not ask the service', async () => {
    await mount();
    await openFirst();
    expect(m.open).not.toHaveBeenCalled();
  });

  test('a paused app is shown as paused, with no Resume to press', async () => {
    m.list = [sandbox('sbx-aaaaaaaaaaaa', { state: 'suspended' })];
    await mount();
    await openFirst();
    await expect.element(switcher()).toHaveAccessibleName('Switch app: app-aaaa, Paused');
    expect(document.body.textContent).not.toMatch(/paused, so the assistant|Resume/);
    await switcher().click();
    await page.getByRole('button', { name: 'Actions for app-aaaa' }).click();
    await expect.element(page.getByRole('menuitem', { name: 'Delete app' })).toBeVisible();
    expect(page.getByRole('menuitem', { name: /Resume|Pause/ }).elements()).toHaveLength(0);
  });

  test('the switcher pauses a running app from its menu', async () => {
    await mount();
    await openFirst();
    await switcher().click();
    await page.getByRole('button', { name: 'Actions for app-aaaa' }).click();
    await page.getByRole('menuitem', { name: 'Pause' }).click();
    expect(m.suspend).toHaveBeenCalledWith('sbx-aaaaaaaaaaaa');
  });

  test('deletes the open app only after the confirmation, and closes it', async () => {
    await mount();
    await openFirst();
    await switcher().click();
    await page.getByRole('button', { name: 'Actions for app-aaaa' }).click();
    await page.getByRole('menuitem', { name: 'Delete app' }).click();
    await page.getByRole('button', { name: 'Keep it' }).click();
    expect(m.remove).not.toHaveBeenCalled();
    // An answered confirm stays on screen through its exit transition with its buttons inert:
    // wait for it to go, or the next click can land on the old dialog's button.
    await expect.element(page.getByRole('button', { name: 'Keep it' })).not.toBeInTheDocument();

    await switcher().click();
    await page.getByRole('button', { name: 'Actions for app-aaaa' }).click();
    await page.getByRole('menuitem', { name: 'Delete app' }).click();
    await page.getByRole('button', { name: 'Delete app' }).click();
    expect(m.remove).toHaveBeenCalledWith('sbx-aaaaaaaaaaaa');
    await expect.element(switcher()).toHaveAccessibleName('Switch app: no app open');
  });

  test('deleting another app from the switcher leaves the open one open', async () => {
    await mount();
    await openFirst();
    await switcher().click();
    await page.getByRole('button', { name: 'Actions for app-bbbb' }).click();
    await page.getByRole('menuitem', { name: 'Delete app' }).click();
    await page.getByRole('button', { name: 'Delete app' }).click();
    expect(m.remove).toHaveBeenCalledWith('sbx-bbbbbbbbbbbb');
    await expect.element(switcher()).toHaveAccessibleName('Switch app: app-aaaa, Running');
  });

  test('an open app that disappears from the list (deleted elsewhere) is closed, with its preview', async () => {
    const screen = await mount();
    await openFirst();
    await startPreview('my-app');
    m.list = [m.list[1]];
    screen.rerender(<Workspace />);
    await expect.element(page.getByTestId('preview')).not.toBeInTheDocument();
    await expect.element(page.getByText('No app open')).toBeVisible();
    await vi.waitFor(() => expect(m.stop).toHaveBeenCalledWith({ sessionId: 'bki_1' }));
  });

  test('New app closes the open app and starts a new chat', async () => {
    await mount();
    await openFirst();
    await startPreview('my-app');
    await switcher().click();
    await page.getByRole('button', { name: 'New app' }).click();
    expect(m.newChat).toHaveBeenCalledTimes(1);
    await expect.element(page.getByText('No app open')).toBeVisible();
    expect(document.querySelector('[data-testid="preview"]')).toBeNull();
  });
});

describe('AppAssistantWorkspace auto-resume', () => {
  const paused = () => [
    sandbox('sbx-aaaaaaaaaaaa', { state: 'suspended' }),
    sandbox('sbx-bbbbbbbbbbbb'),
  ];
  /** Opens the paused app the way a visit finds it: open on the page, not started. */
  async function openPaused() {
    m.list = paused();
    const screen = await mount();
    m.chat!.onChatChange!('chat-1');
    // A paused app the page shows open without starting it (as after a visit or another tab pausing it).
    await openFromSwitcher('app-bbbb');
    m.list = [m.list[0], { ...m.list[1], state: 'suspended' }];
    screen.rerender(<Workspace />);
    m.open.mockClear();
    m.resume.mockClear();
    await expect.element(switcher()).toHaveAccessibleName('Switch app: app-bbbb, Paused');
    return screen;
  }
  const runsB = (screen: Awaited<ReturnType<typeof mount>>) => {
    m.list = [m.list[0], { ...m.list[1], state: 'running' }];
    screen.rerender(<Workspace />);
  };

  test('a message to a paused app is shown waiting in the chat, the app resumed, and the message sent once it runs', async () => {
    const screen = await openPaused();
    await userSends('Add a dark mode');
    expect(m.box).toBe('');
    // The chat shows it at once, as the user's, waiting with these words.
    expect(m.queued).toEqual({
      text: 'Add a dark mode',
      waiting: 'Your app is starting…',
      held: true,
    });
    expect(m.resume.mock.calls).toEqual([['app-bbbb']]);
    expect(m.delivered).toEqual([]);
    runsB(screen);
    await vi.waitFor(() => expect(m.delivered).toEqual(['Add a dark mode']));
    expect(m.queued).toBeNull();
    expect(m.box).toBe('');
    expect(m.chat!.holdReason).toBeUndefined();
  });

  test('NEGATIVE CONTROL: while the app is still paused, before its resume starts it, the message keeps waiting', async () => {
    await openPaused();
    m.deferOpen = true;
    await userSends('Add a dark mode');
    await settle(200);
    expect(m.queued).toEqual({
      text: 'Add a dark mode',
      waiting: 'Your app is starting…',
      held: true,
    });
    expect(m.box).toBe('');
  });

  test('NEGATIVE CONTROL: a message to a running app goes straight out', async () => {
    await mount();
    await openFirst();
    await userSends('Add a dark mode');
    expect(m.delivered).toEqual(['Add a dark mode']);
    expect(m.queued).toBeNull();
    expect(m.resume).not.toHaveBeenCalled();
  });

  test('🔴 a follow-up typed while it resumes stays in the box and is not lost', async () => {
    const screen = await openPaused();
    await userSends('Add a dark mode');
    await userSends('and a timer');
    expect(m.box).toBe('and a timer');
    setListing(true);
    runsB(screen);
    await settle(100);
    setListing(false);
    await vi.waitFor(() => expect(m.delivered).toEqual(['Add a dark mode']));
    expect(m.box).toBe('and a timer');
  });

  test('released once its app runs, it goes when the chat has listed the app’s tools', async () => {
    const screen = await openPaused();
    await userSends('Add a dark mode');
    setListing(true);
    runsB(screen);
    await vi.waitFor(() => expect(m.releases).toBe(1));
    await settle(200);
    expect(m.delivered).toEqual([]);
    // 0.15.0 keeps it in its waiting bubble, not as a copy in the box.
    expect(m.box).toBe('');
    setListing(false);
    await vi.waitFor(() => expect(m.delivered).toEqual(['Add a dark mode']));
    expect(m.releases).toBe(1);
  });

  test('NEGATIVE CONTROL: not released while the app is still starting', async () => {
    const screen = await openPaused();
    await userSends('Add a dark mode');
    m.list = [m.list[0], { ...m.list[1], state: 'starting' }];
    screen.rerender(<Workspace />);
    await vi.waitFor(() => expect(m.chat!.holdReason).toBe('Your app is starting…'));
    await settle(100);
    expect(m.releases).toBe(0);
    expect(m.delivered).toEqual([]);
  });

  test('🟡 an app paused again while the message waits gives it back', async () => {
    const screen = await openPaused();
    await userSends('Add a dark mode');
    m.list = [m.list[0], { ...m.list[1], state: 'starting' }];
    screen.rerender(<Workspace />);
    await vi.waitFor(() => expect(m.chat!.holdReason).toBe('Your app is starting…'));
    m.list = [m.list[0], { ...m.list[1], state: 'suspended' }];
    screen.rerender(<Workspace />);
    await vi.waitFor(() => expect(m.box).toBe('Add a dark mode'));
    expect(m.queued).toBeNull();
    expect(m.chat!.holdReason).toBeUndefined();
    expect(m.delivered).toEqual([]);
  });

  test('opening another chat while the app resumes gives the message back, and it is not sent when the app runs', async () => {
    const screen = await openPaused();
    await userSends('Add a dark mode');
    m.chat!.onChatChange!('chat-2');
    await vi.waitFor(() => expect(m.box).toBe('Add a dark mode'));
    runsB(screen);
    await settle(100);
    expect(m.delivered).toEqual([]);
  });

  test('opening another app while a released message still waits on the chat calls it back', async () => {
    const screen = await openPaused();
    await userSends('Add a dark mode');
    setListing(true);
    runsB(screen);
    await vi.waitFor(() => expect(m.releases).toBe(1));
    await openFromSwitcher('app-aaaa');
    setListing(false);
    await settle(100);
    expect(m.delivered).toEqual([]);
  });

  test('🟡 paused again after the release but before the chat sent it: called back, not sent without the app’s tools', async () => {
    const screen = await openPaused();
    await userSends('Add a dark mode');
    setListing(true);
    runsB(screen);
    await vi.waitFor(() => expect(m.releases).toBe(1));
    // The app is paused while the chat still lists its tools: they go, and so does the listing hold.
    m.list = [m.list[0], { ...m.list[1], state: 'suspended' }];
    screen.rerender(<Workspace />);
    await vi.waitFor(() => expect(m.chat!.mcpServers).toEqual([]));
    setListing(false);
    await settle(100);
    expect(m.delivered).toEqual([]);
    expect(m.box).toBe('Add a dark mode');
  });

  test('🟢 the page’s record of a held message ends with the chat’s own wait: a resume that never starts the app stops reading as starting', async () => {
    await openPaused();
    m.deferOpen = true;
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    await userSends('Add a dark mode');
    await expect.element(switcher()).toHaveAccessibleName('Switch app: app-bbbb, Starting…');
    await vi.advanceTimersByTimeAsync(HELD_RECORD_MS - 2000);
    await expect.element(switcher()).toHaveAccessibleName('Switch app: app-bbbb, Starting…');
    await vi.advanceTimersByTimeAsync(4000);
    vi.useRealTimers();
    await expect.element(switcher()).toHaveAccessibleName('Switch app: app-bbbb, Paused');
  });

  test('🟡 its tools gone after the release (still running) before the chat sent it: called back', async () => {
    const screen = await openPaused();
    await userSends('Add a dark mode');
    setListing(true);
    runsB(screen);
    await vi.waitFor(() => expect(m.releases).toBe(1));
    // The running app's address moves outside the sandbox service: its tools are no longer handed over.
    m.list = [m.list[0], { ...m.list[1], mcpUrl: 'https://elsewhere.example/s/x/mcp' }];
    screen.rerender(<Workspace />);
    await vi.waitFor(() => expect(m.chat!.mcpServers).toEqual([]));
    setListing(false);
    await settle(100);
    expect(m.delivered).toEqual([]);
    expect(m.box).toBe('Add a dark mode');
  });

  test('a released message still waiting is called back when the page goes away', async () => {
    const screen = await openPaused();
    await userSends('Add a dark mode');
    setListing(true);
    runsB(screen);
    await vi.waitFor(() => expect(m.releases).toBe(1));
    screen.unmount();
    setListing(false);
    await settle(100);
    expect(m.delivered).toEqual([]);
  });

  test('NEGATIVE CONTROL: a released message that already went is not called back by a later app change', async () => {
    const screen = await openPaused();
    await userSends('Add a dark mode');
    runsB(screen);
    await vi.waitFor(() => expect(m.delivered).toEqual(['Add a dark mode']));
    await openFromSwitcher('app-aaaa');
    await settle(100);
    expect(m.box).toBe('');
    expect(m.notices).toEqual([]);
  });

  test('🟢 a message given back goes back through the chat, and the page shows no notice of its own', async () => {
    await openPaused();
    m.deferOpen = true;
    await userSends('Add a dark mode');
    type('something else');
    m.chat!.onChatChange!('chat-2');
    // The chat (not the page) offers it back.
    await vi.waitFor(() => expect(m.giveBack).toHaveBeenCalledWith('Add a dark mode'));
    expect(document.body.textContent).not.toMatch(/was not sent/);
  });

  test('a resume that fails gives the message back and shows why', async () => {
    const screen = await openPaused();
    m.openReject = new SandboxApiError('busy', 409, 'conflict');
    await userSends('Add a dark mode');
    await vi.waitFor(() => expect(m.box).toBe('Add a dark mode'));
    expect(m.queued).toBeNull();
    m.openError = m.openReject;
    screen.rerender(<Workspace />);
    await expect
      .element(page.getByText('That app was changing at the same moment. Try again.'))
      .toBeVisible();
    expect(m.delivered).toEqual([]);
  });

  test('opening another app while one resumes gives the message back, and the resume does not pull the user back', async () => {
    const screen = await openPaused();
    m.deferOpen = true;
    await userSends('Add a dark mode');
    await openFromSwitcher('app-aaaa');
    await vi.waitFor(() => expect(m.box).toBe('Add a dark mode'));
    m.deferOpen = false;
    m.settleOpen!();
    runsB(screen);
    await settle(100);
    await expect.element(switcher()).toHaveAccessibleName(/^Switch app: app-aaaa,/);
    expect(m.delivered).toEqual([]);
  });

  test('a running app whose tools cannot be handed over gives the message back rather than holding forever', async () => {
    m.list = [
      sandbox('sbx-aaaaaaaaaaaa'),
      sandbox('sbx-bbbbbbbbbbbb', { mcpUrl: 'https://elsewhere.example/s/x/mcp' }),
    ];
    const screen = await mount();
    await openFromSwitcher('app-bbbb');
    m.list = [m.list[0], { ...m.list[1], state: 'suspended' }];
    screen.rerender(<Workspace />);
    await expect.element(switcher()).toHaveAccessibleName('Switch app: app-bbbb, Paused');
    await userSends('Add a dark mode');
    runsB(screen);
    await vi.waitFor(() => expect(m.box).toBe('Add a dark mode'));
    expect(m.queued).toBeNull();
    expect(m.delivered).toEqual([]);
  });

  test('after the chat itself gave the message back (its wait ran out), the next message to the still-paused app waits in turn', async () => {
    const screen = await openPaused();
    m.deferOpen = true;
    await userSends('Add a dark mode');
    // The page has rendered with its record of the held message (a page that also held the chat for
    // it, by holdReason, would now block the re-send below).
    await settle();
    // The chat's own wait (QUEUE_TIMEOUT_MS) runs out: it gives the message back by itself.
    m.queued = null;
    m.giveBack('Add a dark mode');
    m.announce();
    m.box = '';
    await userSends('Add a dark mode');
    expect(m.queued).toEqual({
      text: 'Add a dark mode',
      waiting: 'Your app is starting…',
      held: true,
    });
    m.deferOpen = false;
    m.settleOpen!();
    runsB(screen);
    await vi.waitFor(() => expect(m.delivered).toEqual(['Add a dark mode']));
  });

  // 0.14.0 asks again for a reply that lost its connection (Retry, or by itself as the page wakes) with
  // no before-send, so the page's hold above never sees it.
  describe('a failed reply the chat asks for again', () => {
    /** The paused app's failed reply, and the page waking: the chat asks for it again by itself. */
    async function wakesPaused() {
      const screen = await openPaused();
      m.failed = true;
      m.pageWakes('visible');
      await expectHeld();
      return screen;
    }
    /** The page kept the chat's ask back and is waking the paused app: nothing went on without its tools. */
    async function expectHeld() {
      expect(m.retried).toEqual([]);
      await vi.waitFor(() => expect(m.resume.mock.calls).toEqual([['app-bbbb']]));
    }

    test('🔴 while the app is paused, the ask is cancelled, the app woken, and the reply asked for once it runs', async () => {
      const screen = await wakesPaused();
      // Another wake while the app wakes is cancelled too, without waking it again.
      m.pageWakes('online');
      expect(m.retried).toEqual([]);
      await settle(100);
      expect(m.resume).toHaveBeenCalledTimes(1);
      expect(m.retryReply).not.toHaveBeenCalled();
      runsB(screen);
      await vi.waitFor(() => expect(m.retried).toEqual(['retryReply']));
      await settle(100);
      expect(m.retryReply).toHaveBeenCalledTimes(1);
      expect(m.retried).toEqual(['retryReply']);
      expect(m.resume).toHaveBeenCalledTimes(1);
    });

    test('🔴 Retry pressed while the app is paused wakes it too, and asks once it runs', async () => {
      const screen = await openPaused();
      m.failed = true;
      expect(m.resumeReply('retry')).toBe(false);
      expect(m.retried).toEqual([]);
      expect(m.resume.mock.calls).toEqual([['app-bbbb']]);
      runsB(screen);
      await vi.waitFor(() => expect(m.retried).toEqual(['retryReply']));
    });

    test('🔴 the reply is asked for only once the chat has listed the tools just handed to it', async () => {
      const screen = await wakesPaused();
      m.listsOnUpdate = true;
      runsB(screen);
      await vi.waitFor(() => expect(m.listing).toBe(true));
      await settle(100);
      expect(m.retryReply).not.toHaveBeenCalled();
      setListing(false);
      await vi.waitFor(() => expect(m.retried).toEqual(['retryReply']));
      expect(m.retryReply).toHaveBeenCalledTimes(1);
    });

    test('NEGATIVE CONTROL: Retry pressed while the app runs with its tools goes on, uncancelled', async () => {
      await mount();
      await openFirst();
      m.failed = true;
      expect(m.resumeReply('retry')).toBe(true);
      expect(m.retried).toEqual(['retry']);
      await settle(100);
      expect(m.refetches).toBe(0);
      expect(m.resume).not.toHaveBeenCalled();
      expect(m.retryReply).not.toHaveBeenCalled();
    });

    describe('when the chat asks by itself, as the page wakes, the app list is refreshed first', () => {
      /** App B open and, as far as the page last knew before it slept, running with its tools. */
      async function openRunningB() {
        const screen = await mount();
        m.chat!.onChatChange!('chat-1');
        await openFromSwitcher('app-bbbb');
        m.open.mockClear();
        m.resume.mockClear();
        return screen;
      }
      const pausedWhileAsleep = (other: Sandbox['state'] = 'suspended') => [
        { ...m.list[0], state: other },
        { ...m.list[1], state: 'suspended' as const },
      ];

      test('🔴 an app paused while the page slept is woken, and the reply asked for once it runs', async () => {
        const screen = await openRunningB();
        m.service = pausedWhileAsleep();
        m.failed = true;
        m.pageWakes('visible');
        // Kept back at once, though the page still read the app as running.
        expect(m.retried).toEqual([]);
        await vi.waitFor(() => expect(m.resume.mock.calls).toEqual([['app-bbbb']]));
        expect(m.refetches).toBe(1);
        expect(m.retryReply).not.toHaveBeenCalled();
        runsB(screen);
        await vi.waitFor(() => expect(m.retried).toEqual(['retryReply']));
        expect(m.retryReply).toHaveBeenCalledTimes(1);
      });

      test('🔴 an app still running with its tools gets the reply asked for, without waking it', async () => {
        await openRunningB();
        m.failed = true;
        m.pageWakes('online');
        expect(m.retried).toEqual([]);
        await vi.waitFor(() => expect(m.retried).toEqual(['retryReply']));
        expect(m.refetches).toBe(1);
        expect(m.resume).not.toHaveBeenCalled();
      });

      test('🟡 a refresh that fails gives the ask up: no wake, no ask', async () => {
        const screen = await openRunningB();
        m.service = pausedWhileAsleep();
        m.refetchFails = true;
        m.failed = true;
        m.pageWakes('visible');
        expect(m.retried).toEqual([]);
        await vi.waitFor(() => expect(m.refetches).toBe(1));
        await settle(100);
        runsB(screen);
        await settle(100);
        expect(m.resume).not.toHaveBeenCalled();
        expect(m.retryReply).not.toHaveBeenCalled();
        expect(m.refetches).toBe(1);
      });

      test('🟡 a refresh that never answers gives the ask up after APP_LIST_REFRESH_TIMEOUT_MS', async () => {
        await openRunningB();
        m.refetchHangs = true;
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        m.failed = true;
        m.pageWakes('visible');
        await vi.advanceTimersByTimeAsync(APP_LIST_REFRESH_TIMEOUT_MS + 1000);
        vi.useRealTimers();
        // Given up: the next wake is kept back and nothing more is asked or refreshed.
        m.refetchHangs = false;
        m.pageWakes('online');
        await settle(100);
        expect(m.retried).toEqual([]);
        expect(m.refetches).toBe(1);
        expect(m.retryReply).not.toHaveBeenCalled();
        // Nothing is still waiting on the refresh: Retry on the running app goes straight on.
        expect(m.resumeReply('retry')).toBe(true);
        expect(m.retried).toEqual(['retry']);
      });

      test('🟡 an app the refresh finds starting gives the ask up', async () => {
        const screen = await openRunningB();
        m.service = [m.list[0], { ...m.list[1], state: 'starting' }];
        m.failed = true;
        m.pageWakes('visible');
        await vi.waitFor(() => expect(m.refetches).toBe(1));
        await settle(100);
        runsB(screen);
        await settle(100);
        expect(m.resume).not.toHaveBeenCalled();
        expect(m.retryReply).not.toHaveBeenCalled();
      });

      test('🟡 an app the chat already woke by itself in this chat is not woken by it again', async () => {
        const screen = await openRunningB();
        m.service = pausedWhileAsleep();
        m.failed = true;
        m.pageWakes('visible');
        await vi.waitFor(() => expect(m.resume).toHaveBeenCalledTimes(1));
        runsB(screen);
        await vi.waitFor(() => expect(m.retried).toEqual(['retryReply']));
        // A later reply in the same chat fails, and the app is paused again while the page sleeps.
        m.failed = true;
        m.autoResumed = false;
        m.autoCancelled = false;
        m.service = pausedWhileAsleep();
        m.pageWakes('visible');
        await vi.waitFor(() => expect(m.refetches).toBe(2));
        await settle(100);
        expect(m.resume).toHaveBeenCalledTimes(1);
        expect(m.retryReply).toHaveBeenCalledTimes(1);
      });

      test('🟡 an app whose waking would pause another app the user has running is not woken; Retry still wakes it', async () => {
        await openRunningB();
        m.service = pausedWhileAsleep('running');
        m.failed = true;
        m.pageWakes('visible');
        await vi.waitFor(() => expect(m.refetches).toBe(1));
        await settle(100);
        expect(m.resume).not.toHaveBeenCalled();
        expect(m.retryReply).not.toHaveBeenCalled();
        expect(m.retried).toEqual([]);
        // The user pressing Retry wakes it, pausing the other as a typed message would.
        expect(m.resumeReply('retry')).toBe(false);
        expect(m.resume.mock.calls).toEqual([['app-bbbb']]);
      });

      test('🟡 Retry pressed while the page refreshes the list is followed as Retry: it wakes the app though another runs', async () => {
        await openRunningB();
        m.service = pausedWhileAsleep('running');
        m.failed = true;
        m.pageWakes('visible');
        // Before the refresh answers.
        expect(m.resumeReply('retry')).toBe(false);
        await vi.waitFor(() => expect(m.resume.mock.calls).toEqual([['app-bbbb']]));
        expect(m.refetches).toBe(1);
      });

      test('🟡 a message the user sends after a give-up lets the chat’s own ask for a later reply go again', async () => {
        await openRunningB();
        m.refetchFails = true;
        m.failed = true;
        m.pageWakes('visible');
        await vi.waitFor(() => expect(m.refetches).toBe(1));
        await settle(50);
        m.refetchFails = false;
        await userSends('Add a dark mode');
        // That reply fails too; the app still runs with its tools.
        m.failed = true;
        m.autoResumed = false;
        m.autoCancelled = false;
        m.pageWakes('online');
        await vi.waitFor(() => expect(m.retried).toEqual(['retryReply']));
        expect(m.refetches).toBe(2);
      });

      test('🟡 the page going away while it refreshes the list wakes nothing', async () => {
        const screen = await openRunningB();
        m.service = pausedWhileAsleep();
        m.failed = true;
        m.pageWakes('visible');
        screen.unmount();
        await vi.waitFor(() => expect(m.refetches).toBe(1));
        await settle(100);
        expect(m.resume).not.toHaveBeenCalled();
      });

      test('🟡 after the user’s next message, the chat asking by itself for a later reply wakes the app again', async () => {
        const screen = await openRunningB();
        m.service = pausedWhileAsleep();
        m.failed = true;
        m.pageWakes('visible');
        await vi.waitFor(() => expect(m.resume).toHaveBeenCalledTimes(1));
        runsB(screen);
        await vi.waitFor(() => expect(m.retried).toEqual(['retryReply']));
        // A new turn, whose reply fails; the app is paused again while the page sleeps.
        await userSends('and a timer');
        expect(m.delivered).toEqual(['and a timer']);
        m.failed = true;
        m.autoResumed = false;
        m.autoCancelled = false;
        m.service = pausedWhileAsleep();
        m.pageWakes('visible');
        await vi.waitFor(() => expect(m.resume).toHaveBeenCalledTimes(2));
        runsB(screen);
        await vi.waitFor(() => expect(m.retried).toEqual(['retryReply', 'retryReply']));
      });

      test('🟡 an app gone from the refreshed list (deleted elsewhere) gives the ask up, and is not made again', async () => {
        const screen = await openPaused();
        m.service = [m.list[0]];
        m.failed = true;
        m.pageWakes('visible');
        await vi.waitFor(() => expect(m.refetches).toBe(1));
        await settle(100);
        screen.rerender(<Workspace />);
        await settle(50);
        expect(m.resume).not.toHaveBeenCalled();
        expect(m.open).not.toHaveBeenCalled();
        expect(m.retryReply).not.toHaveBeenCalled();
      });

      test('🟢 Retry pressed while a refresh that then fails runs is followed on the list the page has', async () => {
        await openPaused();
        m.refetchFails = true;
        m.failed = true;
        m.pageWakes('visible');
        // Before the refresh answers.
        expect(m.resumeReply('retry')).toBe(false);
        await vi.waitFor(() => expect(m.refetches).toBe(1));
        await vi.waitFor(() => expect(m.resume.mock.calls).toEqual([['app-bbbb']]));
      });

      test('🟡 the chat asking by itself wakes an app once for a chat, however often the page wakes', async () => {
        const screen = await openRunningB();
        m.service = pausedWhileAsleep();
        m.failed = true;
        m.pageWakes('visible');
        await vi.waitFor(() => expect(m.resume).toHaveBeenCalledTimes(1));
        // Running, then paused again before the chat could take the ask: given up.
        setListing(true);
        runsB(screen);
        await settle(50);
        m.list = [m.list[0], { ...m.list[1], state: 'suspended' }];
        screen.rerender(<Workspace />);
        await settle(50);
        setListing(false);
        m.pageWakes('online');
        await settle(100);
        expect(m.resume).toHaveBeenCalledTimes(1);
        expect(m.retryReply).not.toHaveBeenCalled();
        // Kept back without a second refresh: given up, not merely not woken again.
        expect(m.refetches).toBe(1);
      });
    });

    test('🟡 a message the user sends meanwhile ends it: the reply is not asked for after it', async () => {
      const screen = await wakesPaused();
      await userSends('Add a dark mode');
      runsB(screen);
      await vi.waitFor(() => expect(m.delivered).toEqual(['Add a dark mode']));
      await settle(100);
      expect(m.retryReply).not.toHaveBeenCalled();
    });

    test('🔴 a waiting message and a resume ask never both act: the send ends the ask, and no ask starts while the message waits', async () => {
      const screen = await wakesPaused();
      // The user writes while the page wakes the app for the chat's ask: the ask ends before the message
      // is kept back.
      await userSends('Add a dark mode');
      expect(m.queued).toEqual({
        text: 'Add a dark mode',
        waiting: 'Your app is starting…',
        held: true,
      });
      // The page wakes again while the message waits: the chat holds, so it does not ask again.
      m.failed = true;
      m.pageWakes('online');
      expect(m.retried).toEqual([]);
      runsB(screen);
      await vi.waitFor(() => expect(m.delivered).toEqual(['Add a dark mode']));
      await settle(100);
      // Only the message went: no reply was asked for again, before or after it.
      expect(m.retryReply).not.toHaveBeenCalled();
      expect(m.retried).toEqual([]);
      expect(m.delivered).toEqual(['Add a dark mode']);
    });

    test('🟡 opening another chat meanwhile ends it', async () => {
      const screen = await wakesPaused();
      m.chat!.onChatChange!('chat-2');
      runsB(screen);
      await settle(100);
      expect(m.retryReply).not.toHaveBeenCalled();
    });

    test('🟡 opening another chat while it waits on the chat ends it, before the page re-renders', async () => {
      const screen = await wakesPaused();
      setListing(true);
      runsB(screen);
      await settle(100);
      expect(m.retryReply).not.toHaveBeenCalled();
      // As the element reports it: chat-change, then can-send-change, before the page re-renders.
      m.chat!.onChatChange!('chat-2');
      setListing(false);
      await settle(100);
      expect(m.retryReply).not.toHaveBeenCalled();
    });

    test('🟡 opening another app meanwhile ends it, and the wake does not pull the user back', async () => {
      const screen = await openPaused();
      m.deferOpen = true;
      m.failed = true;
      m.pageWakes('visible');
      await expectHeld();
      // Picking the other (paused) app starts it too, so keep the first wake's answer apart.
      const settleB = m.settleOpen!;
      await openFromSwitcher('app-aaaa');
      m.deferOpen = false;
      settleB();
      // Both apps then run with their tools: only the one the reply was for would have them.
      m.list = [
        { ...m.list[0], state: 'running' },
        { ...m.list[1], state: 'running' },
      ];
      screen.rerender(<Workspace />);
      await settle(100);
      await expect.element(switcher()).toHaveAccessibleName(/^Switch app: app-aaaa,/);
      expect(m.retryReply).not.toHaveBeenCalled();
    });

    test('🟡 an app that does not run within RESUME_ASK_TIMEOUT_MS ends it', async () => {
      const screen = await openPaused();
      m.deferOpen = true;
      vi.useFakeTimers({ toFake: ['setTimeout'] });
      m.failed = true;
      m.pageWakes('visible');
      await expectHeld();
      await vi.advanceTimersByTimeAsync(RESUME_ASK_TIMEOUT_MS + 1000);
      vi.useRealTimers();
      m.settleOpen!();
      runsB(screen);
      await settle(100);
      expect(m.retryReply).not.toHaveBeenCalled();
    });

    test('INVARIANT: an app that runs just inside RESUME_ASK_TIMEOUT_MS still gets its reply asked for', async () => {
      const screen = await openPaused();
      m.deferOpen = true;
      vi.useFakeTimers({ toFake: ['setTimeout'] });
      m.failed = true;
      m.pageWakes('visible');
      await vi.advanceTimersByTimeAsync(RESUME_ASK_TIMEOUT_MS - 2000);
      vi.useRealTimers();
      m.settleOpen!();
      runsB(screen);
      await vi.waitFor(() => expect(m.retried).toEqual(['retryReply']));
    });

    test('🟡 an app that runs just before RESUME_ASK_TIMEOUT_MS still gets that long again for the chat to take the ask', async () => {
      const screen = await openPaused();
      m.deferOpen = true;
      // Restarting the deadline clears the first one, so clearTimeout is faked too.
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      m.failed = true;
      m.pageWakes('visible');
      await expectHeld();
      await vi.advanceTimersByTimeAsync(RESUME_ASK_TIMEOUT_MS - 2000);
      m.settleOpen!();
      setListing(true);
      runsB(screen);
      await vi.advanceTimersByTimeAsync(4000);
      vi.useRealTimers();
      setListing(false);
      await vi.waitFor(() => expect(m.retried).toEqual(['retryReply']));
    });

    test('🟡 a chat that never takes the ask once the app runs ends it after RESUME_ASK_TIMEOUT_MS again, so Retry goes on', async () => {
      const screen = await wakesPaused();
      // The deadline restarted once the app ran clears the first one, so clearTimeout is faked too.
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      setListing(true);
      runsB(screen);
      await vi.advanceTimersByTimeAsync(RESUME_ASK_TIMEOUT_MS + 1000);
      vi.useRealTimers();
      // Given up: the listing ending asks nothing, and the user's Retry is no longer kept back.
      setListing(false);
      await settle(100);
      expect(m.retryReply).not.toHaveBeenCalled();
      expect(m.resumeReply('retry')).toBe(true);
      expect(m.retried).toEqual(['retry']);
    });

    test('🟡 an app paused again once it had started ends it', async () => {
      const screen = await wakesPaused();
      m.list = [m.list[0], { ...m.list[1], state: 'starting' }];
      screen.rerender(<Workspace />);
      await settle(50);
      m.list = [m.list[0], { ...m.list[1], state: 'suspended' }];
      screen.rerender(<Workspace />);
      await settle(50);
      runsB(screen);
      await settle(100);
      expect(m.retryReply).not.toHaveBeenCalled();
    });

    test('🟡 an app paused while the reply waits on the chat ends it', async () => {
      const screen = await wakesPaused();
      setListing(true);
      runsB(screen);
      await settle(100);
      m.list = [m.list[0], { ...m.list[1], state: 'suspended' }];
      screen.rerender(<Workspace />);
      await settle(50);
      setListing(false);
      await settle(100);
      expect(m.retryReply).not.toHaveBeenCalled();
    });

    test('🟡 a running app whose tools cannot be handed to the chat ends it rather than asking without them', async () => {
      m.list = [
        sandbox('sbx-aaaaaaaaaaaa'),
        sandbox('sbx-bbbbbbbbbbbb', { mcpUrl: 'https://elsewhere.example/s/x/mcp' }),
      ];
      const screen = await mount();
      m.chat!.onChatChange!('chat-1');
      await openFromSwitcher('app-bbbb');
      m.list = [m.list[0], { ...m.list[1], state: 'suspended' }];
      screen.rerender(<Workspace />);
      await expect.element(switcher()).toHaveAccessibleName('Switch app: app-bbbb, Paused');
      m.resume.mockClear();
      m.failed = true;
      // Retry: the user's press, so the other running app does not keep it from waking.
      expect(m.resumeReply('retry')).toBe(false);
      await expectHeld();
      runsB(screen);
      await settle(100);
      expect(m.retryReply).not.toHaveBeenCalled();
    });

    test('🟡 a wake that fails ends it, so the next ask wakes the app again', async () => {
      await openPaused();
      m.openReject = new SandboxApiError('busy', 409, 'conflict');
      m.failed = true;
      m.resumeReply('retry');
      await vi.waitFor(() => expect(m.open).toHaveBeenCalledTimes(1));
      await settle(50);
      m.openReject = null;
      expect(m.resumeReply('retry')).toBe(false);
      expect(m.resume.mock.calls).toEqual([['app-bbbb'], ['app-bbbb']]);
    });

    test('🟡 an app the wake brings back running without tools it can hand over, outside a test render, ends it', async () => {
      await openPaused();
      m.deferOpen = true;
      m.failed = true;
      m.pageWakes('visible');
      await expectHeld();
      // The service brings the app back under a new name, running at an address outside the sandbox
      // service. The page learns it from the wake's answer, as it would, not from a test re-render.
      m.list = [
        m.list[0],
        sandbox('sbx-bbbbnewnewnw', {
          app: 'app-bbbb',
          mcpUrl: 'https://elsewhere.example/s/x/mcp',
        }),
      ];
      m.settleOpen!();
      await expect.element(switcher()).toHaveAccessibleName(/^Switch app: app-bbbb, /);
      await settle(100);
      expect(m.retryReply).not.toHaveBeenCalled();
    });

    test('🟡 the chat asking again by itself wakes the app only once for a chat; Retry still wakes it', async () => {
      await openPaused();
      m.deferOpen = true;
      vi.useFakeTimers({ toFake: ['setTimeout'] });
      m.failed = true;
      m.pageWakes('visible');
      await expectHeld();
      await vi.advanceTimersByTimeAsync(RESUME_ASK_TIMEOUT_MS + 1000);
      vi.useRealTimers();
      // Given up: the chat asks again on the next wake, and the page keeps it back without waking the app.
      m.pageWakes('online');
      expect(m.retried).toEqual([]);
      expect(m.resume).toHaveBeenCalledTimes(1);
      await settle(50);
      expect(m.refetches).toBe(1);
      // The user pressing Retry still wakes it.
      expect(m.resumeReply('retry')).toBe(false);
      expect(m.resume).toHaveBeenCalledTimes(2);
    });

    test('🟡 the page going away while it waits on the chat ends it', async () => {
      const screen = await wakesPaused();
      setListing(true);
      runsB(screen);
      await settle(100);
      screen.unmount();
      setListing(false);
      await settle(100);
      expect(m.retryReply).not.toHaveBeenCalled();
    });
  });
});

describe('AppAssistantWorkspace subagents', () => {
  test('are off unless the page allows them', async () => {
    await mount();
    expect(m.chat!.subagents).toBeUndefined();
  });

  test('when allowed, the chat gets the read-only allowlist', async () => {
    const { APP_ASSISTANT_SUBAGENTS } = await import('./assistantSubagents');
    await page.viewport(1440, 900);
    renderWithProviders(
      <>
        <AppAssistantWorkspace canPreview sandboxUrl={BASE} subagents />
        <DialogProvider />
      </>
    );
    await expect.element(page.getByTestId('chat')).toBeInTheDocument();
    expect(m.chat!.subagents).toBe(APP_ASSISTANT_SUBAGENTS);
  });
});

describe('AppAssistantWorkspace on a visit', () => {
  test('opens the app used most recently, without starting it', async () => {
    m.list = [
      sandbox('sbx-aaaaaaaaaaaa', { state: 'suspended', lastActivityAt: '2026-10-01T10:00:00Z' }),
      sandbox('sbx-bbbbbbbbbbbb', { state: 'suspended', lastActivityAt: '2026-10-03T10:00:00Z' }),
      sandbox('sbx-cccccccccccc', { state: 'suspended', createdAt: '2026-10-02T10:00:00Z' }),
    ];
    await mount();
    await expect.element(switcher()).toHaveAccessibleName('Switch app: app-bbbb, Paused');
    expect(m.open).not.toHaveBeenCalled();
    expect(m.chat!.holdReason).toBeUndefined();
  });

  test('New app after that stays on no app', async () => {
    m.list = [sandbox('sbx-aaaaaaaaaaaa', { lastActivityAt: '2026-10-01T10:00:00Z' })];
    const screen = await mount();
    await expect.element(switcher()).toHaveAccessibleName(/^Switch app: app-aaaa,/);
    await switcher().click();
    await page.getByRole('button', { name: 'New app' }).click();
    screen.rerender(<Workspace />);
    await settle();
    await expect.element(switcher()).toHaveAccessibleName('Switch app: no app open');
  });
});

describe('AppAssistantWorkspace chats follow the app', () => {
  /** The chat announces `id` as the chat open now (`chat-change`). */
  async function chatOpens(id: string) {
    m.chatId = id;
    m.chat!.onChatChange!(id);
    await settle();
  }
  /** The assistant, in the open chat, chooses the open app (`use_open_app`), as it does before changing it. */
  async function chatChooses(app: string) {
    const input = { app };
    const output = await m.chat!.tools.use_open_app.execute(input, ctx);
    m.chat!.onToolResult!({ name: 'use_open_app', input, output, isError: false });
  }
  /** Opens app-aaaa in chat-a and app-bbbb in a new chat, chat-b; app-bbbb stays open. */
  async function workOnBoth() {
    await openFromSwitcher('app-aaaa');
    await chatOpens('chat-a');
    await chatChooses('app-aaaa');
    await openFromSwitcher('app-bbbb');
    await chatOpens('chat-b');
    await chatChooses('app-bbbb');
  }

  test('🔴 switching to another app leaves the open app’s chat: a new chat when the app has none', async () => {
    await mount();
    await openFromSwitcher('app-aaaa');
    await chatOpens('chat-a');
    await chatChooses('app-aaaa');
    expect(m.newChat).not.toHaveBeenCalled();

    await openFromSwitcher('app-bbbb');
    expect(m.newChat).toHaveBeenCalledTimes(1);
    expect(m.opened).toEqual([]);
  });

  test('🔴 switching back to an app opens the chat it was chosen in, each way', async () => {
    await mount();
    await workOnBoth();
    expect(m.newChat).toHaveBeenCalledTimes(1);

    await openFromSwitcher('app-aaaa');
    expect(m.opened).toEqual(['chat-a']);
    await chatOpens('chat-a');

    await openFromSwitcher('app-bbbb');
    expect(m.opened).toEqual(['chat-a', 'chat-b']);
    expect(m.newChat).toHaveBeenCalledTimes(1);
  });

  test('🔴 a reload opens the picked app’s own chat, not the chat used last', async () => {
    const screen = await mount();
    await workOnBoth();
    // chat-a was used last, though app-bbbb is the picked app.
    await chatOpens('chat-a');
    screen.unmount();

    m.chat = null;
    m.element = null;
    m.opened = [];
    m.newChat.mockReset();
    m.list = [
      sandbox('sbx-aaaaaaaaaaaa', { lastActivityAt: '2026-10-01T10:00:00Z' }),
      sandbox('sbx-bbbbbbbbbbbb', { lastActivityAt: '2026-10-03T10:00:00Z' }),
    ];
    await mount();
    await expect.element(switcher()).toHaveAccessibleName(/^Switch app: app-bbbb,/);
    await vi.waitFor(() => expect(m.opened).toEqual(['chat-b']));
    expect(m.newChat).not.toHaveBeenCalled();
  });

  test('🔴 an app’s chat remembered for one user is not opened for another user in the same browser', async () => {
    const asUser = async (userId: number) => {
      m.chat = null;
      m.element = null;
      m.opened = [];
      m.newChat.mockReset();
      await page.viewport(1440, 900);
      const screen = renderWithProviders(
        <>
          <AppAssistantWorkspace canPreview sandboxUrl={BASE} userId={userId} />
          <DialogProvider />
        </>
      );
      await expect.element(page.getByTestId('chat')).toBeInTheDocument();
      return screen;
    };
    let screen = await asUser(1);
    await workOnBoth();
    screen.unmount();

    m.list = [
      sandbox('sbx-aaaaaaaaaaaa', { lastActivityAt: '2026-10-01T10:00:00Z' }),
      sandbox('sbx-bbbbbbbbbbbb', { lastActivityAt: '2026-10-03T10:00:00Z' }),
    ];
    screen = await asUser(2);
    await expect.element(switcher()).toHaveAccessibleName(/^Switch app: app-bbbb,/);
    await settle();
    expect(m.opened).toEqual([]);
    screen.unmount();

    // POSITIVE CONTROL: user 1 on the same page gets the chat back.
    await asUser(1);
    await expect.element(switcher()).toHaveAccessibleName(/^Switch app: app-bbbb,/);
    await vi.waitFor(() => expect(m.opened).toEqual(['chat-b']));
  });

  test('🔴 a reload with no chat known for the picked app starts one when the chat opened is another app’s', async () => {
    const screen = await mount();
    await openFromSwitcher('app-aaaa');
    await chatOpens('chat-a');
    await chatChooses('app-aaaa');
    screen.unmount();

    m.chat = null;
    m.element = null;
    m.list = [
      sandbox('sbx-aaaaaaaaaaaa', { lastActivityAt: '2026-10-01T10:00:00Z' }),
      sandbox('sbx-bbbbbbbbbbbb', { lastActivityAt: '2026-10-03T10:00:00Z' }),
    ];
    m.chatId = null;
    await mount();
    await expect.element(switcher()).toHaveAccessibleName(/^Switch app: app-bbbb,/);
    expect(m.newChat).not.toHaveBeenCalled();
    await chatOpens('chat-a');
    expect(m.newChat).toHaveBeenCalledTimes(1);
    expect(m.opened).toEqual([]);
  });

  test('NEGATIVE CONTROL: a reload whose chat is no app’s, or the picked app’s, keeps it', async () => {
    m.list = [sandbox('sbx-bbbbbbbbbbbb', { lastActivityAt: '2026-10-03T10:00:00Z' })];
    await mount();
    await expect.element(switcher()).toHaveAccessibleName(/^Switch app: app-bbbb,/);
    await chatOpens('chat-x');
    expect(m.newChat).not.toHaveBeenCalled();
    expect(m.opened).toEqual([]);
  });

  test('NEGATIVE CONTROL: opening an app from none keeps a chat that is no app’s, and picking the open app changes nothing', async () => {
    await mount();
    await chatOpens('chat-x');
    await openFromSwitcher('app-aaaa');
    await openFromSwitcher('app-aaaa');
    expect(m.newChat).not.toHaveBeenCalled();
    expect(m.opened).toEqual([]);
  });

  test('switching back to the first app starts a new chat once its chat chose another app', async () => {
    await mount();
    await workOnBoth();
    // chat-b, open with app-bbbb, is then asked to work on app-aaaa.
    await openFromSwitcher('app-aaaa');
    await chatOpens('chat-b');
    await chatChooses('app-aaaa');
    m.opened = [];

    await openFromSwitcher('app-bbbb');
    expect(m.opened).toEqual([]);
    expect(m.newChat).toHaveBeenCalledTimes(2);
  });
});

describe('AppAssistantWorkspace builds a new app right away', () => {
  test('create_app carries the reply on with the new app’s tools once it runs and the chat has them', async () => {
    m.list = [];
    const screen = await mount();
    m.chat!.beforeToolCall!('create_app', {}, conv);
    const made = Promise.resolve(m.chat!.tools.create_app.execute({ name: 'Quiz' }, ctx));
    let done = false;
    void made.then(() => (done = true));
    await settle();
    // Still starting: its tools are not the chat's yet, so create_app has not answered.
    expect(done).toBe(false);
    expect(m.chat!.mcpServers).toEqual([]);
    m.list = [{ ...m.list[0], state: 'running' }];
    screen.rerender(<Workspace />);
    const result = (await made) as { app: string; reopenTools?: true };
    expect(result).toMatchObject({ app: m.list[0].app, reopenTools: true });
    expect(m.chat!.mcpServers.map((server) => server.url)).toEqual([m.list[0].mcpUrl]);
    // The plan the reply then shows does not stop it, and offers nothing to press.
    const input = { items: [{ label: 'Ask questions' }] };
    expect(m.chat!.beforeToolCall!('set_checklist', input, conv)).toEqual({ allow: true });
    const output = await m.chat!.tools.set_checklist.execute(input, ctx);
    expect(output).not.toHaveProperty('awaitsUser');
    const card = m.chat!.tools.set_checklist.render!({
      name: 'set_checklist',
      input,
      state: 'done',
      output,
    }) as HTMLElement;
    expect(card.querySelectorAll('button')).toHaveLength(0);
  });
});

describe('AppAssistantWorkspace mobile Chat/Preview', () => {
  test('switches to Preview the first time a preview starts, not on a reconnect', async () => {
    await mount();
    await page.viewport(375, 812);
    await openFirst();
    expect(document.querySelector('[role="radiogroup"]')).toBeNull();
    await startPreview('my-app');
    await expect.element(page.getByRole('radio', { name: 'Preview' })).toBeChecked();
    await page.getByText('Chat', { exact: true }).click();
    await expect.element(page.getByRole('radio', { name: 'Chat' })).toBeChecked();
    // The tunnel dropped and the assistant started it again.
    await startPreview('my-app');
    await new Promise((resolve) => setTimeout(resolve, 50));
    await expect.element(page.getByRole('radio', { name: 'Chat' })).toBeChecked();
  });
});

describe('AppAssistantWorkspace preview teardown', () => {
  test('NEGATIVE CONTROL: opening and unmounting with no preview stops nothing', async () => {
    const screen = await mount();
    await openFirst();
    screen.unmount();
    expect(m.stop).not.toHaveBeenCalled();
  });

  test('stops the preview when the page unmounts', async () => {
    const screen = await mount();
    await openFirst();
    await startPreview('my-app');
    screen.unmount();
    expect(m.stop).toHaveBeenCalledTimes(1);
    expect(m.stop).toHaveBeenCalledWith({ sessionId: 'bki_1' });
  });

  test('stops the preview when another app is opened', async () => {
    await mount();
    await openFirst();
    await startPreview('my-app');
    await openFromSwitcher('app-bbbb');
    await vi.waitFor(() => expect(m.stop).toHaveBeenCalledWith({ sessionId: 'bki_1' }));
    expect(m.stop).toHaveBeenCalledTimes(1);
  });

  test('stops the preview when its app is paused', async () => {
    const screen = await mount();
    await openFirst();
    await startPreview('my-app');
    m.list = [sandbox('sbx-aaaaaaaaaaaa', { state: 'suspended' }), m.list[1]];
    screen.rerender(<Workspace />);
    await vi.waitFor(() => expect(m.stop).toHaveBeenCalledWith({ sessionId: 'bki_1' }));
    expect(m.stop).toHaveBeenCalledTimes(1);
  });
});

describe('AppAssistantWorkspace preview start racing an app switch', () => {
  test('a preview that lands after the switch is stopped, not shown for the new app', async () => {
    await mount();
    await openFirst();
    let land!: (v: unknown) => void;
    m.start.mockImplementation(() => new Promise((resolve) => (land = resolve)));
    const pending = m.chat!.tools.start_preview.execute(
      { public_key: KEY, block_id: 'my-app' },
      ctx
    );
    await openFromSwitcher('app-bbbb');
    land({
      sessionId: 'bki_late',
      host: 'dev-0123456789abcdef.civit.ai',
      sshHostPublicKey: 'ssh-ed25519 AAAAhostkey',
    });
    await expect(pending).rejects.toThrow(/sandbox changed/);
    expect(m.stop).toHaveBeenCalledWith({ sessionId: 'bki_late' });
  });
});

describe('AppAssistantWorkspace MCP wiring', () => {
  test('hands the running app to the chat with the sandbox token', async () => {
    await mount();
    expect(m.chat!.mcpServers).toEqual([]);
    await openFirst();
    await vi.waitFor(() =>
      expect(m.chat!.mcpServers).toEqual([
        expect.objectContaining({ id: 'sandbox', url: `${BASE}/s/sbx-aaaaaaaaaaaa/mcp` }),
      ])
    );
  });

  test('🔴 the sandbox service and its MCP only ever get the sandbox (UserRead) token', async () => {
    await mount();
    await openFirst();
    await vi.waitFor(() => expect(m.chat!.mcpServers).toHaveLength(1));
    m.getToken.mockClear();
    await (m.chat!.mcpServers[0] as unknown as { token: () => Promise<string> }).token();
    expect(m.getToken).toHaveBeenCalledWith({ purpose: 'sandbox' });

    // The REST client: a 401 makes it ask for a refreshed token, still for the sandbox.
    const fetchSpy = vi
      .spyOn(window, 'fetch')
      .mockResolvedValueOnce(new Response('{}', { status: 401 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ sandboxes: [] }), { status: 200 }));
    m.getToken.mockClear();
    await m.sandboxClient!.list();
    expect(m.getToken.mock.calls).toEqual([
      [expect.objectContaining({ purpose: 'sandbox', refresh: false })],
      [expect.objectContaining({ purpose: 'sandbox', refresh: true })],
    ]);
    // …and it talks to the service named by the server-provided prop.
    expect(fetchSpy.mock.calls.map(([url]) => String(url))).toEqual([
      `${BASE}/v1/sandboxes`,
      `${BASE}/v1/sandboxes`,
    ]);
    fetchSpy.mockRestore();
  });

  test('🔴 never sends the token to an MCP URL outside the sandbox service', async () => {
    m.list = [sandbox('sbx-aaaaaaaaaaaa', { mcpUrl: 'https://elsewhere.example/s/x/mcp' })];
    await mount();
    await openFirst();
    expect(m.chat!.mcpServers).toEqual([]);
  });
});

describe('AppAssistantWorkspace consent', () => {
  test('asks the user to turn the assistant on, and only their click writes consent', async () => {
    m.getToken
      .mockRejectedValueOnce(
        new AssistantTokenError('Turn on App Assistant', 403, 'consent_required')
      )
      .mockResolvedValue('sandbox-token');
    await page.viewport(1440, 900);
    renderWithProviders(<Workspace />);
    const button = page.getByRole('button', { name: 'Turn on App Assistant' });
    await expect.element(button).toBeInTheDocument();
    // Give any effect a chance to fire before asserting it did not.
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(m.enable).not.toHaveBeenCalled();
    expect(document.querySelector('[data-testid="chat"]')).toBeNull();

    await button.click();
    expect(m.enable).toHaveBeenCalledTimes(1);
    await expect.element(page.getByTestId('chat')).toBeInTheDocument();
  });
});

describe('AppAssistantWorkspace revoke', () => {
  test('a preview start that lands after the revoke is stopped too', async () => {
    await mount();
    await openFirst();
    const tools = m.chat!.tools;
    m.getToken.mockRejectedValue(
      new AssistantTokenError('Turn on App Assistant', 403, 'consent_required')
    );
    m.onConsentRequired!();
    await expect
      .element(page.getByRole('button', { name: 'Turn on App Assistant' }))
      .toBeInTheDocument();
    expect(m.stop).not.toHaveBeenCalled();
    await tools.start_preview.execute({ public_key: KEY, block_id: 'my-app' }, ctx);
    await vi.waitFor(() => expect(m.stop).toHaveBeenCalledWith({ sessionId: 'bki_1' }));
    expect(m.stop).toHaveBeenCalledTimes(1);
  });

  test('a revoke stops a running preview', async () => {
    await mount();
    await openFirst();
    await startPreview('my-app');
    m.getToken.mockRejectedValue(
      new AssistantTokenError('Turn on App Assistant', 403, 'consent_required')
    );
    m.onConsentRequired!();
    await vi.waitFor(() => expect(m.stop).toHaveBeenCalledWith({ sessionId: 'bki_1' }));
    expect(m.stop).toHaveBeenCalledTimes(1);
  });

  test('a revoke mid-session puts the turn-on card back', async () => {
    await mount();
    m.getToken.mockRejectedValue(
      new AssistantTokenError('Turn on App Assistant', 403, 'consent_required')
    );
    m.onConsentRequired!();
    await expect
      .element(page.getByRole('button', { name: 'Turn on App Assistant' }))
      .toBeInTheDocument();
    expect(document.querySelector('[data-testid="chat"]')).toBeNull();

    // Turning it back on brings the workspace back.
    m.getToken.mockResolvedValue('sandbox-token');
    await page.getByRole('button', { name: 'Turn on App Assistant' }).click();
    expect(m.enable).toHaveBeenCalledTimes(1);
    await expect.element(page.getByTestId('chat')).toBeInTheDocument();
  });
});

describe('AppAssistantWorkspace header errors', () => {
  test('a resume refused for the running-app limit is shown as that, with the switcher closed', async () => {
    m.list = [sandbox('sbx-aaaaaaaaaaaa', { state: 'suspended' }), sandbox('sbx-bbbbbbbbbbbb')];
    const screen = await mount();
    await openFromSwitcher('app-aaaa');
    m.openError = new SandboxApiError(
      'running-sandbox limit (1) reached: sbx-bbbbbbbbbbbb (app "app-bbbb") is running; suspend it first',
      409,
      'limit'
    );
    screen.rerender(<Workspace />);
    await expect.element(page.getByText('Only one app can run at a time')).toBeInTheDocument();
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });
});

describe('AppAssistantWorkspace app errors', () => {
  test('shows an error once: in the list while it is open, on the page otherwise', async () => {
    m.openError = new SandboxApiError('busy', 409, 'conflict');
    await mount();
    const copy = 'That app was changing at the same moment. Try again.';
    await expect.element(page.getByText(copy)).toBeVisible();
    await switcher().click();
    await expect.element(page.getByRole('dialog').getByText(copy)).toBeVisible();
    expect(page.getByText(copy).elements()).toHaveLength(1);
  });

  test('says what failed in words, not the service’s raw error', async () => {
    m.openError = new SandboxApiError('Sandbox service error (500)', 500, 'unavailable');
    await mount();
    await expect
      .element(page.getByText('Your apps could not be reached right now. Try again in a moment.'))
      .toBeVisible();
    expect(document.body.textContent).not.toMatch(/Sandbox service error/);
  });
});

describe('AppAssistantWorkspace access failure', () => {
  test('a failed access check offers Retry, which recovers without a reload', async () => {
    m.getToken
      .mockRejectedValueOnce(new AssistantTokenError('Could not start a session', 503))
      .mockResolvedValue('sandbox-token');
    await page.viewport(1440, 900);
    renderWithProviders(<Workspace />);
    const retry = page.getByRole('button', { name: 'Retry' });
    await expect.element(retry).toBeInTheDocument();
    expect(m.getToken).toHaveBeenCalledTimes(1);
    await retry.click();
    await expect.element(page.getByTestId('chat')).toBeInTheDocument();
  });

  test('a consent refusal shows the turn-on card, not Retry', async () => {
    m.getToken.mockRejectedValue(
      new AssistantTokenError('Turn on App Assistant', 403, 'consent_required')
    );
    await page.viewport(1440, 900);
    renderWithProviders(<Workspace />);
    await expect
      .element(page.getByRole('button', { name: 'Turn on App Assistant' }))
      .toBeInTheDocument();
    expect(document.body.textContent).not.toContain('Retry');
    expect(m.getToken).toHaveBeenCalledTimes(1);
  });
});

describe('AppAssistantWorkspace without a sandbox service', () => {
  test('says it cannot build apps here and asks for no token', async () => {
    await page.viewport(1440, 900);
    renderWithProviders(<AppAssistantWorkspace canPreview sandboxUrl={null} />);
    await expect
      .element(page.getByText('App Assistant can’t build apps on this deployment yet.'))
      .toBeInTheDocument();
    expect(m.getToken).not.toHaveBeenCalled();
  });
});

describe('AppAssistantWorkspace hold while the app starts', () => {
  test('holds the composer while the open app is starting, and lifts it once it runs', async () => {
    m.list = [sandbox('sbx-aaaaaaaaaaaa', { state: 'starting' })];
    const screen = await mount();
    expect(m.chat!.holdReason).toBeUndefined();
    await openFirst();
    await vi.waitFor(() => expect(m.chat!.holdReason).toBe('Your app is starting…'));
    expect(m.chat!.mcpServers).toEqual([]);

    m.list = [sandbox('sbx-aaaaaaaaaaaa')];
    screen.rerender(<Workspace />);
    await vi.waitFor(() => expect(m.chat!.holdReason).toBeUndefined());
    expect(m.chat!.mcpServers).toHaveLength(1);
  });
});

describe('AppAssistantWorkspace app_activity', () => {
  /** The page's own `app_activity` read (`GET /api/apps/assistant/activity`): the block id asked. */
  function stubActivityEndpoint() {
    const asked: string[] = [];
    const original = window.fetch.bind(window);
    const spy = vi.spyOn(window, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(String(input instanceof Request ? input.url : input), location.href);
      if (url.pathname !== '/api/apps/assistant/activity') return original(input, init);
      const blockId = url.searchParams.get('blockId') ?? '';
      asked.push(blockId);
      return Response.json({ ...act.activity, app: blockId });
    });
    onTestFinished(() => spy.mockRestore());
    return asked;
  }

  // REGRESSION: the app key (`app-aaaa`) previews under another blockId when its own is taken, and
  // the preview's calls and errors are kept under that block id: the tool read the app key.
  test('reads the block id the live preview runs under, not the app key', async () => {
    await mount();
    await openFirst();
    await startPreview('slideshow-2');
    const asked = stubActivityEndpoint();
    const out = await m.chat!.tools.app_activity.execute({}, ctx);
    expect(asked).toEqual(['slideshow-2']);
    expect(String(out).split('\n')[0]).toBe(
      'App activity of slideshow-2 in the last 2 hours, newest first:'
    );
  });

  // The control (an invariant guard: it held before the fix too).
  test('reads the app key while no preview runs', async () => {
    await mount();
    await openFirst();
    const asked = stubActivityEndpoint();
    await m.chat!.tools.app_activity.execute({}, ctx);
    expect(asked).toEqual(['app-aaaa']);
  });
});

describe('AppAssistantWorkspace tool gate', () => {
  test('offers create_app, generate_app_cover, report_ready, set_checklist and submit_for_review beside the preview tools, and refuses an unchecked ready', async () => {
    await mount();
    expect(Object.keys(m.chat!.tools).sort()).toEqual([
      'app_activity',
      'capture_app_screenshots',
      'create_app',
      'generate_app_cover',
      'get_review_feedback',
      'get_user_feedback',
      'publish_app_source',
      'report_ready',
      'set_app_icon',
      'set_checklist',
      'set_feedback_status',
      'show_listing',
      'start_preview',
      'stop_preview',
      'submit_for_review',
      'update_listing_text',
      'use_open_app',
    ]);
    expect(m.chat!.beforeToolCall!('report_ready', {}, conv)).toHaveProperty('refuse');
    expect(m.chat!.beforeToolCall!('submit_for_review', {}, conv)).toHaveProperty('refuse');
  });

  /** What the sandbox reports when the app was checked: a passing preview, tests and typecheck. */
  async function checkEverything() {
    await m.chat!.tools.set_checklist.execute({ items: [{ label: 'Avatar', done: true }] }, ctx);
    const run = (command: string) =>
      m.chat!.onToolResult!({
        name: 'sandbox__run_command',
        input: { command },
        output: 'exit_code: 0\ntimed_out: false\n---\nok',
        isError: false,
      });
    m.chat!.onToolResult!({
      name: 'sandbox__preview_check',
      input: {},
      output: 'render: ok\npage_errors: 0',
      isError: false,
    });
    run('cd my-app && npm test');
    run('cd my-app && npx tsc --noEmit');
  }

  test('allows report_ready once the chat reports passing checks, and forgets them in another app', async () => {
    await mount();
    await openFirst();
    m.chat!.beforeToolCall!('sandbox__list_dir', {}, conv);
    await checkEverything();
    expect(m.chat!.beforeToolCall!('report_ready', { data: 'civitai' }, conv)).toEqual({
      allow: true,
    });

    await openFromSwitcher('app-bbbb');
    await vi.waitFor(() =>
      expect(m.chat!.beforeToolCall!('report_ready', { data: 'civitai' }, conv)).toHaveProperty(
        'refuse'
      )
    );
  });

  test('a new chat beside the open app may not change it until it chooses it, and another app is not chosen', async () => {
    await mount();
    await openFirst();
    const write = (chat: typeof conv) =>
      m.chat!.beforeToolCall!('sandbox__write_file', { path: 'app-aaaa/src/block.ts' }, chat);
    // The page hands the gate the open app: the change is refused, naming it.
    expect(write(conv)).toEqual({ refuse: openAppNotChosen('app-aaaa') });
    // Choosing it (the user asked to change it) lets the chat change it.
    const chosen = await m.chat!.tools.use_open_app.execute({ app: 'app-aaaa' }, ctx);
    m.chat!.onToolResult!({ name: 'use_open_app', input: {}, output: chosen, isError: false });
    expect(write(conv)).toEqual({ allow: true });
    // Another chat (New chat) chose nothing.
    expect(write({ conversationId: 'c-new', reply: 1 })).toEqual({
      refuse: openAppNotChosen('app-aaaa'),
    });
    // The user switches app: this chat chose the first one, not this one.
    await openFromSwitcher('app-bbbb');
    await vi.waitFor(() =>
      expect(m.chat!.beforeToolCall!('sandbox__write_file', {}, { ...conv, reply: 2 })).toEqual({
        refuse: openAppNotChosen('app-bbbb'),
      })
    );
  });

  test('a reloaded chat that made the open app may change it once its saved create_app shows', async () => {
    await mount();
    await openFirst();
    const saved = { conversationId: 'chat-1', reply: 1 };
    const write = () =>
      m.chat!.beforeToolCall!('sandbox__write_file', { path: 'app-aaaa/a' }, saved);
    m.chat!.onChatChange!('chat-1');
    expect(write()).toEqual({ refuse: openAppNotChosen('app-aaaa') });
    m.chat!.tools.create_app.render!({
      name: 'create_app',
      input: { name: 'App aaaa' },
      state: 'done',
      output: { app: 'app-aaaa', state: 'running', note: 'n' },
    });
    expect(write()).toEqual({ allow: true });
  });

  test('hands the chat a gate that ends a reply at the tool-call limit, and counts each reply afresh', async () => {
    await mount();
    for (let i = 0; i < 300; i++)
      expect(m.chat!.beforeToolCall!('sandbox__read_file', {}, conv)).toEqual({ allow: true });
    expect(m.chat!.beforeToolCall!('sandbox__read_file', {}, conv)).toMatchObject({ stop: true });
    expect(m.chat!.beforeToolCall!('sandbox__read_file', {}, { ...conv, reply: 2 })).toEqual({
      allow: true,
    });
  });
});

describe('AppAssistantWorkspace preview after a reload on the server runner', () => {
  const HOST = 'dev-77aa88bb99cc00dd.civit.ai';
  const RESTARTED = 'dev-1122334455667788.civit.ai';
  const RATE_LIMITED =
    'Too many previews were started in the last hour. Wait a few minutes, then try again.';
  const pane = () => page.getByTestId('app-assistant-preview-pane');
  /** A visit: the app worked on last (`app-aaaa`) runs, and opens by itself. */
  async function reload({ remoteRunner = true }: { remoteRunner?: boolean } = {}) {
    m.list = [
      sandbox('sbx-aaaaaaaaaaaa', { lastActivityAt: '2026-10-23T10:00:00.000Z' }),
      sandbox('sbx-bbbbbbbbbbbb', {
        state: 'suspended',
        lastActivityAt: '2026-10-22T10:00:00.000Z',
      }),
    ];
    await page.viewport(1440, 900);
    renderWithProviders(
      <>
        <AppAssistantWorkspace canPreview sandboxUrl={BASE} remoteRunner={remoteRunner} />
        <DialogProvider />
      </>
    );
    await expect.element(page.getByTestId('chat')).toBeInTheDocument();
    await expect.element(switcher()).toHaveAccessibleName(/^Switch app: app-aaaa,/);
  }

  test('a live preview is shown at once, and the runner is asked for nothing', async () => {
    r.probe.mockResolvedValue({ blockId: 'app-aaaa', host: HOST, iframeSrc: `https://${HOST}/` });
    await reload();
    await expect.element(pane()).toBeInTheDocument();
    expect(m.previewSession).toEqual({ blockId: 'app-aaaa', host: HOST, sessionId: null, view: 1 });
    expect(r.probe.mock.calls).toEqual([['app-aaaa']]);
    expect(r.restart).not.toHaveBeenCalled();
  });

  // A direct preview's session host is a bearer credential (design §5.4): it is framed, and never
  // kept in the page's preview session, which the assistant's instructions read.
  test('🔴 a live direct preview is shown with no host kept', async () => {
    const SESSION_HOST =
      'sckpynuebrbgh2zm2f7vkbrk22akqcaqdaqcwv7vmqcbzawxned4cvl4enkzes.preview.example';
    r.probe.mockResolvedValue({
      blockId: 'app-aaaa',
      host: SESSION_HOST,
      iframeSrc: `https://${SESSION_HOST}/`,
      transport: 'direct',
    });
    await reload();
    await expect.element(pane()).toBeInTheDocument();
    expect(m.previewSession).toEqual({ blockId: 'app-aaaa', host: '', sessionId: null, view: 1 });
    expect(m.chat!.instructions()).not.toContain(SESSION_HOST);
  });

  // The runner's start_preview output names a host. If the pane finds the frame a direct one, the
  // page keeps no host for that session (the runner sends none for direct; this holds if one did).
  test('🔴 a started preview the pane finds direct keeps no host', async () => {
    const SESSION_HOST =
      'sckpynuebrbgh2zm2f7vkbrk22akqcaqdaqcwv7vmqcbzawxned4cvl4enkzes.preview.example';
    r.probe.mockRejectedValue(new Error('No live preview is running for this app'));
    await reload();
    m.chat!.onToolResult!({
      name: 'start_preview',
      input: {},
      output: { shown: true, blockId: 'app-aaaa', host: SESSION_HOST },
      isError: false,
    });
    await vi.waitFor(() => expect(m.previewSession).toMatchObject({ host: SESSION_HOST }));
    expect(r.onDirectFrame, 'the page gave the pane no way to report a direct frame').toBeTypeOf(
      'function'
    );
    const started = m.previewSession;
    r.onDirectFrame!(started);
    await vi.waitFor(() =>
      expect(m.previewSession).toMatchObject({ blockId: 'app-aaaa', host: '' })
    );
    expect(m.chat!.instructions()).not.toContain(SESSION_HOST);

    // Control: a report for a session no longer shown changes nothing.
    m.chat!.onToolResult!({
      name: 'start_preview',
      input: {},
      output: { shown: true, blockId: 'app-aaaa', host: SESSION_HOST },
      isError: false,
    });
    await vi.waitFor(() => expect(m.previewSession).toMatchObject({ host: SESSION_HOST }));
    r.onDirectFrame!(started);
    await settle();
    expect(m.previewSession).toMatchObject({ host: SESSION_HOST });
  });

  test('no live preview: the pane offers Restart preview, and shows no preview', async () => {
    r.probe.mockRejectedValue(new Error('No live preview is running for this app'));
    await reload();
    await expect.element(pane()).toBeInTheDocument();
    await vi.waitFor(() =>
      expect(r.pane).toEqual({ onRestart: expect.any(Function), pending: false, error: null })
    );
    expect(m.previewSession).toBeNull();
    expect(r.restart).not.toHaveBeenCalled();
  });

  test('a brand-new app with nothing built shows no preview pane: the chat takes the full width', async () => {
    r.probe.mockRejectedValue(new Error('No live preview is running for this app'));
    r.built.mockResolvedValue(false);
    await reload();
    await vi.waitFor(() => expect(r.built.mock.calls.map(([app]) => app)).toEqual(['app-aaaa']));
    await settle();
    expect(pane().query()).toBeNull();
    expect(r.restart).not.toHaveBeenCalled();
    // Once the assistant shows its first preview, the pane comes up.
    m.chat!.onToolResult!({
      name: 'start_preview',
      input: {},
      output: { shown: true, blockId: 'app-aaaa', host: HOST },
      isError: false,
    });
    await expect.element(pane()).toBeInTheDocument();
    expect(m.previewSession).toMatchObject({ blockId: 'app-aaaa' });
  });

  test('an app that was previewed before and has stopped shows the pane with Restart preview', async () => {
    // Built (its sandbox has the manifest the preview was opened from), no preview live on this visit.
    r.probe.mockRejectedValue(new Error('No live preview is running for this app'));
    r.built.mockResolvedValue(true);
    await reload();
    await expect.element(pane()).toBeInTheDocument();
    await vi.waitFor(() =>
      expect(r.pane).toEqual({ onRestart: expect.any(Function), pending: false, error: null })
    );
    expect(m.previewSession).toBeNull();
  });

  test('an app whose project lives outside its key’s directory gets the pane with Restart preview after a reload', async () => {
    // The real check against a sandbox whose only project is `quiz-v2/`, not `app-aaaa/`: the
    // runner's Restart preview finds it there (the only top-level manifest), so it is offered.
    const { fetchSandboxAppBuilt } = await vi.importActual<typeof SandboxAppBuiltMod>(
      '~/components/Apps/AppAssistant/sandboxAppBuilt'
    );
    const sandbox = fakeSandboxFiles(['quiz-v2/block.manifest.json', 'quiz-v2/src/main.ts']);
    r.built.mockImplementation((app, mcpUrl, getToken) =>
      fetchSandboxAppBuilt(mcpUrl, getToken, app, sandbox.fetch)
    );
    r.probe.mockRejectedValue(new Error('No live preview is running for this app'));
    await reload();
    await expect.element(pane()).toBeInTheDocument();
    await vi.waitFor(() =>
      expect(r.pane).toEqual({ onRestart: expect.any(Function), pending: false, error: null })
    );
    expect(sandbox.fetch).toHaveBeenCalled();
  });

  test('no clear answer from the sandbox still offers Restart preview, as before', async () => {
    r.probe.mockRejectedValue(new Error('No live preview is running for this app'));
    r.built.mockResolvedValue(null);
    await reload();
    await vi.waitFor(() =>
      expect(r.pane).toEqual({ onRestart: expect.any(Function), pending: false, error: null })
    );
  });

  test('Restart preview asks the runner once, however often it is clicked, and shows its preview', async () => {
    r.probe.mockRejectedValue(new Error('No live preview is running for this app'));
    let answer!: (shown: unknown) => void;
    r.restart.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    await reload();
    await vi.waitFor(() => expect(r.pane).toBeDefined());
    r.pane!.onRestart();
    r.pane!.onRestart();
    await vi.waitFor(() => expect(r.pane).toMatchObject({ pending: true }));
    r.pane!.onRestart();
    answer({ blockId: 'app-aaaa', host: RESTARTED });
    await vi.waitFor(() =>
      expect(m.previewSession).toEqual({
        blockId: 'app-aaaa',
        host: RESTARTED,
        sessionId: null,
        view: 1,
      })
    );
    expect(r.restart).toHaveBeenCalledTimes(1);
    expect(r.restart.mock.calls[0]![0]).toBe('app-aaaa');
    expect(r.pane).toEqual({ onRestart: expect.any(Function), pending: false, error: null });
  });

  test('a refused restart (429) is told in the runner’s words, and the offer stays', async () => {
    r.probe.mockRejectedValue(new Error('No live preview is running for this app'));
    r.restart.mockRejectedValue(new Error(RATE_LIMITED));
    await reload();
    await vi.waitFor(() => expect(r.pane).toBeDefined());
    r.pane!.onRestart();
    await vi.waitFor(() =>
      expect(r.pane).toEqual({
        onRestart: expect.any(Function),
        pending: false,
        error: RATE_LIMITED,
      })
    );
    await expect.element(pane()).toBeInTheDocument();
    expect(m.previewSession).toBeNull();
  });

  test('opening another app looks for its preview too; a paused one is not looked at', async () => {
    r.probe.mockRejectedValue(new Error('No live preview is running for this app'));
    await reload();
    await vi.waitFor(() => expect(r.probe).toHaveBeenCalledTimes(1));
    await openFromSwitcher('app-bbbb');
    await settle();
    // Paused: no preview to look for, and no offer.
    expect(r.probe).toHaveBeenCalledTimes(1);
    expect(pane().query()).toBeNull();
  });

  test('an app the runner just made is not looked at: its preview opens with its dev server', async () => {
    await mountRunnerEmpty();
    m.chat!.onToolResult!({
      name: 'create_app',
      input: {},
      output: { app: 'fresh-app' },
      isError: false,
    });
    m.list = [...m.list, sandbox('sbx-fresh0000000', { app: 'fresh-app' })];
    await expect.element(switcher()).toHaveAccessibleName(/^Switch app: fresh-app,/);
    await settle();
    expect(r.probe).not.toHaveBeenCalled();
    expect(pane().query()).toBeNull();
  });

  test('NEGATIVE CONTROL: replies in the browser never look for one', async () => {
    r.probe.mockRejectedValue(new Error('No live preview is running for this app'));
    await reload({ remoteRunner: false });
    await settle();
    expect(r.probe).not.toHaveBeenCalled();
    expect(pane().query()).toBeNull();
  });

  /** The runner, with no app open on the visit (none says when it was used). */
  async function mountRunnerEmpty() {
    await page.viewport(1440, 900);
    renderWithProviders(
      <>
        <AppAssistantWorkspace canPreview sandboxUrl={BASE} remoteRunner />
        <DialogProvider />
      </>
    );
    await expect.element(page.getByTestId('chat')).toBeInTheDocument();
  }
});

// 🔴 On a phone, a paused app started from the chat showed no preview and no way to reach one: the
// Chat|Preview switch waited for a live preview session, so the pane offering Restart preview was
// unreachable, and an app looked at before its pause was never looked at again once it ran.
describe('AppAssistantWorkspace on a phone, starting a paused app on the server runner', () => {
  const HOST = 'dev-0a1b2c3d4e5f6a7b.civit.ai';
  const NO_LIVE = 'No live preview is running for this app';
  const RunnerWorkspace = () => (
    <>
      <AppAssistantWorkspace canPreview sandboxUrl={BASE} remoteRunner />
      <DialogProvider />
    </>
  );
  const notice = () => page.getByRole('region', { name: 'App status' });
  const chatTab = () => page.getByRole('radio', { name: 'Chat' });
  const previewTab = () => page.getByRole('radio', { name: 'Preview' });
  const chatPane = () => page.getByTestId('app-assistant-chat-pane');
  const previewPane = () => page.getByTestId('app-assistant-preview-pane');
  // This tier loads no CSS, so which pane a phone shows is read from the class the layout hides it with.
  const shown = (pane: ReturnType<typeof chatPane>) => !pane.element().classList.contains('hidden');
  const listed = (state: Sandbox['state']) => [
    sandbox('sbx-aaaaaaaaaaaa', { state, lastActivityAt: ago(2), createdAt: ago(30) }),
    sandbox('sbx-bbbbbbbbbbbb', { state: 'suspended', lastActivityAt: ago(9), createdAt: ago(20) }),
  ];

  /** A visit at a 375px phone viewport: the app used last (`app-aaaa`) opens, in `state`. */
  async function visit(state: Sandbox['state']) {
    m.list = listed(state);
    await page.viewport(375, 812);
    const screen = await renderWithProviders(<RunnerWorkspace />);
    await expect.element(page.getByTestId('chat')).toBeInTheDocument();
    await expect.element(switcher()).toHaveAccessibleName(/^Switch app: app-aaaa,/);
    return screen;
  }

  /** The user presses Start app in the chat, and the app comes up. */
  async function startFromChat(screen: Awaited<ReturnType<typeof visit>>) {
    await notice().getByRole('button', { name: 'Start app' }).click();
    await vi.waitFor(() => expect(m.resume.mock.calls).toEqual([['app-aaaa']]));
    m.list = listed('starting');
    screen.rerender(<RunnerWorkspace />);
    await expect.element(notice().getByText('Starting…', { exact: true })).toBeVisible();
    m.list = listed('running');
    screen.rerender(<RunnerWorkspace />);
    await expect.element(switcher()).toHaveAccessibleName('Switch app: app-aaaa, Running');
  }

  /** The runner's next preview restart, held until the test answers it. */
  function heldRestart() {
    const held = {} as { answer: (shown: unknown) => void; fail: (error: Error) => void };
    r.restart.mockReturnValue(
      new Promise((resolve, reject) => {
        held.answer = resolve;
        held.fail = reject;
      })
    );
    return held;
  }
  const offered = (pending: boolean, error: string | null = null) => ({
    onRestart: expect.any(Function),
    pending,
    error,
  });

  // 🔴 REGRESSION: Start in the chat brought the app up with no preview, and the Preview tab then
  // said it wasn't running and asked for a second click (Restart preview).
  test('no live preview after Start: Start starts the preview too, and the user stays on Chat', async () => {
    r.probe.mockRejectedValue(new Error(NO_LIVE));
    const restart = heldRestart();
    const screen = await visit('suspended');
    expect(document.querySelector('[role="radiogroup"]')).toBeNull();
    await startFromChat(screen);

    await vi.waitFor(() => expect(r.probe.mock.calls).toEqual([['app-aaaa']]));
    // The switch appears at once, its pane showing the start under way, not an offer to restart.
    await expect.element(previewTab()).toBeInTheDocument();
    await vi.waitFor(() =>
      expect(
        r.restart.mock.calls.map(([app]) => app),
        'Start did not start the preview'
      ).toEqual(['app-aaaa'])
    );
    await vi.waitFor(() => expect(r.pane).toEqual(offered(true)));
    await expect.element(chatTab()).toBeChecked();
    expect([shown(chatPane()), shown(previewPane())]).toEqual([true, false]);

    restart.answer({ blockId: 'app-aaaa', host: HOST });
    await vi.waitFor(() =>
      expect(m.previewSession).toEqual({
        blockId: 'app-aaaa',
        host: HOST,
        sessionId: null,
        view: 1,
      })
    );
    expect(r.pane).toEqual(offered(false));
    // The user stays on the chat once it is up.
    await settle();
    await expect.element(chatTab()).toBeChecked();
    expect([shown(chatPane()), shown(previewPane())]).toEqual([true, false]);

    await page.getByText('Preview', { exact: true }).click();
    await expect.element(previewTab()).toBeChecked();
    // The preview, with the chat docked (collapsed) at its foot.
    expect([shown(chatPane()), shown(previewPane())]).toEqual([true, true]);
    expect(chatPane().element().getAttribute('data-docked')).toBe('collapsed');
    expect(m.previewSession).toMatchObject({ blockId: 'app-aaaa', host: HOST });
    expect(r.restart).toHaveBeenCalledTimes(1);
  });

  test('a preview start after Start that fails offers Restart preview, with why', async () => {
    const REFUSED =
      'Too many previews were started in the last hour. Wait a few minutes, then try again.';
    r.probe.mockRejectedValue(new Error(NO_LIVE));
    const restart = heldRestart();
    const screen = await visit('suspended');
    await startFromChat(screen);
    await vi.waitFor(() => expect(r.pane).toEqual(offered(true)));
    restart.fail(new Error(REFUSED));
    await vi.waitFor(() => expect(r.pane).toEqual(offered(false, REFUSED)));
    expect(m.previewSession).toBeNull();
    await expect.element(previewTab()).toBeInTheDocument();
    await expect.element(chatTab()).toBeChecked();
    expect(r.restart).toHaveBeenCalledTimes(1);
  });

  test('NEGATIVE CONTROL: a visit to a running app with no live preview starts none, and offers Restart preview', async () => {
    r.probe.mockRejectedValue(new Error(NO_LIVE));
    r.restart.mockResolvedValue({ blockId: 'app-aaaa', host: HOST });
    await visit('running');
    await vi.waitFor(() => expect(r.probe.mock.calls).toEqual([['app-aaaa']]));
    await vi.waitFor(() => expect(r.pane).toEqual(offered(false)));
    await settle();
    expect(r.restart).not.toHaveBeenCalled();
    expect(m.previewSession).toBeNull();
  });

  test('an app switched away from while its preview starts after Start shows nothing of it', async () => {
    r.probe.mockRejectedValue(new Error(NO_LIVE));
    const restart = heldRestart();
    const screen = await visit('suspended');
    await startFromChat(screen);
    await vi.waitFor(() => expect(r.pane).toEqual(offered(true)));
    // The other app is paused: it has no preview and no offer of its own.
    await openFromSwitcher('app-bbbb');
    restart.answer({ blockId: 'app-aaaa', host: HOST });
    await settle();
    expect(m.previewSession ?? null).toBeNull();
    expect(previewPane().query()).toBeNull();
    expect(document.querySelector('[role="radiogroup"]')).toBeNull();
    expect(r.restart).toHaveBeenCalledTimes(1);
  });

  test('Restart preview clicked while the start after Start is under way asks the runner nothing more', async () => {
    r.probe.mockRejectedValue(new Error(NO_LIVE));
    const restart = heldRestart();
    const screen = await visit('suspended');
    await startFromChat(screen);
    await vi.waitFor(() => expect(r.pane).toEqual(offered(true)));
    r.pane!.onRestart();
    r.pane!.onRestart();
    await settle();
    expect(r.restart).toHaveBeenCalledTimes(1);
    restart.answer({ blockId: 'app-aaaa', host: HOST });
    await vi.waitFor(() =>
      expect(m.previewSession).toMatchObject({ blockId: 'app-aaaa', host: HOST })
    );
    await settle();
    expect(r.restart).toHaveBeenCalledTimes(1);
    expect(r.pane).toEqual(offered(false));
  });

  test('NEGATIVE CONTROL: an app started some other way after a pause (no Start pressed) starts no preview', async () => {
    r.probe.mockRejectedValue(new Error(NO_LIVE));
    r.restart.mockResolvedValue({ blockId: 'app-aaaa', host: HOST });
    const screen = await visit('suspended');
    // A message, export or submit started it: the reply or task may start its own dev server.
    m.list = listed('running');
    screen.rerender(<RunnerWorkspace />);
    await expect.element(switcher()).toHaveAccessibleName('Switch app: app-aaaa, Running');
    await vi.waitFor(() => expect(r.probe.mock.calls).toEqual([['app-aaaa']]));
    await vi.waitFor(() => expect(r.pane).toEqual(offered(false)));
    await settle();
    expect(r.restart).not.toHaveBeenCalled();
    expect(m.resume).not.toHaveBeenCalled();
  });

  test('a preview a reply shows while the start after Start is under way is kept', async () => {
    const REPLIED = 'dev-99aa88bb77cc66dd.civit.ai';
    r.probe.mockRejectedValue(new Error(NO_LIVE));
    const restart = heldRestart();
    const screen = await visit('suspended');
    await startFromChat(screen);
    await vi.waitFor(() => expect(r.pane).toEqual(offered(true)));
    m.chat!.onToolResult!({
      name: 'start_preview',
      input: {},
      output: { shown: true, blockId: 'app-aaaa', host: REPLIED },
      isError: false,
    });
    await vi.waitFor(() => expect(m.previewSession).toMatchObject({ host: REPLIED }));
    const replied = m.previewSession;
    restart.answer({ blockId: 'app-aaaa', host: HOST });
    await settle();
    expect(m.previewSession).toBe(replied);
    expect(r.pane).toEqual(offered(false));
  });

  test('a live preview found after Start is shown behind the switch, without leaving the chat', async () => {
    r.probe.mockResolvedValue({ blockId: 'app-aaaa', host: HOST, iframeSrc: `https://${HOST}/` });
    const screen = await visit('suspended');
    await startFromChat(screen);

    await vi.waitFor(() =>
      expect(m.previewSession).toMatchObject({ blockId: 'app-aaaa', host: HOST })
    );
    await expect.element(previewTab()).toBeInTheDocument();
    await settle();
    await expect.element(chatTab()).toBeChecked();
    expect([shown(chatPane()), shown(previewPane())]).toEqual([true, false]);
  });

  test('an app looked at before it paused is looked at again once it runs again', async () => {
    r.probe.mockRejectedValue(new Error(NO_LIVE));
    const screen = await visit('running');
    await vi.waitFor(() => expect(r.probe.mock.calls).toEqual([['app-aaaa']]));
    // It paused (another app started, or it slept).
    m.list = listed('suspended');
    screen.rerender(<RunnerWorkspace />);
    await expect.element(notice()).toBeVisible();
    // Started again, this time with a live preview to find.
    r.probe.mockResolvedValue({ blockId: 'app-aaaa', host: HOST, iframeSrc: `https://${HOST}/` });
    await startFromChat(screen);

    await vi.waitFor(() => expect(r.probe.mock.calls).toEqual([['app-aaaa'], ['app-aaaa']]));
    await vi.waitFor(() =>
      expect(m.previewSession).toMatchObject({ blockId: 'app-aaaa', host: HOST })
    );
    await expect.element(previewTab()).toBeInTheDocument();
    await expect.element(chatTab()).toBeChecked();
  });

  test('on Preview when the app paused: Start in the chat stays on the chat', async () => {
    r.probe.mockResolvedValue({ blockId: 'app-aaaa', host: HOST, iframeSrc: `https://${HOST}/` });
    const screen = await visit('running');
    await expect.element(previewTab()).toBeChecked();
    m.list = listed('suspended');
    screen.rerender(<RunnerWorkspace />);
    await expect.element(notice()).toBeVisible();
    await startFromChat(screen);
    await vi.waitFor(() => expect(r.probe.mock.calls).toEqual([['app-aaaa'], ['app-aaaa']]));
    await vi.waitFor(() => expect(m.previewSession).toMatchObject({ blockId: 'app-aaaa' }));
    await expect.element(previewTab()).toBeInTheDocument();
    await settle();
    await expect.element(chatTab()).toBeChecked();
    expect([shown(chatPane()), shown(previewPane())]).toEqual([true, false]);
  });

  test('CONTROL: a visit to a running app with a live preview still moves a phone to Preview', async () => {
    r.probe.mockResolvedValue({ blockId: 'app-aaaa', host: HOST, iframeSrc: `https://${HOST}/` });
    await visit('running');
    await expect.element(previewTab()).toBeChecked();
  });

  test('NEGATIVE CONTROL: an app never built gets no switch after Start', async () => {
    r.probe.mockRejectedValue(new Error(NO_LIVE));
    r.built.mockResolvedValue(false);
    // Held, so a start begun by mistake would show nothing on screen: only the call count sees it.
    r.restart.mockReturnValue(new Promise(() => undefined));
    const screen = await visit('suspended');
    await startFromChat(screen);
    await vi.waitFor(() => expect(r.built.mock.calls.map(([app]) => app)).toEqual(['app-aaaa']));
    await settle();
    expect(document.querySelector('[role="radiogroup"]')).toBeNull();
    expect(previewPane().query()).toBeNull();
    // Nothing built: Start starts no preview either.
    expect(
      r.restart,
      'Start started a preview for an app with nothing built'
    ).not.toHaveBeenCalled();
    expect(r.pane).toBeUndefined();
  });
});

describe('AppAssistantWorkspace preview on the server runner', () => {
  const HOST = 'dev-0123456789abcdef.civit.ai';
  const RunnerWorkspace = () => (
    <>
      <AppAssistantWorkspace canPreview sandboxUrl={BASE} remoteRunner />
      <DialogProvider />
    </>
  );
  async function mountRunner(width = 1440) {
    await page.viewport(width, 900);
    renderWithProviders(<RunnerWorkspace />);
    await expect.element(page.getByTestId('chat')).toBeInTheDocument();
  }
  /** The runner journaled a finished call (`tool-reported`); the chat hands it to the page. */
  const reported = (name: string, output: unknown, isError = false) =>
    m.chat!.onToolResult!({ name, input: {}, output, isError });
  const pane = () => page.getByTestId('app-assistant-preview-pane');

  // The runner offers generate_app_cover itself now (the same `createCoverArt`); the page's copy shows its calls.
  test('hands the chat the tools the runner offers, generate_app_cover included', async () => {
    await mountRunner();
    // The runner's host tools (its `RUNNER_PAGE_TOOLS`), the feedback tools' cards included.
    expect(Object.keys(m.chat!.tools).sort()).toEqual([
      'app_activity',
      'capture_app_screenshots',
      'create_app',
      'generate_app_cover',
      'get_review_feedback',
      'get_user_feedback',
      'publish_app_source',
      'report_ready',
      'set_app_icon',
      'set_checklist',
      'set_feedback_status',
      'show_listing',
      'start_preview',
      'stop_preview',
      'submit_for_review',
      'update_listing_text',
      'use_open_app',
    ]);
  });

  test('shows the preview the runner started, a fresh frame on each start, and hides it on stop', async () => {
    await mountRunner();
    await openFirst();
    expect(pane().query()).toBeNull();

    reported('start_preview', { shown: true, blockId: 'app-aaaa', host: HOST, next_step: 'x' });
    await expect.element(pane()).toBeInTheDocument();
    expect(m.previewSession).toEqual({ blockId: 'app-aaaa', host: HOST, sessionId: null, view: 1 });

    // Started again (the user came back): a new view, so the pane fetches a fresh frame.
    reported('start_preview', { shown: true, blockId: 'app-aaaa', host: HOST });
    await vi.waitFor(() => expect(m.previewSession).toMatchObject({ view: 2 }));

    reported('stop_preview', { stopped: true });
    await expect.element(pane()).not.toBeInTheDocument();
    // The page has no id for the runner's tunnel and never stops it: the runner and civitai do.
    expect(m.stop).not.toHaveBeenCalled();
  });

  test('the shown preview’s App activity badge puts its activity in the message box, never sends it', async () => {
    await mountRunner();
    await openFirst();
    reported('start_preview', { shown: true, blockId: 'app-aaaa', host: HOST });
    const badge = page.getByRole('button', { name: `App activity: ${act.activity.summary}` });
    await expect.element(badge).toBeInTheDocument();
    expect(act.asked).toContain('app-aaaa');
    await badge.click();
    await expect
      .element(page.getByTestId('app-activity-summary'))
      .toHaveTextContent(act.activity.summary);
    m.compose.mockClear();
    m.send.mockClear();
    await page.getByRole('button', { name: 'Tell the assistant' }).click();
    await vi.waitFor(() => expect(m.compose).toHaveBeenCalledTimes(1));
    expect(m.compose.mock.calls[0]![0]).toMatch(
      /^The preview of my app seems stuck or wrong\. Here is what it did recently;/
    );
    expect(m.compose.mock.calls[0]![0]).toContain(act.activity.summary);
    expect(m.send).not.toHaveBeenCalled();
  });

  test('a failed start shows nothing', async () => {
    await mountRunner();
    await openFirst();
    reported('start_preview', { error: 'Too many previews' }, true);
    await settle();
    expect(pane().query()).toBeNull();
  });

  test('NEGATIVE CONTROL: replies in the browser show only the page’s own start', async () => {
    await mount();
    await openFirst();
    reported('start_preview', { shown: true, blockId: 'app-aaaa', host: HOST });
    await settle();
    expect(pane().query()).toBeNull();
  });

  test('on a phone, Chat/Preview appears once the runner’s preview exists, on Preview', async () => {
    await mountRunner(375);
    await openFirst();
    expect(document.querySelector('[role="radiogroup"]')).toBeNull();
    reported('start_preview', { shown: true, blockId: 'app-aaaa', host: HOST });
    await expect.element(page.getByRole('radio', { name: 'Preview' })).toBeChecked();
  });

  test('opening another app hides it, stopping nothing', async () => {
    await mountRunner();
    await openFirst();
    reported('start_preview', { shown: true, blockId: 'app-aaaa', host: HOST });
    await expect.element(pane()).toBeInTheDocument();
    await openFromSwitcher('app-bbbb');
    await expect.element(pane()).not.toBeInTheDocument();
    expect(m.stop).not.toHaveBeenCalled();
  });

  // The page learns of a restart only through `devServerUp` (`devServerUpOf`).
  test('🔴 the shown preview is told each time the dev server comes back up', async () => {
    await mountRunner();
    await openFirst();
    reported('start_preview', { shown: true, blockId: 'app-aaaa', host: HOST });
    await expect.element(pane()).toBeInTheDocument();
    const before = r.devServerUp ?? 0;

    reported('sandbox__dev_server_restart', '{"running":true,"pid":4242}');
    await vi.waitFor(() => expect(r.devServerUp).toBe(before + 1));
    reported('sandbox__preview_check', 'render: ok\npage_errors: 0\nconsole_errors: 0');
    await vi.waitFor(() => expect(r.devServerUp).toBe(before + 2));
    reported('sandbox__dev_server_start', '{"running":true,"pid":5151}');
    await vi.waitFor(() => expect(r.devServerUp).toBe(before + 3));
  });

  test('NEGATIVE CONTROL: a failed start or restart, a check that did not render, and other calls tell it nothing', async () => {
    await mountRunner();
    await openFirst();
    reported('start_preview', { shown: true, blockId: 'app-aaaa', host: HOST });
    await expect.element(pane()).toBeInTheDocument();
    const before = r.devServerUp ?? 0;

    reported('sandbox__dev_server_restart', { error: 'port 5173 is in use' }, true);
    reported('sandbox__dev_server_start', { error: 'npm exited with code 1' }, true);
    reported('sandbox__preview_check', 'render: start_error\npage_errors: 2');
    reported('sandbox__preview_check', { error: 'timed out' }, true);
    reported('sandbox__dev_server_status', '{"running":true,"pid":4242}');
    await settle();
    expect(r.devServerUp ?? 0).toBe(before);

    // Control: the same pane hears a restart that worked.
    reported('sandbox__dev_server_restart', '{"running":true,"pid":6363}');
    await vi.waitFor(() => expect(r.devServerUp).toBe(before + 1));
  });

  test('NEGATIVE CONTROL: a restart reported while another app is open, its preview gone, is not told to that app’s preview', async () => {
    await mountRunner();
    await openFirst();
    reported('start_preview', { shown: true, blockId: 'app-aaaa', host: HOST });
    await expect.element(pane()).toBeInTheDocument();
    const before = r.devServerUp ?? 0;
    await openFromSwitcher('app-bbbb');
    await expect.element(pane()).not.toBeInTheDocument();

    reported('sandbox__dev_server_restart', '{"running":true,"pid":7474}');
    await settle();
    reported('start_preview', { shown: true, blockId: 'app-bbbb', host: HOST });
    await expect.element(pane()).toBeInTheDocument();
    await settle();
    const shown = r.devServerUp ?? 0;
    expect(shown).toBe(before);
    // Control: b's own restart, once its preview shows, is told.
    reported('sandbox__dev_server_restart', '{"running":true,"pid":8585}');
    await vi.waitFor(() => expect(r.devServerUp).toBe(shown + 1));
  });

  test('NEGATIVE CONTROL: replies in the browser tell the preview nothing', async () => {
    await mount();
    await openFirst();
    await startPreview('app-aaaa');
    await expect.element(pane()).toBeInTheDocument();
    reported('sandbox__dev_server_restart', '{"running":true,"pid":4242}');
    await settle();
    expect(r.devServerUp ?? 0).toBe(0);
  });
});

const ago = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();

describe('AppAssistantWorkspace paused-app notice', () => {
  // aaaa was used last, so a visit opens it; created in the other order.
  const pausedApps = () => [
    sandbox('sbx-aaaaaaaaaaaa', { state: 'suspended', lastActivityAt: ago(2), createdAt: ago(30) }),
    sandbox('sbx-bbbbbbbbbbbb', { state: 'suspended', lastActivityAt: ago(9), createdAt: ago(20) }),
  ];
  const notice = () => page.getByRole('region', { name: 'App status' });
  const startButton = () => notice().getByRole('button', { name: 'Start app' });

  test('🔴 a visit opens the app used last, says it is paused, and starts nothing by itself', async () => {
    m.list = pausedApps();
    await mount();
    await expect.element(switcher()).toHaveAccessibleName('Switch app: app-aaaa, Paused');
    await expect.element(notice().getByText('app-aaaa is paused.', { exact: true })).toBeVisible();
    await expect.element(startButton()).toBeVisible();
    await settle(300);
    expect(m.open).not.toHaveBeenCalled();
    expect(m.resume).not.toHaveBeenCalled();
  });

  test('the notice is in the chat’s composer-top slot', async () => {
    m.list = pausedApps();
    await mount();
    await expect.element(notice()).toBeVisible();
    expect(notice().element().closest('[slot]')?.getAttribute('slot')).toBe('composer-top');
    expect(notice().element().closest('[data-testid="chat"]')).not.toBeNull();
  });

  test('🔴 after Start, the page asks for its apps itself until the app runs, even with the list poll stalled', async () => {
    m.list = pausedApps();
    const screen = await mount();
    await startButton().click();
    // The service has it starting, and then running; the page's list only changes when it asks.
    m.list = [{ ...m.list[0], state: 'starting' }, m.list[1]];
    screen.rerender(<Workspace />);
    await expect.element(notice().getByText('Starting…', { exact: true })).toBeVisible();
    m.service = [{ ...m.list[0], state: 'running' }, m.list[1]];
    await vi.waitFor(
      () => expect(switcher()).toHaveAccessibleName('Switch app: app-aaaa, Running'),
      {
        timeout: APP_START_POLL_MS * 3,
      }
    );
    await expect.element(notice()).not.toBeInTheDocument();
    expect(m.startPolls).toBeGreaterThanOrEqual(1);
  });

  test('a start that never finishes stops asking after the timeout, says so, and Check again asks afresh', async () => {
    m.list = [
      sandbox('sbx-aaaaaaaaaaaa', {
        state: 'starting',
        lastActivityAt: ago(2),
        createdAt: ago(30),
      }),
      pausedApps()[1],
    ];
    vi.useFakeTimers({ shouldAdvanceTime: true });
    await mount();
    await expect.element(switcher()).toHaveAccessibleName('Switch app: app-aaaa, Starting…');
    await vi.advanceTimersByTimeAsync(APP_START_TIMEOUT_MS + APP_START_POLL_MS);
    await expect
      .element(notice().getByText('app-aaaa is slow to start.', { exact: true }))
      .toBeVisible();
    const polls = m.startPolls;
    expect(polls).toBeGreaterThan(1);
    // Stopped asking.
    await vi.advanceTimersByTimeAsync(APP_START_POLL_MS * 3);
    expect(m.startPolls).toBe(polls);
    // Check again: asks at once and keeps asking; once it runs, the notice goes.
    m.service = [{ ...m.list[0], state: 'running' }, m.list[1]];
    await notice().getByRole('button', { name: 'Check again' }).click();
    await vi.advanceTimersByTimeAsync(APP_START_POLL_MS * 2);
    await vi.waitFor(() =>
      expect(switcher()).toHaveAccessibleName('Switch app: app-aaaa, Running')
    );
    await expect.element(notice()).not.toBeInTheDocument();
  });

  test('NEGATIVE CONTROL: a running app is not asked about', async () => {
    m.list = [sandbox('sbx-aaaaaaaaaaaa', { lastActivityAt: ago(2), createdAt: ago(30) })];
    await mount();
    await settle(APP_START_POLL_MS + 500);
    expect(m.startPolls).toBe(0);
  });

  test('NEGATIVE CONTROL: a running app shows no notice', async () => {
    m.list = [sandbox('sbx-aaaaaaaaaaaa', { lastActivityAt: ago(2), createdAt: ago(30) })];
    await mount();
    await expect.element(switcher()).toHaveAccessibleName('Switch app: app-aaaa, Running');
    await settle();
    expect(notice().query()).toBeNull();
  });

  test('Start app starts it once, says Starting… while it starts, and goes once it runs', async () => {
    m.list = pausedApps();
    const screen = await mount();
    await expect.element(startButton()).toBeVisible();
    m.deferOpen = true;
    await startButton().click();
    expect(m.resume.mock.calls).toEqual([['app-aaaa']]);
    await expect.element(notice().getByText('Starting…', { exact: true })).toBeVisible();
    await expect.element(startButton()).toHaveAttribute('data-loading', 'true');

    m.settleOpen!();
    m.list = [{ ...m.list[0], state: 'starting' }, m.list[1]];
    screen.rerender(<Workspace />);
    await expect.element(notice().getByText('Starting…', { exact: true })).toBeVisible();
    await vi.waitFor(() => expect(notice().getByRole('button').elements()).toHaveLength(0));

    m.list = [{ ...m.list[0], state: 'running' }, m.list[1]];
    screen.rerender(<Workspace />);
    await expect.element(notice()).not.toBeInTheDocument();
    expect(m.open.mock.calls).toEqual([['app-aaaa']]);
    expect(m.resume).toHaveBeenCalledTimes(1);
  });

  test('a start that fails says why and keeps Start app', async () => {
    m.list = pausedApps();
    await mount();
    m.openReject = new SandboxApiError('Sandbox service error (500)', 500, 'unavailable');
    await startButton().click();
    await expect
      .element(
        notice().getByText('Your apps could not be reached right now. Try again in a moment.', {
          exact: true,
        })
      )
      .toBeVisible();
    await expect.element(startButton()).toBeEnabled();
    await expect.element(notice().getByText('app-aaaa is paused.', { exact: true })).toBeVisible();
  });

  test('says, on Start app, that starting it pauses the app that runs', async () => {
    m.list = [
      pausedApps()[0],
      sandbox('sbx-bbbbbbbbbbbb', { lastActivityAt: ago(9), createdAt: ago(20) }),
    ];
    await mount();
    await expect.element(startButton()).toHaveAccessibleDescription('Starting it pauses app-bbbb.');
  });

  test('NEGATIVE CONTROL: with no other app running, there is no such hint', async () => {
    m.list = pausedApps();
    await mount();
    await expect.element(startButton()).toBeVisible();
    expect(
      notice()
        .getByText(/pauses/)
        .elements()
    ).toHaveLength(0);
  });

  test('a message sent while paused goes through the existing hold, starting it once, and the notice follows', async () => {
    m.list = pausedApps();
    await mount();
    await userSends('Add a high-score table');
    expect(m.queued).toMatchObject({ text: 'Add a high-score table', held: true });
    expect(m.resume.mock.calls).toEqual([['app-aaaa']]);
    await expect.element(notice().getByText('Starting…', { exact: true })).toBeVisible();
  });
});

/** The gateway's export and the browser's download, stubbed for one test. */
function stubExport() {
  const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.origin !== BASE) throw new Error(`unexpected fetch ${url.href}`);
    const item = /^\/v1\/sandboxes\/([a-z0-9-]+)$/.exec(url.pathname);
    if (item && (init?.method ?? 'GET') === 'GET') {
      const found = m.list.find((s) => s.name === item[1]);
      // The app came up.
      return found
        ? Response.json({ ...found, state: 'running' })
        : Response.json({ error: 'not found' }, { status: 404 });
    }
    const exported = /^\/s\/([a-z0-9-]+)\/export$/.exec(url.pathname);
    if (exported) {
      m.events.push(`export ${exported[1]} ${url.searchParams.get('app')}`);
      m.exportAuth.push(new Headers(init?.headers).get('authorization'));
      const status = m.exportAnswers.shift();
      if (status) return Response.json({ error: `export refused (${status})` }, { status });
      return new Response(new Blob(['PK-zip-bytes'], { type: 'application/zip' }), { status: 200 });
    }
    throw new Error(`unexpected fetch ${url.href}`);
  });
  const clickSpy = vi
    .spyOn(HTMLAnchorElement.prototype, 'click')
    .mockImplementation(function (this: HTMLAnchorElement) {
      m.events.push(`download ${this.download}`);
      m.downloads.push({ name: this.download, href: this.href });
    });
  return () => {
    fetchSpy.mockRestore();
    clickSpy.mockRestore();
  };
}

const EXPORT_NOTE_TEXT =
  'It has the app’s own files only: no node_modules, build output, caches, logs, .git, keys or .env files (.env.example is kept).';

describe('AppAssistantWorkspace app menu: Start and Export', () => {
  let restore: (() => void) | null = null;
  afterEach(() => {
    restore?.();
    restore = null;
  });
  const actions = (app: string) => page.getByRole('button', { name: `Actions for ${app}` });
  async function openMenu(app: string) {
    if (!document.querySelector('[role="dialog"]')) await switcher().click();
    await actions(app).click();
  }
  const twoApps = () => [
    sandbox('sbx-aaaaaaaaaaaa'),
    sandbox('sbx-bbbbbbbbbbbb', { state: 'suspended' }),
  ];

  test('a paused app’s menu offers Start, saying which running app it pauses, and Export', async () => {
    m.list = twoApps();
    await mount();
    await openMenu('app-bbbb');
    const start = page.getByRole('menuitem', { name: /^Start/ });
    await expect.element(start.getByText('Start', { exact: true })).toBeVisible();
    await expect.element(start.getByText('app-aaaa will be paused', { exact: true })).toBeVisible();
    const exportItem = page.getByRole('menuitem', { name: /^Export/ });
    await expect.element(exportItem.getByText('Export', { exact: true })).toBeVisible();
    await expect.element(exportItem.getByText('Download as zip', { exact: true })).toBeVisible();
    // Exporting a paused app starts it, so it says so too.
    await expect
      .element(exportItem.getByText('app-aaaa will be paused', { exact: true }))
      .toBeVisible();
  });

  test('NEGATIVE CONTROL: a running app’s menu has Export but no Start', async () => {
    m.list = twoApps();
    await mount();
    await openMenu('app-aaaa');
    await expect.element(page.getByRole('menuitem', { name: /^Export/ })).toBeVisible();
    expect(page.getByRole('menuitem', { name: /^Start/ }).elements()).toHaveLength(0);
    // A running app is exported as it is: nothing is paused.
    expect(
      page
        .getByRole('menuitem', { name: /^Export/ })
        .getByText(/will be paused/)
        .elements()
    ).toHaveLength(0);
  });

  test('Export of an app that is gone (its start made a new, empty one) deletes that one and says so, downloading nothing', async () => {
    restore = stubExport();
    m.list = twoApps();
    await mount();
    await openMenu('app-bbbb');
    // Deleted elsewhere since the page last listed it.
    m.list = [m.list[0]];
    await page.getByRole('menuitem', { name: /^Export/ }).click();
    await vi.waitFor(() => expect(m.toasts).toHaveLength(1));
    expect(m.toasts[0]).toMatchObject({
      kind: 'error',
      message: 'This app no longer exists, so there is nothing to export.',
    });
    expect(m.open.mock.calls).toEqual([['app-bbbb']]);
    expect(m.remove.mock.calls).toEqual([['sbx-new-app-bbbb']]);
    expect(m.events).toEqual(['start app-bbbb']);
    expect(m.downloads).toEqual([]);
  });

  test('one export at a time: while one runs, Export is off in every menu', async () => {
    restore = stubExport();
    m.list = twoApps();
    await mount();
    await openMenu('app-bbbb');
    m.deferOpen = true;
    await page.getByRole('menuitem', { name: /^Export/ }).click();
    await expect.element(actions('app-bbbb')).toHaveAttribute('data-loading', 'true');
    await actions('app-aaaa').click();
    await expect.element(page.getByRole('menuitem', { name: /^Export/ })).toBeDisabled();
    // NEGATIVE CONTROL: once it is done, Export is on again.
    m.settleOpen!();
    await vi.waitFor(() => expect(m.downloads).toHaveLength(1));
    // app-aaaa's menu is still open.
    await expect.element(page.getByRole('menuitem', { name: /^Export/ })).toBeEnabled();
  });

  test('Start starts that app, with only its own menu button busy', async () => {
    m.list = twoApps();
    await mount();
    await openMenu('app-bbbb');
    m.deferOpen = true;
    await page.getByRole('menuitem', { name: /^Start/ }).click();
    expect(m.resume.mock.calls).toEqual([['app-bbbb']]);
    await expect.element(actions('app-bbbb')).toHaveAttribute('data-loading', 'true');
    expect(actions('app-aaaa').element().hasAttribute('data-loading')).toBe(false);
    m.settleOpen!();
    await vi.waitFor(() =>
      expect(actions('app-bbbb').element().hasAttribute('data-loading')).toBe(false)
    );
    expect(m.open.mock.calls).toEqual([['app-bbbb']]);
  });

  test('Export downloads a running app as <app>.zip with the sandbox token, starting nothing, and says what it holds', async () => {
    restore = stubExport();
    m.list = twoApps();
    await mount();
    await openMenu('app-aaaa');
    await page.getByRole('menuitem', { name: /^Export/ }).click();
    await vi.waitFor(() => expect(m.downloads).toHaveLength(1));
    expect(m.downloads[0].name).toBe('app-aaaa.zip');
    expect(m.downloads[0].href).toMatch(/^blob:/);
    expect(m.events).toEqual(['export sbx-aaaaaaaaaaaa app-aaaa', 'download app-aaaa.zip']);
    expect(m.exportAuth).toEqual(['Bearer sandbox-token']);
    expect(m.getToken).toHaveBeenCalledWith(expect.objectContaining({ purpose: 'sandbox' }));
    expect(m.open).not.toHaveBeenCalled();
    expect(m.toasts).toEqual([
      { kind: 'success', title: 'Downloaded app-aaaa.zip', message: EXPORT_NOTE_TEXT },
    ]);
  });

  test('Export of a paused app starts it first, then downloads, with its menu button busy meanwhile', async () => {
    restore = stubExport();
    m.list = twoApps();
    await mount();
    await openMenu('app-bbbb');
    m.deferOpen = true;
    await page.getByRole('menuitem', { name: /^Export/ }).click();
    await expect.element(actions('app-bbbb')).toHaveAttribute('data-loading', 'true');
    expect(actions('app-aaaa').element().hasAttribute('data-loading')).toBe(false);
    expect(m.events).toEqual([]);
    m.settleOpen!();
    await vi.waitFor(() => expect(m.downloads).toHaveLength(1));
    expect(m.events).toEqual([
      'start app-bbbb',
      'export sbx-bbbbbbbbbbbb app-bbbb',
      'download app-bbbb.zip',
    ]);
    await vi.waitFor(() =>
      expect(actions('app-bbbb').element().hasAttribute('data-loading')).toBe(false)
    );
  });

  test('a 413 says the app is too large, and downloads nothing', async () => {
    restore = stubExport();
    m.exportAnswers = [413];
    m.list = twoApps();
    await mount();
    await openMenu('app-aaaa');
    await page.getByRole('menuitem', { name: /^Export/ }).click();
    await vi.waitFor(() => expect(m.toasts).toHaveLength(1));
    expect(m.toasts[0]).toMatchObject({
      kind: 'error',
      message: 'This app is too large to export.',
    });
    expect(m.downloads).toEqual([]);
    expect(m.open).not.toHaveBeenCalled();
  });

  test('a 409 (not running) starts the app once and exports again', async () => {
    restore = stubExport();
    m.exportAnswers = [409];
    m.list = twoApps();
    await mount();
    await openMenu('app-aaaa');
    await page.getByRole('menuitem', { name: /^Export/ }).click();
    await vi.waitFor(() => expect(m.downloads).toHaveLength(1));
    expect(m.events).toEqual([
      'export sbx-aaaaaaaaaaaa app-aaaa',
      'start app-aaaa',
      'export sbx-aaaaaaaaaaaa app-aaaa',
      'download app-aaaa.zip',
    ]);
  });

  test('any other failure is a plain error, with no retry and no download', async () => {
    restore = stubExport();
    m.exportAnswers = [500];
    m.list = twoApps();
    await mount();
    await openMenu('app-aaaa');
    await page.getByRole('menuitem', { name: /^Export/ }).click();
    await vi.waitFor(() => expect(m.toasts).toHaveLength(1));
    expect(m.toasts[0]).toMatchObject({
      kind: 'error',
      message: 'The app could not be exported. Try again in a moment.',
    });
    expect(m.events).toEqual(['export sbx-aaaaaaaaaaaa app-aaaa']);
    expect(m.downloads).toEqual([]);
  });
});

describe('AppAssistantWorkspace free-a-slot card', () => {
  const KEEP =
    'You already have as many apps as you can keep. Choose one to delete in the card under the chat; your request then continues automatically.';
  const RUNNING =
    'Another of your apps started at the same moment, so this one could not. Ask again: starting this app pauses the others.';
  const card = () => page.getByRole('region', { name: 'Free up a slot' });
  let restore: (() => void) | null = null;
  afterEach(() => {
    restore?.();
    restore = null;
  });
  // Used: aaaa last (open on load, running), bbbb longest ago, cccc between; created in another order.
  const kept = () => [
    sandbox('sbx-aaaaaaaaaaaa', { lastActivityAt: ago(2), createdAt: ago(40) }),
    sandbox('sbx-bbbbbbbbbbbb', { state: 'suspended', lastActivityAt: ago(9), createdAt: ago(20) }),
    sandbox('sbx-cccccccccccc', { state: 'suspended', lastActivityAt: ago(5), createdAt: ago(30) }),
  ];
  const keepCap = () =>
    new SandboxApiError('sandbox limit (3) reached; delete one first', 409, 'limit');
  /** The chat runs create_app behind its own gate and reports the call to the page, as in the browser. */
  async function createApp(error: unknown) {
    m.openReject = error;
    const gated = gateToolSet(m.chat!.tools as never, {
      conversationId: 'c',
      gate: (name, input, context) => m.chat!.beforeToolCall!(name, input, context) as never,
      onResult: (result) => m.chat!.onToolResult!(result),
    });
    await Promise.resolve(
      gated.create_app.execute!({ name: 'Quiz night' }, {
        toolCallId: 't-1',
        messages: [],
      } as never)
    ).catch(() => undefined);
    m.openReject = null;
  }
  async function atLimit() {
    m.list = kept();
    const screen = await mount();
    await expect.element(switcher()).toHaveAccessibleName('Switch app: app-aaaa, Running');
    await userSends('Make a quiz night app');
    await createApp(keepCap());
    await expect.element(card()).toBeVisible();
    return screen;
  }
  /** Delete → askAgain is several async hops: the 1s default fails on a loaded CI runner. */
  const CARRIES_ON = { timeout: 5_000 };
  /** The user picks the app themselves (nothing is chosen for them), then confirms. */
  async function confirmDelete(app: string) {
    await card().getByRole('radio', { name: app }).click();
    await card().getByRole('button', { name: 'Delete and continue' }).click();
    await expect.element(page.getByRole('dialog', { name: `Delete ${app}?` })).toBeVisible();
    await page.getByRole('button', { name: 'Delete app' }).click();
  }

  test('appears after the limit refusal: every app with its status and last use, none chosen', async () => {
    await atLimit();
    await expect.element(card().getByText('Free up a slot', { exact: true })).toBeVisible();
    await expect
      .element(
        card().getByText(
          'You have as many apps as you can keep. Delete one and your request continues automatically.',
          { exact: true }
        )
      )
      .toBeVisible();
    for (const app of ['app-aaaa', 'app-bbbb', 'app-cccc'])
      await expect.element(card().getByRole('radio', { name: app })).not.toBeChecked();
    for (const line of [
      'Running · last used 2 days ago',
      'Paused · last used 9 days ago',
      'Paused · last used 5 days ago',
    ])
      await expect.element(card().getByText(line, { exact: true })).toBeVisible();
    await expect
      .element(
        card().getByText('Exporting a paused app starts it, which pauses app-aaaa.', {
          exact: true,
        })
      )
      .toBeVisible();
    expect(m.remove).not.toHaveBeenCalled();
  });

  test('while the card shows, the page does not also tell the limit above; once it goes, it does', async () => {
    const screen = await atLimit();
    // The start create_app asked for failed at the cap: the apps' latest error.
    m.openError = keepCap();
    screen.rerender(<Workspace />);
    await settle();
    expect(
      page.getByText('You have as many apps as you can keep', { exact: true }).elements()
    ).toHaveLength(0);
    await userSends('Actually, change the colors');
    await expect.element(card()).not.toBeInTheDocument();
    await expect
      .element(page.getByText('You have as many apps as you can keep', { exact: true }))
      .toBeVisible();
  });

  test('a limit reported after the user opened another chat sends nothing again', async () => {
    await atLimit();
    await userSends('Never mind');
    m.chat!.onChatChange!('chat-2');
    m.chat!.onToolResult!({
      name: 'create_app',
      input: { name: 'Quiz night' },
      output: { error: KEEP },
      isError: true,
    });
    await expect.element(card()).toBeVisible();
    await confirmDelete('app-bbbb');
    await vi.waitFor(() => expect(m.remove).toHaveBeenCalledTimes(1));
    await settle(100);
    expect(m.send).not.toHaveBeenCalled();
    expect(m.askAgain).not.toHaveBeenCalled();
    await expect.element(card()).not.toBeInTheDocument();
  });

  test('the card is in the chat’s thread-end slot', async () => {
    await atLimit();
    expect(card().element().closest('[slot]')?.getAttribute('slot')).toBe('thread-end');
    expect(card().element().closest('[data-testid="chat"]')).not.toBeNull();
  });

  test('Delete and continue stays disabled until the user picks an app, then deletes that one', async () => {
    await atLimit();
    const del = card().getByRole('button', { name: 'Delete and continue' });
    await expect.element(del).toBeDisabled();
    await card().getByRole('radio', { name: 'app-cccc' }).click();
    await expect.element(card().getByRole('radio', { name: 'app-cccc' })).toBeChecked();
    await expect.element(del).toBeEnabled();
    await del.click();
    await expect.element(page.getByRole('dialog', { name: 'Delete app-cccc?' })).toBeVisible();
    await page.getByRole('button', { name: 'Delete app' }).click();
    await vi.waitFor(() => expect(m.remove.mock.calls).toEqual([['sbx-cccccccccccc']]));
  });

  test('nothing is chosen whichever app is open', async () => {
    m.list = [
      sandbox('sbx-aaaaaaaaaaaa', {
        state: 'suspended',
        lastActivityAt: ago(2),
        createdAt: ago(40),
      }),
      sandbox('sbx-bbbbbbbbbbbb', { lastActivityAt: ago(9), createdAt: ago(20) }),
      sandbox('sbx-cccccccccccc', {
        state: 'suspended',
        lastActivityAt: ago(5),
        createdAt: ago(30),
      }),
    ];
    await mount();
    await openFromSwitcher('app-bbbb');
    await userSends('Make a quiz night app');
    await createApp(keepCap());
    for (const app of ['app-aaaa', 'app-bbbb', 'app-cccc'])
      await expect.element(card().getByRole('radio', { name: app })).not.toBeChecked();
    await expect
      .element(card().getByRole('button', { name: 'Delete and continue' }))
      .toBeDisabled();
  });

  test('NEGATIVE CONTROL: the running-app limit shows no card', async () => {
    m.list = kept();
    await mount();
    await userSends('Make a quiz night app');
    await createApp(
      new SandboxApiError(
        'running-sandbox limit (1) reached: sbx-aaaaaaaaaaaa (app "app-aaaa") is running; suspend it first',
        409,
        'limit'
      )
    );
    await settle(100);
    expect(card().query()).toBeNull();
  });

  test('Keep it in the confirmation deletes nothing and keeps the card', async () => {
    await atLimit();
    await card().getByRole('radio', { name: 'app-bbbb' }).click();
    await card().getByRole('button', { name: 'Delete and continue' }).click();
    await expect.element(page.getByRole('dialog', { name: 'Delete app-bbbb?' })).toBeVisible();
    await page.getByRole('button', { name: 'Keep it' }).click();
    await settle();
    expect(m.remove).not.toHaveBeenCalled();
    expect(m.send).not.toHaveBeenCalled();
    await expect.element(card()).toBeVisible();
  });

  test('confirmed, deletes the app picked, then the request carries on: one copy of the message and a fresh reply', async () => {
    await atLimit();
    await confirmDelete('app-cccc');
    await vi.waitFor(() => expect(m.reasked).toEqual(['Make a quiz night app']), CARRIES_ON);
    expect(m.remove.mock.calls).toEqual([['sbx-cccccccccccc']]);
    expect(m.remove.mock.invocationCallOrder[0]).toBeLessThan(
      m.askAgain.mock.invocationCallOrder[0]
    );
    await expect.element(card()).not.toBeInTheDocument();
    await settle(100);
    // The transcript holds the user's message once; the refused reply is replaced, not answered twice.
    expect(m.delivered).toEqual(['Make a quiz night app']);
    expect(m.reasked).toEqual(['Make a quiz night app']);
    expect(m.send).not.toHaveBeenCalled();
  });

  test('confirmed while the chat cannot ask again, gives the message back to send by hand', async () => {
    await atLimit();
    m.running = true;
    await confirmDelete('app-bbbb');
    await vi.waitFor(
      () => expect(m.giveBack).toHaveBeenCalledWith('Make a quiz night app'),
      CARRIES_ON
    );
    expect(m.reasked).toEqual([]);
    expect(m.delivered).toEqual(['Make a quiz night app']);
  });

  test('a delete that fails says why, keeps the card and sends nothing', async () => {
    await atLimit();
    m.removeReject = new SandboxApiError('Sandbox service error (500)', 500, 'unavailable');
    await confirmDelete('app-bbbb');
    await expect
      .element(
        card().getByText('Your apps could not be reached right now. Try again in a moment.', {
          exact: true,
        })
      )
      .toBeVisible();
    expect(m.remove.mock.calls).toEqual([['sbx-bbbbbbbbbbbb']]);
    await settle(100);
    expect(m.send).not.toHaveBeenCalled();
    await expect.element(card().getByRole('button', { name: 'Delete and continue' })).toBeEnabled();
  });

  test('goes once the user sends something else', async () => {
    await atLimit();
    await userSends('Actually, change the colors');
    await expect.element(card()).not.toBeInTheDocument();
    expect(m.remove).not.toHaveBeenCalled();
  });

  test('Export first downloads that app’s zip, starting it first, and deletes nothing', async () => {
    restore = stubExport();
    await atLimit();
    m.events = [];
    await card().getByRole('button', { name: 'Export app-bbbb first' }).click();
    await vi.waitFor(() => expect(m.downloads.map((d) => d.name)).toEqual(['app-bbbb.zip']));
    expect(m.events).toEqual([
      'start app-bbbb',
      'export sbx-bbbbbbbbbbbb app-bbbb',
      'download app-bbbb.zip',
    ]);
    expect(m.remove).not.toHaveBeenCalled();
    await expect.element(card()).toBeVisible();
  });

  test('on the server runner, appears from the reported limit, and not from the running limit', async () => {
    await page.viewport(1440, 900);
    m.list = kept();
    renderWithProviders(
      <>
        <AppAssistantWorkspace canPreview sandboxUrl={BASE} remoteRunner />
        <DialogProvider />
      </>
    );
    await expect.element(page.getByTestId('chat')).toBeInTheDocument();
    await expect.element(switcher()).toHaveAccessibleName('Switch app: app-aaaa, Running');
    await userSends('Make a quiz night app');
    // What the runner journals (`tool-reported`) and the chat hands the page.
    m.chat!.onToolResult!({
      name: 'create_app',
      input: { name: 'Quiz night' },
      output: { error: RUNNING },
      isError: true,
    });
    await settle(100);
    expect(card().query()).toBeNull();
    m.chat!.onToolResult!({
      name: 'create_app',
      input: { name: 'Quiz night' },
      output: { error: KEEP },
      isError: true,
    });
    await expect.element(card().getByRole('radio', { name: 'app-bbbb' })).not.toBeChecked();
    await confirmDelete('app-bbbb');
    // The request carries on in place: asked again, never sent as a second message.
    await vi.waitFor(() => expect(m.reasked).toEqual(['Make a quiz night app']), CARRIES_ON);
    expect(m.send).not.toHaveBeenCalled();
  });

  test('on the server runner, appears from the limit in a released runner’s words (v0.0.9)', async () => {
    await page.viewport(1440, 900);
    m.list = kept();
    renderWithProviders(
      <>
        <AppAssistantWorkspace canPreview sandboxUrl={BASE} remoteRunner />
        <DialogProvider />
      </>
    );
    await expect.element(page.getByTestId('chat')).toBeInTheDocument();
    await expect.element(switcher()).toHaveAccessibleName('Switch app: app-aaaa, Running');
    await userSends('A tiny click counter app.');
    // The runner ships separately from the page and bundles the wording it was released with: this is
    // runner v0.0.9's KEEP_LIMIT, byte for byte (`git show assistant-runner-v0.0.9:packages/
    // civitai-app-assistant/src/app-tools.ts`), as its `tool-reported` result carries it.
    m.chat!.onToolResult!({
      name: 'create_app',
      input: { name: 'Click counter' },
      output: {
        error:
          'You already have as many apps as you can keep. Delete one you no longer need from the app switcher at the top of the page, then ask again.',
      },
      isError: true,
    });
    await expect.element(card().getByRole('radio', { name: 'app-bbbb' })).not.toBeChecked();
    await confirmDelete('app-bbbb');
    // The request carries on in place: asked again, never sent as a second message.
    await vi.waitFor(() => expect(m.reasked).toEqual(['A tiny click counter app.']), CARRIES_ON);
    expect(m.send).not.toHaveBeenCalled();
  });
});

describe('AppAssistantWorkspace keeps the app awake while the user works in its preview', () => {
  const HOST = 'dev-0123456789abcdef.civit.ai';
  const MCP = `${BASE}/s/sbx-aaaaaaaaaaaa/mcp`;
  const fetchSpy = vi.fn(async () => new Response('{}', { status: 200 }));
  beforeEach(() => {
    fetchSpy.mockClear();
    vi.stubGlobal('fetch', fetchSpy);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });
  const pings = () =>
    (fetchSpy.mock.calls as unknown as [string, RequestInit][]).filter(([url]) => url === MCP);
  const pressInPane = () =>
    document
      .querySelector('[data-testid="app-assistant-preview-pane"]')!
      .dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));

  function expectOnePing() {
    expect(pings()).toHaveLength(1);
    const init = pings()[0]![1];
    expect(init.method).toBe('POST');
    expect((init.headers as Record<string, string>).authorization).toBe('Bearer sandbox-token');
    expect(JSON.parse(init.body as string)).toEqual({
      jsonrpc: '2.0',
      id: 'keepalive',
      method: 'ping',
    });
  }

  test('a press in the preview pings the open app’s MCP endpoint, the activity its idle clock counts', async () => {
    await mount();
    await openFirst();
    await startPreview('my-app');
    await expect.element(page.getByTestId('preview')).toBeInTheDocument();
    await settle();
    // NEGATIVE CONTROL: a preview on screen with no one working in it sends nothing.
    expect(pings()).toHaveLength(0);

    pressInPane();
    await vi.waitFor(() => expect(pings()).toHaveLength(1));
    expectOnePing();
  });

  test('on the server runner too', async () => {
    await page.viewport(1440, 900);
    renderWithProviders(
      <>
        <AppAssistantWorkspace canPreview sandboxUrl={BASE} remoteRunner />
        <DialogProvider />
      </>
    );
    await expect.element(page.getByTestId('chat')).toBeInTheDocument();
    await openFirst();
    m.chat!.onToolResult!({
      name: 'start_preview',
      input: {},
      output: { shown: true, blockId: 'app-aaaa', host: HOST },
      isError: false,
    });
    await expect.element(page.getByTestId('app-assistant-preview-pane')).toBeInTheDocument();

    pressInPane();
    await vi.waitFor(() => expect(pings()).toHaveLength(1));
    expectOnePing();
  });

  test('NEGATIVE CONTROL: on a phone with the Chat tab shown, a press in the hidden preview sends nothing', async () => {
    // The suite loads no Tailwind utilities, so the pane's `hidden` class would not hide it here as
    // it does in production (CI showed the pane still laid out, 0 px tall, and pinging). Give this
    // test that one rule; at this width no `md:` rule applies.
    const tailwindHidden = document.createElement('style');
    tailwindHidden.textContent = '.hidden { display: none; }';
    document.head.appendChild(tailwindHidden);
    onTestFinished(() => tailwindHidden.remove());
    await page.viewport(375, 900);
    renderWithProviders(<Workspace />);
    await expect.element(page.getByTestId('chat')).toBeInTheDocument();
    await openFirst();
    await startPreview('my-app');
    await settle();
    await page.getByRole('radio', { name: 'Chat' }).click();
    await expect.element(page.getByTestId('app-assistant-preview-pane')).not.toBeVisible();
    const before = pings().length;
    // Past the one-minute interval, so a ping before this point cannot be what hides one now.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + 61_000);

    pressInPane();
    await settle();
    expect(pings()).toHaveLength(before);

    // Positive control: the same press with Preview shown does ping.
    await page.getByRole('radio', { name: 'Preview' }).click();
    pressInPane();
    await vi.waitFor(() => expect(pings()).toHaveLength(before + 1));
  });
});

describe('AppAssistantWorkspace Submit for review', () => {
  /** The sandbox service's export of app-aaaa (a real zip, as the gateway streams it), and the review route. */
  function stubSubmit(answer: () => Response) {
    const submits: { url: string; init?: RequestInit }[] = [];
    const exports: string[] = [];
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const href = input instanceof Request ? input.url : String(input);
      if (href === '/api/blocks/submit-version') {
        submits.push({ url: href, init });
        return answer();
      }
      const url = new URL(href);
      const exported = /^\/s\/([a-z0-9-]+)\/export$/.exec(url.pathname);
      if (url.origin === BASE && exported) {
        exports.push(`${exported[1]} ${url.searchParams.get('app')}`);
        const { default: JSZip } = await import('jszip');
        const zip = new JSZip();
        zip.file(
          'app-aaaa/block.manifest.json',
          JSON.stringify({ blockId: 'app-aaaa', name: 'Avatar Maker', version: '0.2.0' })
        );
        zip.file('app-aaaa/src/main.ts', 'export {};');
        return new Response(await zip.generateAsync({ type: 'blob' }), { status: 200 });
      }
      // The listing gate reads the open app's block.manifest.json through its sandbox (#12500 G4).
      const call = (() => {
        try {
          return JSON.parse(String(init?.body)) as {
            method?: string;
            params?: { name?: string; arguments?: { path?: string } };
          };
        } catch {
          return null;
        }
      })();
      if (
        call?.method === 'tools/call' &&
        call.params?.name === 'read_file' &&
        call.params.arguments?.path === 'app-aaaa/block.manifest.json'
      ) {
        const content = JSON.stringify({
          blockId: 'app-aaaa',
          name: 'Avatar Maker',
          version: '0.2.0',
          description: 'Makes avatars',
        });
        return Response.json({
          jsonrpc: '2.0',
          id: 'read_file',
          result: { content: [{ type: 'text', text: JSON.stringify({ content }) }], isError: false },
        });
      }
      throw new Error(`unexpected fetch ${href}`);
    });
    onTestFinished(() => fetchSpy.mockRestore());
    return { submits, exports };
  }

  const offer = { awaitsUser: true, submit: 'runner-submit-1', note: 'x' };
  const card = () =>
    m.chat!.tools.submit_for_review.render!({
      name: 'submit_for_review',
      input: {},
      state: 'done',
      output: offer,
    }) as HTMLElement;
  const button = (el: HTMLElement) =>
    [...el.querySelectorAll('button')].find((b) => b.textContent === 'Submit for review') ?? null;

  test('on the server runner: the runner’s offer shows the open app’s name and version, and the press submits it as the user', async () => {
    const { submits, exports } = stubSubmit(() =>
      Response.json({ publishRequestId: 'pubreq_1', slug: 'app-aaaa', version: '0.2.0' })
    );
    await page.viewport(1440, 900);
    renderWithProviders(
      <>
        <AppAssistantWorkspace canPreview sandboxUrl={BASE} remoteRunner />
        <DialogProvider />
      </>
    );
    await expect.element(page.getByTestId('chat')).toBeInTheDocument();
    await openFirst();
    // The runner journaled its submit_for_review; the chat hands it to the page.
    m.chat!.onToolResult!({ name: 'submit_for_review', input: {}, output: offer, isError: false });
    const shown = card();
    document.body.append(shown);
    onTestFinished(() => shown.remove());
    await vi.waitFor(() => expect(button(shown)).not.toBeNull());
    expect(exports).toEqual(['sbx-aaaaaaaaaaaa app-aaaa']);
    expect(shown.textContent).toContain('Avatar Maker 0.2.0 (app-aaaa)');
    expect(submits).toEqual([]);

    button(shown)!.click();
    await vi.waitFor(() =>
      expect(shown.querySelector('[role="status"]')?.textContent).toMatch(
        /^Submitted Avatar Maker 0\.2\.0 for review\./
      )
    );
    expect(submits).toHaveLength(1);
    expect(submits[0].init).toMatchObject({ method: 'POST', credentials: 'same-origin' });
    const { default: JSZip } = await import('jszip');
    const sent = await JSZip.loadAsync(
      (JSON.parse(String(submits[0].init!.body)) as { bundleBase64: string }).bundleBase64,
      { base64: true }
    );
    // The app's files at the root, as `civitai app submit` packages them.
    expect(
      Object.keys(sent.files)
        .filter((path) => !sent.files[path].dir)
        .sort()
    ).toEqual(['block.manifest.json', 'src/main.ts']);
  });

  test('in the browser: refused until checked, and a refused account submits nothing more than its one try', async () => {
    const { submits } = stubSubmit(() =>
      Response.json({ message: 'Apps are restricted to the Civitai team' }, { status: 403 })
    );
    await mount();
    await openFirst();
    expect(m.chat!.beforeToolCall!('submit_for_review', {}, conv)).toHaveProperty('refuse');
    // This chat works on the open app (as one that made it would): a new chat could not submit it.
    const chosen = await m.chat!.tools.use_open_app.execute({ app: 'app-aaaa' }, ctx);
    m.chat!.onToolResult!({ name: 'use_open_app', input: {}, output: chosen, isError: false });
    await m.chat!.tools.set_checklist.execute({ items: [{ label: 'Avatar', done: true }] }, ctx);
    for (const [name, input, output] of [
      ['sandbox__preview_check', {}, 'render: ok'],
      ['sandbox__run_command', { command: 'cd app-aaaa && npm test' }, 'exit_code: 0'],
      ['sandbox__run_command', { command: 'cd app-aaaa && npx tsc --noEmit' }, 'exit_code: 0'],
    ] as const)
      m.chat!.onToolResult!({ name, input, output, isError: false });
    // Every check passed, but readiness is report_ready's to say.
    expect(m.chat!.beforeToolCall!('submit_for_review', {}, conv)).toHaveProperty('refuse');
    const ready = await m.chat!.tools.report_ready.execute({ data: 'civitai' }, ctx);
    m.chat!.onToolResult!({
      name: 'report_ready',
      input: { data: 'civitai' },
      output: ready,
      isError: false,
    });
    expect(m.chat!.beforeToolCall!('submit_for_review', {}, conv)).toEqual({ allow: true });
    const output = await m.chat!.tools.submit_for_review.execute({}, ctx);
    m.chat!.onToolResult!({ name: 'submit_for_review', input: {}, output, isError: false });
    const shown = m.chat!.tools.submit_for_review.render!({
      name: 'submit_for_review',
      input: {},
      state: 'done',
      output,
    }) as HTMLElement;
    await vi.waitFor(() => expect(button(shown)).not.toBeNull());
    button(shown)!.click();
    await vi.waitFor(() =>
      expect(shown.querySelector('[role="alert"]')?.textContent).toBe(
        'Not submitted: Apps are restricted to the Civitai team. Your account cannot submit apps for review.'
      )
    );
    expect(button(shown)).toBeNull();
    expect(submits).toHaveLength(1);
  });
});

describe('AppAssistantWorkspace app hibernate (sleeping apps)', () => {
  const OLD = ago(30);
  // The record's sha is the one the wake seed carries (`hib.getWakeSeed`): woken here, its lineage.
  const asleep = (app: string, days = 10) => ({
    app,
    sha256: 'd'.repeat(64),
    bytes: 2_048,
    lastActivityAt: ago(days),
    hibernatedAt: OLD,
  });
  const dialog = () => page.getByRole('dialog', { name: 'Apps' });
  const sleepingLimit = (oldest: string) =>
    new SandboxApiError(
      'sandbox limit (3) reached; delete one first',
      409,
      'limit',
      'sleeping_limit',
      {
        limit: { kind: 'apps', limit: 5, used: 5 },
        oldest: { app: oldest, hibernatedAt: OLD },
      }
    );

  beforeEach(() => {
    hib.sleeping = [];
    hib.listReads = [];
    hib.getWakeSeed.mockClear();
    hib.deleteMine.mockClear();
    hib.listMineQuery.mockClear();
    hib.wakes = [];
    hib.wakeRejects = [];
    hib.sleeps = [];
    hib.sleepReject = null;
  });

  async function mountHibernate(hibernate: boolean) {
    await page.viewport(1440, 900);
    renderWithProviders(
      <>
        <AppAssistantWorkspace canPreview sandboxUrl={BASE} hibernate={hibernate} />
        <DialogProvider />
      </>
    );
    await expect.element(page.getByTestId('chat')).toBeInTheDocument();
  }

  test('FLAG OFF: nothing is read, no Sleeping row, no Wake or Put to sleep, the tools and copy as before', async () => {
    hib.sleeping = [asleep('garden-log')];
    m.list = [sandbox('sbx-aaaaaaaaaaaa', { state: 'suspended', expiresAt: ago(-5) })];
    await mountHibernate(false);
    expect(hib.listReads.length).toBeGreaterThan(0);
    expect(hib.listReads.every((enabled) => enabled === false)).toBe(true);
    expect(Object.keys(m.chat!.tools)).not.toContain('wake_app');
    expect(Object.keys(m.chat!.tools)).not.toContain('list_apps');
    expect(m.chat!.instructions()).not.toMatch(/sleep|wake_app/i);
    await switcher().click();
    await expect.element(dialog().getByText(/deleted in 5 days if unused/)).toBeVisible();
    await expect
      .element(dialog().getByText(/and is deleted after 14 days unused\.$/))
      .toBeVisible();
    expect(document.querySelector('[role="dialog"]')!.textContent).not.toMatch(
      /Sleeping|Wake|garden-log|goes to sleep/
    );
    await page.getByRole('button', { name: 'Actions for app-aaaa' }).click();
    await expect.element(page.getByRole('menuitem', { name: 'Delete app' })).toBeVisible();
    expect(page.getByRole('menuitem', { name: /Put to sleep/ }).elements()).toHaveLength(0);
    expect(hib.getWakeSeed).not.toHaveBeenCalled();
  });

  test('NEGATIVE CONTROL, FLAG ON: the same apps show a Sleeping row with Wake, and the sleep wording', async () => {
    hib.sleeping = [asleep('garden-log')];
    m.list = [sandbox('sbx-aaaaaaaaaaaa', { state: 'suspended', expiresAt: ago(-5) })];
    await mountHibernate(true);
    expect(hib.listReads).toContain(true);
    expect(Object.keys(m.chat!.tools)).toEqual(expect.arrayContaining(['list_apps', 'wake_app']));
    expect(m.chat!.instructions()).toContain('sleeping apps: garden-log');
    await switcher().click();
    await expect
      .element(dialog().getByText('Sleeping · last used 10 days ago', { exact: true }))
      .toBeVisible();
    await expect.element(dialog().getByRole('button', { name: 'Wake garden-log' })).toBeVisible();
    await expect.element(dialog().getByText(/goes to sleep in 5 days if unused/)).toBeVisible();
    await page.getByRole('button', { name: 'Actions for app-aaaa' }).click();
    await expect.element(page.getByRole('menuitem', { name: /Put to sleep/ })).toBeVisible();
  });

  test('a live app always wins over a sleeping record of the same app', async () => {
    hib.sleeping = [asleep('app-aaaa'), asleep('garden-log')];
    await mountHibernate(true);
    await switcher().click();
    expect(
      dialog()
        .getByRole('button', { name: /^Wake / })
        .elements()
    ).toHaveLength(1);
    await expect.element(dialog().getByRole('button', { name: 'Wake garden-log' })).toBeVisible();
  });

  test('Wake: one click fetches the seed and ticket, wakes it under the same key and opens it with its chat', async () => {
    hib.sleeping = [asleep('garden-log')];
    localStorage.clear();
    await mountHibernate(true);
    await switcher().click();
    await dialog().getByRole('button', { name: 'Wake garden-log' }).click();
    await vi.waitFor(() => expect(hib.wakes).toHaveLength(1));
    expect(hib.getWakeSeed).toHaveBeenCalledWith({ app: 'garden-log' });
    expect(hib.wakes[0]).toMatchObject({
      app: 'garden-log',
      seed: { ticket: 'ticket-for-garden-log-0123456789' },
    });
    await expect.element(switcher()).toHaveAccessibleName(/^Switch app: garden-log,/);
    // The next reply is told the app's dependencies need installing again.
    expect(m.chat!.instructions()).toMatch(/garden-log was just woken from sleep.*npm install/);
  });

  test('a wake at the sleeping-app limit offers to delete the oldest; nothing is deleted until confirmed, then it wakes', async () => {
    hib.sleeping = [asleep('garden-log'), asleep('old-quiz', 60)];
    hib.wakeRejects = [sleepingLimit('old-quiz')];
    await mountHibernate(true);
    await switcher().click();
    await dialog().getByRole('button', { name: 'Wake garden-log' }).click();
    const offer = dialog().getByRole('button', { name: 'Delete old-quiz to continue' });
    await expect.element(offer).toBeVisible();
    expect(hib.deleteMine).not.toHaveBeenCalled();
    await offer.click();
    // The confirmation: Keep it deletes nothing.
    await page.getByRole('button', { name: 'Keep it' }).click();
    expect(hib.deleteMine).not.toHaveBeenCalled();
    // As above: wait for the answered confirm to go. Answering it is a click outside the switcher
    // popover, which then closes; reopen it to reach the offer again.
    await expect.element(page.getByRole('button', { name: 'Keep it' })).not.toBeInTheDocument();
    await switcher().click();
    await offer.click();
    await page.getByRole('button', { name: 'Delete old-quiz', exact: true }).click();
    await vi.waitFor(() =>
      expect(hib.deleteMine).toHaveBeenCalledWith({ app: 'old-quiz', why: 'limit' })
    );
    expect(hib.deleteMine).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(hib.wakes).toHaveLength(2));
    await expect.element(switcher()).toHaveAccessibleName(/^Switch app: garden-log,/);
  });

  test('when the only apps that could make room cannot sleep, the wake says which and why', async () => {
    hib.sleeping = [asleep('garden-log')];
    hib.wakeRejects = [
      new SandboxApiError(
        'sandbox limit (3) reached; delete one first',
        409,
        'limit',
        'kept_apps',
        {
          kept: [{ name: 'sbx-aaaaaaaaaaaa', app: 'app-aaaa', reason: 'archive_too_large' }],
        }
      ),
    ];
    await mountHibernate(true);
    await switcher().click();
    await dialog().getByRole('button', { name: 'Wake garden-log' }).click();
    await expect.element(dialog().getByText(/app-aaaa too large to put to sleep/)).toBeVisible();
    expect(hib.deleteMine).not.toHaveBeenCalled();
  });

  test('🔴 the limit offer never names the APP BEING WOKEN: no delete offered, none performed', async () => {
    hib.sleeping = [asleep('garden-log'), asleep('old-quiz', 60)];
    // civitai keeps garden-log's record while it wakes, so it can be the "oldest".
    hib.wakeRejects = [sleepingLimit('garden-log')];
    await mountHibernate(true);
    await switcher().click();
    await dialog().getByRole('button', { name: 'Wake garden-log' }).click();
    await expect
      .element(dialog().getByText(/Delete a sleeping app you no longer need first/))
      .toBeVisible();
    await expect
      .element(dialog().getByText(/Your sleeping apps: garden-log, old-quiz/))
      .toBeVisible();
    expect(
      dialog()
        .getByRole('button', { name: /to continue$/ })
        .elements()
    ).toHaveLength(0);
    await settle(100);
    expect(hib.deleteMine).not.toHaveBeenCalled();
  });

  test('🔴 the limit offer never names a LIVE app: no delete offered, none performed', async () => {
    hib.sleeping = [asleep('garden-log'), asleep('app-aaaa')];
    hib.wakeRejects = [sleepingLimit('app-aaaa')];
    await mountHibernate(true);
    await switcher().click();
    await dialog().getByRole('button', { name: 'Wake garden-log' }).click();
    await expect
      .element(dialog().getByText(/Delete a sleeping app you no longer need first/))
      .toBeVisible();
    expect(
      dialog()
        .getByRole('button', { name: /to continue$/ })
        .elements()
    ).toHaveLength(0);
    expect(hib.deleteMine).not.toHaveBeenCalled();
  });

  test('🔴 THE CARD never offers a LIVE app as the oldest: it says to delete a sleeping app instead', async () => {
    hib.sleeping = [asleep('garden-log')];
    await mountHibernate(true);
    await userSends('Make a quiz night app');
    m.openReject = sleepingLimit('app-aaaa');
    const gated = gateToolSet(m.chat!.tools as never, {
      conversationId: 'c',
      gate: (name, input, context) => m.chat!.beforeToolCall!(name, input, context) as never,
      onResult: (result) => m.chat!.onToolResult!(result),
    });
    await Promise.resolve(
      gated.create_app.execute!({ name: 'Quiz night' }, {
        toolCallId: 't-1',
        messages: [],
      } as never)
    ).catch(() => undefined);
    m.openReject = null;
    const card = page.getByRole('region', { name: 'Make room for this app' });
    await expect
      .element(card.getByText(/Delete a sleeping app you no longer need first/))
      .toBeVisible();
    expect(card.getByRole('button', { name: /to continue$/ }).elements()).toHaveLength(0);
    expect(hib.deleteMine).not.toHaveBeenCalled();
  });

  test('a wake whose secrets could not be fetched says so in plain words', async () => {
    hib.sleeping = [asleep('garden-log')];
    hib.wakeRejects = [
      new SandboxApiError(
        'civitai could not return the app’s secrets; retry',
        503,
        'unavailable',
        'secrets_unavailable'
      ),
    ];
    await mountHibernate(true);
    await switcher().click();
    await dialog().getByRole('button', { name: 'Wake garden-log' }).click();
    await expect
      .element(dialog().getByText(/saved settings could not be fetched just now/))
      .toBeVisible();
    expect(document.querySelector('[role="dialog"]')!.textContent).not.toMatch(/civitai|secrets/);
  });

  test('Delete app on a sleeping row asks first, then deletes only that app', async () => {
    hib.sleeping = [asleep('garden-log'), asleep('old-quiz')];
    await mountHibernate(true);
    await switcher().click();
    await page.getByRole('button', { name: 'Actions for garden-log' }).click();
    await page.getByRole('menuitem', { name: 'Delete app' }).click();
    expect(hib.deleteMine).not.toHaveBeenCalled();
    await page.getByRole('button', { name: 'Delete app' }).click();
    await vi.waitFor(() =>
      expect(hib.deleteMine).toHaveBeenCalledWith({ app: 'garden-log', why: 'user' })
    );
    expect(hib.deleteMine).toHaveBeenCalledTimes(1);
  });

  test('LINEAGE: deleting an app woken HERE from its record deletes that record (by its sha) too', async () => {
    hib.sleeping = [asleep('garden-log')];
    await mountHibernate(true);
    await switcher().click();
    await dialog().getByRole('button', { name: 'Wake garden-log' }).click();
    await expect.element(switcher()).toHaveAccessibleName(/^Switch app: garden-log,/);
    // civitai keeps the record after the wake (it is the woken sandbox's lineage).
    hib.sleeping = [asleep('garden-log')];
    await switcher().click();
    await page.getByRole('button', { name: 'Actions for garden-log' }).click();
    await page.getByRole('menuitem', { name: 'Delete app' }).click();
    await page.getByRole('button', { name: 'Delete app' }).click();
    expect(m.remove).toHaveBeenCalledWith('sbx-woken-garden-log');
    await vi.waitFor(() =>
      expect(hib.deleteMine).toHaveBeenCalledWith({ app: 'garden-log', sha256: 'd'.repeat(64) })
    );
  });

  test('NO LINEAGE: a confirmed Delete of an app this browser did not wake from the record leaves the record', async () => {
    // app-bbbb is listed and has a record, but this browser never woke it (another device, or a
    // reload of an empty app made while it slept): the record may be the only copy.
    hib.sleeping = [asleep('app-bbbb')];
    await mountHibernate(true);
    await switcher().click();
    await page.getByRole('button', { name: 'Actions for app-bbbb' }).click();
    await page.getByRole('menuitem', { name: 'Delete app' }).click();
    // Click Delete only once the confirmation is on screen, and wait for the remove it triggers.
    await expect.element(page.getByText('Delete app-bbbb?')).toBeVisible();
    await page.getByRole('button', { name: 'Delete app' }).click();
    await vi.waitFor(() => expect(m.remove).toHaveBeenCalledWith('sbx-bbbbbbbbbbbb'));
    await settle(200);
    expect(hib.deleteMine).not.toHaveBeenCalled();
  });
  test('R2-2 LINEAGE from the RUNNER: deleting an app the runner woke (wake_app) deletes its record by sha', async () => {
    hib.sleeping = [asleep('garden-log')];
    localStorage.clear();
    await page.viewport(1440, 900);
    renderWithProviders(
      <>
        <AppAssistantWorkspace canPreview sandboxUrl={BASE} remoteRunner hibernate />
        <DialogProvider />
      </>
    );
    await expect.element(page.getByTestId('chat')).toBeInTheDocument();
    // The runner woke it: the page hears of the call, and its list now has the woken sandbox.
    m.list = [...m.list, sandbox('sbx-woken-garden-log', { app: 'garden-log', state: 'starting' })];
    m.chat!.onToolResult!({
      name: 'wake_app',
      input: { app: 'garden-log' },
      output: {
        app: 'garden-log',
        state: 'starting',
        woke: true,
        sha256: 'd'.repeat(64),
        note: 'x',
      },
      isError: false,
    });
    await expect.element(switcher()).toHaveAccessibleName(/^Switch app: garden-log,/);
    await switcher().click();
    await page.getByRole('button', { name: 'Actions for garden-log' }).click();
    await page.getByRole('menuitem', { name: 'Delete app' }).click();
    await page.getByRole('button', { name: 'Delete app' }).click();
    expect(m.remove).toHaveBeenCalledWith('sbx-woken-garden-log');
    await vi.waitFor(() =>
      expect(hib.deleteMine).toHaveBeenCalledWith({ app: 'garden-log', sha256: 'd'.repeat(64) })
    );
  });

  test('R2-2 NEGATIVE CONTROL: a runner wake_app with no sha (already awake) records no lineage', async () => {
    hib.sleeping = [asleep('garden-log')];
    localStorage.clear();
    await page.viewport(1440, 900);
    renderWithProviders(
      <>
        <AppAssistantWorkspace canPreview sandboxUrl={BASE} remoteRunner hibernate />
        <DialogProvider />
      </>
    );
    await expect.element(page.getByTestId('chat')).toBeInTheDocument();
    m.list = [...m.list, sandbox('sbx-woken-garden-log', { app: 'garden-log', state: 'starting' })];
    m.chat!.onToolResult!({
      name: 'wake_app',
      input: { app: 'garden-log' },
      output: { app: 'garden-log', state: 'starting', woke: true, note: 'x' },
      isError: false,
    });
    await expect.element(switcher()).toHaveAccessibleName(/^Switch app: garden-log,/);
    await switcher().click();
    await page.getByRole('button', { name: 'Actions for garden-log' }).click();
    await page.getByRole('menuitem', { name: 'Delete app' }).click();
    await page.getByRole('button', { name: 'Delete app' }).click();
    expect(m.remove).toHaveBeenCalledWith('sbx-woken-garden-log');
    await settle(200);
    expect(hib.deleteMine).not.toHaveBeenCalled();
  });

  test('R2-5: a start refused at the SLEEPING-app limit says so, not "apps you can keep"', async () => {
    const { AppError } = await import('./YourApps');
    renderWithProviders(<AppError error={sleepingLimit('old-quiz')} />);
    await expect
      .element(page.getByText('You have as many sleeping apps as you can keep'))
      .toBeVisible();
    await expect.element(page.getByText(/Delete a sleeping app you no longer need/)).toBeVisible();
    expect(page.getByText('You have as many apps as you can keep').elements()).toHaveLength(0);
  });

  test('Put to sleep asks the service and shows the app going to sleep', async () => {
    m.list = [sandbox('sbx-aaaaaaaaaaaa'), sandbox('sbx-bbbbbbbbbbbb', { state: 'suspended' })];
    await mountHibernate(true);
    await switcher().click();
    await page.getByRole('button', { name: 'Actions for app-bbbb' }).click();
    await page.getByRole('menuitem', { name: /Put to sleep/ }).click();
    expect(hib.sleeps).toEqual(['sbx-bbbbbbbbbbbb']);
    await expect.element(dialog().getByText('Going to sleep…', { exact: true })).toBeVisible();
  });

  test('THE CARD: the assistant hit the sleeping-app limit; delete the oldest after a confirm, and the request continues', async () => {
    hib.sleeping = [asleep('garden-log')];
    await mountHibernate(true);
    await userSends('Make a quiz night app');
    m.openReject = sleepingLimit('old-quiz');
    const gated = gateToolSet(m.chat!.tools as never, {
      conversationId: 'c',
      gate: (name, input, context) => m.chat!.beforeToolCall!(name, input, context) as never,
      onResult: (result) => m.chat!.onToolResult!(result),
    });
    await Promise.resolve(
      gated.create_app.execute!({ name: 'Quiz night' }, {
        toolCallId: 't-1',
        messages: [],
      } as never)
    ).catch(() => undefined);
    m.openReject = null;
    const card = page.getByRole('region', { name: 'Make room for this app' });
    await expect.element(card).toBeVisible();
    expect(page.getByRole('region', { name: 'Free up a slot' }).elements()).toHaveLength(0);
    await card.getByRole('button', { name: 'Delete old-quiz to continue' }).click();
    expect(hib.deleteMine).not.toHaveBeenCalled();
    await page.getByRole('button', { name: 'Delete old-quiz', exact: true }).click();
    await vi.waitFor(() =>
      expect(hib.deleteMine).toHaveBeenCalledWith({ app: 'old-quiz', why: 'limit' })
    );
    // Delete → askAgain is several async hops: the 1s default fails on a loaded runner.
    await vi.waitFor(() => expect(m.reasked).toEqual(['Make a quiz night app']), {
      timeout: 5_000,
    });
    await expect.element(card).not.toBeInTheDocument();
  });
});

/**
 * 🔴 D4 — A STALE LIST MUST NEVER DELETE A SLEEPING APP. The page still lists app-bbbb as paused,
 * but it was put to sleep meanwhile (retention, or the cap from another device). Export or Submit
 * starts it; the service makes a NEW, EMPTY app-bbbb, which the page discards. That discard is
 * internal cleanup: the sleeping record and its archive (the ONLY copy) must survive it.
 */
describe('AppAssistantWorkspace app hibernate: a discarded empty app keeps the sleeping record', () => {
  const sleepingBbbb = () => [
    {
      app: 'app-bbbb',
      sha256: 'd'.repeat(64),
      bytes: 2_048,
      lastActivityAt: ago(9),
      hibernatedAt: ago(1),
    },
  ];
  beforeEach(() => {
    hib.sleeping = sleepingBbbb();
    hib.deleteMine.mockClear();
    hib.listMineQuery.mockClear();
    hib.getWakeSeed.mockClear();
    hib.wakes = [];
    hib.wakeRejects = [];
  });
  /** The service has no app-bbbb any more: its start makes a new, empty one. */
  const goneFromService = (app: string) =>
    m.open.mockImplementation((asked: string) => {
      if (asked === app) m.list = m.list.filter((s) => s.name !== 'sbx-bbbbbbbbbbbb');
    });

  test('Export of an app put to sleep meanwhile: it is WOKEN (never made empty), and the record is not deleted', async () => {
    const restore = stubExport();
    onTestFinished(restore);
    m.list = [sandbox('sbx-aaaaaaaaaaaa'), sandbox('sbx-bbbbbbbbbbbb', { state: 'suspended' })];
    await page.viewport(1440, 900);
    renderWithProviders(
      <>
        <AppAssistantWorkspace canPreview sandboxUrl={BASE} hibernate />
        <DialogProvider />
      </>
    );
    await expect.element(page.getByTestId('chat')).toBeInTheDocument();
    goneFromService('app-bbbb');
    await switcher().click();
    await page.getByRole('button', { name: 'Actions for app-bbbb' }).click();
    await page.getByRole('menuitem', { name: /^Export/ }).click();
    await vi.waitFor(() => expect(hib.wakes.map((w) => w.app)).toEqual(['app-bbbb']));
    await vi.waitFor(() => expect(m.toasts).toHaveLength(1));
    await settle(200);
    // The listed app resumes with a plain open; that open had to CREATE (it slept meanwhile), so
    // only the EMPTY sandbox it made is deleted, the app is woken, and the record is kept.
    expect(m.open.mock.calls).toEqual([['app-bbbb']]);
    expect(m.remove.mock.calls).toEqual([['sbx-new-app-bbbb']]);
    expect(hib.listMineQuery).toHaveBeenCalledTimes(1);
    expect(hib.deleteMine).not.toHaveBeenCalled();
  });
  test('Submit of an app put to sleep meanwhile: it is WOKEN (never made empty), and the record is not deleted', async () => {
    const restore = stubExport();
    onTestFinished(restore);
    m.list = [sandbox('sbx-aaaaaaaaaaaa'), sandbox('sbx-bbbbbbbbbbbb', { state: 'suspended' })];
    // No record yet: app-bbbb is opened as the plain paused app it is.
    hib.sleeping = [];
    await page.viewport(1440, 900);
    renderWithProviders(
      <>
        <AppAssistantWorkspace canPreview sandboxUrl={BASE} remoteRunner hibernate />
        <DialogProvider />
      </>
    );
    await expect.element(page.getByTestId('chat')).toBeInTheDocument();
    await switcher().click();
    await page
      .getByRole('dialog', { name: 'Apps' })
      .getByRole('button', { name: /^app-bbbb/ })
      .click();
    await expect.element(switcher()).toHaveAccessibleName(/^Switch app: app-bbbb,/);
    // Put to sleep meanwhile: the record appears; the list still shows the paused sandbox.
    hib.sleeping = sleepingBbbb();
    // A render reads it (the list's query answers on every render).
    await switcher().click();
    await switcher().click();
    m.remove.mockClear();
    m.open.mockClear();
    goneFromService('app-bbbb');
    const offer = { awaitsUser: true, submit: 'runner-submit-d4', note: 'x' };
    m.chat!.onToolResult!({ name: 'submit_for_review', input: {}, output: offer, isError: false });
    const shown = m.chat!.tools.submit_for_review.render!({
      name: 'submit_for_review',
      input: {},
      state: 'done',
      output: offer,
    }) as HTMLElement;
    document.body.append(shown);
    onTestFinished(() => shown.remove());
    await vi.waitFor(() => expect(hib.wakes.map((w) => w.app)).toContain('app-bbbb'));
    await settle(200);
    expect(m.open.mock.calls).toEqual([['app-bbbb']]);
    expect(m.remove.mock.calls).toEqual([['sbx-new-app-bbbb']]);
    expect(hib.deleteMine).not.toHaveBeenCalled();
  });
  test('Start of a stale paused app that now sleeps WAKES it; deleting that one then takes its own record only', async () => {
    m.list = [sandbox('sbx-aaaaaaaaaaaa'), sandbox('sbx-bbbbbbbbbbbb', { state: 'suspended' })];
    await page.viewport(1440, 900);
    renderWithProviders(
      <>
        <AppAssistantWorkspace canPreview sandboxUrl={BASE} hibernate />
        <DialogProvider />
      </>
    );
    await expect.element(page.getByTestId('chat')).toBeInTheDocument();
    goneFromService('app-bbbb');
    await switcher().click();
    await page.getByRole('button', { name: 'Actions for app-bbbb' }).click();
    await page.getByRole('menuitem', { name: /^Start/ }).click();
    await vi.waitFor(() => expect(hib.wakes.map((w) => w.app)).toEqual(['app-bbbb']));
    // The empty sandbox the plain open made is gone; the woken one is what the user has.
    expect(m.remove.mock.calls).toEqual([['sbx-new-app-bbbb']]);
    expect(m.list.filter((s) => s.app === 'app-bbbb').map((s) => s.name)).toEqual([
      'sbx-woken-app-bbbb',
    ]);
    expect(hib.deleteMine).not.toHaveBeenCalled();
  });

  test('R2-3: a paused LISTED app with a sleeping record resumes with a PLAIN open: no seed, no wake', async () => {
    m.list = [sandbox('sbx-aaaaaaaaaaaa'), sandbox('sbx-bbbbbbbbbbbb', { state: 'suspended' })];
    await mountHibernateFor();
    await switcher().click();
    await page.getByRole('button', { name: 'Actions for app-bbbb' }).click();
    await page.getByRole('menuitem', { name: /^Start/ }).click();
    await vi.waitFor(() => expect(m.open.mock.calls).toEqual([['app-bbbb']]));
    await settle(200);
    expect(hib.wakes).toEqual([]);
    expect(hib.getWakeSeed).not.toHaveBeenCalled();
    expect(hib.listMineQuery).not.toHaveBeenCalled();
    expect(m.remove).not.toHaveBeenCalled();
  });

  /**
   * 🟡 R2-1 — A MESSAGE SENT TO, OR A REPLY ASKED FOR ON, A PAUSED APP that was put to sleep since
   * the page listed it: the page's one start wakes it, never leaves it NEW and EMPTY.
   */
  test('R2-1: a message sent to a stale paused app that now sleeps WAKES it (never left empty)', async () => {
    // A visit opens the one app without starting it: paused, as listed.
    m.list = [sandbox('sbx-bbbbbbbbbbbb', { state: 'suspended', lastActivityAt: ago(1) })];
    await mountHibernateFor();
    await expect.element(switcher()).toHaveAccessibleName(/^Switch app: app-bbbb,/);
    // Put to sleep since the page listed it: the record is there, the sandbox is not.
    goneFromService('app-bbbb');
    m.chat!.onBeforeSend!('Add a dark mode', (waiting) => ({
      text: 'Add a dark mode',
      waiting: waiting ?? '',
      release: () => undefined,
      cancel: () => undefined,
    }));
    await vi.waitFor(() => expect(hib.wakes.map((w) => w.app)).toEqual(['app-bbbb']));
    expect(m.open.mock.calls).toEqual([['app-bbbb']]);
    expect(m.remove.mock.calls).toEqual([['sbx-new-app-bbbb']]);
    expect(m.list.filter((s) => s.app === 'app-bbbb').map((s) => s.name)).toEqual([
      'sbx-woken-app-bbbb',
    ]);
    expect(hib.deleteMine).not.toHaveBeenCalled();
  });

  test('R2-1: Retry on a stale paused app that now sleeps WAKES it (never left empty)', async () => {
    m.list = [sandbox('sbx-bbbbbbbbbbbb', { state: 'suspended', lastActivityAt: ago(1) })];
    await mountHibernateFor();
    await expect.element(switcher()).toHaveAccessibleName(/^Switch app: app-bbbb,/);
    goneFromService('app-bbbb');
    expect(m.chat!.onReplyResume!('retry')).toBe(true);
    await vi.waitFor(() => expect(hib.wakes.map((w) => w.app)).toEqual(['app-bbbb']));
    expect(m.open.mock.calls).toEqual([['app-bbbb']]);
    expect(m.remove.mock.calls).toEqual([['sbx-new-app-bbbb']]);
    expect(hib.deleteMine).not.toHaveBeenCalled();
  });

  async function mountHibernateFor() {
    await page.viewport(1440, 900);
    renderWithProviders(
      <>
        <AppAssistantWorkspace canPreview sandboxUrl={BASE} hibernate />
        <DialogProvider />
      </>
    );
    await expect.element(page.getByTestId('chat')).toBeInTheDocument();
  }
});

// On a phone the chat was only on the Chat tab: looking at the preview meant leaving the chat, so
// dictating or sending while watching the app was impossible. The Preview tab now keeps the SAME chat
// docked at its bottom: collapsed to its bar and message box, or opened over the preview.
describe('AppAssistantWorkspace on a phone: the chat docked on the Preview tab', () => {
  const HOST = 'dev-0123456789abcdef.civit.ai';
  const RunnerWorkspace = () => (
    <>
      <AppAssistantWorkspace canPreview sandboxUrl={BASE} remoteRunner />
      <DialogProvider />
    </>
  );
  const chatPane = () => page.getByTestId('app-assistant-chat-pane');
  const previewPane = () => page.getByTestId('app-assistant-preview-pane');
  const toggle = () => page.getByTestId('docked-chat-toggle');
  const status = () => page.getByTestId('docked-chat-status');
  const dot = () => page.getByTestId('docked-chat-unread');
  // This tier loads no CSS, so which pane shows is read from the class the layout hides it with.
  const shown = (pane: ReturnType<typeof chatPane>) => !pane.element().classList.contains('hidden');
  const chats = () => document.querySelectorAll('[data-testid="chat"]');

  /** A visit at `width`, the first app open, with the preview the runner started (on Preview). */
  async function visitWithPreview(width = 375) {
    await page.viewport(width, 812);
    renderWithProviders(<RunnerWorkspace />);
    await expect.element(page.getByTestId('chat')).toBeInTheDocument();
    await openFirst();
    m.chat!.onToolResult!({
      name: 'start_preview',
      input: {},
      output: { shown: true, blockId: 'app-aaaa', host: HOST },
      isError: false,
    });
    await expect.element(previewPane()).toBeInTheDocument();
  }

  /** The chat's `reply-change` (components-chat 0.37), as `AppAssistantChat` hands it on. */
  function replyChange(running: boolean, text: string, chatId = m.chatId) {
    m.chat!.onReplyChange!({ chatId, running, text });
  }
  /** A reply starts in the open chat (the chat cannot send meanwhile), then ends with `text`. */
  function replyRuns() {
    m.running = true;
    m.announce();
    replyChange(true, '');
  }
  function replyEnds(text = REPLY) {
    m.running = false;
    m.announce();
    replyChange(false, text);
  }
  // Markdown, as the chat holds a reply's words: the bar shows its first line as plain words.
  const REPLY =
    '## Added a **dark mode** toggle — see [the header](#top)\n\nIt follows the system theme.';
  const REPLY_LINE = 'Added a dark mode toggle — see the header';

  test('🔴 the Preview tab shows the chat docked: its bar and message box, collapsed', async () => {
    await visitWithPreview();
    await expect.element(page.getByRole('radio', { name: 'Preview' })).toBeChecked();
    expect([shown(chatPane()), shown(previewPane())]).toEqual([true, true]);
    expect(chatPane().element().getAttribute('data-docked')).toBe('collapsed');
    await expect.element(toggle()).toHaveAccessibleName('Show chat');
    await expect.element(toggle()).toHaveAttribute('aria-expanded', 'false');
    // The bar is in the chat's composer-top slot, right above its message box.
    expect(toggle().element().closest('[slot]')?.getAttribute('slot')).toBe('composer-top');
    expect(chatPane().element().contains(page.getByTestId('chat-send').element())).toBe(true);
  });

  test('🔴 sending from the docked bar goes through the one chat: same element, never remounted', async () => {
    await visitWithPreview();
    // The chat as the page started it, before any switching.
    const element = m.element;
    const node = chats()[0];
    expect(element).not.toBeNull();
    // One chat on the page, docked here: never a second one for the Preview tab.
    expect(chats(), 'a second chat is mounted').toHaveLength(1);
    expect(m.mounts).toBe(1);

    await page.getByRole('radio', { name: 'Chat' }).click();
    await page.getByRole('radio', { name: 'Preview' }).click();
    await toggle().click();
    await toggle().click();
    await expect.element(toggle()).toHaveAttribute('aria-expanded', 'false');

    m.box = 'make the button blue';
    await chatPane().getByTestId('chat-send').click();
    await vi.waitFor(() => expect(m.delivered).toEqual(['make the button blue']));
    expect(chats()).toHaveLength(1);
    expect(chats()[0]).toBe(node);
    expect(m.mounts).toBe(1);
    expect(m.chat!.chatRef!.current).toBe(element);
  });

  test('🔴 the bar opens the chat over the preview and closes it again', async () => {
    await visitWithPreview();
    await toggle().click();
    expect(chatPane().element().getAttribute('data-docked')).toBe('expanded');
    await expect.element(toggle()).toHaveAccessibleName('Hide chat');
    await expect.element(toggle()).toHaveAttribute('aria-expanded', 'true');
    expect(shown(previewPane())).toBe(true);

    await toggle().click();
    expect(chatPane().element().getAttribute('data-docked')).toBe('collapsed');
    await expect.element(toggle()).toHaveAccessibleName('Show chat');

    // Opened, then away to Chat and back: the preview shows again with the chat collapsed.
    await toggle().click();
    await page.getByRole('radio', { name: 'Chat' }).click();
    await page.getByRole('radio', { name: 'Preview' }).click();
    expect(chatPane().element().getAttribute('data-docked')).toBe('collapsed');
  });

  test('🔴 a reply shows as replying in the bar, then its first line and a dot until the chat is opened', async () => {
    await visitWithPreview();
    await expect.element(status()).toHaveTextContent(/^Chat with the assistant$/);
    m.box = 'add a dark mode';
    await page.getByTestId('chat-send').click();
    replyRuns();
    await expect.element(status()).toHaveTextContent(/^Replying…$/);
    expect(dot().query()).toBeNull();

    replyEnds();
    await expect.element(dot()).toBeInTheDocument();
    await expect.element(status()).toHaveTextContent(new RegExp(`^${REPLY_LINE} · New reply$`));

    // Opening the chat shows the reply: the dot goes, and stays gone once closed again.
    await toggle().click();
    await expect.element(dot()).not.toBeInTheDocument();
    await toggle().click();
    await settle();
    expect(dot().query()).toBeNull();
  });

  test('🔴 the dot also goes when the user looks at the Chat tab', async () => {
    await visitWithPreview();
    m.box = 'add a dark mode';
    await page.getByTestId('chat-send').click();
    replyRuns();
    replyEnds();
    await expect.element(dot()).toBeInTheDocument();
    await page.getByRole('radio', { name: 'Chat' }).click();
    await page.getByRole('radio', { name: 'Preview' }).click();
    await expect.element(toggle()).toBeInTheDocument();
    expect(dot().query()).toBeNull();
  });

  test('a reply that lands while the chat is open over the preview leaves no dot', async () => {
    await visitWithPreview();
    await toggle().click();
    m.box = 'add a dark mode';
    await page.getByTestId('chat-send').click();
    replyRuns();
    await expect.element(status()).toHaveTextContent(/^Replying…$/);
    replyEnds();
    await expect.element(status()).toHaveTextContent(new RegExp(`^${REPLY_LINE}$`));
    await toggle().click();
    await settle();
    expect(dot().query()).toBeNull();
  });

  test('NEGATIVE CONTROL: another chat opening shows its latest reply, and is no new reply', async () => {
    await visitWithPreview();
    // A reply left running in one chat, then another chat opens holding a finished reply.
    replyChange(true, '', 'chat-one');
    await expect.element(status()).toHaveTextContent(/^Replying…$/);
    replyChange(false, 'Your **app** is ready.', 'chat-two');
    await expect.element(status()).toHaveTextContent(/^Your app is ready\.$/);
    await settle();
    expect(dot().query()).toBeNull();
  });

  // INVARIANT GUARD, not regression coverage: nothing reads `canSend` for the bar since 0.37.
  test('INVARIANT GUARD: the chat holding by itself, with no reply event, is not a reply', async () => {
    await visitWithPreview();
    // A saved chat opening: the chat cannot send for a moment, then can again.
    m.opening = true;
    m.announce();
    await settle();
    await expect.element(status()).toHaveTextContent(/^Chat with the assistant$/);
    m.opening = false;
    m.announce();
    await settle();
    expect(dot().query()).toBeNull();
  });

  test('the bar’s line is the reply’s first line as plain words', () => {
    expect(
      [
        '```tsx\nconst x = 1;\n```\nDone.',
        'Created `app_state.ts` and **wired** it up',
        '> ## Title here',
        '- first item\n- second',
        '1. Step one',
        '_emphasis_ and ~~gone~~ text',
        '',
      ].map(firstReplyLine)
    ).toEqual([
      'const x = 1;',
      'Created app_state.ts and wired it up',
      'Title here',
      'first item',
      'Step one',
      'emphasis and gone text',
      '',
    ]);
  });

  test('🔴 the preview’s Tell the assistant puts its words in the docked box, staying on Preview', async () => {
    await visitWithPreview();
    const badge = page.getByRole('button', { name: `App activity: ${act.activity.summary}` });
    await badge.click();
    m.compose.mockClear();
    // This tier has no layout to hit-test against (no Tailwind), so the press is the DOM's; the
    // geometry tier presses it where it shows.
    const tell = page.getByRole('button', { name: 'Tell the assistant' });
    await expect.element(tell).toBeInTheDocument();
    (tell.element() as HTMLElement).click();
    await vi.waitFor(() => expect(m.compose).toHaveBeenCalledTimes(1));
    expect(m.compose.mock.calls[0]![0]).toContain(act.activity.summary);
    await expect.element(page.getByRole('radio', { name: 'Preview' })).toBeChecked();
    expect(chatPane().element().getAttribute('data-docked')).toBe('collapsed');
    expect(m.send).not.toHaveBeenCalled();
  });

  test('🔴 a new chat the page starts while docked does not keep the cursor in the docked box', async () => {
    await visitWithPreview();
    // As the real chat: a new chat puts the cursor in its message box once it has drawn (after
    // the switcher hands focus back to its button, 10ms after closing).
    m.newChat.mockImplementation(() => {
      setTimeout(
        () => document.querySelector<HTMLElement>('[data-testid="chat-send"]')?.focus(),
        50
      );
    });
    await openFromSwitcher('app-bbbb');
    await vi.waitFor(() => expect(m.newChat).toHaveBeenCalled());
    await settle(200);
    expect(chatPane().element().contains(document.activeElement)).toBe(false);
  });

  test('CONTROL: the Chat tab shows the full chat, with no bar, as before', async () => {
    await visitWithPreview();
    await page.getByRole('radio', { name: 'Chat' }).click();
    expect([shown(chatPane()), shown(previewPane())]).toEqual([true, false]);
    expect(chatPane().element().hasAttribute('data-docked')).toBe(false);
    expect(toggle().query()).toBeNull();
  });

  test('CONTROL: wide, the chat stays beside the preview with no bar', async () => {
    await visitWithPreview(1440);
    // Its classes as before the dock: shown beside the preview from md (the geometry tier measures it).
    expect(chatPane().element().classList.contains('md:flex')).toBe(true);
    expect(chatPane().element().hasAttribute('data-docked')).toBe(false);
    expect(toggle().query()).toBeNull();
  });
});
