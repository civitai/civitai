import { useQueryClient } from '@tanstack/react-query';
import { Notifications, notifications } from '@mantine/notifications';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
// `test/` lives outside `src`, so the `~` alias doesn't reach it — relative import.
import { renderWithProviders } from '../../../test/component-setup';
import { ScriptedTrpcNetwork } from '../../../test/scriptedTrpcNetwork';
import { DialogProvider } from '~/components/Dialog/DialogProvider';
import { dialogStore } from '~/components/Dialog/dialogStore';
import { openDialog } from '~/components/Dialog/openDialog';
import type { MyQuant } from '~/components/QuantStudio/my-quants';
import { DownloadQuantButton, MyQuantRow } from '~/components/QuantStudio/MyQuantRow';
import { QuantFinishedToasts, QuantTracker } from '~/components/QuantStudio/QuantTracker';
import { SignalProvider } from '~/components/Signals/SignalsProvider';
import { AppProvider } from '~/providers/AppProvider';
import type { UserContentSettings } from '~/server/schema/user.schema';
import type { ServerDomains } from '~/shared/constants/domain.constants';

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

function studioAnswers(answer: () => Response) {
  const realFetch = window.fetch;
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (!url.startsWith('/api/quant-studio/studio/')) return realFetch(input, init);
    return answer();
  });
}

afterEach(() => {
  dialogStore.closeAll();
  notifications.clean();
  vi.unstubAllGlobals();
});

const retry = () => page.getByRole('button', { name: 'Try loading prices again' });

type Balance = { yellow: number; blue: number; green: number };

type Site = { site?: 'green' | 'red'; balance?: Balance };

function renderOnSite(children: ReactNode, { site = 'red', balance }: Site = {}) {
  renderWithProviders(
    <ScriptedTrpcNetwork answer={(path) => (path === 'buzz.getBuzzAccount' ? balance : undefined)}>
      <AppProvider
        seed={1}
        canIndex={false}
        settings={{} as UserContentSettings}
        liveNow={false}
        domain={site}
        host={`civitai.${site === 'green' ? 'com' : 'red'}`}
        serverDomains={
          {
            green: { primary: 'civitai.com', aliases: [] },
            red: { primary: 'civitai.red', aliases: [] },
          } as unknown as ServerDomains
        }
        availableOAuthProviders={[]}
        verifiedBot={null}
        isAuthed
      >
        <SignalProvider>
          <Notifications />
          <DialogProvider />
          {children}
        </SignalProvider>
      </AppProvider>
    </ScriptedTrpcNetwork>,
    { user: { id: 1 }, flags: { buzz: true, canBuyBuzz: true, isGreen: site === 'green' } }
  );
}

function openQuantizeWindow({
  baseModel = 'SDXL 1.0',
  ...site
}: Site & { baseModel?: string } = {}) {
  renderOnSite(null, site);
  openDialog(() => import('~/components/QuantStudio/QuantizeModal'), {
    versionId: 7,
    baseModel,
  });
}

test.each([
  ['SDXL 1.0', ['INT8', 'FP8']],
  ['Pony', ['INT8', 'FP8']],
  ['SD 1.5', ['INT8', 'FP8', 'NVFP4']],
  ['ZImageTurbo', ['INT8', 'FP8', 'NVFP4', 'INT4']],
])('the window offers %s only the formats the apps open', async (baseModel, formats) => {
  studioAnswers(() => json(200, { total: 35 }));
  openQuantizeWindow({ baseModel });

  await expect.element(page.getByText(/Opens in ComfyUI 0\.31 or newer/)).toBeVisible();
  const offered = page.getByRole('radio').elements();
  expect(offered.map((el) => el.getAttribute('aria-label'))).toEqual(formats);
});

describe('quantize window prices', () => {
  test('a price that failed to load can be asked for again without closing the window', async () => {
    let up = false;
    studioAnswers(() =>
      up ? json(200, { total: 35 }) : json(424, { message: 'Could not read this model right now.' })
    );
    openQuantizeWindow();

    await expect.element(retry()).toBeVisible();
    up = true;
    await userEvent.click(retry());

    await expect.element(page.getByText('For RTX 40 series and newer.')).toBeVisible();
    await expect.element(retry()).not.toBeInTheDocument();
    // Waits: the button also goes away while the prices are loading.
    await vi.waitFor(() =>
      expect(page.getByText('35').elements().length).toBeGreaterThanOrEqual(2)
    );
  });

  test('a refusal shows its reason and offers no retry', async () => {
    studioAnswers(() => json(403, { message: "This model can't be converted." }));
    openQuantizeWindow();

    await expect.element(page.getByText("This model can't be converted.").first()).toBeVisible();
    await expect.element(retry()).not.toBeInTheDocument();
  });
});

// Quants are paid in Yellow or Blue on every domain, never Green: #12396, #13125.
describe('quantize window payment', () => {
  const PRICE = 35;
  const makeCopy = () => page.getByRole('button', { name: /Make a copy/ });
  const greenNote = () => page.getByText(/Green Buzz can't be used here/);

  /** Prices every format and records the paid submits. */
  function studioTakesOrders() {
    const orders: string[] = [];
    const realFetch = window.fetch;
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (!url.startsWith('/api/quant-studio/studio/')) return realFetch(input, init);
      if (url.includes('quote')) return json(200, { total: PRICE });
      if (init?.method === 'POST') orders.push(url);
      return json(200, { workflowId: 'wf-1' });
    });
    return orders;
  }

  test.each([
    ['Yellow', { yellow: PRICE, blue: 0, green: 0 }],
    ['Blue', { yellow: 0, blue: PRICE, green: 0 }],
  ])('on the green site, enough %s Buzz alone pays for a copy', async (_, balance) => {
    const orders = studioTakesOrders();
    openQuantizeWindow({ site: 'green', balance });

    await expect.element(makeCopy()).toBeEnabled();
    await userEvent.click(makeCopy());

    await vi.waitFor(() => expect(orders).toHaveLength(1));
    await expect.element(page.getByText('Buy Buzz')).not.toBeInTheDocument();
  });

  test('on the green site, Green Buzz alone is refused, and no Green Buzz is offered', async () => {
    const orders = studioTakesOrders();
    openQuantizeWindow({ site: 'green', balance: { yellow: 0, blue: 0, green: 1000 } });

    await expect.element(greenNote()).toBeVisible();

    await expect.element(makeCopy()).toBeEnabled();
    await userEvent.click(makeCopy());

    await expect
      .element(page.getByText(`You need at least ${PRICE} Yellow or Blue Buzz`))
      .toBeVisible();
    await expect.element(page.getByText('Buy Buzz')).not.toBeInTheDocument();
    expect(orders).toHaveLength(0);
  });

  test('on the red site, too little Buzz still opens the buy window', async () => {
    const orders = studioTakesOrders();
    openQuantizeWindow({ site: 'red', balance: { yellow: 0, blue: 0, green: 1000 } });

    await expect.element(makeCopy()).toBeEnabled();
    await expect.element(greenNote()).not.toBeInTheDocument();
    await userEvent.click(makeCopy());

    await expect.element(page.getByText('Buy Buzz', { exact: true })).toBeVisible();
    expect(orders).toHaveLength(0);
  });
});

test('downloading a quant shows the license of the model it was made from', async () => {
  studioAnswers(() => json(200, { url: '#quant-file', baseModel: 'SDXL 1.0' }));
  renderWithProviders(
    <ScriptedTrpcNetwork answer={() => undefined}>
      <DownloadQuantButton quant={{ workflowId: 'wf-1' } as MyQuant} />
      <DialogProvider />
    </ScriptedTrpcNetwork>,
    { user: { id: 1 } }
  );
  await userEvent.click(page.getByRole('button', { name: 'Download' }));

  await expect.element(page.getByText('Your download has started')).toBeVisible();
  expect(window.location.hash).toBe('#quant-file');
  await expect
    .element(page.getByRole('dialog').getByRole('link', { name: /CreativeML Open RAIL\+\+-M/ }))
    .toBeVisible();
});

test('the header list counts a copy still waiting for a machine as queued, not running', async () => {
  const quant = (workflowId: string, queued: boolean) => ({
    workflowId,
    createdAt: new Date().toISOString(),
    state: 'running',
    format: 'fp8',
    queued,
    progress: null,
    modelVersionId: 7,
    modelId: 1,
    modelName: 'Some model',
    versionName: 'v1',
    charged: 7,
    refunded: null,
  });
  studioAnswers(() => json(200, [quant('wf-1', true), quant('wf-2', false), quant('wf-3', false)]));
  renderWithProviders(
    <ScriptedTrpcNetwork answer={() => undefined}>
      <QuantTracker />
    </ScriptedTrpcNetwork>,
    { user: { id: 1 }, flags: { quantStudio: true } }
  );
  await userEvent.click(page.getByRole('button', { name: 'Quants' }));

  await expect.element(page.getByText('1 queued · 2 running')).toBeVisible();
});

test('a copy that never started says so, and one that broke does not', async () => {
  studioAnswers(() => json(200, { total: 7 }));
  const failed = (workflowId: string, over: Partial<MyQuant>): MyQuant => ({
    workflowId,
    createdAt: new Date().toISOString(),
    state: 'failed',
    format: 'fp8',
    progress: null,
    modelVersionId: null,
    modelId: 1,
    modelName: 'Some model',
    versionName: 'v1',
    charged: 7,
    refunded: null,
    ...over,
  });
  renderWithProviders(
    <ScriptedTrpcNetwork answer={() => undefined}>
      <MyQuantRow quant={failed('wf-1', { timedOut: true })} />
      <MyQuantRow quant={failed('wf-2', { timedOut: true, refunded: 7 })} />
      <MyQuantRow quant={failed('wf-3', {})} />
    </ScriptedTrpcNetwork>,
    { user: { id: 1 } }
  );
  await expect.element(page.getByText("Didn't start in time", { exact: true })).toBeVisible();
  await expect.element(page.getByText("Didn't start in time · ⚡ 7 refunded")).toBeVisible();
  await expect.element(page.getByText("Couldn't be made")).toBeVisible();
});

test('a failed copy in a format that is refused now offers no Retry', async () => {
  let refused = false;
  studioAnswers(() => (refused ? json(403, { message: 'No.' }) : json(200, { total: 7 })));
  const quant = {
    workflowId: 'wf-1',
    createdAt: new Date().toISOString(),
    state: 'failed',
    format: 'int4',
    progress: null,
    modelVersionId: 7,
    modelId: 1,
    modelName: 'Some model',
    versionName: 'v1',
    charged: 7,
    refunded: null,
  } as MyQuant;
  renderOnSite(
    <>
      <MyQuantRow quant={quant} />
      <RefetchButton />
    </>,
    { balance: { yellow: 100, blue: 0, green: 0 } }
  );
  const retryCopy = page.getByRole('button', { name: /Retry/ });
  await expect.element(retryCopy).toBeEnabled();

  refused = true;
  await userEvent.click(page.getByRole('button', { name: 'Refetch' }));
  await expect.element(retryCopy).not.toBeInTheDocument();
});

function RefetchButton() {
  const queryClient = useQueryClient();
  return <button onClick={() => queryClient.invalidateQueries()}>Refetch</button>;
}

test('the pop-up says a copy did not start in time, not that it could not be made', async () => {
  const quant = {
    workflowId: 'wf-1',
    createdAt: new Date().toISOString(),
    state: 'running',
    format: 'fp8',
    queued: true,
    progress: null,
    modelVersionId: 7,
    modelId: 1,
    modelName: 'Some model',
    versionName: 'v1',
    charged: 7,
    refunded: null,
  };
  let answer: object = quant;
  studioAnswers(() => json(200, [answer]));
  renderWithProviders(
    <ScriptedTrpcNetwork answer={() => undefined}>
      <Notifications />
      <QuantTracker />
      <QuantFinishedToasts />
      <RefetchButton />
    </ScriptedTrpcNetwork>,
    { user: { id: 1 }, flags: { quantStudio: true } }
  );
  await expect.element(page.getByRole('button', { name: 'Quants' })).toBeVisible();

  answer = { ...quant, state: 'failed', queued: false, timedOut: true };
  await userEvent.click(page.getByRole('button', { name: 'Refetch' }));

  await expect
    .element(page.getByText("Your fp8 quant of Some model didn't start in time"))
    .toBeVisible();
});
