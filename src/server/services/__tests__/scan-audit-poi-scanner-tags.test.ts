import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TagSource } from '~/shared/utils/prisma/enums';
import type * as ImageService from '~/server/services/image.service';

vi.mock('~/server/services/image.service', async (importOriginal) => ({
  ...(await importOriginal<typeof ImageService>()),
  getImagesModRules: vi.fn(async () => []),
}));
vi.mock('../../../../event-engine-common/services/metrics', () => ({
  MetricService: class {
    fetch = vi.fn();
  },
}));
vi.mock('../../../../event-engine-common/feeds', () => ({ ImagesFeed: class {} }));
vi.mock('../../../../event-engine-common/services/cache', () => ({ CacheService: class {} }));

import { resolveScanOutcome, type ScanImage } from '../image-scan-pipeline';
import { dbMock } from '~/__tests__/mocks/db.mock';

const image = {
  id: 1,
  userId: 2,
  createdAt: new Date('2025-12-01T00:00:00.000Z'),
  scannedAt: new Date('2026-01-01T00:00:00.000Z'),
  type: 'image',
  meta: {},
  metadata: {},
  postId: null,
  nsfwLevelLocked: false,
  nsfwLevel: 0,
  ingestion: 'Pending',
} as unknown as ScanImage;

let imageTags: {
  id: number;
  name: string;
  nsfwLevel: number;
  confidence: number;
  source: TagSource;
}[] = [];

beforeEach(() => {
  imageTags = [];
  vi.mocked(dbMock.dbWrite.$queryRaw).mockImplementation((async (strings: TemplateStringsArray) => {
    const text = strings.join('');
    if (text.includes('TagsOnImageDetails')) return imageTags;
    if (text.includes('is_new_user')) return [{ isNewUser: false }];
    return [{ poi: false, minor: false, hasResource: false }];
  }) as never);
});

const tag = (name: string, source: TagSource) => ({
  id: 10,
  name,
  nsfwLevel: 1,
  confidence: 90,
  source,
});

const poi = async (prompt?: string) =>
  (await resolveScanOutcome({ image, workflowId: 'wf', prompt })).audit?.poi;

describe('the scan audit POI check on a common noun that is also a name', () => {
  it('does not flag a vision scanner tag for the common noun', async () => {
    imageTags = [tag('usher', TagSource.WD14)];
    expect(await poi()).toBe(false);
    imageTags = [tag('usher', TagSource.Rekognition)];
    expect(await poi()).toBe(false);
  });

  it('flags a vision scanner tag for an unambiguous name', async () => {
    imageTags = [tag('taylor swift', TagSource.WD14)];
    expect(await poi()).toBe(true);
  });

  it('flags the name in the prompt', async () => {
    expect(await poi('usher on stage')).toBe(true);
  });

  it('flags a tag derived from the prompt', async () => {
    imageTags = [tag('usher', TagSource.Computed)];
    expect(await poi()).toBe(true);
  });
});
