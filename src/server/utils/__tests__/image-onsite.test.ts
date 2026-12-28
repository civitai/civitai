import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { getGeneratingBaseModels, getLegacyEcosystemKey } from '@civitai/shared/basemodel2';
import {
  ON_SITE_AUDIO_ECOSYSTEMS,
  ON_SITE_SOURCE_WORKFLOWS,
  isImageMetaOnSite,
} from '~/server/utils/image-onsite';

describe('isImageMetaOnSite', () => {
  it('reads image meta with civitaiResources as on-site', () => {
    expect(isImageMetaOnSite({ prompt: 'a cat', civitaiResources: [{ modelVersionId: 1 }] })).toBe(
      true
    );
    expect(
      isImageMetaOnSite({ civitaiResources: [], Model: 'urn:air:sdxl:checkpoint:civitai:1@2' })
    ).toBe(true);
  });

  it('reads external image meta as not on-site', () => {
    expect(isImageMetaOnSite({ prompt: 'a cat', steps: 20, sampler: 'Euler a' })).toBe(false);
    expect(isImageMetaOnSite({ civitaiResources: [], Version: 'v1.6.0' })).toBe(false);
    expect(isImageMetaOnSite({ civitaiResources: [], Model: 'sdxl_base' })).toBe(false);
    expect(isImageMetaOnSite(null)).toBe(false);
  });

  // Songs from API-only audio ecosystems read as made on Civitai (PR #11929).
  it.each(['Ace', 'MiniMaxMusic3', 'YuE2', 'Sonilo', 'SeedAudio'])(
    'reads a %s song made in the generator as on-site',
    (ecosystem) => {
      expect(
        isImageMetaOnSite({ seed: 1, prompt: 'a song', workflow: 'txt2music', ecosystem })
      ).toBe(true);
    }
  );

  it('reads song-shaped meta as not on-site unless it is all there', () => {
    const song = { prompt: 'a song', workflow: 'txt2music', ecosystem: 'SeedAudio' };
    expect(isImageMetaOnSite({ ...song, workflow: 'txt2img' })).toBe(false);
    expect(isImageMetaOnSite({ ...song, ecosystem: 'SDXL' })).toBe(false);
    expect(isImageMetaOnSite({ prompt: 'a song', workflow: 'txt2music' })).toBe(false);
    expect(isImageMetaOnSite({ ...song, Version: 'v1' })).toBe(false);
    expect(isImageMetaOnSite({ ...song, Model: 'sdxl_base' })).toBe(false);
  });
});

// Upscaled and interpolated videos with no civitaiResources posted as "External Generator".
describe('a post from a workflow that takes a source', () => {
  it.each([
    'vid2vid:upscale',
    'vid2vid:interpolate',
    'vid2vid:preprocess',
    'img2img:preprocess',
    'img2img:remove-background',
  ])('reads %s with no civitaiResources as on-site', (workflow) => {
    expect(isImageMetaOnSite({ workflow, seed: 1 })).toBe(true);
  });

  it('still reads off-site tool markers as not on-site', () => {
    expect(isImageMetaOnSite({ workflow: 'vid2vid:upscale', Version: 'v1' })).toBe(false);
    expect(isImageMetaOnSite({ workflow: 'vid2vid:upscale', Model: 'sdxl_base' })).toBe(false);
    expect(isImageMetaOnSite({ workflow: 'txt2vid' })).toBe(false);
  });
});

describe('feed-go reads the same on-site lists', () => {
  const goSource = readFileSync(
    join(process.cwd(), 'apps/feed-go/internal/generationdata/generationdata.go'),
    'utf8'
  );
  const goMapKeys = (name: string) => {
    const body = goSource.match(new RegExp(`var ${name} = map\\[string\\]bool\\{([^}]*)\\}`))?.[1];
    return [...(body ?? '').matchAll(/"([^"]+)": true/g)].map((m) => m[1]).sort();
  };

  it.each([
    ['onSiteAudioEcosystems', ON_SITE_AUDIO_ECOSYSTEMS],
    ['onSiteSourceWorkflows', ON_SITE_SOURCE_WORKFLOWS],
  ] as const)('%s', (name, set) => {
    expect(goMapKeys(name)).toEqual([...set].sort());
  });
});

// Song meta records the previous release's ecosystem key, so the set holds those.
it('knows every audio ecosystem the generator offers (mirror it in apps/feed-go/internal/generationdata)', () => {
  const legacyKeys = getGeneratingBaseModels('audio').map(getLegacyEcosystemKey);
  expect([...ON_SITE_AUDIO_ECOSYSTEMS].sort()).toEqual([...new Set(legacyKeys)].sort());
});
