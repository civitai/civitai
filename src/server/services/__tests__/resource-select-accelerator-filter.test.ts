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

describe('the picker’s accelerator filter', () => {
  it('asks Meilisearch for accelerator versions of the kind', () => {
    expect(filterFor({ filterAccelerator: 'lightning' })).toContain(
      'versions.accelerator = "lightning"'
    );
  });

  // Mid-deploy, a client of the previous release still sends the boolean.
  it('reads the previous release’s turbo filter as the turbo kind', () => {
    expect(filterFor({ filterTurbo: true })).toContain('versions.accelerator = "turbo"');
  });

  it('takes the kind over the previous release’s turbo filter', () => {
    const filter = filterFor({ filterAccelerator: 'lightning', filterTurbo: true });
    expect(filter).toContain('versions.accelerator = "lightning"');
    expect(filter).not.toContain('versions.accelerator = "turbo"');
  });

  // The pin prepends official models whatever their kind, so a kind filter must turn it off.
  it('turns the official pin off', () => {
    expect(isOfficialPinActive(input())).toBe(true);
    expect(isOfficialPinActive(input({ filterAccelerator: 'turbo' }))).toBe(false);
    expect(isOfficialPinActive(input({ filterTurbo: true }))).toBe(false);
  });

  it('asks for nothing of the kind when it is off', () => {
    expect(filterFor()).not.toContain('versions.accelerator');
  });

  // Off the filterable list, Meili rejects the whole search and the picker shows nothing at all.
  it('filters on an attribute the index is told to make filterable', async () => {
    const { modelsFilterableAttributes } = await import(
      '~/server/search-index/filterable-attributes'
    );
    expect(modelsFilterableAttributes).toContain('versions.accelerator');
  });
});
