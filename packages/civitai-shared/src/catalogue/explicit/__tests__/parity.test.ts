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
import { CatalogueReader, baseModelProblems, supportProblems, type BaseModelRow } from '../model';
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
  // The primary key once the rows are in the database; checked while they live in code.
  it('never give one direction two answers for the same type', () => {
    const seen = new Set<string>();
    const clashes: string[] = [];
    for (const f of data.fit) {
      const key = `${f.fromBaseModelId}>${f.toBaseModelId}:${f.modelType}`;
      if (seen.has(key)) clashes.push(key);
      seen.add(key);
    }
    expect(clashes).toEqual([]);
  });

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
      if (!getEcosystemSupport(b.ecosystemId, 'generation')) continue;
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

  it('support rows pass the rules the database cannot hold', () => {
    expect(supportProblems(data)).toEqual([]);
    const grok = byName('Grok').id;
    const broken = {
      ...data,
      baseModelSupport: data.baseModelSupport.map((r) =>
        r.baseModelId === grok && r.support === 'generation'
          ? { ...r, settings: { ...r.settings, defaultVersionId: null } }
          : r
      ),
    };
    expect(supportProblems(broken)).toEqual([
      'Grok is locked but names no default',
      'Grok opens on Grok, which names no default checkpoint',
    ]);
  });
});

describe('sampling and base model rows', () => {
  it('a LoRA naming an accelerator kind samples a checkpoint as its target', () => {
    const anima = byName('Anima');
    const turbo = byName('Anima Turbo');
    expect(data.accelerator).toContainEqual(
      expect.objectContaining({ kind: 'turbo', fromBaseModelId: anima.id, toBaseModelId: turbo.id })
    );
    const steps = { min: 4, max: 12, default: 8 };
    const reader = new CatalogueReader({
      ...data,
      version: [
        { id: 1, baseModel: 'Anima', modelType: 'Checkpoint', settings: null },
        { id: 2, baseModel: 'Anima', modelType: 'LORA', settings: { accelerator: 'turbo' } },
        {
          id: 3,
          baseModel: 'Anima',
          modelType: 'LORA',
          settings: { accelerator: 'turbo', sampling: { steps } },
        },
        { id: 4, baseModel: 'Anima', modelType: 'LORA', settings: { accelerator: 'lightning' } },
      ],
    });
    expect(reader.samplingFor(1)).toEqual(catalogue.sampling(anima.id));
    expect(reader.samplingFor(1, [2])).toEqual(catalogue.sampling(turbo.id));
    expect(reader.samplingFor(1, [3])).toEqual({ ...catalogue.sampling(turbo.id), steps });
    // A kind Anima has no row for changes nothing; with two, the first given wins.
    expect(reader.samplingFor(1, [4])).toEqual(catalogue.sampling(anima.id));
    expect(reader.samplingFor(1, [3, 2])).toEqual({ ...catalogue.sampling(turbo.id), steps });
    expect(catalogue.sampling(turbo.id)).not.toEqual(catalogue.sampling(anima.id));
  });

  it('base model rows pass the rules the database cannot hold', () => {
    expect(baseModelProblems(data)).toEqual([]);
    const sd15 = byName('SD 1.5');
    const broken = {
      ...data,
      baseModel: [
        ...data.baseModel.map((b) =>
          b.id === sd15.id ? { ...b, name: b.key, settings: { ...b.settings, steps: 20 } } : b
        ),
        { ...sd15, id: 9999 },
      ],
    };
    expect(baseModelProblems(broken)).toEqual([
      'SD 1.5 repeats its key as its name',
      'SD 1.5 has malformed settings',
      'two base models keyed SD 1.5',
    ]);
  });
});
