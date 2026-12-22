import { modelVersionPricingSignals } from '@civitai/buzz';
import { describe, expect, it } from 'vitest';
import {
  toCoverageUpdateDocument,
  toIndexedVersion,
  toIndexedVersions,
} from '~/server/search-index/models-index-versions';
import { ModelVersionFlag } from '~/shared/constants/model-version-flags.constants';

const { PartnerService, PartnerTrains, NotEvictable, GenerationDisabled } = ModelVersionFlag;
const shown = { buzz: false, downloads: false, generations: false };

const version = (id: number, flags: number) =>
  ({
    id,
    name: `v${id}`,
    flags,
    baseModel: 'SDXL 1.0',
    nsfwLevel: 1,
    generatorLoaded: true,
    usageControl: 'Download',
    generationCoverage: { covered: true, coveredNext: true },
    files: [],
    hashes: [{ hash: 'abc', hashType: 'SHA256' }],
    settings: null,
    metrics: [{ downloadCount: 1, generationCount: 2, thumbsUpCount: 3, thumbsDownCount: 0 }],
    trainedWords: [],
  } as never);

const cases = [
  [
    'partner that trains, with other bits',
    PartnerService | PartnerTrains | NotEvictable,
    true,
    true,
  ],
  ['partner only', PartnerService | GenerationDisabled, true, false],
  ['no partner bits', NotEvictable, false, false],
] as const;

describe('models search document versions carry the disclosure, never the raw flags', () => {
  it.each(cases)('version: %s', (_, flags, partnerService, partnerTrains) => {
    const doc = toIndexedVersion(version(1, flags), shown);
    expect(doc).not.toHaveProperty('flags');
    expect(doc).toMatchObject({ id: 1, partnerService, partnerTrains });
  });

  it.each(cases)('versions[]: %s', (_, flags, partnerService, partnerTrains) => {
    const [doc] = toIndexedVersions([version(1, flags)], {
      hidden: shown,
      paidAccessTerms: new Map(),
      eligibility: [{ canGenerate: true, canGenerateNext: true }],
    });
    expect(doc).not.toHaveProperty('flags');
    expect(doc).toMatchObject({ id: 1, partnerService, partnerTrains });
  });

  it.each(cases)('moderator coverage reindex: %s', (_, flags, partnerService, partnerTrains) => {
    const update = toCoverageUpdateDocument(
      {
        id: 10,
        type: 'Checkpoint',
        modelVersions: [version(1, flags), version(2, 0)],
      },
      new Map()
    );
    expect(update?.version).not.toHaveProperty('flags');
    expect(update?.version).toMatchObject({ id: 1, partnerService, partnerTrains });
    expect(update?.versions.map((v) => 'flags' in v)).toEqual([false, false]);
    expect(update?.versions[0]).toMatchObject({ partnerService, partnerTrains });
    expect(update?.versions[1]).toMatchObject({ partnerService: false, partnerTrains: false });
  });
});

// The picker's Turbo and mode filters read these, so a LoRA saved under an older settings shape
// must index the same as one saved with `samplingMode`.
describe('models search document versions carry the sampling mode from every settings shape', () => {
  const band = { steps: { min: 4, max: 8, default: 6 }, cfgScale: { min: 1, max: 2, default: 1 } };
  it.each([
    ['samplingMode', { samplingMode: 'lightning' }, 'lightning', false],
    ['a turbo block alone', { turbo: band }, 'turbo', true],
    ['a mode switched off beside a stale block', { samplingMode: null, turbo: band }, null, false],
    ['no settings', null, null, false],
  ])('%s', (_, settings, samplingMode, turbo) => {
    const [doc] = toIndexedVersions([{ ...(version(1, 0) as object), settings } as never], {
      hidden: shown,
      paidAccessTerms: new Map(),
      eligibility: [{ canGenerate: true, canGenerateNext: true }],
    });
    expect(doc).toMatchObject({ samplingMode, turbo });
  });
});

describe('versions[].price, what the Search price filter ranges over', () => {
  const gate = (terms: unknown) => ({ endsAt: null, terms: terms as never });
  const paidAccessTerms = new Map([
    [1, gate({ download: { price: 500 } })],
    [2, gate({ generation: { price: 800 } })],
    [3, gate({ generation: { free: true, price: 300 } })],
  ]);
  const ids = [1, 2, 3, 4];
  const versions = ids.map((id) => version(id, 0));
  const expectedPricing = ids.map((id) =>
    modelVersionPricingSignals({ paidAccess: paidAccessTerms.get(id) ?? null })
  );
  // The feed's list price (#11385): download, else a paid generation grant; ungated is free; a gate
  // with no chargeable price is null, which Meilisearch counts as existing, so no range matches it.
  const expected = [500, 800, null, 0];

  it('is the list price of each version', () => {
    const docs = toIndexedVersions(versions, {
      hidden: shown,
      paidAccessTerms,
      eligibility: versions.map(() => ({ canGenerate: true, canGenerateNext: true })),
    });
    expect(docs.map((v) => v.price)).toEqual(expected);
    // Hide Paid reads `pricing`, so it must come from the same version's gate, not a neighbour's.
    expect(docs.map((v) => v.pricing)).toEqual(expectedPricing);
    expect(docs[0].pricing).not.toEqual(docs[3].pricing);
  });

  // The coverage reindex replaces `versions` whole: a version it writes without a price drops out of
  // every Search price range until the model is next reindexed.
  it('survives the moderator coverage reindex', () => {
    const update = toCoverageUpdateDocument(
      { id: 10, type: 'Checkpoint', modelVersions: versions },
      paidAccessTerms
    );
    expect(update?.versions.map((v) => v.price)).toEqual(expected);
    expect(update?.versions.map((v) => v.pricing)).toEqual(expectedPricing);
  });
});
