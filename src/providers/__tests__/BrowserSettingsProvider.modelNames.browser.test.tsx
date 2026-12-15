import { describe, expect, test } from 'vitest';
import { page } from 'vitest/browser';
import { BrowserSettingsProvider, useBrowsingSettings } from '~/providers/BrowserSettingsProvider';
import { trpc } from '~/utils/trpc';
// `test/` lives outside `src`, so the `~` alias doesn't reach it — relative import.
import { renderWithProviders } from '../../../test/component-setup';
import { ScriptedTrpcNetwork } from '../../../test/scriptedTrpcNetwork';

/**
 * A model's served name (its .com title for a viewer with no mature level) is decided by the
 * session's saved browsing level, which is not in the query key. Real provider, real tRPC hooks and
 * cache at the app's `staleTime: Infinity`; only the network is replaced.
 */

const COM_NAME = 'Com title';
const OWN_NAME = 'Own title';

const reads = {
  'model.getById': () => trpc.model.getById.useQuery({ id: 1 }).data,
  'modelVersion.getById': () => trpc.modelVersion.getById.useQuery({ id: 1 }).data,
  'image.getResources': () => trpc.image.getResources.useQuery({ id: 1 }).data,
  'image.getGenerationData': () => trpc.image.getGenerationData.useQuery({ id: 1 }).data,
  'post.getResources': () => trpc.post.getResources.useQuery({ id: 1 }).data,
  'modelVersion.getVersionsByIds': () =>
    trpc.modelVersion.getVersionsByIds.useQuery({ ids: [1] }).data,
  'generation.getGenerationData': () =>
    trpc.generation.getGenerationData.useQuery({ type: 'modelVersion', id: 1 }).data,
  'generation.getResourceDataByIds': () =>
    trpc.generation.getResourceDataByIds.useQuery({ ids: [1] }).data,
  'generation.resolveImageMeta': () =>
    trpc.generation.resolveImageMeta.useQuery({ metadata: {} }).data,
};
type Procedure = keyof typeof reads;

function mount(procedure: Procedure, { holdRefetch = false } = {}) {
  const server = { saved: false, saves: 0, reads: 0 };
  const useRead = reads[procedure];

  function ModelName() {
    const data = useRead() as unknown as { name: string } | undefined;
    const setState = useBrowsingSettings((state) => state.setState);
    const name = data?.name ?? 'loading';
    return (
      <>
        <p data-testid="name">{name}</p>
        <button type="button" onClick={() => setState({ showNsfw: true, browsingLevel: 31 })}>
          All levels
        </button>
        <button type="button" onClick={() => setState({ blurNsfw: false })}>
          Unblur
        </button>
      </>
    );
  }

  renderWithProviders(
    <ScriptedTrpcNetwork
      staleTime={Infinity}
      answer={(path) => {
        if (path === 'user.updateContentSettings') {
          server.saves++;
          server.saved = true;
          return {};
        }
        if (path === procedure) {
          server.reads++;
          // Unanswered: the refetch stays in flight for the rest of the test.
          if (holdRefetch && server.saved) return undefined;
          return { name: server.saved ? OWN_NAME : COM_NAME };
        }
      }}
    >
      <BrowserSettingsProvider>
        <ModelName />
      </BrowserSettingsProvider>
    </ScriptedTrpcNetwork>,
    // Signed in at the default level: PG, mature off.
    { user: { id: 1 } }
  );
  return { server };
}

describe('BrowserSettingsProvider and model names served by the saved level', () => {
  test.each(Object.keys(reads) as Procedure[])(
    '%s refetches in place once a level change is saved',
    async (procedure) => {
      const { server } = mount(procedure);
      await expect.element(page.getByTestId('name')).toHaveTextContent(COM_NAME);

      await page.getByRole('button', { name: 'All levels' }).click();

      // The save is debounced by a second; the name follows it with no reload.
      await expect.element(page.getByTestId('name'), { timeout: 4000 }).toHaveTextContent(OWN_NAME);
      expect(server.reads).toBe(2);
    }
  );

  test('the loaded name stays on screen while the refetch is in flight', async () => {
    const { server } = mount('model.getById', { holdRefetch: true });
    await expect.element(page.getByTestId('name')).toHaveTextContent(COM_NAME);

    await page.getByRole('button', { name: 'All levels' }).click();
    await expect.poll(() => server.reads, { timeout: 4000 }).toBe(2);

    // Invalidated, not reset: a reset would blank the page until the refetch lands.
    expect(page.getByTestId('name').element().textContent).toBe(COM_NAME);
  });

  test('a save that changes neither showNsfw nor browsingLevel does not refetch', async () => {
    const { server } = mount('model.getById');
    await expect.element(page.getByTestId('name')).toHaveTextContent(COM_NAME);

    await page.getByRole('button', { name: 'Unblur' }).click();
    await expect.poll(() => server.saves, { timeout: 4000 }).toBe(1);
    // Let the mutation's onSuccess and any refetch it started settle.
    await new Promise((resolve) => setTimeout(resolve, 300));

    expect(server.reads).toBe(1);
    await expect.element(page.getByTestId('name')).toHaveTextContent(COM_NAME);
  });
});
