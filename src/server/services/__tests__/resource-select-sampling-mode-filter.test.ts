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
  filterTurbo: false,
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
  it('asks Meilisearch for versions of the mode', () => {
    expect(filterFor({ filterSamplingMode: 'lightning' })).toContain(
      'versions.samplingMode = "lightning"'
    );
  });

  // A previous-release client sends only the boolean; documents indexed before
  // `versions.samplingMode` carry only the turbo flag.
  it.each([
    ['the boolean', { filterTurbo: true }],
    ['the turbo mode', { filterSamplingMode: 'turbo' as const }],
    ['both', { filterTurbo: true, filterSamplingMode: 'turbo' as const }],
  ])('reads %s as the indexed turbo flag', (_, over) => {
    const filter = filterFor(over);
    expect(filter.match(/versions\.turbo = true/g)).toHaveLength(1);
    expect(filter).not.toContain('versions.samplingMode');
  });

  // The pin prepends official models whatever their mode, so a mode filter must turn it off.
  it('turns the official pin off', () => {
    expect(isOfficialPinActive(input())).toBe(true);
    expect(isOfficialPinActive(input({ filterSamplingMode: 'turbo' }))).toBe(false);
    expect(isOfficialPinActive(input({ filterTurbo: true }))).toBe(false);
  });

  // Off the filterable list, Meili rejects the whole search and the picker shows nothing at all.
  it('filters on an attribute the index is told to make filterable', async () => {
    const { modelsFilterableAttributes } = await import(
      '~/server/search-index/filterable-attributes'
    );
    expect(modelsFilterableAttributes).toContain('versions.samplingMode');
  });
});
