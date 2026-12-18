import { describe, expect, it, vi } from 'vitest';
import type { BlobHead } from './upload-readiness';

// Empty: the client's dist imports a directory, which Node's ESM loader refuses; nothing here needs it.
vi.mock('@civitai/orchestration-client', () => ({}));

const { datasetLimitMessage, limitingBlobs } = await import('./dataset-limit');

const answer = (headers: Record<string, string> = {}) =>
  new Response(null, { status: 302, headers });

describe('limitingBlobs', () => {
  it('names only the files that cap what is made from them', async () => {
    const head = vi.fn<BlobHead>(async (blobId) =>
      blobId === 'photo' ? answer({ 'x-output-nsfw-ceiling': 'PG13' }) : answer()
    );
    expect(await limitingBlobs(head, ['art', 'photo', 'photo'])).toEqual(['photo']);
    expect(head).toHaveBeenCalledTimes(2);
  });

  it('leaves out a file it could not read', async () => {
    const head = vi.fn<BlobHead>(async (blobId) => {
      if (blobId === 'down') throw new Error('network');
      return answer({ 'x-output-nsfw-ceiling': 'PG13' });
    });
    expect(await limitingBlobs(head, ['down', 'photo'])).toEqual(['photo']);
  });
});

describe('datasetLimitMessage', () => {
  it('says nothing for a run that is not limited', () => {
    expect(datasetLimitMessage(null)).toBeNull();
  });

  it('names the level and how many files cause it', () => {
    const message = datasetLimitMessage({ nsfwLevel: 'pg13', blobIds: ['a', 'b'] });
    expect(message).toContain('limited to PG-13');
    expect(message).toContain('2 images look like real photos');
  });

  it('still warns when no file could be named', () => {
    const message = datasetLimitMessage({ nsfwLevel: 'pg13', blobIds: [] });
    expect(message).toContain('limited to PG-13');
    expect(message).not.toContain('remove');
  });
});
