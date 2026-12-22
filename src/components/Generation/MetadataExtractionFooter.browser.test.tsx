import { afterEach, describe, expect, test } from 'vitest';
import { page } from 'vitest/browser';
import { renderWithProviders } from '../../../test/component-setup';

import { MetadataExtractionFooter } from '~/components/Generation/footer-parts';
import { generationGraphStore } from '~/store/generation-graph.store';
import { useMetadataExtractionStore } from '~/store/metadata-extraction.store';

describe('metadata extraction footer media forwarding', () => {
  afterEach(() => {
    useMetadataExtractionStore.getState().clear();
    generationGraphStore.clearData();
  });

  test.each([
    { isVideo: false, fileUrl: 'data:image/png;base64,aW1hZ2U=' },
    { isVideo: true, fileUrl: 'blob:video-preview' },
  ])('forwards image input only when isVideo=$isVideo is false', async ({ isVideo, fileUrl }) => {
    useMetadataExtractionStore.setState({
      metadata: { prompt: 'extracted prompt' },
      params: { prompt: 'extracted prompt', seed: 123, ecosystem: 'SDXL' },
      fileUrl,
      isVideo,
    });

    renderWithProviders(<MetadataExtractionFooter />);
    await page.getByRole('button', { name: 'Image Variations', exact: true }).click();

    expect(generationGraphStore.getState().data).toEqual({
      params: {
        prompt: 'extracted prompt',
        workflow: 'img2img',
        ecosystem: 'SDXL',
        baseModel: 'SDXL 1.0',
        ...(isVideo ? {} : { images: [{ url: fileUrl }] }),
      },
      resources: [],
      runType: 'remix',
    });
  });
});
