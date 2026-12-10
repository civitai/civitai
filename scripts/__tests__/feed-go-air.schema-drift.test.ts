import { readFileSync } from 'node:fs';
import { Air } from '@civitai/orchestration-client';
import { Air as InstalledAir } from '@civitai/orchestration-client/dist/utils/Air.js';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { stringifyAIR } from '~/shared/utils/air';
import { buildFeedGoAir, FEED_GO_AIR_PATH, renderFeedGoAir } from '../feed-go-air';

// The Go `GET /api/v1/model-versions/[id]` port builds each version's `air` from this committed file;
// a new base model, model type or file type must regenerate it, or Go serves an AIR Node does not.
describe('apps/feed-go air.json', () => {
  // src/__tests__/setup.ts mocks the package, its Air.stringify answering ''. The generator runs the
  // real one (tsx), so this test does too: the installed dist file, imported by path (a subpath the
  // package-name mock does not cover), never a copy that could drift with its own expectation.
  beforeAll(() => {
    // PROBE MUTANT: a client whose format moved ('@' -> ':')
    vi.mocked(Air.stringify).mockImplementation((a) => InstalledAir.stringify(a).replace('@', ':'));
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

  // modelversion_air.go assembles `urn:air:<ecosystem>:<type>:civitai:<modelId>@<versionId>` itself;
  // air.json holds only the segments. This pins the installed client's format to that literal, so a
  // client bump that changes it fails here instead of Go serving an AIR Node does not.
  it("builds Go's AIR format through the installed client", () => {
    expect(stringifyAIR({ baseModel: 'SDXL 1.0', type: 'LORA', modelId: 5001, id: 6001 })).toBe(
      'urn:air:sdxl:lora:civitai:5001@6001'
    );
    expect(
      stringifyAIR({
        baseModel: 'SDXL 1.0',
        type: 'Checkpoint',
        modelId: 5001,
        id: 6001,
        fileType: 'Diffusion Model',
      })
    ).toBe('urn:air:sdxl:diffusionmodel:civitai:5001@6001');
  });
});
