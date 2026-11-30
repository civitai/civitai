import { describe, expect, it, vi } from 'vitest';
import { S3Client } from '@aws-sdk/client-s3';

vi.mock('~/env/server', () => ({
  env: new Proxy(
    {
      S3_UPLOAD_ENDPOINT: 'https://s3.example',
      S3_UPLOAD_BUCKET: 'uploads',
    } as Record<string, unknown>,
    { get: (target, prop: string) => target[prop] }
  ),
}));

import { getCustomPutUrl } from '~/utils/s3-utils';

// Real presigner, offline: the URL's own query string is what an S3 backend enforces.
const s3 = new S3Client({
  region: 'auto',
  endpoint: 'https://s3.example',
  credentials: { accessKeyId: 'k', secretAccessKey: 's' },
});
const query = async (...args: Parameters<typeof getCustomPutUrl>) =>
  new URL((await getCustomPutUrl(...args)).url).searchParams;

describe('getCustomPutUrl options', () => {
  it('keeps the 12 hour default when no expiresIn is passed', async () => {
    expect((await query('b', 'k', s3)).get('X-Amz-Expires')).toBe(String(60 * 60 * 12));
  });

  it('signs the per-call expiresIn', async () => {
    expect((await query('b', 'k', s3, { expiresIn: 3600 })).get('X-Amz-Expires')).toBe('3600');
  });

  it('signs content-type only when one is passed', async () => {
    expect((await query('b', 'k', s3)).get('X-Amz-SignedHeaders')).not.toContain('content-type');
    expect(
      (await query('b', 'k', s3, { contentType: 'image/png' })).get('X-Amz-SignedHeaders')
    ).toContain('content-type');
  });
});
