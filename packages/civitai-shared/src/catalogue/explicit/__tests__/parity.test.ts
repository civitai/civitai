import { describe, expect, it } from 'vitest';
import type { ModelType } from '@civitai/db-schema/enums';
import {
  baseModelRecords,
  ecosystemGroups,
  ecosystemSettings,
  ecosystemSupport,
  ecosystems,
  getEcosystemSupport,
  isSelfHostedEcosystem,
} from '../../../basemodel.constants';
import { CatalogueReader, type BaseModelRow } from '../model';
import { addLike, familyDrift, familyOf, supportLike } from '../authoring';
import { FEW_STEP_BUILDS } from '../from-constants';
import { data } from '../data';
import { catalogue } from '../../../basemodel2';

const known = new Set(baseModelRecords.map((b) => b.name));
const knownOnly = (names: string[]) => names.filter((n) => known.has(n));
const types = [...new Set(ecosystemSupport.flatMap((s) => s.modelTypes))] as ModelType[];
const byName = (name: string) => data.baseModel.find((b) => b.key === name)!;

describe('media types and settings buckets', () => {
  // Grok generates both; the item's own type decides, which today's first-entry rule gets wrong.
  it("a base model with several media types takes the media item's own", () => {
    const grok = byName('Grok').id;
    expect(catalogue.mediaTypes(grok)).toEqual(['image', 'video']);
    expect(catalogue.mediaType(grok, 'video')).toBe('video');
    expect(catalogue.mediaType(grok, 'image')).toBe('image');
    expect(catalogue.mediaType(byName('SDXL 1.0').id, 'video')).toBe('image');
  });

  it("every one of today's settings buckets is a surface", () => {
    const bucketsToday = ecosystems
      .filter((e) => baseModelRecords.some((b) => b.ecosystemId === e.id))
      .map((e) => ecosystemGroups.find((g) => g.ecosystemIds.includes(e.id))?.id ?? e.key);
    const keys = new Set(data.surface.map((s) => s.key));
    expect(bucketsToday.filter((k) => !keys.has(k))).toEqual([]);
  });
});

describe('few-step builds', () => {
  it("the source's LoRAs work on the build partially, and nothing is offered back", () => {
    for (const [source, target] of [
      ['Anima', 'Anima Turbo'],
      ['MOSS Image', 'MOSS Image Turbo'],
      ['Ernie', 'Ernie Turbo'],
      ['Boogu', 'Boogu Turbo'],
      ['Lens', 'Lens Turbo'],
    ]) {
      expect(catalogue.addonLevel(byName(source).id, byName(target).id, 'LORA')).toBe('partial');
      expect(catalogue.addonLevel(byName(target).id, byName(source).id, 'LORA')).toBeNull();
    }
  });

  it('are listed beside their source and start on their own version', () => {
    for (const build of FEW_STEP_BUILDS) {
      const b = byName(build.name);
      expect(b.hidden).toBe(false);
      expect(catalogue.generationSettings(b.id)?.defaultVersionId).toBe(build.versionIds[0]);
      expect(b.surfaceId).not.toBeNull();
      expect(b.surfaceId).toBe(byName(build.source).surfaceId);
    }
  });
});

describe('fit rows', () => {
  it('counts a pair as family only when it is full both ways for every shared type', () => {
    const sdxl = byName('SDXL 1.0').id;
    const lightning = byName('SDXL Lightning').id;
    expect(familyOf(data, sdxl)).toContain(lightning);
    const weakened = {
      ...data,
      fit: data.fit.map((f) =>
        f.fromBaseModelId === lightning && f.toBaseModelId === sdxl && f.modelType === 'VAE'
          ? { ...f, level: 'partial' as const }
          : f
      ),
    };
    expect(familyOf(weakened, sdxl)).not.toContain(lightning);
  });

  it('no family member has drifted from its siblings', () => {
    expect(familyDrift(data)).toEqual([]);
  });
});

describe('addLike', () => {
  const sdxl = byName('SDXL 1.0');
  const newcomer: BaseModelRow = { ...sdxl, id: 9999, key: 'SDXL New Merge', hidden: false };
  const grown = {
    ...data,
    baseModel: [...data.baseModel, newcomer],
    baseModelSupport: [...data.baseModelSupport, ...supportLike(data, newcomer.id, sdxl.id)],
    fit: [...data.fit, ...addLike(data, newcomer.id, sdxl.id)],
  };
  const reader = new CatalogueReader(grown);

  it('makes a new base model behave exactly like the one it copies, both ways', () => {
    for (const type of ['LORA', 'TextualInversion', 'VAE'] as ModelType[]) {
      const like = reader.compatibleAddons(sdxl.id, type);
      const added = reader.compatibleAddons(newcomer.id, type);
      expect(added).toEqual(like);
      for (const other of ['Pony', 'Illustrious', 'SDXL Lightning'])
        expect(reader.addonLevel(newcomer.id, byName(other).id, type)).toBe(
          reader.addonLevel(sdxl.id, byName(other).id, type)
        );
    }
    expect(familyOf(grown, newcomer.id).length).toBe(familyOf(data, sdxl.id).length + 1);
  });

  it('leaves no drift, and a missing row would be caught', () => {
    expect(familyDrift(grown)).toEqual([]);
    const missing = {
      ...grown,
      fit: grown.fit.filter(
        (f) => !(f.fromBaseModelId === newcomer.id && f.toBaseModelId === byName('Pony').id)
      ),
    };
    expect(familyDrift(missing).length).toBeGreaterThan(0);
  });
});

describe('generation settings', () => {
  // Today one default serves the whole ecosystem; here each generation row declares its own.
  it("each ecosystem's default sits on one of its base models", () => {
    const mismatches: string[] = [];
    for (const e of ecosystemSettings) {
      const id = e.defaults?.model?.id;
      if (!id || !getEcosystemSupport(e.ecosystemId, 'generation')) continue;
      const holders = baseModelRecords.filter(
        (b) =>
          b.ecosystemId === e.ecosystemId &&
          catalogue.generationSettings(b.id)?.defaultVersionId === id
      );
      if (holders.length !== 1) mismatches.push(`${id}: held by ${holders.length} base models`);
    }
    expect(mismatches).toEqual([]);
  });

  it("each picker entry starts on the checkpoint today's entry starts on", () => {
    const mismatches: string[] = [];
    for (const s of data.surface) {
      const group = ecosystemGroups.find((g) => g.id === s.key);
      const ecosystemId = group?.defaultEcosystemId ?? ecosystems.find((e) => e.key === s.key)?.id;
      // Ecosystems that do not generate keep no default (Mochi, Other).
      if (!ecosystemId || !getEcosystemSupport(ecosystemId, 'generation')) continue;
      const today =
        ecosystemSettings.find((x) => x.ecosystemId === ecosystemId)?.defaults?.model?.id ?? null;
      const opens =
        (s.defaultBaseModelId &&
          catalogue.generationSettings(s.defaultBaseModelId)?.defaultVersionId) ||
        null;
      if (opens !== today) mismatches.push(`${s.key}: today ${today}, catalogue ${opens}`);
    }
    expect(mismatches).toEqual([]);
  });

  it('API-only and experimental flags match today', () => {
    const mismatches: string[] = [];
    for (const b of baseModelRecords) {
      // A disabled base model has no generation row.
      if (b.disabled || !getEcosystemSupport(b.ecosystemId, 'generation')) continue;
      const s = catalogue.generationSettings(b.id);
      const apiOnly = !isSelfHostedEcosystem(ecosystems.find((e) => e.id === b.ecosystemId)?.key);
      if (s?.apiOnly !== apiOnly) mismatches.push(`${b.name}: apiOnly today ${apiOnly}`);
      if (s?.experimental !== !!b.experimental)
        mismatches.push(`${b.name}: experimental today ${!!b.experimental}`);
    }
    expect(mismatches).toEqual([]);
    expect(catalogue.generationSettings(byName('Grok').id)?.apiOnly).toBe(true);
    expect(catalogue.generationSettings(byName('SDXL 1.0').id)?.apiOnly).toBe(false);
  });
});

describe('sampling and base model rows', () => {
  it('a LoRA naming a sampling mode samples a checkpoint with that mode’s sliders', () => {
    const anima = byName('Anima');
    const turbo = byName('Anima Turbo');
    expect(data.samplingMode).toContainEqual(
      expect.objectContaining({
        mode: 'turbo',
        baseModelId: anima.id,
        slidersFromBaseModelId: turbo.id,
      })
    );
    const steps = { min: 4, max: 12, default: 8 };
    const reader = new CatalogueReader({
      ...data,
      version: [
        { id: 1, baseModel: 'Anima', modelType: 'Checkpoint', settings: null },
        { id: 2, baseModel: 'Anima', modelType: 'LORA', settings: { samplingMode: 'turbo' } },
        {
          id: 3,
          baseModel: 'Anima',
          modelType: 'LORA',
          settings: { samplingMode: 'turbo', sampling: { steps } },
        },
        { id: 4, baseModel: 'Anima', modelType: 'LORA', settings: { samplingMode: 'lightning' } },
      ],
    });
    expect(reader.samplingFor(1)).toEqual(catalogue.sampling(anima.id));
    expect(reader.samplingFor(1, [2])).toEqual(catalogue.sampling(turbo.id));
    expect(reader.samplingFor(1, [3])).toEqual({ ...catalogue.sampling(turbo.id), steps });
    // A mode Anima has no row for changes nothing; with two, the first given wins.
    expect(reader.samplingFor(1, [4])).toEqual(catalogue.sampling(anima.id));
    expect(reader.samplingFor(1, [3, 2])).toEqual({ ...catalogue.sampling(turbo.id), steps });
    expect(catalogue.sampling(turbo.id)).not.toEqual(catalogue.sampling(anima.id));
  });

  it('a row with its own band samples with that band', () => {
    const fibo = byName('Fibo 2.0');
    const row = data.samplingMode.find((m) => m.baseModelId === fibo.id && m.mode === 'turbo');
    expect(row?.sampling).toBeDefined();
    const reader = new CatalogueReader({
      ...data,
      version: [
        { id: 1, baseModel: 'Fibo 2.0', modelType: 'Checkpoint', settings: null },
        { id: 2, baseModel: 'Fibo 2.0', modelType: 'LORA', settings: { samplingMode: 'turbo' } },
      ],
    });
    expect(reader.samplingFor(1, [2])).toEqual(row?.sampling);
  });
});
