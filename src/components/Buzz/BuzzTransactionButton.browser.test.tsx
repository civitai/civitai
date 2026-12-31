import { afterEach, expect, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
// `test/` lives outside `src`, so the `~` alias doesn't reach it — relative import.
import { renderWithProviders } from '../../../test/component-setup';
import { ScriptedTrpcNetwork } from '../../../test/scriptedTrpcNetwork';
import { BuzzTransactionButton } from '~/components/Buzz/BuzzTransactionButton';
import { DialogProvider } from '~/components/Dialog/DialogProvider';
import { dialogStore } from '~/components/Dialog/dialogStore';
import { SignalProvider } from '~/components/Signals/SignalsProvider';
import { AppProvider } from '~/providers/AppProvider';
import type { UserContentSettings } from '~/server/schema/user.schema';
import type { ServerDomains } from '~/shared/constants/domain.constants';

afterEach(() => dialogStore.closeAll());

test('on the green site, a Green purchase with too little Green opens the buy window', async () => {
  const buy = vi.fn();
  renderWithProviders(
    <ScriptedTrpcNetwork
      answer={(path) =>
        path === 'buzz.getBuzzAccount' ? { yellow: 1000, blue: 0, green: 5 } : undefined
      }
    >
      <AppProvider
        seed={1}
        canIndex={false}
        settings={{} as UserContentSettings}
        liveNow={false}
        domain="green"
        host="civitai.com"
        serverDomains={
          { green: { primary: 'civitai.com', aliases: [] } } as unknown as ServerDomains
        }
        availableOAuthProviders={[]}
        verifiedBot={null}
        isAuthed
      >
        <SignalProvider>
          <BuzzTransactionButton buzzAmount={35} label="Buy it" onPerformTransaction={buy} />
          <DialogProvider />
        </SignalProvider>
      </AppProvider>
    </ScriptedTrpcNetwork>,
    { user: { id: 1 }, flags: { buzz: true, canBuyBuzz: true, isGreen: true } }
  );

  await expect.element(page.getByRole('button', { name: /Buy it/ })).toBeEnabled();
  await userEvent.click(page.getByRole('button', { name: /Buy it/ }));

  await expect.element(page.getByText('Buy Buzz', { exact: true })).toBeVisible();
  expect(buy).not.toHaveBeenCalled();
});
