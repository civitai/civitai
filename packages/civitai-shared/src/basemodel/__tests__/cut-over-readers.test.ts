import { describe, expect, it } from 'vitest';
import * as z from 'zod';
import {
  areResourcesCompatible,
  baseModelKeys,
  baseModelsOfSpelling,
  canUseBaseModel,
  getAddonAuctionKeys,
  getAddonLevel,
  getAddonTargets,
  getBaseModelAgreement,
  getBaseModelAttribution,
  getBaseModelFromResources,
  getBaseModelPoweredBy,
  getBaseModelSelectData,
  getBaseModelSeoName,
  getBaseModelsByAir,
  getCompatibleAddonBaseModels,
  getFamilyBaseModels,
  getFitLevel,
  getGenerationSettings,
  getLegacyEcosystemKey,
  hasPrunedFiles,
  isBaseModelDisabled,
  isGenerationSwitchedOff,
  isHiddenBaseModel,
  isMatureRestricted,
  isModelLocked,
  legacyEcosystemKeys,
  makesMediaType,
  matureRestrictedBaseModels,
  selfHostedBaseModels,
  supportsClipSkip,
} from '..';

// What callers of the cut-over readers act on, read from data.ts alone. The rules pinned here are
// the plan's (docs/catalogue-integration-plan.md, step 6 and its behaviour changes).
describe('lookups', () => {
  it('every key validates as an upload or filter value, hidden and disabled included', () => {
    const schema = z.enum(baseModelKeys);
    for (const key of ['SDXL 1.0', 'Nano Banana', 'SDXL Turbo'])
      expect(schema.safeParse(key).success).toBe(true);
    expect(schema.safeParse('No Such Model').success).toBe(false);
  });

  it('only moderators may pick a hidden base model; an unknown one is not hidden', () => {
    expect(isHiddenBaseModel('Nano Banana')).toBe(true);
    expect(canUseBaseModel('Nano Banana')).toBe(false);
    expect(canUseBaseModel('Nano Banana', true)).toBe(true);
    expect(canUseBaseModel('SDXL 1.0')).toBe(true);
    expect(isHiddenBaseModel('No Such Model')).toBe(false);
  });

  it('image filters can offer hidden base models', () => {
    const keys = (data: ReturnType<typeof getBaseModelSelectData>) =>
      data.flatMap((g) => g.items.map((i) => i.value));
    expect(keys(getBaseModelSelectData())).not.toContain('Nano Banana');
    expect(keys(getBaseModelSelectData(undefined, { includeHidden: true }))).toContain(
      'Nano Banana'
    );
  });

  it('select options by media type list only base models of that type', () => {
    const keys = (mediaType: 'image' | 'video') =>
      getBaseModelSelectData(mediaType).flatMap((g) => g.items.map((i) => i.value));
    expect(keys('video')).toContain('Grok');
    expect(keys('video')).not.toContain('SDXL 1.0');
    expect(keys('image')).toContain('Grok');
    expect(getBaseModelSelectData('video').every((g) => g.items.length)).toBe(true);
  });

  it('media type checks: several types count, 3D is its own, Other and unknown are undecided', () => {
    expect(makesMediaType('Grok', 'video')).toBe(true);
    expect(makesMediaType('Grok', 'image')).toBe(true);
    expect(makesMediaType('SDXL 1.0', 'video')).toBe(false);
    expect(makesMediaType('Tripo', 'model3d')).toBe(true);
    expect(makesMediaType('Tripo', 'image')).toBe(false);
    expect(makesMediaType('Other', 'image')).toBeUndefined();
    expect(makesMediaType('No Such Model', 'image')).toBeUndefined();
  });

  it('mature restriction holds for a stored key in any case, per surface', () => {
    expect(isMatureRestricted('Krea 3', 'generation')).toBe(true);
    expect(isMatureRestricted('krea 3', 'generation')).toBe(true);
    expect(isMatureRestricted('Krea 3', 'models')).toBe(false);
    expect(isMatureRestricted('SDXL 1.0', 'generation')).toBe(false);
    expect(isMatureRestricted(null, 'generation')).toBe(false);
    expect(matureRestrictedBaseModels('models')).toContain('Fibo 2.0');
    expect(matureRestrictedBaseModels('models')).not.toContain('Krea 3');
  });

  it("the generator's off switch: disabled or switched off, never merely not generating", () => {
    expect(isGenerationSwitchedOff('SDXL Turbo')).toBe(true);
    expect(isGenerationSwitchedOff('Ideogram 4.0')).toBe(true);
    expect(isGenerationSwitchedOff('SDXL 1.0')).toBe(false);
    expect(isGenerationSwitchedOff('SD 2.0')).toBe(false);
    expect(isGenerationSwitchedOff('No Such Model')).toBe(false);
  });

  it('disabled: a disabled key only', () => {
    expect(isBaseModelDisabled('SD 3')).toBe(true);
    expect(isBaseModelDisabled('SDXL 1.0')).toBe(false);
    expect(isBaseModelDisabled('No Such Model')).toBe(false);
  });

  it('the name search pages use', () => {
    expect(getBaseModelSeoName(undefined)).toBe('Stable Diffusion');
    expect(getBaseModelSeoName(null)).toBe('Stable Diffusion');
    expect(getBaseModelSeoName('No Such Model')).toBe('Other');
    expect(getBaseModelSeoName('ZImageTurbo')).toBe('ZImage');
  });

  it('the uploader asks about pruned files and clip skip only where the base model has them', () => {
    expect(hasPrunedFiles('SD 1.5')).toBe(true);
    expect(supportsClipSkip('SD 1.5')).toBe(true);
    expect(hasPrunedFiles('Flux.1 D')).toBe(false);
    expect(supportsClipSkip('Flux.1 D')).toBe(false);
  });

  it('an AIR segment names its base models, ignoring case', () => {
    const sdxl = getBaseModelsByAir('SDXL');
    expect(sdxl).toEqual(expect.arrayContaining(['SDXL 1.0', 'Pony', 'Illustrious']));
    expect(getBaseModelsByAir('sdxl')).toEqual(sdxl);
    expect(sdxl).not.toContain('SD 1.5');
  });
});

describe('licence terms on the base model', () => {
  it('attribution and powered-by come from the base model', () => {
    expect(getBaseModelAttribution('MiniMax H3 Image')).toBe('MiniMax-H3-Image');
    expect(getBaseModelAttribution('SDXL 1.0')).toBeUndefined();
    expect(getBaseModelPoweredBy('Flux.1 D')).toContain('BLACK FOREST LABS');
    expect(getBaseModelPoweredBy('SDXL 1.0')).toBeUndefined();
  });

  it("Civitai's own agreement is MiniMax H3's alone", () => {
    expect(getBaseModelAgreement('MiniMax H3')).toMatchObject({ partner: 'MiniMax' });
    expect(getBaseModelAgreement('MiniMax H3 Image')).toBeUndefined();
  });
});

describe('old ecosystem keys and families', () => {
  it("a base model's old key: its own where its family split, else its surface's", () => {
    expect(getLegacyEcosystemKey('Flux.2 Klein 9B')).toBe('Flux2Klein_9B');
    expect(getLegacyEcosystemKey('SDXL 1.0')).toBe('SDXL');
    expect(getLegacyEcosystemKey('Anima Turbo')).toBe('Anima');
    expect(getLegacyEcosystemKey('No Such Model')).toBeUndefined();
    expect(legacyEcosystemKeys).toEqual(expect.arrayContaining(['Flux2Klein_9B', 'SDXL']));
  });

  // App Blocks send orchestrator spellings; a split family's spelling must not reach its siblings.
  it('an ecosystem spelling names its base models, ignoring case', () => {
    expect(baseModelsOfSpelling('flux2klein_9b')).toEqual(['Flux.2 Klein 9B']);
    expect(baseModelsOfSpelling('SDXL')).toContain('SDXL 1.0');
    expect(baseModelsOfSpelling('sdxl')).not.toContain('Pony');
    expect(baseModelsOfSpelling('nosuchspelling')).toEqual([]);
  });

  it("a family lists its surfaces' base models", () => {
    const family = 'family:2';
    expect(getFamilyBaseModels(family)).toEqual(expect.arrayContaining(['SD 1.5', 'SDXL 1.0']));
    expect(getFamilyBaseModels(family)).not.toContain('Pony');
    expect(getFamilyBaseModels('SDXL')).toEqual([]);
  });
});

describe('generation settings', () => {
  // The self-hosted toggle switches off exactly the base models that run on our workers.
  it('an API-only base model is not self-hosted', () => {
    expect(getGenerationSettings('Grok')?.apiOnly).toBe(true);
    expect(getGenerationSettings('SDXL 1.0')?.apiOnly).toBe(false);
    expect(selfHostedBaseModels).toContain('SDXL 1.0');
    expect(selfHostedBaseModels).not.toContain('Grok');
  });

  it('a locked base model generates only its default checkpoint', () => {
    expect(isModelLocked('Grok')).toBe(true);
    expect(isModelLocked('SDXL 1.0')).toBe(false);
  });
});

describe('compatibility', () => {
  it('the add-on base models a checkpoint takes', () => {
    const { full } = getCompatibleAddonBaseModels('SDXL 1.0', 'LORA');
    expect(full).toContain('SDXL 1.0');
    expect(full).not.toContain('SD 1.5');
  });

  it('resources fit a checkpoint only if every one does', () => {
    const lora = (baseModel: string) => ({ baseModel, model: { type: 'LORA' } });
    expect(areResourcesCompatible('SDXL 1.0', [lora('SDXL 1.0')])).toBe(true);
    expect(areResourcesCompatible('SDXL 1.0', [lora('SDXL 1.0'), lora('SD 1.5')])).toBe(false);
  });

  it('the checkpoints an add-on generates on', () => {
    expect(getAddonTargets('SD 1.5', 'TextualInversion')).toEqual(
      expect.arrayContaining(['SD 1.5', 'SDXL 1.0'])
    );
    expect(getAddonTargets('SD 1.5', 'LORA')).not.toContain('SDXL 1.0');
    expect(getAddonTargets('SDXL Turbo', 'LORA')).toEqual([]);
  });

  // A challenge entry is judged off-site: SD 2.x does not generate on Civitai, yet its add-ons fit.
  it('fit ignores on-site support where generation does not', () => {
    expect(getFitLevel('SD 2.1', 'SD 2.0', 'LORA')).toBe('full');
    expect(getAddonLevel('SD 2.1', 'SD 2.0', 'LORA')).toBeNull();
    expect(getFitLevel('SDXL 1.0', 'SDXL 1.0', 'Upscaler')).toBe('full');
    expect(getFitLevel('SDXL 1.0', 'Flux.1 D', 'LORA')).toBeNull();
    expect(getFitLevel('SDXL 1.0', 'No Such Model', 'LORA')).toBeNull();
  });

  it('the base model resources imply', () => {
    const lora = { modelType: 'LORA' as const, baseModel: 'SDXL 1.0' };
    const embedding = { modelType: 'TextualInversion' as const, baseModel: 'SD 1.5' };
    // SD 1.5 embeddings work on SDXL; SDXL LoRAs do not work on SD 1.5.
    expect(getBaseModelFromResources([embedding, lora])).toBe('SDXL 1.0');
    expect(getBaseModelFromResources([lora, { modelType: 'Checkpoint', baseModel: 'Pony' }])).toBe(
      'Pony'
    );
    // A version key that is also a surface key stays the version's.
    expect(getBaseModelFromResources([{ modelType: 'Checkpoint', baseModel: 'LTXV' }])).toBe(
      'LTXV'
    );
    expect(getBaseModelFromResources([{ modelType: 'LORA', baseModel: 'Flux2Klein_9B' }])).toBe(
      'Flux.2 Klein 9B'
    );
    expect(getBaseModelFromResources([{ modelType: 'LORA', baseModel: 'Other' }])).toBeUndefined();
    expect(getBaseModelFromResources([])).toBeUndefined();
  });
});

describe('auctions', () => {
  it("an add-on bids under its own base model's auction first, then its surface's", () => {
    expect(getAddonAuctionKeys('ZImageTurbo')).toEqual(['ZImageTurbo', 'ZImage']);
    expect(getAddonAuctionKeys('SDXL 1.0')).toEqual(['SDXL 1.0', 'SDXL']);
    expect(getAddonAuctionKeys('No Such Model')).toEqual([]);
  });
});
