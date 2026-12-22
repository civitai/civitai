import { describe, expect, it } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import {
  createGenerationPreset,
  getPresetsForEcosystem,
  updateGenerationPreset,
} from '~/server/services/generation-preset.service';

const mockDbRead = dbMock.dbRead;

const preset = (
  id: number,
  ecosystem: string,
  values: Record<string, unknown> = {},
  surface: string | null = null
) => ({ id, userId: 1, ecosystem, surface, name: `p${id}`, values });

describe('presets on a surface', () => {
  // Rows an earlier release wrote have no surface and carry a split family's old key; they belong
  // to its surface.
  it('shows presets filed under the surface by their old key, with or without a stored surface', async () => {
    mockDbRead.generationPreset.findMany.mockResolvedValue([
      preset(1, 'Flux2Klein_4B'),
      preset(2, 'Flux2Klein_9B', {}, 'Flux2Klein'),
      preset(3, 'SDXL', { resources: [{ id: 1 }] }),
    ]);
    const shown = await getPresetsForEcosystem({ userId: 1, ecosystem: 'Flux2Klein' });
    expect(shown.map((p) => p.id)).toEqual([1, 2]);
  });
  it("reads each split family's old key as its surface, and keeps an unknown key off both", async () => {
    mockDbRead.generationPreset.findMany.mockResolvedValue([
      preset(1, 'WanVideo-25-T2V'),
      preset(2, 'LTXV23'),
      preset(3, 'MiniMax'),
    ]);
    const onWan = await getPresetsForEcosystem({ userId: 1, ecosystem: 'WanVideo' });
    expect(onWan.map((p) => p.id)).toEqual([1]);
    const onLtx = await getPresetsForEcosystem({ userId: 1, ecosystem: 'LTXV' });
    expect(onLtx.map((p) => p.id)).toEqual([2]);
  });

  // A release without the column can move a preset by rewriting only its ecosystem.
  it('follows the ecosystem key over a stale surface', async () => {
    mockDbRead.generationPreset.findMany.mockResolvedValue([preset(1, 'Flux1', {}, 'SDXL')]);
    const onFlux = await getPresetsForEcosystem({ userId: 1, ecosystem: 'Flux1' });
    expect(onFlux.map((p) => p.id)).toEqual([1]);
    const onSdxl = await getPresetsForEcosystem({ userId: 1, ecosystem: 'SDXL' });
    expect(onSdxl.map((p) => p.id)).toEqual([]);
  });

  it("shows another surface's preset with resources only when they fit", async () => {
    mockDbRead.generationPreset.findMany.mockResolvedValue([
      preset(1, 'SDXL', { resources: [{ id: 10 }] }),
      preset(2, 'SDXL', { resources: [{ id: 11 }] }),
    ]);
    mockDbRead.modelVersion.findMany.mockResolvedValue([
      { id: 10, baseModel: 'Pony', model: { type: 'LORA' } },
      { id: 11, baseModel: 'Flux.1 D', model: { type: 'LORA' } },
    ]);
    const shown = await getPresetsForEcosystem({ userId: 1, ecosystem: 'Pony' });
    expect(shown.map((p) => p.id)).toEqual([1]);
  });

  it("shows another surface's settings-only preset when their ecosystems share a root", async () => {
    mockDbRead.generationPreset.findMany.mockResolvedValue([
      preset(1, 'Pony'),
      preset(2, 'Flux1'),
      preset(3, 'Flux2'),
    ]);
    const onIllustrious = await getPresetsForEcosystem({ userId: 1, ecosystem: 'Illustrious' });
    expect(onIllustrious.map((p) => p.id)).toEqual([1]);
    // A split family's surface key is no ecosystem: its root comes from its default base model.
    const onKlein = await getPresetsForEcosystem({ userId: 1, ecosystem: 'Flux2Klein' });
    expect(onKlein.map((p) => p.id)).toEqual([3]);
  });
});

describe('saving a preset', () => {
  // Earlier releases file presets by `ecosystem`: a new save keeps writing the old key there.
  it('writes the surface, the base model and its old ecosystem key', async () => {
    dbMock.dbRead.generationPreset.aggregate.mockResolvedValue({ _max: { sortOrder: 0 } });
    await createGenerationPreset({
      userId: 1,
      input: { name: 'p', values: { surface: 'Flux2Klein', baseModel: 'Flux.2 Klein 4B' } },
    });
    expect(dbMock.dbWrite.generationPreset.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        surface: 'Flux2Klein',
        ecosystem: 'Flux2Klein_4B',
        baseModel: 'Flux.2 Klein 4B',
      }),
    });
  });

  it("keeps an older client's ecosystem key", async () => {
    dbMock.dbRead.generationPreset.aggregate.mockResolvedValue({ _max: { sortOrder: 0 } });
    await createGenerationPreset({
      userId: 1,
      input: { name: 'p', values: { ecosystem: 'WanVideo-25-T2V' } },
    });
    expect(dbMock.dbWrite.generationPreset.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        surface: 'WanVideo',
        ecosystem: 'WanVideo-25-T2V',
        baseModel: 'Wan Video 2.5 T2V',
      }),
    });
  });
});

describe('updating a preset', () => {
  const existing = { id: 7, userId: 1, ecosystem: 'SDXL', surface: 'SDXL', name: 'p', values: {} };

  it('moves it with its new values', async () => {
    mockDbRead.generationPreset.findUnique.mockResolvedValue(existing);
    await updateGenerationPreset({
      userId: 1,
      isModerator: false,
      input: { id: 7, values: { surface: 'Flux2Klein', baseModel: 'Flux.2 Klein 4B' } },
    });
    expect(dbMock.dbWrite.generationPreset.update).toHaveBeenCalledWith({
      where: { id: 7 },
      data: expect.objectContaining({
        surface: 'Flux2Klein',
        ecosystem: 'Flux2Klein_4B',
        baseModel: 'Flux.2 Klein 4B',
      }),
    });
  });

  it('leaves its surface alone on a rename', async () => {
    mockDbRead.generationPreset.findUnique.mockResolvedValue(existing);
    await updateGenerationPreset({ userId: 1, isModerator: false, input: { id: 7, name: 'q' } });
    expect(dbMock.dbWrite.generationPreset.update).toHaveBeenCalledWith({
      where: { id: 7 },
      data: { name: 'q' },
    });
  });
});
