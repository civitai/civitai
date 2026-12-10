import { describe, expect, it } from 'vitest';
import type { ModelType } from '@civitai/db-schema/enums';
import * as old from '../basemodel.constants';
import * as next from '../basemodel2';
import { FEW_STEP_BUILDS } from '../catalogue/explicit/from-constants';

// Each function in basemodel2/ against the export it replaces, for every base model
// today's constants know. Base models the catalogue adds (the few-step builds) have no old
// answer, so the comparisons run over today's records.
const records = old.baseModelRecords;
const types = [...new Set(old.ecosystemSupport.flatMap((s) => s.modelTypes))] as ModelType[];
const known = new Set(records.map((b) => b.name));
const knownOnly = (keys: string[]) => keys.filter((k) => known.has(k));
const isModel3d = (b: (typeof records)[number]) => old.MODEL3D_ECOSYSTEM_IDS.has(b.ecosystemId);

describe('base models', () => {
  it('every record is found by its key', () => {
    const missing = records
      .filter((b) => next.getBaseModel(b.name)?.id !== b.id)
      .map((b) => b.name);
    expect(missing).toEqual([]);
    expect(next.getBaseModel('No Such Model')).toBeUndefined();
  });

  it('selectable base models match, for users and moderators', () => {
    for (const isModerator of [false, true]) {
      const today = old.getActiveBaseModels(isModerator).map((b) => b.name);
      const derived = knownOnly(next.getSelectableBaseModels(isModerator).map((b) => b.key));
      expect(derived).toEqual(today);
    }
    expect(knownOnly(next.getSelectableBaseModels().map((b) => b.key))).toEqual(
      old.activeBaseModels
    );
  });

  it('disabled base models are the deprecated list', () => {
    expect(knownOnly([...next.disabledBaseModelKeys])).toEqual(old.DEPRECATED_BASE_MODELS);
    for (const b of records) expect(next.isBaseModelDisabled(b.name)).toBe(!!b.disabled);
    expect(old.DEPRECATED_BASE_MODELS.length).toBeGreaterThan(0);
  });

  it('select options sit under the same group headings', () => {
    const groupOf = (data: typeof old.baseModelSelectData) =>
      new Map(data.flatMap((g) => g.items.map((i) => [i.value, g.group] as const)));
    const today = groupOf(old.baseModelSelectData);
    const derived = groupOf(next.getBaseModelSelectData());
    const mismatches = [...today]
      .filter(([key, group]) => derived.get(key) !== group)
      .map(([key, group]) => `${key}: today ${group}, new ${derived.get(key)}`);
    expect(mismatches).toEqual([]);
  });

  it('select options by media type list only base models of that type', () => {
    const keysOf = (mediaType: 'image' | 'video') =>
      next.getBaseModelSelectData(mediaType).flatMap((g) => g.items.map((i) => i.value));
    const video = keysOf('video');
    expect(video).toContain('Grok');
    expect(video).not.toContain('SDXL 1.0');
    expect(keysOf('image')).toContain('Grok');
    expect(next.getBaseModelSelectData('video').every((g) => g.items.length)).toBe(true);
  });
});

describe('per base model facts', () => {
  it('media type, except that the 3D models output model3d', () => {
    const mismatches = [...records.map((b) => b.name), 'No Such Model']
      .filter((name) => !records.some((b) => b.name === name && isModel3d(b)))
      .filter((name) => next.getBaseModelMediaType(name) !== old.getBaseModelMediaType(name));
    expect(mismatches).toEqual([]);
    const tripo = records.find(isModel3d)!;
    expect(next.getBaseModelMediaType(tripo.name)).toBe('model3d');
    expect(next.getBaseModelMediaType('Other')).toBeUndefined();
  });

  it('search name, including no base model and an unknown one', () => {
    const mismatches = records
      .filter((b) => next.getBaseModelSeoName(b.name) !== old.getBaseModelSeoName(b.name))
      .map((b) => b.name);
    expect(mismatches).toEqual([]);
    for (const k of [undefined, 'No Such Model'])
      expect(next.getBaseModelSeoName(k)).toBe(old.getBaseModelSeoName(k));
  });

  it('licence terms', () => {
    const mismatches = records
      .filter((b) => {
        const today = old.getBaseModelLicense(b.id);
        const next_ = next.getBaseModelLicence(b.name);
        return (
          (today?.name ?? null) !== (next_?.name ?? null) ||
          (today?.notice ?? null) !== (next_?.notice ?? null) ||
          !!today?.nonCommercial !== !!next_?.nonCommercial ||
          (today?.attribution ?? null) !== (next_?.attribution ?? null)
        );
      })
      .map((b) => b.name);
    expect(mismatches).toEqual([]);
  });

  it('full or pruned files, and clip skip', () => {
    for (const k of [...records.map((b) => b.name), null, undefined, 'No Such Model']) {
      expect(next.hasPrunedFiles(k)).toBe(old.baseModelHasFileSize(k));
      expect(next.supportsClipSkip(k)).toBe(old.baseModelSupportsClipSkip(k));
    }
  });
});

describe('support', () => {
  it('generation, at all and per add-on type', () => {
    const mismatches: string[] = [];
    for (const b of records)
      for (const type of [undefined, ...types])
        if (
          next.isSupported(b.name, 'generation', type) !==
          old.isModelSupported(b.id, 'generation', type)
        )
          mismatches.push(`${b.name} ${type ?? 'any'}`);
    expect(mismatches).toEqual([]);
  });

  it('generation by base model, as the generator asks it', () => {
    for (const b of records) {
      expect(next.isSupported(b.name, 'generation')).toBe(old.hasGenerationSupport(b.name));
      for (const type of types)
        expect(next.isSupported(b.name, 'generation', type)).toBe(
          old.isBaseModelGenerationSupported(b.name, type)
        );
    }
  });

  // Over base models that generate: today's list also carries locks of ecosystems that do not
  // (Mochi, the original Wan Video ones), which nothing can act on.
  it('locked base models', () => {
    const mismatches = records
      .filter((b) => old.hasGenerationSupport(b.name))
      .filter((b) => next.isModelLocked(b.name) !== old.isModelLockedBaseModel(b.name))
      .map((b) => b.name);
    expect(mismatches).toEqual([]);
  });

  it('the generator names each member of a grouped picker entry as its ecosystem does', () => {
    const grouped = new Set(old.ecosystemGroups.flatMap((g) => g.ecosystemIds));
    const mismatches = records
      .filter((b) => grouped.has(b.ecosystemId) && old.hasGenerationSupport(b.name))
      .filter(
        (b) => next.getGeneratorLabel(b.name) !== old.ecosystemById.get(b.ecosystemId)?.displayName
      )
      .map((b) => b.name);
    expect(mismatches).toEqual([]);
  });

  // Except that a disabled base model takes no bids; today's rule never looked.
  it('auctionable base models', () => {
    for (const b of records.filter((r) => r.disabled)) expect(next.canAuction(b.name)).toBe(false);
    const mismatches = records
      .filter((b) => !b.disabled)
      .filter((b) => next.canAuction(b.name) !== old.getCanAuctionForGeneration(b.name))
      .map((b) => `${b.name}: today ${old.getCanAuctionForGeneration(b.name)}`);
    expect(mismatches).toEqual([]);
    expect(next.canAuction(undefined)).toBe(false);
  });
});

// No old export to compare with: training AIRs are new data.
describe('training AIRs', () => {
  it('a trained LoRA AIR finds every base model that trains under it', () => {
    expect(next.getBaseModelsByTrainingAir('sdxl')).toEqual([
      'Illustrious',
      'NoobAI',
      'Pony',
      'SDXL 1.0',
    ]);
    expect(next.getBaseModelsByTrainingAir('flux2klein')).toEqual([
      'Flux.2 Klein 9B-base',
      'Flux.2 Klein 4B-base',
    ]);
    expect(next.getBaseModelsByTrainingAir('ace_step_15_xl')).toEqual(['ACE Audio']);
    expect(next.getBaseModelsByTrainingAir('mossImage')).toEqual(['MOSS Image']);
    expect(next.getBaseModelsByTrainingAir('ltxv2')).toEqual([]);
  });

  it('a base model trains under its own AIR unless its training row says otherwise', () => {
    expect(next.getTrainingAirs('SDXL 1.0')).toEqual(['sdxl']);
    expect(next.getTrainingAirs('Flux.3 Klein-base')).toEqual(['flux3klein']);
    expect(next.getTrainingAirs('ACE Audio')).toEqual(['ace_step_15', 'ace_step_15_xl']);
  });
});

describe('compatibility', () => {
  const checkpoints = records.filter((b) => !b.disabled && old.hasGenerationSupport(b.name));

  it('the add-on level of every base model on every checkpoint, for every type', () => {
    const mismatches: string[] = [];
    for (const c of checkpoints)
      for (const a of records)
        for (const type of types) {
          // What the generator acts on today: the add-on must generate the type, then the
          // ecosystems' support decides.
          const today = old.isBaseModelGenerationSupported(a.name, type)
            ? old.getGenerationSupport(c.ecosystemId, a.ecosystemId, type)
            : null;
          const derived = next.getAddonLevel(c.name, a.name, type);
          if (derived !== today)
            mismatches.push(`${a.name} on ${c.name} ${type}: today ${today}, new ${derived}`);
        }
    expect(mismatches).toEqual([]);
  });

  it('compatible add-on base models per checkpoint', () => {
    for (const c of checkpoints)
      for (const type of types) {
        const today = old.getCompatibleBaseModels(c.ecosystemId, type);
        const derived = next.getCompatibleAddonBaseModels(c.name, type);
        expect(knownOnly(derived.full).sort()).toEqual(today.full.map((b) => b.name).sort());
        expect(knownOnly(derived.partial).sort()).toEqual(today.partial.map((b) => b.name).sort());
      }
  });

  it('resource checks keep and drop the same resources', () => {
    const resources = [
      ...records.flatMap((b, i) =>
        types.map((type, j) => ({ id: i * 100 + j, baseModel: b.name, model: { type } }))
      ),
      { id: -1, model: { type: 'LORA' } },
      { id: -2, baseModel: 'No Such Model', model: { type: 'LORA' } },
    ];
    for (const c of checkpoints) {
      const today = old.filterCompatibleResources(c.ecosystemId, resources).map((r) => r.id);
      const derived = next.filterCompatibleResources(c.name, resources).map((r) => r.id);
      expect(derived).toEqual(today);
      expect(next.areResourcesCompatible(c.name, resources)).toBe(
        old.areResourcesCompatible(c.ecosystemId, resources)
      );
    }
  });
});

describe('surfaces', () => {
  const surfaceKeys = new Set(next.getSurfaces().map((e) => e.key));
  const model3dKeys = new Set(old.MODEL3D_ECOSYSTEM_KEYS);
  const ecoKeyOf = (baseModelKey: string | null) =>
    old.ecosystemById.get(records.find((b) => b.name === baseModelKey)?.ecosystemId ?? -1)?.key;

  it.each([undefined, 'image', 'video', 'audio', 'model3d'] as const)(
    'surfaces, names, descriptions and families, for output type %s',
    (outputType) => {
      // The 3D models output model3d, not image (decision 2), so they leave the image list.
      const today = old
        .getEcosystemDisplayItems({ outputType })
        .filter((i) => surfaceKeys.has(i.key))
        .filter((i) => outputType !== 'image' || !model3dKeys.has(i.key));
      const derived = next.getSurfaces({ outputType });
      expect(derived.map((e) => e.key)).toEqual(today.map((i) => i.key));
      for (const [i, e] of derived.entries()) {
        expect(e.name).toBe(today[i].name);
        expect(e.description).toBe(today[i].description ?? null);
        expect(e.family?.name ?? null).toBe(
          old.ecosystemFamilies.find((f) => f.id === today[i].familyId)?.name ?? null
        );
      }
    }
  );

  it('compatible surfaces first, keeping picker order', () => {
    const accepted = (ecoKey?: string) => !!ecoKey && ecoKey.localeCompare('M') < 0;
    const today = old
      .getEcosystemDisplayItems({ isCompatible: accepted })
      .filter((i) => surfaceKeys.has(i.key));
    const derived = next.getSurfaces({
      isCompatible: (e) => accepted(ecoKeyOf(e.defaultBaseModel)),
    });
    expect(derived.map((e) => [e.key, e.compatible])).toEqual(
      today.map((i) => [i.key, i.compatible])
    );
    expect(derived.some((e) => !e.compatible)).toBe(true);
  });

  it('families by name', () => {
    expect(next.getSurfaceFamilies().map((f) => f.name)).toEqual(
      [...old.ecosystemFamilies].sort((a, b) => a.name.localeCompare(b.name)).map((f) => f.name)
    );
  });

  it('a surface listing image and video shows under both', () => {
    const grok = next.getSurfaceFor('Grok')!;
    for (const outputType of ['image', 'video'] as const)
      expect(next.getSurfaces({ outputType }).map((e) => e.key)).toContain(grok.key);
  });
});

describe('add-on options and defaults', () => {
  // Except that an add-on whose own base model does not generate its type is not offered:
  // today's resource options list AuraFlow LoRAs on Pony V7, which generation then refuses
  // (`isBaseModelGenerationSupported`), as the picker's own list already does.
  it('the add-on base models a checkpoint offers, per type', () => {
    const mismatches: string[] = [];
    for (const c of records.filter((b) => !b.disabled && old.hasGenerationSupport(b.name))) {
      const eco = old.ecosystemById.get(c.ecosystemId)!.key;
      const today = old
        .getGenerationBaseModelResourceOptions(eco)
        .map((o) => ({
          type: o.type,
          full: o.baseModels.filter((a) => old.isBaseModelGenerationSupported(a, o.type)),
          partial: o.partialSupport.filter((a) => old.isBaseModelGenerationSupported(a, o.type)),
        }))
        .filter((o) => o.full.length || o.partial.length);
      const derived = next.getAddonOptions(c.name);
      const norm = (o: { type: string; full: string[]; partial: string[] }[]) =>
        o
          .map((x) => `${x.type}: ${knownOnly(x.full).sort()} | ${knownOnly(x.partial).sort()}`)
          .sort();
      if (JSON.stringify(norm(derived)) !== JSON.stringify(norm(today)))
        mismatches.push(
          `${c.name}\n  today ${norm(today).join('\n        ')}\n  new   ${norm(derived).join(
            '\n        '
          )}`
        );
    }
    expect(mismatches).toEqual([]);
  });

  // Plus each few-step build's first version; base models may also declare defaults of their own.
  it('every default checkpoint of a generating base model is prefetched', () => {
    const generating = records.filter((b) => old.hasGenerationSupport(b.name));
    const today = generating.map((b) => old.getEcosystemDefaults(b.ecosystemId)?.model?.id);
    const builds = FEW_STEP_BUILDS.map((b) => b.versionIds[0]);
    expect(
      [...today, ...builds].filter((id) => id && !next.allDefaultVersionIds.includes(id))
    ).toEqual([]);
  });

  // The 3D models generate model3d, not image.
  it('base models generating each output type, by ecosystem', () => {
    const model3d = new Set(old.MODEL3D_ECOSYSTEM_KEYS);
    for (const type of ['image', 'video', 'audio'] as const) {
      const derived = new Set(
        knownOnly(next.getGeneratingBaseModels(type)).map((k) => ecoKeyFor(k))
      );
      expect([...derived].sort()).toEqual(
        old
          .getGenerationEcosystemsForMediaType(type)
          .filter((k) => !model3d.has(k))
          .sort()
      );
    }
  });

  // Anima and Fibo 2.0 differ by decision: their turbo LoRAs sample as their Turbo checkpoint does,
  // not as today's turbo preset (design doc, decision 5). A Turbo build offers no mode, though it
  // shares its ecosystem's preset today.
  it('the turbo sampling mode samples as today’s turbo preset, or as the Turbo build where decided', () => {
    for (const b of records) {
      const today = old.getEcosystemTurboSettings(b.ecosystemId);
      const derived = next.getSamplingModes(b.name).find((m) => m.mode === 'turbo');
      if (!today || b.name.endsWith(' Turbo')) expect(derived).toBeUndefined();
      else if (b.name === 'Anima')
        expect(derived?.sampling).toEqual(
          next.catalogue.sampling(next.getBaseModel('Anima Turbo')!.id)
        );
      else if (b.name === 'Fibo 2.0')
        expect(derived?.sampling).toEqual({
          cfgScale: { min: 1, max: 5, default: 1, step: 0.5 },
          steps: { min: 1, max: 12, default: 4, step: 1 },
        });
      else expect(derived?.sampling).toEqual({ cfgScale: today.cfgScale, steps: today.steps });
    }
  });
});

function ecoKeyFor(baseModelKey: string) {
  return old.ecosystemById.get(records.find((b) => b.name === baseModelKey)!.ecosystemId)!.key;
}

describe('saved params', () => {
  it('an old ecosystem key resolves to a base model on the surface its base models are listed in', () => {
    const wrong = old.ecosystems.flatMap((e) => {
      const surface = records
        .filter((b) => b.ecosystemId === e.id)
        .map((b) => next.getSurfaceFor(b.name)?.key)
        .find(Boolean);
      const resolved = next.resolveBaseModel(e.key);
      if (!surface || !resolved) return [];
      return next.getSurfaceFor(resolved)?.key === surface ? [] : [`${e.key} -> ${resolved}`];
    });
    expect(wrong).toEqual([]);
  });

  it('every old ecosystem key with a listed base model resolves', () => {
    const unresolved = old.ecosystems
      .filter((e) => records.some((b) => b.ecosystemId === e.id && next.getSurfaceFor(b.name)))
      .filter((e) => !next.resolveBaseModel(e.key))
      .map((e) => e.key);
    expect(unresolved).toEqual([]);
  });

  it('a base model key is itself, and a surface key its default base model', () => {
    expect(next.resolveBaseModel('Flux.2 Klein 4B')).toBe('Flux.2 Klein 4B');
    expect(next.resolveBaseModel('SDXL')).toBe('SDXL 1.0');
    expect(next.resolveBaseModel('WanVideo-25-I2V')).toBe('Wan Video 2.5 I2V');
    expect(next.resolveBaseModel('Flux2Klein_4B')).toBe('Flux.2 Klein 4B');
    expect(next.resolveBaseModel('No Such Key')).toBeUndefined();
  });

  it("a split family's old key is its own base model, not the surface default", () => {
    expect(next.resolveBaseModel('WanVideo-25-T2V')).toBe('Wan Video 2.5 T2V');
    expect(next.resolveBaseModel('WanVideo14B_I2V_480p')).toBe('Wan Video 14B i2v 480p');
    expect(next.resolveBaseModel('LTXV25')).toBe('LTXV 2.5');
    expect(next.resolveBaseModel('ZImageBase')).toBe('ZImageBase');
  });

  // The picker hands over a surface key; `LTXV` is also an older base model that doesn't generate.
  it('a surface key is its default even where a base model shares the key', () => {
    expect(next.resolveBaseModel('LTXV')).toBe('LTXV 2.3');
  });

  // A stored gate rule on one split-family key must not gate that key's siblings.
  it("an old surface key names the surface's base models that have no key of their own", () => {
    expect(next.baseModelsOfEcosystem('Flux2Klein_9B')).toEqual(['Flux.2 Klein 9B']);
    expect(next.baseModelsOfEcosystem('WanVideo')).not.toContain('Wan Video 2.5 T2V');
    expect(next.baseModelsOfEcosystem('SDXL')).toContain('SDXL Lightning');
  });
});

describe('generating base models of a surface', () => {
  // A switched-off generation row still has settings; counting it would leave a surface open,
  // and land a pick, on a base model that doesn't generate.
  it('leaves out a base model whose generation is switched off', () => {
    expect(next.getSurfaceBaseModels('Ideogram')).toContain('Ideogram 4.0');
    expect(next.getSurfaceGeneratingBaseModels('Ideogram')).not.toContain('Ideogram 4.0');
    const wrong = next
      .getSurfaces()
      .flatMap((s) => next.getSurfaceGeneratingBaseModels(s.key))
      .filter((b) => !next.isSupported(b, 'generation'));
    expect(wrong).toEqual([]);
  });
});
