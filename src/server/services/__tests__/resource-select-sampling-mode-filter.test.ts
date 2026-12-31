import { describe, expect, it } from 'vitest';
import { buildFilter, isOfficialPinActive } from '~/server/services/resource-select.service';
import type { GetResourceSelectInput } from '~/server/schema/model.schema';

const input = (overrides: Partial<GetResourceSelectInput> = {}): GetResourceSelectInput => ({
  tab: 'all',
  selectSource: 'generation',
  sort: 'relevance',
  limit: 20,
  resources: [{ type: 'LORA', baseModels: ['MOSS Image'] }],
  filterTypes: [],
  filterBaseModels: [],
  filterLoaded: false,
  excludedVersionIds: [],
  ...overrides,
});

const filterFor = (overrides?: Partial<GetResourceSelectInput>) =>
  buildFilter({
    input: input(overrides),
    user: { id: 1, isModerator: false },
    tabIds: null,
    coverageNext: true,
    member: true,
  }) ?? '';

describe('the picker’s sampling mode filter', () => {
  it.each(['lightning', 'turbo'] as const)('asks Meilisearch for versions of mode %s', (mode) => {
    expect(filterFor({ filterSamplingMode: mode })).toContain(`versions.samplingMode = "${mode}"`);
  });

  // The pin prepends official models whatever their mode, so a mode filter must turn it off.
  it('turns the official pin off', () => {
    expect(isOfficialPinActive(input())).toBe(true);
    expect(isOfficialPinActive(input({ filterSamplingMode: 'turbo' }))).toBe(false);
  });

  // Off the filterable list, Meili rejects the whole search and the picker shows nothing at all.
  it('filters on an attribute the index is told to make filterable', async () => {
    const { modelsFilterableAttributes } = await import(
      '~/server/search-index/filterable-attributes'
    );
    expect(modelsFilterableAttributes).toContain('versions.samplingMode');
  });
});
