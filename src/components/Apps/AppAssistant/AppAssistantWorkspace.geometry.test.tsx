import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { MantineThemeProvider } from '@mantine/core';
import Router from 'next/router';
import { DialogProvider } from '~/components/Dialog/DialogProvider';
import { dialogStore } from '~/components/Dialog/dialogStore';
import type { ChatTool } from '@civitai/components-chat/civitai-chat';
import type * as TrpcMod from '~/utils/trpc';
import type * as TokenMod from '~/components/Apps/AppAssistant/assistantToken';
import type { FeatureAccess } from '~/server/services/feature-flags.service';
import type { Sandbox } from '~/components/Apps/AppAssistant/sandboxClient';
import {
  box,
  cascadeEvidence,
  nextLayout,
  renderAtViewport,
} from '../../../../test/geometry-setup';
import { makeTrpcProxy } from '../../../../test/trpcProxyStub';
import { theme as siteTheme } from '~/providers/ThemeProvider';

const BASE = 'https://sandbox.example';

const m = vi.hoisted(() => ({
  tools: null as null | Record<string, ChatTool>,
  beforeToolCall: null as null | ((name: string, input: unknown, context: unknown) => unknown),
  list: [] as Sandbox[],
  state: 'running' as Sandbox['state'],
}));

vi.mock('~/components/Apps/AppAssistant/AppAssistantChat', () => ({
  AppAssistantChat: (props: {
    tools: Record<string, ChatTool>;
    beforeToolCall: NonNullable<typeof m.beforeToolCall>;
    chatRef: { current: unknown };
    composerTop?: ReactNode;
  }) => {
    m.tools = props.tools;
    m.beforeToolCall = props.beforeToolCall;
    // A chat that takes no message, with something typed in its box.
    const composer = () => document.querySelector<HTMLTextAreaElement>('[data-testid="composer"]');
    // An element, as the real chat is: the page listens on it (`can-send-change`).
    props.chatRef.current = Object.defineProperties(
      new EventTarget(),
      Object.getOwnPropertyDescriptors({
        send: vi.fn(),
        // As `<civitai-chat>`'s own: after a turn of the event loop, it puts the text in the message
        // box and focuses the box.
        compose: async (text: string) => {
          await Promise.resolve();
          const box = composer();
          if (!box) return;
          box.value = text;
          box.focus();
        },
        get draft() {
          return composer()?.value || 'my words';
        },
        dictating: false,
        canSend: true,
      })
    );
    // The stand-in carries the real `AppAssistantChat`'s flex contract: the composer is pinned to
    // the bottom of the box it is given (the greeting and the thread scroll inside it). So these
    // tests measure the layout's box, not the chat's internals.
    return (
      <div data-testid="chat" className="flex min-h-0 flex-1 flex-col">
        <div className="min-h-0 flex-1" data-testid="chat-thread" />
        {/* The page's content right above the message box, as the chat's `composer-top` slot. */}
        {props.composerTop ? <div slot="composer-top">{props.composerTop}</div> : null}
        <textarea data-testid="composer" aria-label="Message" className="h-14 shrink-0" />
      </div>
    );
  },
}));
/*
 * The preview pane is the REAL `AppAssistantPreview` over the REAL page host (`PageBlockHost`,
 * `fit="fill"`, with its chrome bar and its `FILL_MIN_HEIGHT_PX` floor): the layout bug these
 * tests pin lived in how those stack inside the pane. Only the dev-tunnel wrapper is a stand-in,
 * because its job is minting the app's token over the network: it hands the real host a fixed
 * token, a same-origin frame URL (no network) and every prop the pane passes it.
 */
vi.mock('~/components/AppBlocks/DevTunnelBlockHost', async () => {
  const { PageBlockHost } = await import('~/components/AppBlocks/PageBlockHost');
  return {
    DevTunnelBlockHost: (props: Record<string, unknown>) => (
      <PageBlockHost
        {...(props as object)}
        appBlockId="ephemeral-avatar-to-3d"
        blockId="avatar-to-3d"
        appId="appblk-avatar-to-3d"
        blockInstanceId="page_ephemeral-avatar-to-3d"
        appName="avatar-to-3d"
        iframeSrc={`${window.location.origin}/`}
        surface="dev-tunnel"
        bootSkeleton={false}
        sandbox="allow-scripts"
        trustTier="unverified"
        slug="avatar-to-3d"
        token="tok_geometry"
        expiresAt={new Date(Date.now() + 15 * 60_000).toISOString()}
        declaredScopes={[]}
        missingScopes={[]}
        needsConsent={false}
        tokenError={false}
        viewer={null}
        theme="dark"
        fit="fill"
      />
    ),
  };
});
vi.mock('~/components/Apps/AppAssistant/useSandboxes', () => ({
  useSandboxes: (client: unknown) => {
    const serve = (app: string) => {
      const created: Sandbox = {
        name: `sbx-${app}`,
        app,
        state: m.state,
        mcpUrl: `${BASE}/s/${app}/mcp`,
        createdAt: null,
        lastActivityAt: null,
        expiresAt: null,
      };
      m.list = [...m.list, created];
      return { sandbox: created, created: true };
    };
    const idle = { mutate: vi.fn(), isPending: false, error: null };
    return {
      list: {
        data: client ? m.list : undefined,
        isSuccess: !!client,
        isLoading: false,
        error: null,
      },
      open: { ...idle, mutateAsync: async (app: string) => serve(app) },
      suspend: idle,
      remove: idle,
    };
  },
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
  trpc: makeTrpcProxy({
    'blocks.startDevTunnel': {
      useMutation: () => ({
        mutateAsync: async () => ({
          sessionId: 'bki_1',
          host: 'dev-0123456789abcdef.civit.ai',
          sshHostPublicKey: 'ssh-ed25519 AAAAhostkey',
        }),
      }),
    },
    'blocks.stopDevTunnel': { useMutation: () => ({ mutateAsync: async () => ({ ok: true }) }) },
    // The real page host (see the `DevTunnelBlockHost` stand-in) reads these three-level
    // procedures at render; the proxy only reaches two levels on its own.
    'apps.storage': Object.fromEntries(
      ['set', 'delete'].map((p) => [p, { useMutation: () => ({ mutateAsync: vi.fn() }) }])
    ),
    'apps.shared': Object.fromEntries(
      ['append', 'update', 'vote', 'unvote', 'withdraw', 'report'].map((p) => [
        p,
        { useMutation: () => ({ mutateAsync: vi.fn() }) },
      ])
    ),
    // The layout's real `useAppsNavSections` reads the viewer's nav summary from here.
    'blocks.getNavSummary': {
      useQuery: () => ({
        data: {
          hasInstalls: true,
          hasActivity: true,
          hasSubmissions: true,
          hasApprovedApps: true,
          isReviewer: false,
          hasEditableApps: true,
          hasPendingInvites: true,
        },
      }),
    },
  }),
}));

const { AppAssistantWorkspace } = await import('./AppAssistantWorkspace');
// After the mocks, like the workspace: these reach `~/utils/trpc`, whose factory above must run first.
const { AppsPageLayout } = await import('~/components/Apps/AppsPageLayout');
const { FeatureFlagsProvider } = await import('~/providers/FeatureFlagsProvider');
const { FixedSessionProvider } = await import('~/components/CivitaiWrapped/CivitaiSessionProvider');
const { IsClientProvider } = await import('~/providers/IsClientProvider');

const ctx = { signal: new AbortController().signal, conversationId: 'c', files: [] };
const KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIExampleExample sandbox-dev-tunnel';
const NARROW = [
  { width: 375, height: 812 },
  { width: 1023, height: 800 },
];
const WIDE = [
  { width: 1024, height: 800 },
  { width: 1280, height: 800 },
];

const pane = (id: 'chat' | 'preview') =>
  document.querySelector<HTMLElement>(`[data-testid="app-assistant-${id}-pane"]`);
const shown = (el: Element | null) => !!el && getComputedStyle(el).display !== 'none';
const tabs = () => document.querySelector('.mantine-SegmentedControl-root');

async function mount(viewport: { width: number; height: number }) {
  await renderAtViewport(
    // A viewer: the real page host in the preview pane reads the session.
    <FixedSessionProvider user={{ id: 7, username: 'Zacx', isModerator: false }}>
      <AppAssistantWorkspace canPreview sandboxUrl={BASE} />
      <DialogProvider />
    </FixedSessionProvider>,
    viewport
  );
  await vi.waitFor(() => expect(pane('chat')).not.toBeNull());
  await nextLayout();
  expect(cascadeEvidence().tailwindFlexUtilityResolves, 'the real cascade did not load').toBe(true);
}

/** Opens a new app the way the assistant does on a first build request. */
async function createApp() {
  await m.tools!.create_app.execute({ name: 'Tip calculator' }, ctx);
  await vi.waitFor(() =>
    expect(document.querySelector('[aria-label^="Switch app: tip-calculator"]')).not.toBeNull()
  );
  await nextLayout();
}

async function startPreview() {
  await m.tools!.start_preview.execute({ public_key: KEY, block_id: 'tip-calculator' }, ctx);
  await vi.waitFor(() => expect(pane('preview')).not.toBeNull());
  await nextLayout();
}

function clickTab(label: string) {
  const el = [...document.querySelectorAll<HTMLElement>('.mantine-SegmentedControl-label')].find(
    (l) => l.textContent === label
  );
  if (!el) throw new Error(`no ${label} tab`);
  el.click();
}

/** Every control the user taps on a phone. */
function expectTapTargets(targets: (HTMLElement | null | undefined)[], count: number) {
  const found = targets.filter((t): t is HTMLElement => !!t);
  expect(found).toHaveLength(count);
  for (const target of found) expect(box(target).height).toBeGreaterThanOrEqual(44);
}

const buttonStartingWith = (text: string) =>
  [...document.querySelectorAll<HTMLElement>('button')].find((b) =>
    b.textContent?.startsWith(text)
  );

const dockToggle = () => document.querySelector<HTMLElement>('[data-testid="docked-chat-toggle"]');
/** What a tap at `point` lands on, in the pane it belongs to (the chat's pane, or the element). */
function hits({ x, y }: { x: number; y: number }) {
  const el = document.elementFromPoint(x, y);
  return el?.closest('[data-testid="app-assistant-chat-pane"]') ?? el;
}
/** A point across the middle of `rect`, `down` of the way from its top. */
const pointIn = (rect: ReturnType<typeof box>, down: number) => ({
  x: rect.left + rect.width / 2,
  y: rect.top + rect.height * down,
});
/** Lets the dock re-measure and its clip finish moving (160 ms). */
async function settleDock() {
  await new Promise((resolve) => setTimeout(resolve, 400));
  await nextLayout();
}

/**
 * The Preview tab on the narrow layout: the preview, and under it the chat docked collapsed, its bar
 * and message box on screen and taking taps, the preview ending above the bar, so none of it is under
 * the chat, and the chat taking no taps above its bar.
 */
function expectDockedUnderPreview() {
  expect(shown(pane('preview'))).toBe(true);
  expect(shown(pane('chat'))).toBe(true);
  expect(pane('chat')!.getAttribute('data-docked')).toBe('collapsed');
  const toggle = dockToggle()!;
  const composer = document.querySelector<HTMLElement>('[data-testid="composer"]')!;
  const bar = box(toggle);
  expect(bar.height).toBeGreaterThanOrEqual(44);
  expect(
    document.elementFromPoint(bar.left + bar.width / 2, bar.top + bar.height / 2)?.closest('button')
  ).toBe(toggle);
  const c = box(composer);
  expect(document.elementFromPoint(c.left + c.width / 2, c.top + c.height / 2)).toBe(composer);
  expect(box(pane('preview')!).bottom).toBeLessThanOrEqual(bar.top);
  const chat = box(pane('chat')!);
  expect(chat.bottom - bar.top, 'collapsed, the chat is its bar and message box').toBeLessThan(
    chat.height * 0.75
  );
  expect(hits({ x: bar.left + bar.width / 2, y: bar.top - 8 })).not.toBe(pane('chat'));
}

/** Both panes, wherever shown, have height and end inside the window. */
function expectPanesOnScreen(viewport: { height: number }) {
  for (const el of [pane('chat'), pane('preview')]) {
    if (!shown(el)) continue;
    expect(box(el!).height).toBeGreaterThan(200);
    expect(box(el!).bottom).toBeLessThanOrEqual(viewport.height);
  }
}

const PREVIEW_HOST = 'dev-0123456789abcdef.civit.ai';
let network: ReturnType<typeof stubPreviewNetwork> | null = null;

/** The network the real preview pane reads: its frame, and the app's activity (none yet). */
function stubPreviewNetwork() {
  const original = window.fetch.bind(window);
  return vi.spyOn(window, 'fetch').mockImplementation(async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input), window.location.href);
    if (url.pathname === '/api/apps/assistant/preview') {
      const blockId = url.searchParams.get('blockId') ?? 'app';
      return Response.json({
        appBlockId: `ephemeral-${blockId}`,
        blockId,
        appId: `appblk-${blockId}`,
        appName: blockId,
        trustTier: 'unverified',
        sandbox: 'allow-scripts',
        scopes: [],
        bootSkeleton: false,
        host: PREVIEW_HOST,
        iframeSrc: `https://${PREVIEW_HOST}/?dev=entry-token`,
        dnsPending: false,
      });
    }
    if (url.pathname === '/api/apps/assistant/activity')
      return Response.json({
        app: url.searchParams.get('blockId'),
        summary: '0 generations',
        items: [],
        omitted: 0,
        unavailable: [],
      });
    return original(input, init);
  });
}

beforeEach(() => {
  m.tools = null;
  m.beforeToolCall = null;
  m.list = [];
  m.state = 'running';
  network = stubPreviewNetwork();
});

// Each test renders its own DialogProvider; the store is global, so empty it between tests.
afterEach(() => {
  dialogStore.closeAll();
  network?.mockRestore();
  network = null;
});

describe.each(NARROW)('App Assistant at $width px (narrow)', (viewport) => {
  test('with no app, the chat fills the width and there is no Chat/Preview switch', async () => {
    await mount(viewport);
    expect(tabs()).toBeNull();
    expect(pane('preview')).toBeNull();
    const workspace = pane('chat')!.parentElement!;
    expect(box(pane('chat')!).width).toBe(box(workspace).width);
  });

  test('with an app but no preview yet, only the chat shows, full width, with no switch', async () => {
    await mount(viewport);
    await createApp();
    expect(tabs()).toBeNull();
    expect(pane('preview')).toBeNull();
    expect(box(pane('chat')!).width).toBe(box(pane('chat')!.parentElement!).width);
  });

  test('a started preview brings the switch on Preview; Chat shows the chat alone, Preview the preview with the chat docked, on 44 px targets', async () => {
    await mount(viewport);
    await createApp();
    await startPreview();
    expect(shown(tabs())).toBe(true);
    expectDockedUnderPreview();

    clickTab('Chat');
    await nextLayout();
    expect(shown(pane('chat'))).toBe(true);
    expect(shown(pane('preview'))).toBe(false);
    expect(dockToggle()).toBeNull();
    // The whole chat again, top to bottom of its pane.
    expect(hits(pointIn(box(pane('chat')!), 0.05))).toBe(pane('chat'));

    clickTab('Preview');
    await nextLayout();
    expectDockedUnderPreview();

    expectPanesOnScreen(viewport);
    expectTapTargets(
      [
        ...document.querySelectorAll<HTMLElement>('.mantine-SegmentedControl-label'),
        document.querySelector<HTMLElement>('[aria-label^="Switch app"]'),
        dockToggle(),
      ],
      4
    );
  });

  test('🔴 opened, the docked chat takes about half the screen over the preview, which keeps its size', async () => {
    await mount(viewport);
    await createApp();
    await startPreview();
    expectDockedUnderPreview();
    const preview = box(pane('preview')!);
    const above = pointIn(box(pane('chat')!), 0.1);
    expect(hits(above), 'collapsed, the preview takes taps above the bar').not.toBe(pane('chat'));

    dockToggle()!.click();
    await settleDock();
    const chat = box(pane('chat')!);
    expect(chat.height).toBeGreaterThanOrEqual(Math.floor(viewport.height * 0.3));
    expect(chat.height).toBeLessThanOrEqual(Math.ceil(viewport.height * 0.5));
    expect(chat.bottom).toBeLessThanOrEqual(viewport.height);
    expect(hits(above), 'opened, the chat takes taps over the preview').toBe(pane('chat'));
    expect(box(pane('preview')!)).toEqual(preview);

    dockToggle()!.click();
    await settleDock();
    expect(hits(above)).not.toBe(pane('chat'));
    expectDockedUnderPreview();
  });

  test('🔴 as the message box grows, the bar moves up with it and the preview ends above it', async () => {
    await mount(viewport);
    await createApp();
    await startPreview();
    expectDockedUnderPreview();
    const before = box(dockToggle()!).top;
    const composer = document.querySelector<HTMLTextAreaElement>('[data-testid="composer"]')!;
    // Three lines typed: the box grows, as the real one does.
    composer.style.height = '7.5rem';
    composer.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true }));
    await settleDock();
    expect(box(dockToggle()!).top).toBeLessThan(before - 40);
    expectDockedUnderPreview();
  });

  test('the app switcher and its list are 44 px targets', async () => {
    await mount(viewport);
    await createApp();
    document.querySelector<HTMLElement>('[aria-label^="Switch app"]')!.click();
    await vi.waitFor(() => expect(document.querySelector('[role="dialog"]')).not.toBeNull());
    await nextLayout();
    const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
    await vi.waitFor(() => expect(box(dialog).right).toBeLessThanOrEqual(viewport.width));
    expectTapTargets(
      [
        document.querySelector<HTMLElement>('[aria-label^="Switch app"]'),
        buttonStartingWith('New app'),
        buttonStartingWith('tip-calculator'),
        dialog.querySelector<HTMLElement>('[aria-label="Actions for tip-calculator"]'),
      ],
      4
    );
  });
});

describe('App Assistant at 320 px', () => {
  test('the app list fits the window', async () => {
    const viewport = { width: 320, height: 640 };
    await mount(viewport);
    await createApp();
    document.querySelector<HTMLElement>('[aria-label^="Switch app"]')!.click();
    await vi.waitFor(() => expect(document.querySelector('[role="dialog"]')).not.toBeNull());
    await nextLayout();
    const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
    await vi.waitFor(() => {
      expect(box(dialog).left).toBeGreaterThanOrEqual(0);
      expect(box(dialog).right).toBeLessThanOrEqual(viewport.width);
    });
  });
});

describe.each(WIDE)('App Assistant at $width px (wide)', (viewport) => {
  test('with no app, the chat fills the width', async () => {
    await mount(viewport);
    expect(pane('preview')).toBeNull();
    expect(box(pane('chat')!).width).toBe(box(pane('chat')!.parentElement!).width);
  });

  /** The chat takes 5/12 of the row and the preview the rest, both on screen. */
  function expectSideBySide() {
    expect(shown(tabs())).toBe(false);
    // No docked bar: the chat is beside the preview, whole.
    expect(dockToggle()).toBeNull();
    expect(pane('chat')!.hasAttribute('data-docked')).toBe(false);
    expect(shown(pane('chat'))).toBe(true);
    expect(shown(pane('preview'))).toBe(true);
    const row = box(pane('chat')!.parentElement!);
    const chat = box(pane('chat')!);
    const preview = box(pane('preview')!);
    expect(chat.width).toBeCloseTo((row.width * 5) / 12, 0);
    expect(chat.right).toBeLessThanOrEqual(preview.left);
    expect(preview.right).toBe(row.right);
    expect(preview.width).toBeGreaterThan(row.width / 3);
    expect(chat.top).toBe(preview.top);
    expectPanesOnScreen(viewport);
  }

  test('with an app but no preview yet, the chat fills the width', async () => {
    await mount(viewport);
    await createApp();
    expect(pane('preview')).toBeNull();
    expect(box(pane('chat')!).width).toBe(box(pane('chat')!.parentElement!).width);
  });

  test('a started preview, which selects the Preview tab, sits beside the chat with no switch', async () => {
    await mount(viewport);
    await createApp();
    await startPreview();
    expectSideBySide();
  });
});

describe.each([
  { width: 390, height: 844 },
  { width: 1280, height: 800 },
])('App Assistant app menu at $width px', (viewport) => {
  const app = (key: string, state: Sandbox['state'], lastActivityAt: string): Sandbox => ({
    name: `sbx-${key}`,
    app: key,
    state,
    mcpUrl: `${BASE}/s/${key}/mcp`,
    createdAt: null,
    lastActivityAt,
    expiresAt: null,
  });
  const overlap = (a: ReturnType<typeof box>, b: ReturnType<typeof box>) =>
    a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
  /** What a tap at the centre of each item hits: the item itself, or what is painted over it. */
  const hits = (items: HTMLElement[]) =>
    items.map((item) => {
      const b = box(item);
      const hit = document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2);
      return item.contains(hit) ? 'item' : hit?.outerHTML.slice(0, 160) ?? 'nothing';
    });

  test.each([
    { of: 'first-app', items: [/^Pause/, /^Export/, /^Delete app/] },
    { of: 'second-app', items: [/^Start/, /^Export/, /^Delete app/] },
  ])(
    '🔴 the menu of $of paints over the app list: each item is what a tap on it hits',
    async ({ of, items: labels }) => {
      m.list = [
        app('first-app', 'running', '2026-10-03T10:00:00Z'),
        app('second-app', 'suspended', '2026-10-02T10:00:00Z'),
        app('third-app', 'suspended', '2026-10-01T10:00:00Z'),
      ];
      // The site's own theme, whose popovers render in place (no portal), as on civitai.com.
      await renderAtViewport(
        // A viewer, as on the page: the workspace reads the session (the listing upload's hook).
        <FixedSessionProvider user={{ id: 7, username: 'Zacx', isModerator: false }}>
          <MantineThemeProvider theme={siteTheme}>
            <>
              <AppAssistantWorkspace canPreview sandboxUrl={BASE} />
              <DialogProvider />
            </>
          </MantineThemeProvider>
        </FixedSessionProvider>,
        viewport
      );
      await vi.waitFor(() =>
        expect(document.querySelector('[aria-label^="Switch app: first-app"]')).not.toBeNull()
      );
      document.querySelector<HTMLElement>('[aria-label^="Switch app"]')!.click();
      await vi.waitFor(() => expect(document.querySelector('[role="dialog"]')).not.toBeNull());
      await nextLayout();
      const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
      // POSITIVE CONTROL: the site theme applies, so the list is in place in the page, not portalled.
      expect(dialog.closest('[data-portal]')).toBeNull();
      dialog.querySelector<HTMLElement>(`[aria-label="Actions for ${of}"]`)!.click();
      await vi.waitFor(() =>
        expect(document.querySelectorAll('[role="menuitem"]')).toHaveLength(3)
      );
      await nextLayout();

      const items = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')];
      // The actions, by their first word only: the hit test below is the assertion.
      items.forEach((item, i) => expect(item.textContent).toMatch(labels[i]));
      // POSITIVE CONTROL: the menu lies over another app's row, so a row painted over it would show.
      const rows = [...dialog.querySelectorAll('li')].filter((row) => !row.contains(items[0]));
      expect(items.some((item) => rows.some((row) => overlap(box(item), box(row))))).toBe(true);
      await vi.waitFor(() => expect(hits(items)).toEqual(['item', 'item', 'item']));

      // NEGATIVE CONTROL: the same check sees a menu painted under the list.
      const menu = items[0].closest<HTMLElement>('[role="menu"]')!;
      menu.style.zIndex = '-1';
      await nextLayout();
      expect(hits(items)).not.toEqual(['item', 'item', 'item']);
    }
  );
});

/**
 * 🔴 `/apps/build` ON A PHONE: THE CHAT IS ON SCREEN WITHOUT SCROLLING. The title is the section
 * switcher, the app switcher shares its row, the subtitle is hidden, and the chat fills what is
 * left.
 *
 * The page's layout and workspace, with the props `/apps/build`'s assistant view passes them
 * (which props it passes is pinned in `src/tests/pages/apps/build-page-views.browser.test.tsx`),
 * under the site's shell: a `--header-height` header and the real `.scroll-area` scroller holding
 * a sticky subnav. The viewer, its flags and its nav summary come in through the real providers
 * and the trpc stub, so the layout's own `useAppsNavSections` decides the sections. Stand-ins,
 * named so the scope is plain: the header and the subnav are empty boxes of the live heights
 * (60px; 48px + its 12px margin), and the chat is the mock above.
 */
const SUBNAV_HEIGHT = 48;

function SiteShell({ children }: { children: ReactNode }) {
  return (
    <div style={{ height: '100dvh', display: 'flex', flexDirection: 'column' }}>
      <div data-testid="site-header" style={{ height: 'var(--header-height)', flexShrink: 0 }} />
      <div style={{ display: 'flex', flex: 1, overflow: 'hidden' }}>
        <div className="scroll-area flex-1">
          <main className="min-w-0 flex-1">
            <div data-subnav="" className="sticky top-0 mb-3" style={{ height: SUBNAV_HEIGHT }} />
            {children}
          </main>
        </div>
      </div>
    </div>
  );
}

/** An author holding the App Assistant, on a store-visible deployment. */
const FLAGS = { appBlocks: true, appBlocksAuthor: true } as unknown as FeatureAccess;
const ALL_BUILDS_HREF = '/apps/build?view=apps';

/** `/apps/build`'s assistant view: the layout and the workspace as the page composes them. */
function BuildAssistantView() {
  return (
    <FixedSessionProvider user={{ id: 7, username: 'Zacx', isModerator: false }}>
      <FeatureFlagsProvider flags={FLAGS}>
        <IsClientProvider>
          <AppsPageLayout
            title="Build"
            subtitle="Describe an app and the App Assistant builds it with you."
            workspace
          >
            <AppAssistantWorkspace
              canPreview
              sandboxUrl={BASE}
              userId={7}
              allBuildsHref={ALL_BUILDS_HREF}
            />
          </AppsPageLayout>
        </IsClientProvider>
      </FeatureFlagsProvider>
    </FixedSessionProvider>
  );
}

async function mountPage(viewport: { width: number; height: number }) {
  // One app of the viewer's, as in the reported screenshot, so the app switcher renders.
  m.list = [
    {
      name: 'sbx-avatar-to-3d',
      app: 'avatar-to-3d',
      state: 'running',
      mcpUrl: `${BASE}/s/avatar-to-3d/mcp`,
      createdAt: null,
      lastActivityAt: '2026-11-27T10:00:00Z',
      expiresAt: null,
    },
  ];
  (Router as unknown as { pathname: string; query: object }).pathname = '/apps/build';
  (Router as unknown as { pathname: string; query: object }).query = {};
  const { observed } = await renderAtViewport(
    <>
      <SiteShell>
        <BuildAssistantView />
      </SiteShell>
      <DialogProvider />
    </>,
    viewport
  );
  expect(observed).toEqual(viewport);
  // The chat pane is the ready signal.
  await vi.waitFor(() => expect(pane('chat')).not.toBeNull());
  await vi.waitFor(() =>
    expect(document.querySelector('[aria-label^="Switch app"]')).not.toBeNull()
  );
  await nextLayout();
  await nextLayout();
  expect(cascadeEvidence().tailwindFlexUtilityResolves, 'the real cascade did not load').toBe(true);
}

const scroller = () => document.querySelector<HTMLElement>('.scroll-area')!;
const titleTrigger = () =>
  document.querySelector<HTMLElement>('h2 [data-apps-chrome="sections-trigger"]');
const appSwitcher = () => document.querySelector<HTMLElement>('[aria-label^="Switch app"]')!;

describe.each([
  { width: 360, height: 740 },
  { width: 390, height: 844 },
  // An iPhone's visible area with Safari's toolbars showing.
  { width: 390, height: 664 },
])('/apps/build at $width x $height (phone)', (viewport) => {
  test('🔴 the composer is inside the first screen, and the page does not scroll', async () => {
    await mountPage(viewport);
    const composer = document.querySelector<HTMLElement>('[data-testid="composer"]')!;
    // POSITIVE CONTROL: the composer laid out with a real height.
    expect(box(composer).height).toBeGreaterThan(40);
    expect(box(composer).top).toBeGreaterThanOrEqual(0);
    expect(box(composer).bottom).toBeLessThanOrEqual(viewport.height);
    const s = scroller();
    expect(s.scrollHeight, 'the page scrolls on first load').toBeLessThanOrEqual(s.clientHeight);
    // The chat takes the rest of the screen: its pane ends at the container's 16px bottom pad.
    expect(viewport.height - box(pane('chat')!).bottom).toBeLessThanOrEqual(17);
    expect(box(pane('chat')!).height).toBeGreaterThan(viewport.height / 2);
  });

  test('🔴 one header row: the title (the section switcher) left, the app switcher right; no subtitle', async () => {
    await mountPage(viewport);
    const title = titleTrigger();
    expect(title, 'the title is not the section switcher').not.toBeNull();
    const t = box(title!);
    const a = box(appSwitcher());
    expect(Math.abs((t.top + t.bottom) / 2 - (a.top + a.bottom) / 2)).toBeLessThanOrEqual(8);
    expect(t.right).toBeLessThanOrEqual(a.left);
    expect(a.right).toBeLessThanOrEqual(viewport.width);
    // Both above the chat, on 44px targets.
    expect(a.bottom).toBeLessThanOrEqual(box(pane('chat')!).top);
    expect(t.height).toBeGreaterThanOrEqual(44);
    expect(a.height).toBeGreaterThanOrEqual(44);
    const subtitle = [...document.querySelectorAll('p')].find((p) =>
      p.textContent?.startsWith('Describe an app')
    );
    // Positive control for the hidden reading: it is in the DOM (desktop shows it).
    expect(subtitle).toBeDefined();
    expect(getComputedStyle(subtitle!).display).toBe('none');
  });
});

describe('/apps/build — the app list is reached through the app switcher', () => {
  // The page's half (no "My builds" header button; the href handed to the workspace) is pinned in
  // `build-page-views.browser.test.tsx`.
  test('🔴 the switcher lists "All builds", linking the list view', async () => {
    await mountPage({ width: 390, height: 844 });

    appSwitcher().click();
    await vi.waitFor(() => expect(document.querySelector('[role="dialog"]')).not.toBeNull());
    await nextLayout();
    const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
    const allBuilds = [...dialog.querySelectorAll<HTMLAnchorElement>('a')].find(
      (a) => a.textContent?.trim() === 'All builds'
    );
    expect(allBuilds, 'the switcher has no All builds link').toBeDefined();
    expect(allBuilds!.getAttribute('href')).toBe('/apps/build?view=apps');
    // The New app item is still first, and the link is a 44px target inside the window.
    expect(dialog.querySelector('button')?.textContent).toContain('New app');
    expect(box(allBuilds!).height).toBeGreaterThanOrEqual(44);
    await vi.waitFor(() => expect(box(dialog).right).toBeLessThanOrEqual(390));
  });
});

describe('/apps/build at 1440 x 900 (desktop)', () => {
  test('the rail, then the title switcher and the app switcher on one row, then the chat on screen', async () => {
    await mountPage({ width: 1440, height: 900 });
    const rail = document.querySelector<HTMLElement>('[data-apps-chrome="rail"]')!;
    expect(getComputedStyle(rail).display).toBe('block');
    const t = box(titleTrigger()!);
    const a = box(appSwitcher());
    // One row: the switcher is centred on the title + subtitle block, so it overlaps the title.
    expect(a.top < t.bottom && t.top < a.bottom).toBe(true);
    expect(t.right).toBeLessThanOrEqual(a.left);
    expect(box(rail).right).toBeLessThan(t.left);
    expect(box(pane('chat')!).bottom).toBeLessThanOrEqual(900);
    expect(scroller().scrollHeight).toBeLessThanOrEqual(scroller().clientHeight);
    // The subtitle shows at desktop widths.
    const subtitle = [...document.querySelectorAll('p')].find((p) =>
      p.textContent?.startsWith('Describe an app')
    );
    expect(getComputedStyle(subtitle!).display).not.toBe('none');
  });
});

/**
 * 🔴 `/apps/build` ON A PHONE, WITH A PREVIEW: THE APP GETS THE SCREEN, AND NOTHING PAINTS OVER IT.
 *
 * The page host never shrinks below `FILL_MIN_HEIGHT_PX`, so the frame region must contain its
 * overflow, or the host paints over the siblings after it.
 *
 * The pane here is the real preview over the real page host; see the `DevTunnelBlockHost`
 * stand-in at the top of this file for the one part that is not.
 */
const appColumn = () => document.querySelector<HTMLElement>('[data-testid="app-page-content"]');
const chromeBar = () => document.querySelector<HTMLElement>('[data-testid="app-block-chrome"]')!;

async function startPagePreview() {
  await m.tools!.start_preview.execute({ public_key: KEY, block_id: 'avatar-to-3d' }, ctx);
  await vi.waitFor(() => expect(pane('preview')).not.toBeNull());
  await vi.waitFor(() => expect(appColumn()).not.toBeNull());
  await nextLayout();
  await nextLayout();
}

const describeEl = (el: Element) =>
  `<${el.localName}${
    el.getAttribute('data-testid') ? ` data-testid="${el.getAttribute('data-testid')}"` : ''
  } class="${(el.getAttribute('class') ?? '').slice(0, 60)}">`;

/**
 * Every row of the card that overlaps the app's column: the siblings of the column and of each of
 * its ancestors up to the card. A row that sits above or below it touches no pixel of it.
 */
function rowsOverFrame(): string[] {
  const card = pane('preview')!;
  const f = box(appColumn()!);
  const hits: string[] = [];
  for (let el: HTMLElement = appColumn()!; el !== card; el = el.parentElement!) {
    for (const sibling of el.parentElement!.children) {
      if (sibling === el) continue;
      const b = box(sibling);
      if (b.width === 0 || b.height === 0) continue;
      const overlaps =
        b.top < f.bottom - 0.5 && f.top < b.bottom - 0.5 && b.left < f.right && f.left < b.right;
      if (overlaps)
        hits.push(
          `${describeEl(sibling)} at y=${b.top}..${b.bottom} over a frame at ${f.top}..${f.bottom}`
        );
    }
  }
  return hits;
}

/** The page's own rows: above the app (subnav bottom to the app column) and below it, in the card. */
function pageRows() {
  const subnav = box(document.querySelector('[data-subnav]')!);
  const column = box(appColumn()!);
  const card = box(pane('preview')!);
  return {
    above: Math.round(column.top - subnav.bottom),
    below: Math.round(card.bottom - column.bottom),
    app: Math.round(column.height),
  };
}

/** The button whose accessible name starts with `name`, inside `within`. */
const buttonNamed = (within: ParentNode, name: string) =>
  within.querySelector<HTMLElement>(`button[aria-label^="${name}"]`);

describe.each([
  // The reported screenshot: 360px wide, ~620px of page under Brave's toolbars.
  { width: 360, height: 620 },
  { width: 360, height: 740 },
  { width: 412, height: 915 },
])('/apps/build at $width x $height (phone), on the Preview tab', (viewport) => {
  test('🔴 the app ends inside its card, and no row of the card paints over it', async () => {
    await mountPage(viewport);
    await startPagePreview();
    expect(shown(pane('preview')), 'the Preview tab is not the one shown').toBe(true);
    const card = box(pane('preview')!);
    const column = box(appColumn()!);
    // POSITIVE CONTROL: the app's column laid out, with a real height, inside the window.
    expect(column.height).toBeGreaterThan(200);

    expect(
      column.bottom,
      `the app's column ends at y=${column.bottom}, below its card's bottom at y=${card.bottom}`
    ).toBeLessThanOrEqual(card.bottom);
    expect(rowsOverFrame()).toEqual([]);
    expect(card.bottom).toBeLessThanOrEqual(viewport.height);
    expect(scroller().scrollHeight, 'the page scrolls').toBeLessThanOrEqual(
      scroller().clientHeight
    );

    // NEGATIVE CONTROL: the same check sees a row pulled over the app.
    chromeBar().style.marginBottom = '-24px';
    await nextLayout();
    expect(rowsOverFrame()).not.toEqual([]);
  });

  test('🔴 the app takes all but one toolbar row of the card, and the page rows above it stay in budget', async () => {
    await mountPage(viewport);
    await startPagePreview();
    const rows = pageRows();
    // Header row, gap and the app's chrome bar: one row each. 130px leaves slack for font rounding.
    expect(rows.above, JSON.stringify(rows)).toBeLessThanOrEqual(130);
    // Nothing under the app but the card's own border.
    expect(rows.below, JSON.stringify(rows)).toBeLessThanOrEqual(2);
    // The toolbar is ONE row: the chrome bar holds the preview's controls.
    const bar = chromeBar();
    const controls = ['About the preview', 'Reload preview', 'App activity'].map((name) =>
      buttonNamed(bar, name)
    );
    expectTapTargets(controls, 3);
    for (const control of controls) {
      const c = box(control!);
      expect(c.top).toBeGreaterThanOrEqual(box(bar).top);
      expect(c.bottom).toBeLessThanOrEqual(box(bar).bottom);
    }
  });

  test('🔴 one header row: the title, Chat | Preview and the app switcher, on 44px targets', async () => {
    await mountPage(viewport);
    await startPagePreview();
    const t = box(titleTrigger()!);
    const tabsBox = box(tabs()!);
    const a = box(appSwitcher());
    const centre = (b: ReturnType<typeof box>) => (b.top + b.bottom) / 2;
    expect(Math.abs(centre(t) - centre(tabsBox))).toBeLessThanOrEqual(8);
    expect(Math.abs(centre(a) - centre(tabsBox))).toBeLessThanOrEqual(8);
    expect(t.right).toBeLessThanOrEqual(tabsBox.left);
    expect(tabsBox.right).toBeLessThanOrEqual(a.left);
    expect(a.right).toBeLessThanOrEqual(viewport.width);
    expect(a.bottom).toBeLessThanOrEqual(box(pane('preview')!).top);
    expectTapTargets(
      [
        titleTrigger(),
        ...document.querySelectorAll<HTMLElement>('.mantine-SegmentedControl-label'),
        appSwitcher(),
      ],
      4
    );
    // The chip shows the name and a status dot; the status in words is in its accessible name.
    expect(appSwitcher().getAttribute('aria-label')).toBe('Switch app: avatar-to-3d, Running');
    expect(shown(document.querySelector('[data-testid="app-switcher-status-dot"]'))).toBe(true);
  });

  test('🔴 on the Chat tab, the composer is on the first screen and the chat takes the rest', async () => {
    await mountPage(viewport);
    await startPagePreview();
    clickTab('Chat');
    await nextLayout();
    expect(shown(pane('chat'))).toBe(true);
    const composer = document.querySelector<HTMLElement>('[data-testid="composer"]')!;
    expect(box(composer).height).toBeGreaterThan(40);
    expect(box(composer).bottom).toBeLessThanOrEqual(viewport.height);
    expect(viewport.height - box(pane('chat')!).bottom).toBeLessThanOrEqual(17);
    expect(scroller().scrollHeight).toBeLessThanOrEqual(scroller().clientHeight);
  });
});

describe('/apps/build at 1440 x 900 (desktop), with a preview', () => {
  test('the chat and the app sit side by side; the app ends inside its card with nothing over it', async () => {
    const viewport = { width: 1440, height: 900 };
    await mountPage(viewport);
    await startPagePreview();
    expect(shown(tabs())).toBe(false);
    expect(shown(pane('chat'))).toBe(true);
    expect(shown(pane('preview'))).toBe(true);
    const card = box(pane('preview')!);
    const column = box(appColumn()!);
    expect(column.bottom).toBeLessThanOrEqual(card.bottom);
    expect(rowsOverFrame()).toEqual([]);
    expect(pageRows().below).toBeLessThanOrEqual(2);
    expect(card.bottom).toBeLessThanOrEqual(viewport.height);
    expect(scroller().scrollHeight).toBeLessThanOrEqual(scroller().clientHeight);
    // The preview's controls are in the app's chrome bar here too.
    for (const name of ['About the preview', 'Reload preview', 'App activity'])
      expect(buttonNamed(chromeBar(), name), name).not.toBeNull();
    // The switcher keeps its status line on a wide screen.
    expect(appSwitcher().textContent).toContain('Running');
    expect(shown(document.querySelector('[data-testid="app-switcher-status-dot"]'))).toBe(false);
  });
});

/**
 * 🔴 WHERE THE PAGE HOST'S FLOOR STILL BINDS: a phone in landscape. The host never shrinks below
 * `FILL_MIN_HEIGHT_PX`, which is taller than the card a 360px-high window leaves it, so the app is
 * taller than its card. It must scroll inside the card's frame region (its end reachable, nothing
 * painted outside the card).
 */
describe('/apps/build at 640 x 360 (a phone in landscape), on the Preview tab', () => {
  test('the app, taller than its card, scrolls to its end inside the card', async () => {
    const viewport = { width: 640, height: 360 };
    await mountPage(viewport);
    await startPagePreview();
    const card = box(pane('preview')!);
    const region = document.querySelector<HTMLElement>('[data-testid="preview-frame-region"]')!;
    const host = document.querySelector<HTMLElement>('[data-testid="app-page-frame"]')!;
    // POSITIVE CONTROL: the floor binds here, so the host is taller than the region it sits in.
    expect(box(host).height).toBeGreaterThan(box(region).height);
    expect(box(region).bottom).toBeLessThanOrEqual(card.bottom);

    region.scrollTop = region.scrollHeight;
    await nextLayout();
    expect(
      box(host).bottom,
      `scrolled to its end, the app ends at y=${box(host).bottom}, outside its card (y=${
        card.bottom
      })`
    ).toBeLessThanOrEqual(card.bottom + 0.5);
  });
});

/**
 * 🔴 "TELL THE ASSISTANT" ON A PHONE: the message box is docked under the preview, so telling the
 * assistant from the Preview tab keeps the user on the preview, with the activity in the docked box
 * and the box focused.
 */
describe('/apps/build at 360 x 740 (phone): Tell the assistant from the Preview tab', () => {
  test('stays on Preview, puts the activity in the docked message box and focuses it', async () => {
    const viewport = { width: 360, height: 740 };
    await mountPage(viewport);
    await startPagePreview();
    expect(shown(pane('preview')), 'the Preview tab is not the one shown').toBe(true);

    const badge = buttonNamed(chromeBar(), 'App activity: 0 generations');
    expect(badge, 'the activity has not been read').not.toBeNull();
    badge!.click();
    const tell = await vi.waitFor(() => {
      const button = [...document.querySelectorAll<HTMLButtonElement>('button')].find(
        (b) => b.textContent === 'Tell the assistant'
      );
      expect(button?.disabled).toBe(false);
      return button!;
    });
    // Pressed where it shows: the docked chat is not over it.
    const at = box(tell);
    expect(
      document.elementFromPoint(at.left + at.width / 2, at.top + at.height / 2)?.closest('button')
    ).toBe(tell);
    tell.click();

    const composer = document.querySelector<HTMLTextAreaElement>('[data-testid="composer"]')!;
    await vi.waitFor(() => expect(composer.value).toContain('0 generations'));
    const checked = document.querySelector<HTMLInputElement>(
      '.mantine-SegmentedControl-root input:checked'
    );
    expect(checked?.value, 'the user was moved off the preview').toBe('preview');
    expect(shown(pane('preview'))).toBe(true);
    expect(pane('chat')!.getAttribute('data-docked')).toBe('collapsed');
    // Past Mantine's 10ms focus return, with room to spare: focus stays in the message box.
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(document.activeElement, 'the message box does not have focus').toBe(composer);
  });
});
