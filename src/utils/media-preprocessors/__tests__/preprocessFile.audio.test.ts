import { describe, expect, it } from 'vitest';
import { preprocessFile } from '~/utils/media-preprocessors';

describe('preprocessFile with an audio file', () => {
  it('refuses it', async () => {
    const mp3 = new File(['x'], 'song.mp3', { type: 'audio/mpeg' });
    await expect(preprocessFile(mp3)).rejects.toThrow('Audio uploads are not supported yet.');
  });
});
