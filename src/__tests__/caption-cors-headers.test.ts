import fs from 'fs';
import path from 'path';
import { getContentType } from 'next/dist/server/serve-static';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { loadNextConfigHeaders } from '~/__tests__/next-config-headers';

const config = await loadNextConfigHeaders('production');
afterAll(() => {
  vi.unstubAllEnvs();
});

const allowOrigin = (url: string) =>
  config
    .matchedHeaders(url)
    .filter(({ key }) => key.toLowerCase() === 'access-control-allow-origin')
    .map(({ value }) => value);

const CAPTIONS_DIR = path.resolve(__dirname, '../../public/sounds/captions');

describe('launch-video captions', () => {
  it('every caption file can be read from another origin and is served as WebVTT', () => {
    const files = fs.readdirSync(CAPTIONS_DIR);
    expect(files).toContain('music-launch-video.vtt');
    for (const file of files) {
      expect(allowOrigin(`/sounds/captions/${file}`)).toEqual(['*']);
      expect(getContentType(path.extname(file))).toBe('text/vtt');
      expect(fs.readFileSync(path.join(CAPTIONS_DIR, file), 'utf8')).toMatch(/^WEBVTT\r?\n/);
    }
  });

  it('opens nothing else to other origins', () => {
    for (const url of ['/', '/sounds/message.mp3', '/sounds/captions', '/api/v1/models']) {
      expect(allowOrigin(url)).toEqual([]);
    }
  });
});
