import { useRouter } from 'next/router';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { renderWithProviders } from '../../../../test/component-setup';
import { ScriptedTrpcNetwork } from '../../../../test/scriptedTrpcNetwork';

vi.mock('~/server/utils/server-side-helpers', () => ({
  createServerSideProps: () => async () => ({ props: {} }),
}));

import { BrowserRouterProvider } from '~/components/BrowserRouter/BrowserRouterProvider';
import Pricing from '~/pages/pricing';
import { AppProvider } from '~/providers/AppProvider';

// The scaffold mocks next/router; this is its shared object, not a hook call.
// eslint-disable-next-line react-hooks/rules-of-hooks
const router = useRouter();

function renderOnRed(buzzType: string) {
  router.query = { buzzType };
  renderWithProviders(
    <ScriptedTrpcNetwork answer={() => undefined}>
      <AppProvider
        seed={1}
        canIndex={false}
        domain="red"
        host="civitai.red"
        serverDomains={
          {
            blue: { primary: 'civitai.com', aliases: [] },
            red: { primary: 'civitai.red', aliases: [] },
            green: { primary: 'civitai.green', aliases: [] },
          } as never
        }
        availableOAuthProviders={[]}
        verifiedBot={null}
        isAuthed={false}
        settings={undefined as never}
        liveNow={false}
      >
        <BrowserRouterProvider>
          <Pricing />
        </BrowserRouterProvider>
      </AppProvider>
    </ScriptedTrpcNetwork>,
    { flags: { isGreen: false } }
  );
}

beforeEach(() => {
  // Green opens the green site in a new tab.
  vi.spyOn(window, 'open').mockReturnValue(null);
});
afterEach(() => {
  router.query = {};
  vi.restoreAllMocks();
});

// No yellow membership is sold, so going back must not offer one.
describe('/pricing on civitai.red', () => {
  test.each(['green', 'red'])('Go Back from %s lists what is for sale', async (buzzType) => {
    renderOnRed(buzzType);
    await page.getByRole('button', { name: 'Go Back' }).click();

    await expect.element(page.getByRole('link', { name: 'View Green Memberships' })).toBeVisible();
    expect(page.getByRole('button', { name: 'Yellow Membership' }).elements()).toHaveLength(0);
  });
});
