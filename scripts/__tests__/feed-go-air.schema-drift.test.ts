import { readFileSync } from 'node:fs';
import { Air } from '@civitai/orchestration-client';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { stringifyAIR } from '~/shared/utils/air';
import { buildFeedGoAir, FEED_GO_AIR_PATH, renderFeedGoAir } from '../feed-go-air';

// The Go `GET /api/v1/model-versions/[id]` port builds each version's `air` from this committed file;
// a new base model, model type or file type must regenerate it, or Go serves an AIR Node does not.
describe('apps/feed-go air.json', () => {
  // src/__tests__/setup.ts mocks the ESM-only client, its Air.stringify answering ''. The generator runs
  // the real one (tsx); this is its body copied VERBATIM from
  // node_modules/@civitai/orchestration-client/dist/utils/Air.js, so both build the same string.
  beforeAll(() => {
    vi.mocked(Air.stringify).mockImplementation(
      ({ ecosystem, type, source, id, version, modelFileId, format }) =>
        `urn:air:${ecosystem}:${type}:${source}:${id}${version ? `@${version}` : ''}${
          modelFileId ? `+${modelFileId}` : ''
        }${format ? `.${format}` : ''}`
    );
  });

  it('is what the Node functions answer today (regenerate: pnpm exec tsx scripts/feed-go-air.ts)', () => {
    expect(readFileSync(FEED_GO_AIR_PATH, 'utf8')).toBe(renderFeedGoAir());
  });

  it('holds the segments an AIR is built from', () => {
    const table = buildFeedGoAir();
    expect(table.modelTypes.LORA).toBe('lora');
    expect(table.modelTypes.Checkpoint).toBe('checkpoint');
    expect(table.fileTypes['Diffusion Model']).toBe('diffusionmodel');
    expect(table.fileTypes.Model).toBeUndefined();
    // The segments put back together are stringifyAIR's own answer.
    const [name, ecosystem] = Object.entries(table.ecosystems)[0];
    expect(`urn:air:${ecosystem}:${table.modelTypes.LORA}:civitai:7@9`).toBe(
      stringifyAIR({ baseModel: name, type: 'LORA', modelId: 7, id: 9 })
    );
  });
});
