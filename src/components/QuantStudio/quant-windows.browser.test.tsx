import { afterEach, describe, expect, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import type * as TrpcModule from '~/utils/trpc';
// `test/` lives outside `src`, so the `~` alias doesn't reach it — relative import.
import { renderWithProviders } from '../../../test/component-setup';
import { makeTrpcProxy } from '../../../test/trpcProxyStub';

vi.mock('~/utils/trpc', async (importOriginal) => ({
  ...(await importOriginal<typeof TrpcModule>()),
  trpc: makeTrpcProxy({}),
}));

import { DialogProvider } from '~/components/Dialog/DialogProvider';
import { dialogStore } from '~/components/Dialog/dialogStore';
import { openDialog } from '~/components/Dialog/openDialog';
import type { MyQuant } from '~/components/QuantStudio/my-quants';
import { DownloadQuantButton } from '~/components/QuantStudio/MyQuantRow';
import { AppProvider } from '~/providers/AppProvider';
import type { UserContentSettings } from '~/server/schema/user.schema';
import type { ServerDomains } from '~/shared/constants/domain.constants';

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

/** Answers the Studio's routes from `answer`; returns the paths asked for. */
function studioAnswers(answer: (path: string) => Response) {
  const asked: string[] = [];
  const realFetch = window.fetch;
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (!url.startsWith('/api/quant-studio/studio/')) return realFetch(input, init);
    asked.push(url);
    return answer(url);
  });
  return asked;
}

afterEach(() => {
  dialogStore.closeAll();
  vi.unstubAllGlobals();
});

const retry = () => page.getByRole('button', { name: 'Try loading prices again' });

function openQuantizeWindow() {
  renderWithProviders(
    <AppProvider
      seed={1}
      canIndex={false}
      settings={{} as UserContentSettings}
      liveNow={false}
      domain="blue"
      host="civitai.com"
      serverDomains={{ blue: { primary: 'civitai.com', aliases: [] } } as unknown as ServerDomains}
      availableOAuthProviders={[]}
      verifiedBot={null}
      isAuthed
    >
      <DialogProvider />
    </AppProvider>,
    { user: { id: 1 } }
  );
  openDialog(() => import('~/components/QuantStudio/QuantizeModal'), {
    versionId: 7,
    baseModel: 'SDXL 1.0',
  });
}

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
    expect(page.getByText('35').elements().length).toBeGreaterThanOrEqual(4);
  });

  test('a refusal shows its reason and offers no retry', async () => {
    studioAnswers(() => json(403, { message: "This model can't be converted." }));
    openQuantizeWindow();

    await expect.element(page.getByText("This model can't be converted.").first()).toBeVisible();
    await expect.element(retry()).not.toBeInTheDocument();
  });
});

test('downloading a quant shows the license of the model it was made from', async () => {
  studioAnswers(() => json(200, { url: '#quant-file', baseModel: 'SDXL 1.0' }));
  renderWithProviders(
    <>
      <DownloadQuantButton quant={{ workflowId: 'wf-1' } as MyQuant} />
      <DialogProvider />
    </>,
    { user: { id: 1 } }
  );
  await userEvent.click(page.getByRole('button', { name: 'Download' }));

  await expect.element(page.getByText('Your download has started')).toBeVisible();
  expect(window.location.hash).toBe('#quant-file');
  await expect.element(page.getByRole('dialog').getByRole('link').first()).toBeVisible();
});
