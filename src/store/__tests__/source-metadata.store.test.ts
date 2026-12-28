import { describe, expect, it } from 'vitest';

import { sourceMetadataStore } from '~/store/source-metadata.store';

// An enhancement post reads its source's generation from here (FormFooter); a dragged output that
// recorded nothing posted as "External Generator".
describe('sourceMetadataStore.setGenerationSource', () => {
  it('records a generated output as the source an enhancement workflow posts with', () => {
    const resources = [{ id: 7, modelVersionId: 7 }];
    sourceMetadataStore.setGenerationSource({
      url: 'https://orch/blob/a.mp4',
      params: { prompt: 'rain', workflow: 'txt2vid' },
      resources,
      remixOfId: 3,
    });
    expect(sourceMetadataStore.getMetadata('https://orch/blob/a.mp4')).toMatchObject({
      params: { prompt: 'rain', workflow: 'txt2vid' },
      resources,
      remixOfId: 3,
    });
  });

  it('keeps what is already stored for the url, such as its rating', () => {
    sourceMetadataStore.setMetadata('https://orch/blob/b.mp4', { nsfwLevel: 'r' });
    sourceMetadataStore.setGenerationSource({
      url: 'https://orch/blob/b.mp4',
      params: { prompt: 'rain' },
      remixOfId: null,
    });
    const stored = sourceMetadataStore.getMetadata('https://orch/blob/b.mp4');
    expect(stored).toMatchObject({ nsfwLevel: 'r', params: { prompt: 'rain' } });
    expect(stored).not.toHaveProperty('remixOfId');
  });

  it('records nothing for an output with no generation data', () => {
    sourceMetadataStore.setGenerationSource({ url: 'https://orch/blob/c.mp4' });
    expect(sourceMetadataStore.getMetadata('https://orch/blob/c.mp4')).toBeUndefined();
  });
});
