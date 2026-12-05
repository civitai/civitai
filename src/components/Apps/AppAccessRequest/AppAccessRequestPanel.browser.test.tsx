import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
// The real Mantine cascade, in the app's layer order, for the card's width checks at the end
// (the `component` tier loads no stylesheet). Those checks assert it loaded before measuring.
// `test/` lives outside `src`, so the `~` alias doesn't reach it — relative imports.
import '../../../../test/cascade-layer-order.css';
import '@mantine/core/styles.layer.css';
import '~/styles/globals.css';
import { renderWithProviders } from '../../../../test/component-setup';
import { makeTrpcProxy } from '../../../../test/trpcProxyStub';
import type * as TrpcMod from '~/utils/trpc';
import type * as RequireLoginMod from '~/components/Login/requireLogin';
import type * as ToursProviderMod from '~/components/Tours/ToursProvider';

/**
 * "Request access" on the `/apps/build` pitch, through the REAL panel and its REAL inline form:
 * the big Request access button opens the form in place (sending nothing), one Submit then sends
 * a request (the answer is optional), the form validates against the server's own
 * schema, a request the server approved on the spot reloads the page into the build surface (or,
 * sent here from an `/apps` page, navigates back to it), and
 * the viewer sees what became of their request — including that an approval is real: the approved
 * state links to a full load of `/apps/build`, where the assistant is chosen server-side.
 */

type Request = {
  id: number;
  status: 'pending' | 'approved' | 'declined';
  whatToBuild: string;
  createdAt: Date;
  reviewedAt: Date | null;
};

const mocks = vi.hoisted(() => ({
  user: { id: 42, username: 'lena_paints', isModerator: false } as null | {
    id: number;
    username: string;
    isModerator: boolean;
  },
  /** `undefined` = `getMine` has not answered yet; `null` = never asked. */
  request: null as undefined | null | Request,
  submitted: [] as unknown[],
  /** What the server makes of a submit: pending (manual queue) or approved (auto-approval). */
  submitResult: 'pending' as 'pending' | 'approved',
  invalidated: [] as string[],
  submitPending: false,
  submitError: null as null | { message: string },
  requireLogin: vi.fn(),
  openLoginHere: vi.fn(),
  onRequest: vi.fn(),
  /** The full page load the panel makes to a valid `returnTo` after an instant approval. */
  navigate: vi.fn(),
  sessionStatus: 'authenticated' as 'authenticated' | 'unauthenticated' | 'loading',
}));

vi.mock('~/providers/SessionProvider', () => ({
  useSession: () => ({ data: undefined, status: mocks.sessionStatus, update: async () => null }),
}));

vi.mock('~/hooks/useCurrentUser', () => ({ useCurrentUser: () => mocks.user }));
vi.mock('~/components/Login/requireLogin', async (importOriginal) => ({
  ...(await importOriginal<typeof RequireLoginMod>()),
  requireLogin: mocks.requireLogin,
  openLoginHere: mocks.openLoginHere,
}));
vi.mock('~/components/Tours/ToursProvider', async (importOriginal) => ({
  ...(await importOriginal<typeof ToursProviderMod>()),
  useTourContext: () => ({ running: false, activeTour: null, pauseTour: () => undefined }),
}));
vi.mock('~/utils/trpc', async (importOriginal) => ({
  ...(await importOriginal<typeof TrpcMod>()),
  trpc: makeTrpcProxy(
    {
      'appAccessRequest.getMine': {
        useQuery: () => ({ data: mocks.request, isLoading: false }),
      },
      'appAccessRequest.submit': {
        useMutation: (opts?: { onSuccess?: (row: unknown) => unknown }) => ({
          mutate: (input: unknown) => {
            mocks.submitted.push(input);
            void opts?.onSuccess?.({ id: 501, status: mocks.submitResult });
          },
          isPending: mocks.submitPending,
          error: mocks.submitError,
        }),
      },
    },
    {
      // A stable spy: the proxy's default `useUtils` mints a fresh one per read.
      useUtils: () => ({
        appAccessRequest: {
          getMine: { invalidate: async () => void mocks.invalidated.push('getMine') },
        },
      }),
    }
  ),
}));

const { AppAccessRequestPanel } = await import('./AppAccessRequestPanel');
// The pages-router is stubbed by `test/component-setup` as ONE shared object, and that module-level
// mock wins over a per-file `vi.mock('next/router')` — so the deep-link cases drive that object.
const { useRouter } = await import('next/router');
const router = useRouter() as unknown as {
  query: Record<string, string>;
  asPath: string;
  pathname: string;
  replace: ReturnType<typeof vi.fn>;
  reload: ReturnType<typeof vi.fn>;
};

const IDEA = 'A sketchbook app that turns my rough line art into a coloured comic panel.';
const PENDING: Request = {
  id: 77,
  status: 'pending',
  whatToBuild: 'A recipe card maker that illustrates each step with a generated image.',
  createdAt: new Date('2026-10-20T09:00:00Z'),
  reviewedAt: null,
};

const ui = () => <AppAccessRequestPanel onRequest={mocks.onRequest} navigate={mocks.navigate} />;
const render = () => renderWithProviders(ui());

const whatToBuild = () => page.getByTestId('app-access-what-to-build');
const form = () => page.getByTestId('app-access-request-form');
/** Whether the form's text box holds focus — what opening the form does. */
const textBoxFocused = () => document.activeElement?.id === 'app-access-what-to-build';
/** The big call to action (also the signed-out button). Literal on purpose: a rename must fail here. */
const bigButton = () => page.getByTestId('app-access-request-button');
const submitButton = () => page.getByRole('button', { name: 'Submit request' });
/** Click the big button and wait for the form it gives way to. */
async function openForm() {
  await bigButton().click();
  await expect.element(whatToBuild()).toBeInTheDocument();
}

beforeEach(() => {
  mocks.user = { id: 42, username: 'lena_paints', isModerator: false };
  mocks.request = null;
  mocks.submitted = [];
  mocks.submitResult = 'pending';
  mocks.invalidated = [];
  mocks.submitPending = false;
  mocks.submitError = null;
  mocks.requireLogin.mockReset();
  mocks.openLoginHere.mockReset();
  mocks.onRequest.mockReset();
  mocks.navigate.mockReset();
  router.query = {};
  router.asPath = '/apps/build';
  router.pathname = '/apps/build';
  router.replace.mockClear();
  router.reload.mockClear();
  mocks.sessionStatus = 'authenticated';
  (document.activeElement as HTMLElement | null)?.blur?.();
});

describe('AppAccessRequestPanel — a first request', () => {
  test('🔴 the big button opens the form in place, focused, and SENDS NOTHING', async () => {
    render();
    await expect.element(bigButton()).toHaveTextContent('Request access');
    // Before the click: the big button only — no form on the page.
    expect(form().elements()).toHaveLength(0);

    await bigButton().click();
    await expect.element(whatToBuild()).toBeInTheDocument();
    // It gave way to the form: the big button is gone, the text box holds focus.
    expect(bigButton().elements()).toHaveLength(0);
    await vi.waitFor(() => expect(textBoxFocused()).toBe(true));
    // An example to start from, not a requirement.
    expect(whatToBuild().element().getAttribute('placeholder')).toMatch(/^e\.g\. /);
    // Opening is not requesting: nothing sent, the request tracking has not fired.
    expect(mocks.submitted).toEqual([]);
    expect(mocks.onRequest).not.toHaveBeenCalled();
  });

  test('🔴 ONE Submit sends a request: the answer is optional and an empty box is sent as empty', async () => {
    render();
    await openForm();
    await expect.element(whatToBuild()).toHaveValue('');
    await submitButton().click();

    await vi.waitFor(() => expect(mocks.submitted).toHaveLength(1));
    expect(mocks.submitted[0]).toEqual({ whatToBuild: '' });
    expect(mocks.onRequest).toHaveBeenCalledTimes(1);
  });

  test('what the person writes is sent, short answers included', async () => {
    render();
    await openForm();
    await userEvent.fill(whatToBuild().element() as HTMLElement, IDEA);
    await submitButton().click();
    await vi.waitFor(() => expect(mocks.submitted).toEqual([{ whatToBuild: IDEA }]));

    await userEvent.fill(whatToBuild().element() as HTMLElement, 'a game');
    await submitButton().click();
    await vi.waitFor(() => expect(mocks.submitted).toHaveLength(2));
    expect(mocks.submitted[1]).toEqual({ whatToBuild: 'a game' });
  });

  test('🔴 approved on the spot: the page RELOADS into the build surface', async () => {
    mocks.submitResult = 'approved';
    render();
    await openForm();
    await submitButton().click();
    await vi.waitFor(() => expect(router.reload).toHaveBeenCalledTimes(1));
    expect(mocks.navigate).not.toHaveBeenCalled();
  });

  /**
   * Sent here from an `/apps` page they could not see (`resolveStorePageGate`): an instant
   * approval takes them BACK there with a full page load, so the page's `getServerSideProps`
   * runs again with the session that now holds the grant.
   */
  test('🔴 approved on the spot with a returnTo: a full navigation back to it, no reload', async () => {
    mocks.submitResult = 'approved';
    router.query = { returnTo: '/apps/run/sketch-pad?from=share' };
    render();
    await openForm();
    await submitButton().click();
    await vi.waitFor(() =>
      expect(mocks.navigate.mock.calls).toEqual([['/apps/run/sketch-pad?from=share']])
    );
    expect(router.reload).not.toHaveBeenCalled();
  });

  test('🔴 approved with a returnTo that is not an /apps path: reloads, never follows it', async () => {
    // The full accept/reject table is `safeAppsReturnTo`'s own test; this pins that the panel
    // reads it through that check.
    mocks.submitResult = 'approved';
    router.query = { returnTo: '//evil.example/apps' };
    render();
    await openForm();
    await submitButton().click();
    await vi.waitFor(() => expect(router.reload).toHaveBeenCalledTimes(1));
    expect(mocks.navigate).not.toHaveBeenCalled();
  });

  test('🔴 left pending: no reload; the status query is refetched so the panel shows it', async () => {
    mocks.submitResult = 'pending';
    router.query = { returnTo: '/apps/store' };
    render();
    await openForm();
    await submitButton().click();
    await vi.waitFor(() => expect(mocks.invalidated).toEqual(['getMine']));
    expect(router.reload).not.toHaveBeenCalled();
    expect(mocks.navigate).not.toHaveBeenCalled();
  });

  test('while sending, the button is busy; a server refusal is shown in the form', async () => {
    mocks.submitPending = true;
    mocks.submitError = { message: 'Your request is waiting for review.' };
    render();
    await openForm();
    await expect
      .element(page.getByTestId('app-access-request-submit'))
      .toHaveAttribute('data-loading', 'true');
    await expect
      .element(page.getByTestId('app-access-submit-error'))
      .toHaveTextContent('Your request is waiting for review.');
  });
});

describe('AppAccessRequestPanel — the viewer’s request status', () => {
  test('🔴 pending: shows the status and offers no form — one open request at a time', async () => {
    mocks.request = PENDING;
    render();
    const status = page.getByTestId('app-access-request-status');
    await expect.element(status).toHaveAttribute('data-status', 'pending');
    await expect.element(page.getByText('Pending review', { exact: true })).toBeInTheDocument();
    await expect
      .element(page.getByText('A moderator will review your request.'))
      .toBeInTheDocument();
    // Neither the big button nor the form: there is nothing to request while one is open.
    expect(page.getByRole('button').elements()).toHaveLength(0);
    expect(bigButton().elements()).toHaveLength(0);
    expect(form().elements()).toHaveLength(0);
  });

  test('🔴 approved: says access is on, and links to a FULL load of /apps/build', async () => {
    mocks.request = {
      ...PENDING,
      status: 'approved',
      reviewedAt: new Date('2026-10-22T10:00:00Z'),
    };
    render();
    await expect.element(page.getByText('Approved', { exact: true })).toBeInTheDocument();
    await expect
      .element(
        page.getByText('You can build apps now. Reload this page and the App Assistant opens here.')
      )
      .toBeInTheDocument();
    const open = page.getByTestId('app-access-request-open-assistant');
    // A plain anchor (a full navigation), not a Next <Link>: the assistant view is decided by
    // getServerSideProps from the refreshed session, which a client transition would not re-run
    // with fresh flags.
    await expect.element(open).toHaveAttribute('href', '/apps/build');
    expect(page.getByRole('button', { name: /Request access/ }).elements()).toHaveLength(0);
    expect(form().elements()).toHaveLength(0);
  });

  test('declined: says so, and a new request starts from an EMPTY form, one click', async () => {
    mocks.request = {
      ...PENDING,
      status: 'declined',
      reviewedAt: new Date('2026-10-22T10:00:00Z'),
    };
    render();
    await expect.element(page.getByText('Not approved', { exact: true })).toBeInTheDocument();
    // As before the big-button redesign: the form is already open, no big button in front of
    // it, and it does not steal focus on load.
    await expect.element(whatToBuild()).toHaveValue('');
    expect(bigButton().elements()).toHaveLength(0);
    expect(textBoxFocused()).toBe(false);
    await page.getByRole('button', { name: 'Request access again' }).click();
    await vi.waitFor(() => expect(mocks.submitted).toEqual([{ whatToBuild: '' }]));
  });
});

describe('AppAccessRequestPanel — signed out', () => {
  test('🔴 the button goes to sign-in first and sends nothing', async () => {
    mocks.user = null;
    render();
    await page.getByRole('button', { name: 'Request access' }).click();
    // Positive first: the click reached the sign-in flow, so the click's handlers have run.
    expect(mocks.requireLogin).toHaveBeenCalledTimes(1);
    expect(mocks.requireLogin.mock.calls[0][0]).toMatchObject({ reason: 'perform-action' });
    expect(mocks.submitted).toEqual([]);
    expect(form().elements()).toHaveLength(0);
  });
});

describe('AppAccessRequestPanel — the /apps/build?request-access=1 deep link', () => {
  const withParam = (extra: Record<string, string> = {}) => {
    router.query = { 'request-access': '1', ...extra };
    const qs = new URLSearchParams(router.query).toString();
    router.asPath = `/apps/build?${qs}`;
  };
  /** The param was dropped with a shallow replace that kept every other param. */
  const expectParamDropped = (rest: Record<string, string> = {}) => {
    expect(router.replace).toHaveBeenCalledTimes(1);
    expect(router.replace).toHaveBeenCalledWith(
      { pathname: '/apps/build', query: rest },
      undefined,
      { shallow: true }
    );
  };

  test('🔴 an eligible viewer gets the form OPENED and focused, and the param is dropped', async () => {
    withParam();
    render();
    await vi.waitFor(() => expect(textBoxFocused()).toBe(true));
    expect(bigButton().elements()).toHaveLength(0);
    expectParamDropped();
    // Not a click, so nothing is sent and the click's tracking does not fire.
    expect(mocks.submitted).toEqual([]);
    expect(mocks.onRequest).not.toHaveBeenCalled();
  });

  test('other params survive the drop', async () => {
    withParam({ ref: 'cli' });
    render();
    await vi.waitFor(() => expect(router.replace).toHaveBeenCalled());
    expectParamDropped({ ref: 'cli' });
  });

  test('🔴 a PENDING viewer sees their status, no form, and the param is still dropped', async () => {
    mocks.request = PENDING;
    withParam();
    render();
    // Positive control first: the effect ran (it drops the param in the same pass that focuses).
    await vi.waitFor(() => expect(router.replace).toHaveBeenCalled());
    expectParamDropped();
    await expect
      .element(page.getByTestId('app-access-request-status'))
      .toHaveAttribute('data-status', 'pending');
    expect(form().elements()).toHaveLength(0);
    expect(textBoxFocused()).toBe(false);
  });

  test('an APPROVED viewer gets no form either', async () => {
    mocks.request = {
      ...PENDING,
      status: 'approved',
      reviewedAt: new Date('2026-10-22T10:00:00Z'),
    };
    withParam();
    render();
    await vi.waitFor(() => expect(router.replace).toHaveBeenCalled());
    expect(form().elements()).toHaveLength(0);
  });

  test('a DECLINED viewer may ask again, so the form is focused', async () => {
    mocks.request = {
      ...PENDING,
      status: 'declined',
      reviewedAt: new Date('2026-10-22T10:00:00Z'),
    };
    withParam();
    render();
    await vi.waitFor(() => expect(textBoxFocused()).toBe(true));
    expectParamDropped();
  });

  test('🔴 nothing happens until getMine answers — the param waits for the status', async () => {
    mocks.request = undefined;
    withParam();
    const view = await renderWithProviders(ui());
    await expect.element(page.getByTestId('app-access-request-button')).toBeInTheDocument();
    expect(router.replace).not.toHaveBeenCalled();
    expect(textBoxFocused()).toBe(false);

    // Positive control: once getMine answers "never asked", the same mount acts — so what held it
    // back was the missing answer, not a slow or dead effect.
    mocks.request = null;
    await view.rerender(ui());
    await vi.waitFor(() => expect(textBoxFocused()).toBe(true));
    expect(router.replace).toHaveBeenCalledTimes(1);
  });

  test('🔴 signed out: sign-in, returning to the URL WITH the param; nothing sent', async () => {
    mocks.user = null;
    mocks.sessionStatus = 'unauthenticated';
    withParam();
    render();
    await vi.waitFor(() => expect(mocks.openLoginHere).toHaveBeenCalledTimes(1));
    expect(mocks.openLoginHere).toHaveBeenCalledWith(
      'perform-action',
      '/apps/build?request-access=1'
    );
    // Dropped BEFORE sign-in opens, so Back from sign-in does not bounce into it again.
    expectParamDropped();
    expect(router.replace.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.openLoginHere.mock.invocationCallOrder[0]
    );
    expect(mocks.submitted).toEqual([]);
  });

  test('🔴 a still-LOADING session is not a signed-out one: no sign-in, param kept', async () => {
    mocks.user = null;
    mocks.sessionStatus = 'loading';
    withParam();
    render();
    await expect.element(page.getByTestId('app-access-request-button')).toBeInTheDocument();
    expect(mocks.openLoginHere).not.toHaveBeenCalled();
    expect(router.replace).not.toHaveBeenCalled();
  });

  test('without the param, the form stays closed, nothing is focused and the URL is left alone', async () => {
    render();
    await expect.element(page.getByTestId('app-access-request-button')).toBeInTheDocument();
    expect(form().elements()).toHaveLength(0);
    expect(textBoxFocused()).toBe(false);
    expect(router.replace).not.toHaveBeenCalled();
  });
});

/**
 * The request area sits in ONE bordered card in every state, so it reads as a block rather than
 * bare controls on the page background. Asserted structurally: the card element (by test id)
 * CONTAINS the state's controls and its one heading, so a control rendered beside the card fails.
 */
describe('AppAccessRequestPanel — the card around the request area', () => {
  const card = () => page.getByTestId('app-access-request-card');
  const inCard = (el: Element) => card().element().contains(el);

  /** One card, holding exactly one heading. */
  async function expectOneCardWithHeading() {
    await expect.element(card()).toBeInTheDocument();
    expect(card().elements()).toHaveLength(1);
    const headings = card().getByRole('heading').elements();
    expect(headings).toHaveLength(1);
    expect(headings[0].tagName).toBe('H2');
  }

  test('🔴 signed out: the sign-in button is inside the card', async () => {
    mocks.user = null;
    mocks.sessionStatus = 'unauthenticated';
    render();
    await expectOneCardWithHeading();
    expect(inCard(bigButton().element())).toBe(true);
  });

  test('🔴 no request yet: the big Request access button is inside the card', async () => {
    render();
    await expectOneCardWithHeading();
    expect(inCard(bigButton().element())).toBe(true);
  });

  test('🔴 the open form (text box and Submit) is inside the same card', async () => {
    render();
    await openForm();
    await expectOneCardWithHeading();
    expect(inCard(form().element())).toBe(true);
    expect(inCard(whatToBuild().element())).toBe(true);
    expect(inCard(submitButton().element())).toBe(true);
  });

  test('🔴 pending: the status is inside the card', async () => {
    mocks.request = PENDING;
    render();
    await expectOneCardWithHeading();
    const status = page.getByTestId('app-access-request-status');
    await expect.element(status).toHaveAttribute('data-status', 'pending');
    expect(inCard(status.element())).toBe(true);
  });

  test('🔴 approved: the status and its App Assistant link are inside the card', async () => {
    mocks.request = {
      ...PENDING,
      status: 'approved',
      reviewedAt: new Date('2026-10-22T10:00:00Z'),
    };
    render();
    await expectOneCardWithHeading();
    const status = page.getByTestId('app-access-request-status');
    await expect.element(status).toHaveAttribute('data-status', 'approved');
    expect(inCard(status.element())).toBe(true);
    expect(inCard(page.getByTestId('app-access-request-open-assistant').element())).toBe(true);
  });

  test('🔴 declined: the status and the re-request form are inside the card', async () => {
    mocks.request = {
      ...PENDING,
      status: 'declined',
      reviewedAt: new Date('2026-10-22T10:00:00Z'),
    };
    render();
    await expectOneCardWithHeading();
    const status = page.getByTestId('app-access-request-status');
    await expect.element(status).toHaveAttribute('data-status', 'declined');
    expect(inCard(status.element())).toBe(true);
    expect(inCard(form().element())).toBe(true);
    const again = page.getByRole('button', { name: 'Request access again' });
    expect(inCard(again.element())).toBe(true);
  });
});

/**
 * The card on a narrow phone (360x780) in the states whose content can be wide: the open form,
 * a submit error, approved and declined. The button state is measured in
 * `GetStartedBody.geometry.test.tsx`; these states need this file's tRPC stubs, so they are
 * measured here, with the stylesheet imported at the top of this file. Also the approved link's
 * width: full width on a phone, natural width on a laptop, like the big Request access button.
 */
describe('AppAccessRequestPanel — the card at phone and laptop widths', () => {
  const NARROW_PHONE = { width: 360, height: 780 } as const;
  const LAPTOP = { width: 1280, height: 800 } as const;
  let before = { width: 0, height: 0 };

  beforeEach(() => {
    before = { width: window.innerWidth, height: window.innerHeight };
  });
  afterEach(async () => {
    await page.viewport(before.width, before.height);
  });

  const card = () => page.getByTestId('app-access-request-card').element() as HTMLElement;

  async function renderAt(viewport: { width: number; height: number }) {
    await page.viewport(viewport.width, viewport.height);
    expect({ width: window.innerWidth, height: window.innerHeight }).toEqual(viewport);
    render();
    await expect.element(page.getByTestId('app-access-request-card')).toBeInTheDocument();
    // The stylesheet is really applied: without it the card has no border and no padding, and
    // every width below would be about a different layout.
    const s = getComputedStyle(card());
    expect(s.borderTopStyle).toBe('solid');
    expect(parseFloat(s.paddingLeft)).toBeGreaterThan(0);
  }

  /** The card's content box (inside its border and padding): what a full-width child fills. */
  function cardContent() {
    const el = card();
    const s = getComputedStyle(el);
    const left = el.getBoundingClientRect().left + el.clientLeft + parseFloat(s.paddingLeft);
    const width = el.clientWidth - parseFloat(s.paddingLeft) - parseFloat(s.paddingRight);
    return { left, width };
  }

  function expectNoSidewaysOverflow() {
    const el = card();
    expect(el.clientWidth).toBeGreaterThan(200);
    expect(el.scrollWidth).toBeLessThanOrEqual(el.clientWidth);
    expect(el.getBoundingClientRect().right).toBeLessThanOrEqual(NARROW_PHONE.width);
    const doc = document.documentElement;
    expect(doc.scrollWidth).toBeLessThanOrEqual(doc.clientWidth);
  }

  test('🔴 360px, the open form: the text box and Submit fit inside the card', async () => {
    await renderAt(NARROW_PHONE);
    await openForm();
    await userEvent.fill(whatToBuild().element() as HTMLElement, IDEA);
    expectNoSidewaysOverflow();
    const box = whatToBuild().element().getBoundingClientRect();
    expect(box.right).toBeLessThanOrEqual(card().getBoundingClientRect().right);
  });

  test('360px, a submit error: the alert fits inside the card', async () => {
    mocks.submitError = {
      message:
        'Your request is waiting for review. A moderator will look at it soon, so please check back.',
    };
    await renderAt(NARROW_PHONE);
    await openForm();
    await expect.element(page.getByTestId('app-access-submit-error')).toBeVisible();
    expectNoSidewaysOverflow();
  });

  test('🔴 360px, declined: the status and the re-request form fit inside the card', async () => {
    mocks.request = {
      ...PENDING,
      status: 'declined',
      reviewedAt: new Date('2026-10-22T10:00:00Z'),
    };
    await renderAt(NARROW_PHONE);
    await expect.element(whatToBuild()).toBeVisible();
    expectNoSidewaysOverflow();
  });

  const APPROVED: Request = {
    ...PENDING,
    status: 'approved',
    reviewedAt: new Date('2026-10-22T10:00:00Z'),
  };
  const openAssistant = () => page.getByTestId('app-access-request-open-assistant');

  test('🔴 360px, approved: fits, and the App Assistant link fills the card', async () => {
    mocks.request = APPROVED;
    await renderAt(NARROW_PHONE);
    await expect.element(openAssistant()).toBeVisible();
    expectNoSidewaysOverflow();
    const link = openAssistant().element().getBoundingClientRect();
    const content = cardContent();
    expect(link.width).toBeCloseTo(content.width, 0);
    expect(link.left).toBeCloseTo(content.left, 0);
  });

  test('🔴 1280px, approved: the App Assistant link keeps its natural width', async () => {
    mocks.request = APPROVED;
    await renderAt(LAPTOP);
    await expect.element(openAssistant()).toBeVisible();
    const link = openAssistant().element().getBoundingClientRect();
    expect(link.width).toBeGreaterThan(0);
    expect(link.width).toBeLessThan(cardContent().width / 2);
  });
});
