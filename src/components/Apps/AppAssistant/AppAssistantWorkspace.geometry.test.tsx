import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { MantineThemeProvider } from '@mantine/core';
import Router from 'next/router';
import { DialogProvider } from '~/components/Dialog/DialogProvider';
import { dialogStore } from '~/components/Dialog/dialogStore';
import type { ChatTool } from '@civitai/components-chat/civitai-chat';
import type * as TrpcMod from '~/utils/trpc';
import type * as TokenMod from '~/components/Apps/AppAssistant/assistantToken';
import type * as FeatureFlagsMod from '~/providers/FeatureFlagsProvider';
import { visibleAppsSections } from '~/components/Apps/apps-sections';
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
  }) => {
    m.tools = props.tools;
    m.beforeToolCall = props.beforeToolCall;
    // A chat that takes no message, with something typed in its box.
    props.chatRef.current = {
      send: vi.fn(),
      compose: vi.fn(),
      draft: 'my words',
      dictating: false,
    };
    // The real chat keeps its composer at the bottom of the box it is given (the greeting and the
    // thread scroll inside it), so a stand-in composer pinned there is what "the composer is on
    // screen" is measured against.
    return (
      <div data-testid="chat" className="flex min-h-0 flex-1 flex-col">
        <div className="min-h-0 flex-1" />
        <textarea data-testid="composer" aria-label="Message" className="h-14 shrink-0" />
      </div>
    );
  },
}));
vi.mock('~/components/Apps/AppAssistant/AppAssistantPreview', () => ({
  AppAssistantPreview: () => <div data-testid="preview" className="h-full" />,
}));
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
  }),
}));

// The build page around the workspace (`/apps/build` below): the viewer, its flags, and the
// sections the layout's switcher lists. The page's server half and its other views are not
// what is measured here.
vi.mock('~/hooks/useCurrentUser', () => ({
  useCurrentUser: () => ({ id: 7, username: 'Zacx', isModerator: false }),
}));
vi.mock('~/providers/FeatureFlagsProvider', async (importOriginal) => ({
  ...(await importOriginal<typeof FeatureFlagsMod>()),
  useFeatureFlags: () => ({ appBlocksAuthor: true }),
}));
vi.mock('~/components/Meta/Meta', () => ({ Meta: () => null }));
vi.mock('~/server/utils/server-side-helpers', () => ({
  createServerSideProps: () => async () => ({ props: {} }),
}));
vi.mock('~/components/AppLayout/AppLayout', () => ({
  AppLayout: ({ children }: { children: ReactNode }) => children,
}));
vi.mock('~/components/Apps/AppsBuildBody', () => ({
  AppsBuildBody: () => <div data-testid="build-body" />,
  AppsBuildRequestView: () => <div data-testid="request-view" />,
}));
vi.mock('~/components/Apps/useAppsNavSections', () => ({
  useAppsNavSections: () =>
    visibleAppsSections(
      {
        hasInstalls: true,
        hasActivity: true,
        hasSubmissions: true,
        hasApprovedApps: true,
        isReviewer: false,
        hasEditableApps: true,
        hasPendingInvites: true,
      },
      { isAuthor: true, canBuild: true, canSeeStore: true, isSignedIn: true }
    ),
}));

const { AppAssistantWorkspace } = await import('./AppAssistantWorkspace');
const { default: AppsBuildPage } = await import('~/pages/apps/build');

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
    <>
      <AppAssistantWorkspace canPreview sandboxUrl={BASE} />
      <DialogProvider />
    </>,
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

/** Both panes, wherever shown, have height and end inside the window. */
function expectPanesOnScreen(viewport: { height: number }) {
  for (const el of [pane('chat'), pane('preview')]) {
    if (!shown(el)) continue;
    expect(box(el!).height).toBeGreaterThan(200);
    expect(box(el!).bottom).toBeLessThanOrEqual(viewport.height);
  }
}

beforeEach(() => {
  m.tools = null;
  m.beforeToolCall = null;
  m.list = [];
  m.state = 'running';
});

// Each test renders its own DialogProvider; the store is global, so empty it between tests.
afterEach(() => dialogStore.closeAll());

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

  test('a started preview brings the switch on Preview; Chat and Preview then switch, one pane at a time, on 44 px targets', async () => {
    await mount(viewport);
    await createApp();
    await startPreview();
    expect(shown(tabs())).toBe(true);
    expect(shown(pane('chat'))).toBe(false);
    expect(shown(pane('preview'))).toBe(true);

    clickTab('Chat');
    await nextLayout();
    expect(shown(pane('chat'))).toBe(true);
    expect(shown(pane('preview'))).toBe(false);

    clickTab('Preview');
    await nextLayout();
    expect(shown(pane('chat'))).toBe(false);
    expect(shown(pane('preview'))).toBe(true);

    expectPanesOnScreen(viewport);
    expectTapTargets(
      [
        ...document.querySelectorAll<HTMLElement>('.mantine-SegmentedControl-label'),
        document.querySelector<HTMLElement>('[aria-label^="Switch app"]'),
      ],
      3
    );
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
        <MantineThemeProvider theme={siteTheme}>
          <>
            <AppAssistantWorkspace canPreview sandboxUrl={BASE} />
            <DialogProvider />
          </>
        </MantineThemeProvider>,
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
 * 🔴 `/apps/build` ON A PHONE: THE CHAT IS ON SCREEN WITHOUT SCROLLING (mobile app-assistant
 * layout pass). The page used to stack an "App sections" button, the title, a subtitle beside a
 * "My builds" button, then the app switcher above the chat, which held a 32rem floor — so on a
 * phone the composer sat below the fold. Now the title is the section switcher, the app switcher
 * shares its row, the subtitle is hidden, and the chat fills what is left.
 *
 * The real page under the site's shell: a `--header-height` header and the real `.scroll-area`
 * scroller holding a sticky subnav. Stand-ins, named so the scope is plain: the header and the
 * subnav are empty boxes of the live heights (60px; 48px + its 12px margin), and the chat is the
 * mock above, whose composer sits at the bottom of the chat box as the real one does.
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

const PAGE_PROPS = {
  mode: 'assistant' as const,
  canPreview: true,
  sandboxUrl: BASE,
  subagents: false,
  remoteRunner: false,
  hibernate: false,
};

async function mountPage(viewport: { width: number; height: number }) {
  // One app of the viewer's, as in the reported screenshot, so the app switcher renders on any
  // revision of the page (it used to show only once there was an app to switch to).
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
        <AppsBuildPage {...PAGE_PROPS} />
      </SiteShell>
      <DialogProvider />
    </>,
    viewport
  );
  expect(observed).toEqual(viewport);
  // The workspace chunk loads through `next/dynamic`; the chat pane is the ready signal.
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
  test('🔴 no standalone "My builds" button; the switcher lists "All builds", linking the list view', async () => {
    await mountPage({ width: 390, height: 844 });
    expect(
      [...document.querySelectorAll('a, button')].filter((el) =>
        /My builds/.test(el.textContent ?? '')
      ),
      'a standalone My builds control is still rendered'
    ).toHaveLength(0);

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
