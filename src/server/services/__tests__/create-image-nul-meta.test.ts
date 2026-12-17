import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as OrchestratorService from '~/server/services/orchestrator/orchestrator.service';

vi.mock('~/server/utils/created-image-media-probe', () => ({
  probeCreatedImageMedia: vi.fn(async () => 'present'),
}));
vi.mock('~/server/services/orchestrator/orchestrator.service', async (importOriginal) => ({
  ...(await importOriginal<typeof OrchestratorService>()),
  createImageIngestionRequest: vi.fn(async () => ({ data: { id: 'wf' } })),
}));

import { dbMock } from '~/__tests__/mocks/db.mock';
import { createImage } from '~/server/services/image.service';

const KEY = '3f6c2b91-0d84-4a15-9e70-c2b8a4d15e33';

beforeEach(() => {
  vi.clearAllMocks();
  dbMock.dbWrite.image.create.mockResolvedValue({ id: 4242 } as never);
  dbMock.dbWrite.$executeRaw.mockResolvedValue(1 as never);
  dbMock.dbWrite.user.findUnique.mockResolvedValue({ bannedAt: null } as never);
});

const containsNul = (value: unknown) => JSON.stringify(value).includes('\\u0000');

describe('createImage with U+0000 in the file metadata', () => {
  // Postgres refuses U+0000 in jsonb (22P05): an upload whose embedded metadata carries one
  // failed post.addImage with a 500 and never appeared in the post.
  it('stores the meta and metadata without it', async () => {
    await createImage({
      url: KEY,
      userId: 7,
      type: 'image',
      meta: {
        prompt: 'a castle\u0000',
        'Postprocess upscaler\u0000': 'R-ESRGAN 4x+',
        hashes: { model: 'abc\u0000' },
      },
      metadata: { comment: 'x\u0000y' },
    } as never);

    const data = dbMock.dbWrite.image.create.mock.calls[0][0].data;
    expect(containsNul(data.meta)).toBe(false);
    expect(containsNul(data.metadata)).toBe(false);
    expect(data.meta).toMatchObject({
      prompt: 'a castle',
      'Postprocess upscaler': 'R-ESRGAN 4x+',
      hashes: { model: 'abc' },
    });
    expect(data.metadata).toMatchObject({ comment: 'xy' });
  });
});
