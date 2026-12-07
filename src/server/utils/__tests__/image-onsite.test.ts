import { describe, expect, it } from 'vitest';
import { getGenerationEcosystemsForMediaType } from '~/shared/constants/basemodel.constants';
import { ON_SITE_AUDIO_ECOSYSTEMS, isImageMetaOnSite } from '~/server/utils/image-onsite';
import { MediaType } from '~/shared/utils/prisma/enums';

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

// feed-go's onSiteAudioEcosystems copies this list; a new audio ecosystem fails here first.
it('knows every audio ecosystem the generator offers (mirror it in apps/feed-go/internal/generationdata)', () => {
  expect([...ON_SITE_AUDIO_ECOSYSTEMS].sort()).toEqual(
    getGenerationEcosystemsForMediaType(MediaType.audio).sort()
  );
});
