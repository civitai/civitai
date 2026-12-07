import { describe, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import type * as TrpcModule from '~/utils/trpc';
import { renderWithProviders } from '../../../test/component-setup';
import { makeTrpcProxy } from '../../../test/trpcProxyStub';

/**
 * Manage Files on a trained version whose training data the 30-day job already deleted
 * (`ModelFile.dataPurged`). The row stays as a record, so it is still listed; it must say the
 * data is gone instead of presenting a live file with an editable type and Required switch.
 *
 * Every file here already has an id and no `File`, so the auto-start upload effect has nothing
 * to start: no bytes move and no S3 is touched.
 */

// No procedure is measured here, so every one answers with the stub's inert hooks.
vi.mock('~/utils/trpc', async (importOriginal) => ({
  ...(await importOriginal<typeof TrpcModule>()),
  trpc: makeTrpcProxy(),
}));
vi.mock('~/hooks/useFileHash', () => ({ useFileHash: () => ({ hashFile: vi.fn() }) }));
vi.mock('~/components/Resource/official-match', () => ({ resolveOfficialFileHash: vi.fn() }));

import { Files } from '~/components/Resource/Files';
import { FilesProvider } from '~/components/Resource/FilesProvider';

function trainingDataFile(id: number, dataPurged: boolean) {
  return {
    id,
    name: `${id}_training_data.zip`,
    overrideName: null,
    url: `https://example.invalid/${id}_training_data.zip`,
    sizeKB: 2048,
    type: 'Training Data',
    visibility: 'Sensitive',
    metadata: {},
    dataPurged,
  };
}

function renderManageFiles(dataPurged: boolean) {
  const version = {
    id: 1,
    baseModel: 'SDXL 1.0',
    files: [trainingDataFile(10, dataPurged)],
  } as unknown as React.ComponentProps<typeof FilesProvider>['version'];
  return renderWithProviders(
    <FilesProvider model={{ id: 1, type: 'LORA' }} version={version}>
      <Files />
    </FilesProvider>
  );
}

describe('Manage Files: purged training data', () => {
  test('a purged training data row says it was removed and offers no type field or Required switch', async () => {
    await renderManageFiles(true);

    await expect.element(page.getByText('10_training_data.zip')).toBeInTheDocument();
    await expect.element(page.getByText('Training data removed after 30 days')).toBeInTheDocument();
    expect(page.getByRole('switch', { name: 'Required' }).elements()).toHaveLength(0);
    expect(page.getByRole('textbox', { name: /type/i }).elements()).toHaveLength(0);
  });

  // Control: the same row with its data still in storage keeps its size, type field and Required
  // switch, so the purged assertions above measure the flag, not a card that never renders those.
  test('a training data row still in storage keeps its size, type field and Required switch', async () => {
    await renderManageFiles(false);

    await expect.element(page.getByText('10_training_data.zip')).toBeInTheDocument();
    expect(page.getByText('Training data removed after 30 days').elements()).toHaveLength(0);
    await expect.element(page.getByText(/2(\.0+)? MB/)).toBeInTheDocument();
    expect(page.getByRole('textbox', { name: /type/i }).elements().length).toBeGreaterThan(0);
    expect(page.getByRole('switch', { name: 'Required' }).elements()).toHaveLength(1);
  });
});
