import { describe, expect, it } from 'vitest';
import { stripNul } from '~/server/utils/jsonb-object';

describe('stripNul', () => {
  // Postgres refuses U+0000 in jsonb (22P05): an upload whose embedded metadata carried one failed
  // post.addImage with a 500, because createImage stored its meta and metadata unstripped.
  it('removes U+0000 from nested strings and keys, as createImage stores image meta', () => {
    const meta = stripNul({
      prompt: 'a castle\u0000',
      'Postprocess upscaler\u0000': 'R-ESRGAN 4x+',
      hashes: { model: 'abc\u0000' },
      resources: [{ name: 'lora\u0000' }],
      steps: 30,
      sampler: null,
    });

    expect(JSON.stringify(meta)).not.toContain('\\u0000');
    expect(meta).toEqual({
      prompt: 'a castle',
      'Postprocess upscaler': 'R-ESRGAN 4x+',
      hashes: { model: 'abc' },
      resources: [{ name: 'lora' }],
      steps: 30,
      sampler: null,
    });
  });
});
