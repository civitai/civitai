import Router from 'next/router';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { DialogProvider } from '~/components/Dialog/DialogProvider';
import { dialogStore } from '~/components/Dialog/dialogStore';
import type * as TrpcMod from '~/utils/trpc';
import type * as TokenMod from '~/components/Apps/AppAssistant/assistantToken';
import type { Sandbox, SandboxSeed } from '~/components/Apps/AppAssistant/sandboxClient';
import {
  SandboxApiError,
  SandboxSeedNotAppliedError,
} from '~/components/Apps/AppAssistant/sandboxClient';
// `test/` lives outside `src`, so the `~` alias doesn't reach it — relative import.
import { renderWithProviders } from '../../../../test/component-setup';
import { rememberLineage } from '~/components/Apps/AppAssistant/sleepLineage';
import { makeTrpcProxy } from '../../../../test/trpcProxyStub';

/**
 * FORKABLE APPS, PR 3 — App Assistant opened on a fork (`/apps/build?fork=<slug>`), through the
 * REAL `AppAssistantWorkspace`.
 *
 * Claims: the page creates the app WITH THE SEED OBJECT the fork session holds (before any reply),
 * opens a NEW chat on it, and shows "Forked from {parent}. Set it up and preview?"; Set up sends the
 * one fixed message, once, and only once the app runs with its tools. An app that already exists
 * is opened instead. Every refusal shows its whole sentence, with Try again exactly where a fresh
 * fork can help — which starts one (deleting an empty `seed_lost` app first).
 *
 * The sandbox list, the chat element and tRPC are fakes; the seed's wire format is pinned in
 * `__tests__/sandboxClient.test.ts`.
 */

const BASE = 'https://sandbox.fork.test';
const FORK_SLUG = 'pixel-garden-fork-5e6f';
const NEXT_SLUG = 'pixel-garden-fork-7c8d';
const PARENT_LISTING = 'apl_parent_ws_9201';
const SEED: SandboxSeed = {
  url: 'https://seeds.fork.test/fork-seeds/pixel-garden-fork-5e6f/aa.zip',
  sha256: 'f'.repeat(64),
  bytes: 2048,
};
const SESSION = {
  forkSlug: FORK_SLUG,
  parentName: 'Pixel Garden',
  parentListingId: PARENT_LISTING,
  seed: SEED,
};
const SETUP_MESSAGE =
  'Set up this forked app: install its dependencies, start the dev server and check the preview.';

const sandbox = (name: string, overrides: Partial<Sandbox> = {}): Sandbox => ({
  name,
  app: FORK_SLUG,
  state: 'running',
  mcpUrl: `${BASE}/s/${name}/mcp`,
  createdAt: null,
  lastActivityAt: null,
  expiresAt: null,
  ...overrides,
});

const m = vi.hoisted(() => ({
  chat: null as null | {
    onBeforeSend?: (text: string, queue: () => unknown) => void;
    onReady?: () => void;
    chatRef?: { current: unknown };
  },
  list: [] as Sandbox[],
  session: undefined as unknown,
  seedCalls: [] as Array<{ app: string; seed: SandboxSeed }>,
  seedResult: null as null | { sandbox: Sandbox } | { error: unknown },
  removed: [] as string[],
  starts: [] as unknown[],
  sent: [] as string[],
  newChat: vi.fn(),
  refetches: 0,
  /** What the service's list holds by the time the page re-reads it (made meanwhile). */
  afterRefetch: null as null | Sandbox[],
  // "Work on this app"
  workTarget: undefined as unknown,
  workTargetInputs: [] as unknown[],
  workStarts: [] as unknown[],
  workStartResult: null as unknown,
  opened: [] as string[],
  woken: [] as string[],
  sleeping: [] as Array<{ app: string; sha256?: string }>,
  /** What the page's list query shows; the arrival reads `sleeping` fresh instead. */
  sleepingListed: [] as Array<{ app: string; sha256?: string }>,
  sleepingReadFails: 0,
  wakeFails: 0,
  removeError: null as unknown,
  /** Every delete asked for, including one that fails. */
  removeAttempts: [] as string[],
  /** What the service's list holds once it refused a seed with `already_exists`. */
  listAfterSeedError: null as null | Sandbox[],
  /** The list read after a refused seed fails, still holding its last data (as a query does). */
  refetchFailsAfterSeedError: false,
  nextRefetchFails: false,
  fingerprintFetch: vi.fn(async (_input: unknown): Promise<unknown> => null),
  deleteMine: vi.fn(async (_input: unknown): Promise<unknown> => ({})),
  events: [] as string[],
}));

vi.mock('~/components/Apps/AppAssistant/AppAssistantChat', async () => {
  const { useEffect, useLayoutEffect } = await import('react');
  return {
    AppAssistantChat: (props: NonNullable<typeof m.chat>) => {
      m.chat = props;
      useLayoutEffect(() => {
        if (!props.chatRef) return;
        props.chatRef.current = {
          newChat: m.newChat,
          send: async (text: string) => {
            m.chat?.onBeforeSend?.(text, () => ({
              release: () => undefined,
              cancel: () => undefined,
            }));
            m.sent.push(text);
          },
          addEventListener: () => undefined,
          removeEventListener: () => undefined,
        };
      });
      useEffect(() => {
        props.onReady?.();
      }, [props]);
      return <div data-testid="chat" />;
    },
  };
});
vi.mock('~/components/Apps/AppAssistant/AppAssistantPreview', () => ({
  AppAssistantPreview: () => <div data-testid="preview" />,
}));
vi.mock('~/components/Apps/AppAssistant/useSandboxes', () => ({
  useSandboxes: (client: unknown) => ({
    list: {
      data: client ? m.list : undefined,
      refetch: async () => {
        m.refetches++;
        if (m.nextRefetchFails) {
          m.nextRefetchFails = false;
          return { isError: true, data: m.list };
        }
        if (m.afterRefetch) m.list = m.afterRefetch;
        return { isError: false, data: m.list };
      },
      isSuccess: !!client,
      isLoading: false,
      error: null,
    },
    open: {
      mutate: vi.fn(),
      mutateAsync: async (app: string) => {
        m.opened.push(app);
        const found = m.list.find((s) => s.app === app);
        return {
          sandbox: { ...(found ?? sandbox('sbx-opened00001', { app })), state: 'running' },
          created: false,
        };
      },
      isPending: false,
      error: null,
    },
    wake: {
      mutateAsync: async ({ app }: { app: string }) => {
        m.woken.push(app);
        if (m.wakeFails > 0) {
          m.wakeFails--;
          throw new Error('wake unavailable');
        }
        const woken = sandbox('sbx-woken000001', { app });
        m.list = [...m.list, woken];
        return { sandbox: woken, alreadyAwake: false, sha256: 'e'.repeat(64) };
      },
    },
    seed: {
      mutate: (
        args: { app: string; seed: SandboxSeed },
        opts: { onSuccess?: (r: { sandbox: Sandbox }) => void; onError?: (e: unknown) => void }
      ) => {
        m.seedCalls.push(args);
        m.events.push(`seed:${args.app}`);
        const result = m.seedResult;
        setTimeout(() => {
          if (result && 'sandbox' in result) {
            m.list = [...m.list, result.sandbox];
            opts.onSuccess?.(result);
          } else if (result) {
            if (m.listAfterSeedError) m.list = m.listAfterSeedError;
            if (m.refetchFailsAfterSeedError) m.nextRefetchFails = true;
            opts.onError?.(result.error);
          }
        }, 0);
      },
      isPending: false,
      error: null,
    },
    suspend: { mutate: vi.fn(), isPending: false, error: null },
    remove: {
      mutateAsync: async (name: string) => {
        m.removeAttempts.push(name);
        if (m.removeError) throw m.removeError;
        m.events.push(`remove:${name}`);
        m.removed.push(name);
        m.list = m.list.filter((s) => s.name !== name);
      },
      mutate: (name: string, opts?: { onSuccess?: () => void }) => {
        m.removed.push(name);
        m.list = m.list.filter((s) => s.name !== name);
        opts?.onSuccess?.();
      },
      isPending: false,
      error: null,
    },
  }),
}));
vi.mock('~/components/Apps/AppAssistant/assistantToken', async (importOriginal) => ({
  ...(await importOriginal<typeof TokenMod>()),
  createAssistantTokenProvider: () => ({
    getToken: async () => 'sandbox-token',
    enable: async () => 'chat-token',
  }),
}));
vi.mock('~/utils/trpc', async (importOriginal) => ({
  ...(await importOriginal<typeof TrpcMod>()),
  // The page's direct reads: the sleeping records an arrival reads fresh; the rest are inert.
  trpcVanilla: vanillaProxy([]),
  trpc: makeTrpcProxy(
    {
      'appListings.getForkSession': {
        useQuery: (input: { forkSlug: string }, opts?: { enabled?: boolean }) =>
          opts?.enabled
            ? {
                data: input.forkSlug === FORK_SLUG ? m.session : null,
                isFetched: true,
                isSuccess: true,
              }
            : { data: undefined, isFetched: false, isSuccess: false },
      },
      'appListings.getWorkTarget': {
        useQuery: (input: unknown, opts?: { enabled?: boolean }) => {
          if (!opts?.enabled) return { data: undefined, isFetched: false, isSuccess: false };
          m.workTargetInputs.push(input);
          return { data: m.workTarget, isFetched: true, isSuccess: true };
        },
      },
      'appListings.startWork': {
        useMutation: () => ({
          mutateAsync: async (input: unknown) => {
            m.events.push('startWork');
            m.workStarts.push(input);
            return m.workStartResult;
          },
          isPending: false,
        }),
      },
      'appHibernation.listMine': {
        useQuery: (_input: unknown, opts?: { enabled?: boolean }) =>
          opts?.enabled
            ? { data: m.sleepingListed, isFetched: true, isSuccess: true }
            : { data: undefined, isFetched: false, isSuccess: false },
      },
      'appListings.startFork': {
        useMutation: (opts?: { onSuccess?: (data: unknown, vars: unknown) => unknown }) => ({
          mutate: (input: unknown) => {
            m.starts.push(input);
            void opts?.onSuccess?.({ forkSlug: NEXT_SLUG }, input);
          },
          isPending: false,
        }),
      },
    },
    {
      // The drift read is a `useUtils()` fetch: a stable spy for it, inert helpers for the rest.
      useUtils: () => utilsProxy([]),
    }
  ),
}));

function utilsProxy(path: string[]): unknown {
  return new Proxy(() => undefined, {
    get: (_target, key) => {
      if (typeof key !== 'string') return undefined;
      const next = [...path, key];
      if (next.join('.') === 'appListings.getWorkFingerprint.fetch') return m.fingerprintFetch;
      if (['invalidate', 'fetch', 'refetch', 'cancel', 'prefetch', 'reset'].includes(key))
        return async () => undefined;
      if (['setData', 'getData'].includes(key)) return () => undefined;
      return utilsProxy(next);
    },
  });
}

function vanillaProxy(path: string[]): unknown {
  return new Proxy(() => undefined, {
    get: (_target, key) => {
      if (typeof key !== 'string' || key === 'then') return undefined;
      const next = [...path, key];
      if (next.join('.') === 'appHibernation.listMine.query')
        return async () => {
          if (m.sleepingReadFails > 0) {
            m.sleepingReadFails--;
            throw new Error('records unreadable');
          }
          return m.sleeping;
        };
      if (next.join('.') === 'appHibernation.deleteMine.mutate') return m.deleteMine;
      if (key === 'query' || key === 'mutate') return async () => [];
      return vanillaProxy(next);
    },
  });
}

const { AppAssistantWorkspace } = await import('./AppAssistantWorkspace');

const router = Router as unknown as {
  query: Record<string, unknown>;
  pathname: string;
  push: ReturnType<typeof vi.fn>;
  replace: ReturnType<typeof vi.fn>;
};

beforeEach(async () => {
  await page.viewport(1440, 900);
  m.list = [];
  m.session = SESSION;
  m.seedCalls = [];
  m.seedResult = { sandbox: sandbox('sbx-fork00000001') };
  m.removed = [];
  m.starts = [];
  m.sent = [];
  m.refetches = 0;
  m.afterRefetch = null;
  m.newChat.mockClear();
  m.workTarget = undefined;
  m.workTargetInputs = [];
  m.workStarts = [];
  m.workStartResult = null;
  m.opened = [];
  m.woken = [];
  m.sleeping = [];
  m.sleepingListed = [];
  m.sleepingReadFails = 0;
  m.wakeFails = 0;
  m.removeError = null;
  m.removeAttempts = [];
  m.listAfterSeedError = null;
  m.refetchFailsAfterSeedError = false;
  m.nextRefetchFails = false;
  m.fingerprintFetch.mockReset();
  m.fingerprintFetch.mockResolvedValue(null);
  localStorage.removeItem('app-hibernate:lineage:anon');
  m.deleteMine.mockReset();
  m.deleteMine.mockImplementation(async (input: unknown) => {
    const { app } = input as { app: string };
    m.events.push(`forget:${app}`);
    m.sleeping = m.sleeping.filter((s) => s.app !== app);
    return {};
  });
  m.events = [];
  router.query = { fork: FORK_SLUG };
  router.pathname = '/apps/build';
  router.push.mockClear();
  router.replace.mockClear();
});

afterEach(() => {
  router.query = {};
});

async function mount() {
  await renderWithProviders(
    <>
      <AppAssistantWorkspace canPreview sandboxUrl={BASE} />
      <DialogProvider />
    </>
  );
  await expect.element(page.getByTestId('chat')).toBeInTheDocument();
}

const switcher = () => page.getByRole('button', { name: /^Switch app:/ });
const problem = () => page.getByTestId('app-fork-problem');

// Each test renders its own DialogProvider; the store is global, so empty it between tests.
afterEach(() => dialogStore.closeAll());

describe('a fresh fork', () => {
  test('creates the app WITH the seed, opens a new chat, and shows the Set up card', async () => {
    await mount();
    await expect.element(page.getByTestId('app-fork-setup')).toBeInTheDocument();
    expect(m.seedCalls).toEqual([{ app: FORK_SLUG, seed: SEED }]);
    expect(m.newChat).toHaveBeenCalledTimes(1);
    await expect.element(switcher()).toHaveAccessibleName(`Switch app: ${FORK_SLUG}, Running`);
    expect(page.getByTestId('app-fork-setup').element().textContent).toBe(
      'Forked from Pixel Garden. Set it up and preview?Set up'
    );
    // The address loses ?fork=, so a reload does not try to create it again.
    expect(router.replace).toHaveBeenCalledWith({ pathname: '/apps/build', query: {} }, undefined, {
      shallow: true,
    });
    // Nothing was sent: no reply, no spend, until the user presses Set up.
    expect(m.sent).toEqual([]);
  });

  test('Set up sends the one fixed message, once, and the card goes', async () => {
    await mount();
    const setUp = page.getByRole('button', { name: 'Set up' });
    await expect.element(setUp).toBeEnabled();
    await userEvent.click(setUp);
    expect(m.sent).toEqual([SETUP_MESSAGE]);
    await expect.element(page.getByTestId('app-fork-setup')).not.toBeInTheDocument();
    expect(page.getByRole('button', { name: 'Set up' }).elements()).toHaveLength(0);
    expect(m.sent).toHaveLength(1);
  });

  test('Set up stays off while the app is still starting (its tools are not there yet)', async () => {
    m.seedResult = { sandbox: sandbox('sbx-fork00000002', { state: 'starting' }) };
    await mount();
    await expect.element(page.getByTestId('app-fork-setup')).toBeInTheDocument();
    await expect.element(page.getByRole('button', { name: 'Set up' })).toBeDisabled();
    expect(m.sent).toEqual([]);
  });

  test('a message of the user’s own answers the card', async () => {
    await mount();
    await expect.element(page.getByTestId('app-fork-setup')).toBeInTheDocument();
    m.chat?.onBeforeSend?.('make the flowers blue', () => ({
      release: () => undefined,
      cancel: () => undefined,
    }));
    await expect.element(page.getByTestId('app-fork-setup')).not.toBeInTheDocument();
  });
});

describe('an app already under the fork’s slug', () => {
  test('is opened — no second create, no new chat, no card', async () => {
    m.list = [sandbox('sbx-fork00000003')];
    await mount();
    await expect.element(switcher()).toHaveAccessibleName(`Switch app: ${FORK_SLUG}, Running`);
    expect(m.seedCalls).toEqual([]);
    expect(m.newChat).not.toHaveBeenCalled();
    expect(page.getByTestId('app-fork-setup').elements()).toHaveLength(0);
  });

  test('opens the FORK, not the app worked on most recently', async () => {
    m.list = [
      sandbox('sbx-recent000007', {
        app: 'recent-other-app',
        lastActivityAt: '2026-10-23T12:00:00.000Z',
      }),
      sandbox('sbx-fork00000008', { lastActivityAt: '2026-10-01T12:00:00.000Z' }),
    ];
    await mount();
    await expect.element(switcher()).toHaveAccessibleName(`Switch app: ${FORK_SLUG}, Running`);
    // And it stays there once everything has settled.
    await new Promise((resolve) => setTimeout(resolve, 100));
    await expect.element(switcher()).toHaveAccessibleName(`Switch app: ${FORK_SLUG}, Running`);
  });

  test('already_exists from the service (made meanwhile) → the list is re-read and it opens', async () => {
    m.seedResult = {
      error: new SandboxApiError(
        'a sandbox for this app already exists (sbx-fork00000004); a seed only creates a new one',
        409,
        'conflict',
        'already_exists'
      ),
    };
    m.afterRefetch = [sandbox('sbx-fork00000004')];
    await mount();
    await expect.element(switcher()).toHaveAccessibleName(`Switch app: ${FORK_SLUG}, Running`);
    expect(m.refetches).toBeGreaterThan(0);
    expect(page.getByTestId('app-fork-problem').elements()).toHaveLength(0);
  });
});

const SEED_ERRORS = [
  ['seed_host_not_allowed', 400, 'Forking isn’t available right now. Try again later.', true],
  ['seed_too_large', 413, 'This app is too large to fork.', false],
  ['seed_hash_mismatch', 422, 'The app’s files didn’t arrive intact. Try again.', true],
  ['seed_rejected_entry', 422, 'This app’s files couldn’t be copied into your workspace.', false],
  ['seed_fetch_failed', 502, 'The app’s files couldn’t be downloaded. Try again.', true],
  ['seed_busy', 503, 'Forking is busy right now. Try again in a moment.', true],
] as const;

describe('the service refuses the seed', () => {
  test.each(SEED_ERRORS)('%s → its sentence; Try again: %s', async (code, status, text, retry) => {
    m.seedResult = { error: new SandboxApiError('service words', status, 'unavailable', code) };
    await mount();
    await expect.element(problem()).toBeInTheDocument();
    const tryAgain = page.getByRole('button', { name: 'Try again' });
    expect(problem().element().textContent).toBe(retry ? `${text}Try again` : text);
    expect(tryAgain.elements()).toHaveLength(retry ? 1 : 0);
    if (!retry) return;
    await userEvent.click(tryAgain);
    // A FRESH fork of the same parent; nothing to delete (nothing was created).
    expect(m.starts).toEqual([{ listingId: PARENT_LISTING }]);
    expect(m.removed).toEqual([]);
    expect(router.push).toHaveBeenCalledWith(`/apps/build?fork=${NEXT_SLUG}`, undefined, {
      shallow: true,
    });
  });

  test('a create the service did not seed (an EMPTY app) reads as seed_lost; Try again deletes it first', async () => {
    m.seedResult = {
      error: new SandboxSeedNotAppliedError(sandbox('sbx-fork00000005', { state: 'starting' })),
    };
    await mount();
    await expect.element(problem()).toBeInTheDocument();
    expect(problem().element().textContent).toBe(
      'Your fork’s files never arrived, so this app is empty.Try again'
    );
    await userEvent.click(page.getByRole('button', { name: 'Try again' }));
    expect(m.removed).toEqual(['sbx-fork00000005']);
    expect(m.starts).toEqual([{ listingId: PARENT_LISTING }]);
  });

  test('the keep-limit shows the page’s own limit message', async () => {
    m.seedResult = {
      error: new SandboxApiError('sandbox limit (3) reached; delete one first', 409, 'limit'),
    };
    await mount();
    await expect
      .element(page.getByText('You have as many apps as you can keep'))
      .toBeInTheDocument();
    await expect
      .element(
        page.getByText(
          'Delete an app you no longer need from the app switcher at the top of the page, then try again.'
        )
      )
      .toBeInTheDocument();
    expect(problem().elements()).toHaveLength(0);
  });
});

describe('seed_lost reported by the service later', () => {
  test('the open app’s files never landed: its sentence, and Try again deletes it and forks afresh', async () => {
    m.list = [sandbox('sbx-fork00000006', { state: 'seed_lost' })];
    await mount();
    await expect.element(problem()).toBeInTheDocument();
    expect(problem().element().textContent).toBe(
      'Your fork’s files never arrived, so this app is empty.Try again'
    );
    await userEvent.click(page.getByRole('button', { name: 'Try again' }));
    expect(m.removed).toEqual(['sbx-fork00000006']);
    expect(m.starts).toEqual([{ listingId: PARENT_LISTING }]);
  });
});

describe('no usable fork session', () => {
  test('not this user’s (or gone): its sentence, and no Try again (no parent to fork)', async () => {
    m.session = null;
    await mount();
    await expect.element(problem()).toBeInTheDocument();
    expect(problem().element().textContent).toBe(
      'This fork has expired. Fork the app again from its page.'
    );
    expect(m.seedCalls).toEqual([]);
  });

  test('an expired seed: its sentence, and Try again forks the same parent afresh', async () => {
    m.session = { ...SESSION, seed: null };
    await mount();
    await expect.element(problem()).toBeInTheDocument();
    expect(problem().element().textContent).toBe(
      'This fork has expired. Fork the app again from its page.Try again'
    );
    expect(m.seedCalls).toEqual([]);
    await userEvent.click(page.getByRole('button', { name: 'Try again' }));
    expect(m.starts).toEqual([{ listingId: PARENT_LISTING }]);
  });
});

// "Work on this app" (`?work=`) runs through the same real workspace: the arrival's outcome is the
// page's own open, start and new chat.
describe('"Work on this app" (?work=)', () => {
  const WORK_SLUG = 'tide-journal';
  const WORK_SEED: SandboxSeed = {
    url: 'https://seeds.fork.test/fork-seeds/work-1-tide-journal/bb.zip',
    sha256: 'd'.repeat(64),
    bytes: 4096,
  };
  const TARGET = {
    listingId: 'apl_work_ws_9301',
    slug: WORK_SLUG,
    appName: 'Tide Journal',
    publishRequestId: 'pubreq_work_ws_9302',
    version: '0.1.3',
    state: 'in-review',
    notice: { kind: 'in-review-by-teammate', submitterUsername: 'tide_owner' },
  };
  const work = (name: string, overrides: Partial<Sandbox> = {}) =>
    sandbox(name, { app: WORK_SLUG, ...overrides });
  const arrival = () => page.getByTestId('app-work-arrival');

  async function mountWork(props: { workOnApp?: boolean; hibernate?: boolean } = {}) {
    await renderWithProviders(
      <>
        <AppAssistantWorkspace
          canPreview
          sandboxUrl={BASE}
          workOnApp={props.workOnApp ?? true}
          hibernate={props.hibernate ?? false}
        />
        <DialogProvider />
      </>
    );
    await expect.element(page.getByTestId('chat')).toBeInTheDocument();
  }

  beforeEach(() => {
    router.query = { work: WORK_SLUG };
    m.workTarget = TARGET;
    m.workStartResult = { ...TARGET, seed: WORK_SEED };
    m.seedResult = { sandbox: work('sbx-work00000001') };
  });

  test('(c) not in the workspace: created WITH the work seed, a new chat, the card; nothing sent', async () => {
    await mountWork();
    await expect.element(arrival()).toBeInTheDocument();
    expect(m.workTargetInputs[0]).toEqual({ slug: WORK_SLUG });
    expect(m.workStarts).toEqual([{ slug: WORK_SLUG }]);
    expect(m.seedCalls).toEqual([{ app: WORK_SLUG, seed: WORK_SEED }]);
    expect(m.newChat).toHaveBeenCalledTimes(1);
    await expect.element(switcher()).toHaveAccessibleName(`Switch app: ${WORK_SLUG}, Running`);
    expect(arrival().element().textContent).toBe(
      'Loaded v0.1.3 (in review). What do you want to change?' +
        'In review, submitted by @tide_owner; your submit waits until it’s decided.' +
        'Secrets in .env files aren’t copied: add them again before you run anything that needs them.'
    );
    expect(router.replace).toHaveBeenCalledWith({ pathname: '/apps/build', query: {} }, undefined, {
      shallow: true,
    });
    expect(m.sent).toEqual([]);
  });

  test('(a) already in the workspace: opened as it is — no seed, no new chat, only the notice', async () => {
    m.list = [work('sbx-work00000002')];
    await mountWork();
    await expect.element(switcher()).toHaveAccessibleName(`Switch app: ${WORK_SLUG}, Running`);
    await expect.element(page.getByTestId('app-work-notice')).toBeInTheDocument();
    expect(arrival().element().textContent).toBe(
      'In review, submitted by @tide_owner; your submit waits until it’s decided.'
    );
    expect(m.workStarts).toEqual([]);
    expect(m.seedCalls).toEqual([]);
    expect(m.newChat).not.toHaveBeenCalled();
  });

  test('(a) paused in the workspace: opened and started by the page’s own start', async () => {
    m.list = [work('sbx-work00000003', { state: 'suspended' })];
    await mountWork();
    await expect.poll(() => m.opened).toEqual([WORK_SLUG]);
    expect(m.seedCalls).toEqual([]);
    expect(m.workStarts).toEqual([]);
  });

  test('(b) asleep (app hibernate): woken, never seeded over', async () => {
    m.sleeping = [{ app: WORK_SLUG }];
    await mountWork({ hibernate: true });
    await expect.poll(() => m.woken).toEqual([WORK_SLUG]);
    await expect.element(switcher()).toHaveAccessibleName(`Switch app: ${WORK_SLUG}, Running`);
    expect(m.workStarts).toEqual([]);
    expect(m.seedCalls).toEqual([]);
  });

  const alreadyExists = () =>
    new SandboxApiError(
      'a sandbox for this app already exists; a seed only creates a new one',
      409,
      'conflict',
      'already_exists'
    );

  test('already_exists (made meanwhile, paused): opened as in (a) — started, with the notice', async () => {
    m.seedResult = { error: alreadyExists() };
    m.listAfterSeedError = [work('sbx-work00000005', { state: 'suspended' })];
    await mountWork();
    await expect.poll(() => m.opened).toEqual([WORK_SLUG]);
    await expect.element(page.getByTestId('app-work-notice')).toBeInTheDocument();
    expect(arrival().element().textContent).toBe(
      'In review, submitted by @tide_owner; your submit waits until it’s decided.'
    );
    expect(m.seedCalls).toHaveLength(1);
    expect(m.newChat).not.toHaveBeenCalled();
    expect(page.getByTestId('app-work-problem').elements()).toHaveLength(0);
  });

  test('already_exists with an EMPTY copy (seed_lost): never opened; Try again deletes it, then loads', async () => {
    m.seedResult = { error: alreadyExists() };
    m.listAfterSeedError = [work('sbx-work00000006', { state: 'seed_lost' })];
    await mountWork();
    const problemBox = page.getByTestId('app-work-problem');
    await expect.element(problemBox).toBeInTheDocument();
    expect(problemBox.element().textContent).toBe(
      'Your app’s code couldn’t be loaded. Try again.Try again'
    );
    // Opening the empty copy would make it the page's app, which the fork card reports as empty.
    expect(page.getByTestId('app-fork-problem').elements()).toHaveLength(0);
    expect(m.removeAttempts).toEqual([]);
    m.listAfterSeedError = null;
    m.seedResult = { sandbox: work('sbx-work00000007') };
    await userEvent.click(page.getByRole('button', { name: 'Try again' }));
    await expect.poll(() => m.seedCalls.length).toBe(2);
    expect(m.removeAttempts).toEqual(['sbx-work00000006']);
    await expect
      .element(arrival())
      .toHaveTextContent('Loaded v0.1.3 (in review). What do you want to change?');
    await expect.element(switcher()).toHaveAccessibleName(`Switch app: ${WORK_SLUG}, Running`);
  });

  test('already_exists, then a list read that fails: nothing opens from its stale data', async () => {
    m.seedResult = { error: alreadyExists() };
    m.listAfterSeedError = [work('sbx-work00000008', { state: 'suspended' })];
    m.refetchFailsAfterSeedError = true;
    await mountWork();
    const problemBox = page.getByTestId('app-work-problem');
    await expect.element(problemBox).toBeInTheDocument();
    expect(problemBox.element().textContent).toBe(
      'Your app’s code couldn’t be loaded. Try again.Try again'
    );
    expect(m.opened).toEqual([]);
    expect(arrival().elements()).toHaveLength(0);
  });

  test('opens the TARGET, not the app worked on most recently', async () => {
    m.list = [
      sandbox('sbx-recent000009', {
        app: 'recent-other-app',
        lastActivityAt: '2026-10-23T12:00:00.000Z',
      }),
      work('sbx-work00000004', { lastActivityAt: '2026-10-01T12:00:00.000Z' }),
    ];
    await mountWork();
    await expect.element(switcher()).toHaveAccessibleName(`Switch app: ${WORK_SLUG}, Running`);
    await new Promise((resolve) => setTimeout(resolve, 100));
    await expect.element(switcher()).toHaveAccessibleName(`Switch app: ${WORK_SLUG}, Running`);
  });

  test('no target for this user: its sentence, nothing created', async () => {
    m.workTarget = null;
    await mountWork();
    await expect.element(page.getByTestId('app-work-problem')).toBeInTheDocument();
    expect(page.getByTestId('app-work-problem').element().textContent).toBe(
      'This app isn’t available to work on.'
    );
    expect(m.workStarts).toEqual([]);
    expect(m.seedCalls).toEqual([]);
  });

  test('with the flag off, ?work= is ignored: no target read, the recent app opens', async () => {
    m.list = [
      sandbox('sbx-recent000010', {
        app: 'recent-other-app',
        lastActivityAt: '2026-10-23T12:00:00.000Z',
      }),
    ];
    await mountWork({ workOnApp: false });
    await expect.element(switcher()).toHaveAccessibleName('Switch app: recent-other-app, Running');
    expect(m.workTargetInputs).toEqual([]);
    expect(m.workStarts).toEqual([]);
  });
});

describe('"Work on this app": never a copy over a sleeping one (fresh reads, Try again)', () => {
  const WORK_SLUG = 'tide-journal';
  const WORK_SEED: SandboxSeed = {
    url: 'https://seeds.fork.test/fork-seeds/work-1-tide-journal/dd.zip',
    sha256: 'b'.repeat(64),
    bytes: 2048,
  };
  const TARGET = {
    listingId: 'apl_work_ws_9501',
    slug: WORK_SLUG,
    appName: 'Tide Journal',
    publishRequestId: 'pubreq_work_ws_9502',
    version: '0.2.0',
    state: 'live',
    notice: null,
  };
  const problemBox = () => page.getByTestId('app-work-problem');

  async function mountWork() {
    await renderWithProviders(
      <>
        <AppAssistantWorkspace canPreview sandboxUrl={BASE} workOnApp hibernate />
        <DialogProvider />
      </>
    );
    await expect.element(page.getByTestId('chat')).toBeInTheDocument();
  }

  beforeEach(() => {
    router.query = { work: WORK_SLUG };
    m.workTarget = TARGET;
    m.workStartResult = { ...TARGET, seed: WORK_SEED };
    m.seedResult = { sandbox: sandbox('sbx-work00000021', { app: WORK_SLUG }) };
  });

  test('a record the page’s list has not caught up with is still woken, not seeded over', async () => {
    m.sleepingListed = [];
    m.sleeping = [{ app: WORK_SLUG }];
    await mountWork();
    await expect.poll(() => m.woken).toEqual([WORK_SLUG]);
    expect(m.workStarts).toEqual([]);
    expect(m.seedCalls).toEqual([]);
  });

  test('🔴 Try again after a failed wake wakes again; it never creates a copy over the record', async () => {
    m.sleeping = [{ app: WORK_SLUG }];
    m.wakeFails = 1;
    await mountWork();
    await expect.element(problemBox()).toBeInTheDocument();
    expect(problemBox().element().textContent).toBe(
      'Your app’s code couldn’t be loaded. Try again.Try again'
    );
    await userEvent.click(page.getByRole('button', { name: 'Try again' }));
    await expect.poll(() => m.woken).toEqual([WORK_SLUG, WORK_SLUG]);
    await expect.element(switcher()).toHaveAccessibleName(`Switch app: ${WORK_SLUG}, Running`);
    expect(m.workStarts).toEqual([]);
    expect(m.seedCalls).toEqual([]);
  });

  test('sleeping records that cannot be read create nothing; Try again reads them again', async () => {
    m.sleepingReadFails = 1;
    await mountWork();
    await expect.element(problemBox()).toBeInTheDocument();
    expect(problemBox().element().textContent).toBe(
      'Your sleeping apps couldn’t be checked, so nothing was loaded. Try again.Try again'
    );
    expect(m.workStarts).toEqual([]);
    expect(m.seedCalls).toEqual([]);
    await userEvent.click(page.getByRole('button', { name: 'Try again' }));
    await expect.poll(() => m.seedCalls).toEqual([{ app: WORK_SLUG, seed: WORK_SEED }]);
  });

  test('a create the service did not seed: Try again deletes the EMPTY app first, then loads again', async () => {
    m.seedResult = {
      error: new SandboxSeedNotAppliedError(
        sandbox('sbx-work00000022', { app: WORK_SLUG, state: 'starting' })
      ),
    };
    await mountWork();
    await expect.element(problemBox()).toBeInTheDocument();
    m.seedResult = { sandbox: sandbox('sbx-work00000023', { app: WORK_SLUG }) };
    await userEvent.click(page.getByRole('button', { name: 'Try again' }));
    await expect.poll(() => m.seedCalls.length).toBe(2);
    expect(m.removed).toEqual(['sbx-work00000022']);
  });

  test('an EMPTY copy (seed_lost) in the list is deleted and the version loaded, never opened', async () => {
    m.list = [sandbox('sbx-work00000024', { app: WORK_SLUG, state: 'seed_lost' })];
    await mountWork();
    await expect.poll(() => m.seedCalls).toEqual([{ app: WORK_SLUG, seed: WORK_SEED }]);
    expect(m.removed).toEqual(['sbx-work00000024']);
  });

  test('an empty app already gone (404) by the time of Try again still lets it load', async () => {
    m.seedResult = {
      error: new SandboxSeedNotAppliedError(
        sandbox('sbx-work00000025', { app: WORK_SLUG, state: 'starting' })
      ),
    };
    m.removeError = new SandboxApiError('gone', 404, 'not_found');
    await mountWork();
    await expect.element(problemBox()).toBeInTheDocument();
    m.seedResult = { sandbox: sandbox('sbx-work00000026', { app: WORK_SLUG }) };
    await userEvent.click(page.getByRole('button', { name: 'Try again' }));
    await expect.poll(() => m.seedCalls.length).toBe(2);
    expect(m.removeAttempts).toEqual(['sbx-work00000025']);
    await expect
      .element(page.getByTestId('app-work-arrival'))
      .toHaveTextContent('Loaded v0.2.0 (live). What do you want to change?');
    expect(problemBox().elements()).toHaveLength(0);
  });

  test('a fresh copy says which running app it paused', async () => {
    m.list = [sandbox('sbx-other0000031', { app: 'other-running-app' })];
    await mountWork();
    await expect
      .element(page.getByTestId('app-work-arrival'))
      .toHaveTextContent('other-running-app was paused: one app runs at a time.');
  });
});

describe('"Work on this app" drift and reset (?work= at an existing copy)', () => {
  const WORK_SLUG = 'tide-journal';
  const TARGET = {
    listingId: 'apl_work_ws_9401',
    slug: WORK_SLUG,
    appName: 'Tide Journal',
    publishRequestId: 'pubreq_work_ws_9402',
    version: '0.1.2',
    state: 'live',
    notice: null,
  };
  const WORK_SEED: SandboxSeed = {
    url: 'https://seeds.fork.test/fork-seeds/work-1-tide-journal/cc.zip',
    sha256: 'c'.repeat(64),
    bytes: 1024,
  };
  const VERSION_FILES: Record<string, string> = {
    'block.manifest.json': JSON.stringify({
      blockId: WORK_SLUG,
      name: 'Tide Journal',
      version: '0.1.2',
    }),
    'src/main.ts': 'export const tide = 1;\n',
  };
  let exportFiles: Record<string, string> = VERSION_FILES;
  let exportStatus = 200;
  let fetchSpy: ReturnType<typeof vi.spyOn>;
  let clickSpy: ReturnType<typeof vi.spyOn>;
  const downloads: string[] = [];

  async function exportZip(files: Record<string, string>): Promise<Blob> {
    const { default: JSZip } = await import('jszip');
    const zip = new JSZip();
    // The sandbox export holds the app's files under its folder.
    for (const [path, content] of Object.entries(files)) zip.file(`${WORK_SLUG}/${path}`, content);
    return zip.generateAsync({ type: 'blob' });
  }

  beforeEach(async () => {
    const { sourceFingerprint } = await import('~/shared/utils/app-source-fingerprint');
    const enc = new TextEncoder();
    const target = await sourceFingerprint(
      Object.entries(VERSION_FILES).map(([path, content]) => ({
        path,
        content: enc.encode(content),
      }))
    );
    m.fingerprintFetch.mockImplementation(async () => ({
      publishRequestId: TARGET.publishRequestId,
      fingerprint: target,
    }));
    router.query = { work: WORK_SLUG };
    m.workTarget = TARGET;
    m.workStartResult = { ...TARGET, seed: WORK_SEED };
    m.list = [sandbox('sbx-work00000011', { app: WORK_SLUG })];
    m.seedResult = { sandbox: sandbox('sbx-work00000012', { app: WORK_SLUG }) };
    exportFiles = VERSION_FILES;
    exportStatus = 200;
    downloads.length = 0;
    const realFetch = globalThis.fetch.bind(globalThis);
    fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.includes('/export?app=')) {
        m.events.push('export');
        if (exportStatus !== 200) return new Response('{"error":"down"}', { status: exportStatus });
        return new Response(await exportZip(exportFiles), { status: 200 });
      }
      return realFetch(input, init);
    });
    clickSpy = vi
      .spyOn(HTMLAnchorElement.prototype, 'click')
      .mockImplementation(function (this: HTMLAnchorElement) {
        m.events.push(`save:${this.download}`);
        downloads.push(this.download);
      });
  });

  afterEach(() => {
    fetchSpy.mockRestore();
    clickSpy.mockRestore();
  });

  async function mountWork(hibernate = false) {
    await renderWithProviders(
      <>
        <AppAssistantWorkspace canPreview sandboxUrl={BASE} workOnApp hibernate={hibernate} />
        <DialogProvider />
      </>
    );
    await expect.element(page.getByTestId('chat')).toBeInTheDocument();
  }
  const drift = () => page.getByTestId('app-work-drift');

  test('a copy that differs gets the notice and the button; nothing changes without a press', async () => {
    exportFiles = { ...VERSION_FILES, 'src/main.ts': 'export const tide = 2;\n' };
    await mountWork();
    await expect.element(drift()).toBeInTheDocument();
    expect(drift().element().textContent).toBe(
      'Your workspace differs from v0.1.2 (live).You confirm first, and your workspace downloads as tide-journal.zip before anything is deleted.Load v0.1.2 instead'
    );
    expect(m.fingerprintFetch).toHaveBeenCalledWith({ slug: WORK_SLUG });
    expect(m.removed).toEqual([]);
    expect(m.workStarts).toEqual([]);
    expect(downloads).toEqual([]);
  });

  test('a copy that still holds the version (iframe.src and secrets aside) gets no notice', async () => {
    exportFiles = {
      ...VERSION_FILES,
      'block.manifest.json': JSON.stringify({
        version: '0.1.2',
        name: 'Tide Journal',
        blockId: WORK_SLUG,
        iframe: { src: 'https://stamp-9403.apps-host.test/' },
      }),
      '.env': 'SECRET=9404',
    };
    await mountWork();
    await expect.poll(() => m.events.includes('export')).toBe(true);
    await expect.poll(() => m.fingerprintFetch.mock.calls.length).toBe(1);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(drift().elements()).toHaveLength(0);
  });

  const confirmButton = () => page.getByRole('button', { name: 'Download and replace' });

  test('Load vX instead: confirm, download in the confirm click, then delete, then load fresh', async () => {
    exportFiles = { ...VERSION_FILES, 'src/extra.ts': 'export {};\n' };
    await mountWork();
    await expect.element(drift()).toBeInTheDocument();
    m.events = [];
    await userEvent.click(page.getByRole('button', { name: 'Load v0.1.2 instead' }));
    await expect.element(confirmButton()).toBeInTheDocument();
    expect(page.getByText('Replace your workspace with v0.1.2?').elements()).toHaveLength(1);
    // Exported, but nothing downloaded or deleted until the confirm.
    expect(m.events).toEqual(['export']);
    await userEvent.click(confirmButton());
    await expect
      .poll(() => m.events)
      .toEqual([
        'export',
        'save:tide-journal.zip',
        'export',
        'remove:sbx-work00000011',
        'startWork',
        `seed:${WORK_SLUG}`,
      ]);
    expect(m.workStarts).toEqual([{ slug: WORK_SLUG }]);
    await expect
      .element(page.getByTestId('app-work-arrival'))
      .toHaveTextContent('Loaded v0.1.2 (live). What do you want to change?');
  });

  test('cancelling the confirm downloads nothing and deletes nothing', async () => {
    exportFiles = { ...VERSION_FILES, 'src/extra.ts': 'export {};\n' };
    await mountWork();
    await expect.element(drift()).toBeInTheDocument();
    m.events = [];
    await userEvent.click(page.getByRole('button', { name: 'Load v0.1.2 instead' }));
    await userEvent.click(page.getByRole('button', { name: 'Keep my workspace' }));
    await expect.element(confirmButton()).not.toBeInTheDocument();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(m.events).toEqual(['export']);
    expect(downloads).toEqual([]);
    expect(m.removed).toEqual([]);
    expect(m.workStarts).toEqual([]);
  });

  test('with app hibernate, the record THIS copy was woken from goes before the copy', async () => {
    exportFiles = { ...VERSION_FILES, 'src/extra.ts': 'export {};\n' };
    m.sleeping = [{ app: WORK_SLUG, sha256: 'a'.repeat(64) }];
    m.sleepingListed = m.sleeping;
    rememberLineage(null, 'sbx-work00000011', 'a'.repeat(64));
    await mountWork(true);
    await expect.element(drift()).toBeInTheDocument();
    m.events = [];
    await userEvent.click(page.getByRole('button', { name: 'Load v0.1.2 instead' }));
    await userEvent.click(confirmButton());
    await expect
      .poll(() => m.events)
      .toEqual([
        'export',
        'save:tide-journal.zip',
        'export',
        `forget:${WORK_SLUG}`,
        'remove:sbx-work00000011',
        'startWork',
        `seed:${WORK_SLUG}`,
      ]);
    expect(m.deleteMine).toHaveBeenCalledWith({ app: WORK_SLUG, sha256: 'a'.repeat(64) });
  });

  test('🔴 a sleeping record this copy was NOT woken from stops the reset: nothing exported, nothing deleted', async () => {
    exportFiles = { ...VERSION_FILES, 'src/extra.ts': 'export {};\n' };
    m.sleeping = [{ app: WORK_SLUG, sha256: 'c'.repeat(64) }];
    m.sleepingListed = m.sleeping;
    await mountWork(true);
    await expect.element(drift()).toBeInTheDocument();
    m.events = [];
    await userEvent.click(page.getByRole('button', { name: 'Load v0.1.2 instead' }));
    await expect
      .element(page.getByTestId('app-work-reset-error'))
      .toHaveTextContent(
        'This app also has a sleeping copy this one wasn’t woken from, which may hold work this one doesn’t, so nothing was changed.'
      );
    expect(m.events).toEqual([]);
    expect(m.deleteMine).not.toHaveBeenCalled();
    expect(m.removed).toEqual([]);
  });

  test('a lineage that names ANOTHER archive than the record holds stops the reset too', async () => {
    exportFiles = { ...VERSION_FILES, 'src/extra.ts': 'export {};\n' };
    m.sleeping = [{ app: WORK_SLUG, sha256: 'e'.repeat(64) }];
    m.sleepingListed = m.sleeping;
    rememberLineage(null, 'sbx-work00000011', 'f'.repeat(64));
    await mountWork(true);
    await expect.element(drift()).toBeInTheDocument();
    m.events = [];
    await userEvent.click(page.getByRole('button', { name: 'Load v0.1.2 instead' }));
    await expect.element(page.getByTestId('app-work-reset-error')).toBeInTheDocument();
    expect(m.events).toEqual([]);
    expect(m.deleteMine).not.toHaveBeenCalled();
    expect(m.removed).toEqual([]);
  });

  test('a workspace that changed while the confirm was open: nothing is deleted', async () => {
    exportFiles = { ...VERSION_FILES, 'src/extra.ts': 'export {};\n' };
    await mountWork();
    await expect.element(drift()).toBeInTheDocument();
    m.events = [];
    await userEvent.click(page.getByRole('button', { name: 'Load v0.1.2 instead' }));
    await expect.element(confirmButton()).toBeInTheDocument();
    // A reply writes to the workspace while the user reads the dialog.
    exportFiles = { ...exportFiles, 'src/extra.ts': 'export const late = 1;\n' };
    await userEvent.click(confirmButton());
    await expect
      .element(page.getByTestId('app-work-reset-error'))
      .toHaveTextContent(
        'Your workspace changed while you were deciding, so nothing was deleted. Your download is from before the change; press again to replace it.'
      );
    expect(m.events).toEqual(['export', 'save:tide-journal.zip', 'export']);
    expect(m.removed).toEqual([]);
    expect(m.workStarts).toEqual([]);
  });

  // The download holds files the source fingerprint leaves out; a change to one is still a change.
  test.each(['scratch/probe.ts', 'Dockerfile', 'notes/old.zip'])(
    'a change only to %s while the confirm was open: nothing is deleted',
    async (path) => {
      exportFiles = { ...VERSION_FILES, 'src/extra.ts': 'export {};\n', [path]: 'before\n' };
      await mountWork();
      await expect.element(drift()).toBeInTheDocument();
      m.events = [];
      await userEvent.click(page.getByRole('button', { name: 'Load v0.1.2 instead' }));
      await expect.element(confirmButton()).toBeInTheDocument();
      exportFiles = { ...exportFiles, [path]: 'after\n' };
      await userEvent.click(confirmButton());
      await expect
        .element(page.getByTestId('app-work-reset-error'))
        .toHaveTextContent(
          'Your workspace changed while you were deciding, so nothing was deleted. Your download is from before the change; press again to replace it.'
        );
      expect(m.events).toEqual(['export', 'save:tide-journal.zip', 'export']);
      expect(m.removed).toEqual([]);
      expect(m.workStarts).toEqual([]);
    }
  );

  test('build output a dev server rewrites meanwhile does not stop the reset', async () => {
    exportFiles = { ...VERSION_FILES, 'src/extra.ts': 'export {};\n', 'dist/app.js': 'v1\n' };
    await mountWork();
    await expect.element(drift()).toBeInTheDocument();
    m.events = [];
    await userEvent.click(page.getByRole('button', { name: 'Load v0.1.2 instead' }));
    await expect.element(confirmButton()).toBeInTheDocument();
    exportFiles = { ...exportFiles, 'dist/app.js': 'v2\n' };
    await userEvent.click(confirmButton());
    await expect.poll(() => m.removed).toEqual(['sbx-work00000011']);
    expect(page.getByTestId('app-work-reset-error').elements()).toHaveLength(0);
  });

  test('a download that fails stops the reset before anything is deleted', async () => {
    exportFiles = { ...VERSION_FILES, 'src/extra.ts': 'export {};\n' };
    await mountWork();
    await expect.element(drift()).toBeInTheDocument();
    exportStatus = 500;
    m.events = [];
    await userEvent.click(page.getByRole('button', { name: 'Load v0.1.2 instead' }));
    await expect
      .element(page.getByTestId('app-work-reset-error'))
      .toHaveTextContent('Your workspace couldn’t be downloaded first, so nothing was changed.');
    expect(m.events.filter((e) => e !== 'export')).toEqual([]);
    expect(m.removed).toEqual([]);
    expect(m.workStarts).toEqual([]);
    expect(downloads).toEqual([]);
  });
});
