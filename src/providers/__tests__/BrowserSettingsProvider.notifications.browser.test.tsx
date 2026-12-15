import { describe, expect, test } from 'vitest';
import { page } from 'vitest/browser';
import { BrowserSettingsProvider, useBrowsingSettings } from '~/providers/BrowserSettingsProvider';
import { trpc } from '~/utils/trpc';
// `test/` lives outside `src`, so the `~` alias doesn't reach it — relative import.
import { renderWithProviders } from '../../../test/component-setup';
import { ScriptedTrpcNetwork } from '../../../test/scriptedTrpcNetwork';

/**
 * The notifications list names the models it mentions at the session's saved browsing level
 * (`modelFaceReader`), which is not in its query key. Real provider, real tRPC hooks and cache at
 * the app's `staleTime: Infinity`; only the network is replaced.
 */

const COM_NAME = 'Com title';
const OWN_NAME = 'Own title';

function mount({ holdRefetch = false } = {}) {
  const server = { saved: false, reads: 0 };

  function NotificationModelName() {
    const { data, isFetching } = trpc.notification.getAllByUser.useInfiniteQuery(
      {},
      { getNextPageParam: () => undefined }
    );
    const setState = useBrowsingSettings((state) => state.setState);
    const first = data?.pages[0]?.items[0] as unknown as { name: string } | undefined;
    return (
      <>
        <p data-testid="name">{first?.name ?? 'loading'}</p>
        <p data-testid="status">{isFetching ? 'fetching' : 'idle'}</p>
        <button type="button" onClick={() => setState({ showNsfw: true, browsingLevel: 31 })}>
          All levels
        </button>
      </>
    );
  }

  renderWithProviders(
    <ScriptedTrpcNetwork
      staleTime={Infinity}
      answer={(path) => {
        if (path === 'user.updateContentSettings') {
          server.saved = true;
          return {};
        }
        if (path === 'notification.getAllByUser') {
          server.reads++;
          // Unanswered: the refetch stays in flight for the rest of the test.
          if (holdRefetch && server.saved) return undefined;
          return { items: [{ name: server.saved ? OWN_NAME : COM_NAME }] };
        }
      }}
    >
      <BrowserSettingsProvider>
        <NotificationModelName />
      </BrowserSettingsProvider>
    </ScriptedTrpcNetwork>,
    // Signed in at the default level: PG, mature off.
    { user: { id: 1 } }
  );
  return { server };
}

describe('BrowserSettingsProvider and the notifications list', () => {
  test('refetches once a level change is saved', async () => {
    const { server } = mount();
    await expect.element(page.getByTestId('name')).toHaveTextContent(COM_NAME);

    await page.getByRole('button', { name: 'All levels' }).click();

    // The save is debounced by a second; the name follows it with no reload.
    await expect.element(page.getByTestId('name'), { timeout: 4000 }).toHaveTextContent(OWN_NAME);
    expect(server.reads).toBe(2);
  });

  test('keeps the loaded list on screen while the refetch is in flight', async () => {
    const { server } = mount({ holdRefetch: true });
    await expect.element(page.getByTestId('name')).toHaveTextContent(COM_NAME);
    await expect.element(page.getByTestId('status')).toHaveTextContent('idle');

    await page.getByRole('button', { name: 'All levels' }).click();
    await expect
      .element(page.getByTestId('status'), { timeout: 4000 })
      .toHaveTextContent('fetching');

    // The refetch is held open, so this render is the in-flight one; a reset would show 'loading'.
    await expect.element(page.getByTestId('name')).toHaveTextContent(COM_NAME);
    expect(server.reads).toBe(2);
  });
});
