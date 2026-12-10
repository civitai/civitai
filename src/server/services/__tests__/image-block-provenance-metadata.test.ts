import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('~/server/utils/created-image-media-probe', () => ({
  probeCreatedImageMedia: vi.fn(async () => 'present'),
}));

import { KEPT_HIDE_MARKER } from '@civitai/shared/kept-hide-marker';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { redisMock } from '~/__tests__/mocks/redis.mock';
import { imageSchema } from '~/server/schema/image.schema';
import { imageForViewer } from '~/shared/utils/image-blocked';
import { profilePictureSchema } from '~/server/schema/user.schema';
import {
  createEntityImages,
  createImage,
  updateEntityImages,
} from '~/server/services/image.service';
import {
  BLOCK_PROVENANCE_METADATA_KEYS,
  isBlockProvenanceMetadataKey,
  stripBlockProvenanceMetadata,
} from '~/shared/utils/block-provenance-metadata';

// Who sees which block metadata: docs/features/image-rating.md, "Who can see it".
const KEY = '3f6c2b91-0d84-4a15-9e70-c2b8a4d15e33';
const SERVER_APP_ID = 'verified-app-77';

// Client-shaped metadata: every provenance key, plus unrelated keys that must survive
// untouched — including near-misses of the key and a copy nested inside a value.
const CLIENT_METADATA = {
  blockPublishedAppId: 'client-app-1',
  blockUploadedAppId: 'client-app-2',
  blockGenerationSourceAppId: 'client-app-3',
  blockSharedUploadAppId: 'client-app-4',
  size: 12345,
  width: 640,
  blockedAppId: 'not-provenance',
  publishedAppId: 'not-provenance-either',
  nested: { blockPublishedAppId: 'inside-a-value' },
};
const UNRELATED = {
  size: 12345,
  width: 640,
  blockedAppId: 'not-provenance',
  publishedAppId: 'not-provenance-either',
  nested: { blockPublishedAppId: 'inside-a-value' },
};

function createdMetadata(call = 0) {
  return dbMock.dbWrite.image.create.mock.calls[call][0].data.metadata;
}

beforeEach(() => {
  vi.clearAllMocks();
  dbMock.dbWrite.image.create.mockResolvedValue({ id: 4242 } as never);
  // The fixture key was issued to user 1, who saves every image here.
  redisMock.redis.mGet.mockResolvedValue(['1'] as never);
});

describe('block provenance metadata keys', () => {
  it('lists the published, the uploaded, the private generation-source and the shared-upload key', () => {
    expect([...BLOCK_PROVENANCE_METADATA_KEYS]).toEqual([
      'blockPublishedAppId',
      'blockUploadedAppId',
      'blockGenerationSourceAppId',
      'blockSharedUploadAppId',
    ]);
  });

  it.each([
    ['blockPublishedAppId', true],
    ['blockUploadedAppId', true],
    ['blockGenerationSourceAppId', true],
    ['blockSharedUploadAppId', true],
    ['blockGenerationSourceRef', false],
    ['blockUploadedAppIds', false],
    ['blockedAppId', false],
    ['publishedAppId', false],
    ['blockPublishedAppIds', false],
    ['size', false],
  ])('%s → %s', (key, expected) => {
    expect(isBlockProvenanceMetadataKey(key)).toBe(expected);
  });

  it('returns the same object when there is nothing to drop', () => {
    const metadata = { size: 1 };
    expect(stripBlockProvenanceMetadata(metadata)).toBe(metadata);
    expect(stripBlockProvenanceMetadata(undefined)).toBeUndefined();
    expect(stripBlockProvenanceMetadata(null)).toBeNull();
  });
});

describe('createImage', () => {
  it('stores none of the provenance keys from client metadata, and keeps the rest', async () => {
    await createImage({
      url: KEY,
      userId: 1,
      type: 'image',
      skipIngestion: true,
      metadata: { ...CLIENT_METADATA },
    } as never);

    expect(createdMetadata()).toEqual(UNRELATED);
  });

  it('writes the key from blockProvenance, never a metadata copy of it', async () => {
    await createImage({
      url: KEY,
      userId: 1,
      type: 'image',
      skipIngestion: true,
      metadata: { ...CLIENT_METADATA },
      blockProvenance: { key: 'blockPublishedAppId', appId: SERVER_APP_ID },
    } as never);

    expect(createdMetadata()).toEqual({ ...UNRELATED, blockPublishedAppId: SERVER_APP_ID });
  });

  it('writes the uploaded key from blockProvenance, and only that key', async () => {
    await createImage({
      url: KEY,
      userId: 1,
      type: 'image',
      skipIngestion: true,
      metadata: { ...CLIENT_METADATA },
      blockProvenance: { key: 'blockUploadedAppId', appId: SERVER_APP_ID },
    } as never);

    expect(createdMetadata()).toEqual({ ...UNRELATED, blockUploadedAppId: SERVER_APP_ID });
  });

  it('writes the private generation-source key from blockProvenance, and only that key', async () => {
    await createImage({
      url: KEY,
      userId: 1,
      type: 'image',
      skipIngestion: true,
      metadata: { ...CLIENT_METADATA },
      blockProvenance: { key: 'blockGenerationSourceAppId', appId: SERVER_APP_ID },
    } as never);

    expect(createdMetadata()).toEqual({ ...UNRELATED, blockGenerationSourceAppId: SERVER_APP_ID });
  });

  it('writes provenance onto a row that had no metadata', async () => {
    await createImage({
      url: KEY,
      userId: 1,
      type: 'image',
      skipIngestion: true,
      blockProvenance: { key: 'blockPublishedAppId', appId: SERVER_APP_ID },
    } as never);

    expect(createdMetadata()).toEqual({ blockPublishedAppId: SERVER_APP_ID });
  });

  it('writes the feedback capture stamp only from its argument', async () => {
    const forged = { feedbackId: 1, reporterId: 999 };
    await createImage({
      url: KEY,
      userId: 1,
      type: 'image',
      skipIngestion: true,
      metadata: { ...CLIENT_METADATA, feedbackCapture: forged },
    } as never);
    expect(createdMetadata()).toEqual(UNRELATED);

    dbMock.dbWrite.image.create.mockClear();
    const stamp = { feedbackId: 7, reporterId: 42 };
    await createImage({
      url: KEY,
      userId: 1,
      type: 'image',
      skipIngestion: true,
      metadata: { ...CLIENT_METADATA, feedbackCapture: forged },
      feedbackCapture: stamp,
    } as never);
    expect(createdMetadata()).toEqual({ ...UNRELATED, feedbackCapture: stamp });
  });

  it('drops a client feedback capture stamp at the image schema', () => {
    const parsed = imageSchema.parse({
      url: KEY,
      metadata: { size: 1, feedbackCapture: { feedbackId: 1, reporterId: 2 } },
    });
    expect(parsed.metadata).toEqual({ size: 1 });
  });

  it('drops a client judge rating, which gates approval in a judge-rated collection', async () => {
    const forged = { userId: 1, nsfwLevel: 1, ratedAt: '2026-01-01T00:00:00Z' };
    const parsed = imageSchema.parse({ url: KEY, metadata: { size: 1, judgeRating: forged } });
    expect(parsed.metadata).toEqual({ size: 1 });

    await createImage({
      url: KEY,
      userId: 1,
      type: 'image',
      skipIngestion: true,
      metadata: { ...CLIENT_METADATA, judgeRating: forged },
    } as never);
    expect(createdMetadata()).toEqual(UNRELATED);
  });

  it('drops a client moderation rule id, which decides whether a removal reads as a rule block', async () => {
    const parsed = imageSchema.parse({
      url: KEY,
      metadata: { size: 1, ruleId: 999999999, ruleReason: 'x' },
    });
    expect(parsed.metadata).toEqual({ size: 1 });

    await createImage({
      url: KEY,
      userId: 1,
      type: 'image',
      skipIngestion: true,
      metadata: { ...CLIENT_METADATA, ruleId: 999999999, ruleReason: 'x' },
    } as never);
    expect(createdMetadata()).toEqual(UNRELATED);
  });

  it('drops a client stored-object reading, which the listing attach gate trusts', async () => {
    const forged = { storedAnimated: false, storedEtag: 'forged-tag' };
    const parsed = imageSchema.parse({ url: KEY, metadata: { size: 1, ...forged } });
    expect(parsed.metadata).toEqual({ size: 1 });

    await createImage({
      url: KEY,
      userId: 1,
      type: 'image',
      skipIngestion: true,
      metadata: { ...CLIENT_METADATA, ...forged },
    } as never);
    expect(createdMetadata()).toEqual(UNRELATED);
  });

  it('writes the stored-object reading only from storedObjectReading', async () => {
    await createImage({
      url: KEY,
      userId: 1,
      type: 'image',
      skipIngestion: true,
      metadata: { ...CLIENT_METADATA, storedAnimated: false },
      storedObjectReading: { etag: '"measured-tag"', animated: true },
    } as never);
    expect(createdMetadata()).toEqual({
      ...UNRELATED,
      storedEtag: 'measured-tag',
      storedAnimated: true,
    });
  });

  it('drops a client account-deletion prior state, which an account restore writes back', async () => {
    const forged = {
      accountDeletionPriorIngestion: 'Scanned',
      accountDeletionPriorBlockedFor: null,
      accountDeletionPriorNeedsReview: 'minor',
      accountDeletionPriorNsfwLevel: 1,
      accountDeletionPriorNsfwLevelLocked: true,
    };
    const parsed = imageSchema.parse({ url: KEY, metadata: { size: 1, ...forged } });
    expect(parsed.metadata).toEqual({ size: 1 });

    await createImage({
      url: KEY,
      userId: 1,
      type: 'image',
      skipIngestion: true,
      metadata: { ...CLIENT_METADATA, ...forged },
    } as never);
    expect(createdMetadata()).toEqual(UNRELATED);
  });

  it('drops a client song csam-hold marker, which a release reads', async () => {
    const forged = { csamHold: { lyrics: 5, prior: 'minor' } };
    const parsed = imageSchema.parse({ url: KEY, metadata: { size: 1, ...forged } });
    expect(parsed.metadata).toEqual({ size: 1 });

    await createImage({
      url: KEY,
      userId: 1,
      type: 'image',
      skipIngestion: true,
      metadata: { ...CLIENT_METADATA, ...forged },
    } as never);
    expect(createdMetadata()).toEqual(UNRELATED);
  });

  it('drops a client kept-hide marker from the schema, a single create and both bulk writers', async () => {
    const forged = { [KEPT_HIDE_MARKER]: 'client-hide' };
    const parsed = imageSchema.parse({ url: KEY, metadata: { size: 1, ...forged } });
    expect(parsed.metadata).toEqual({ size: 1 });

    await createImage({
      url: KEY,
      userId: 1,
      type: 'image',
      skipIngestion: true,
      metadata: { ...CLIENT_METADATA, ...forged },
    } as never);
    expect(createdMetadata()).toEqual(UNRELATED);

    const images = [{ url: KEY, type: 'image', metadata: { ...CLIENT_METADATA, ...forged } }];
    await createEntityImages({ images: images as never, userId: 1 });
    await updateEntityImages({
      entityId: 5,
      entityType: 'Bounty',
      images: images as never,
      userId: 1,
    });
    const bulkRows = dbMock.dbWrite.image.createMany.mock.calls.flatMap(
      ([arg]) => arg.data as { metadata: unknown }[]
    );
    expect(bulkRows.map((r) => r.metadata)).toEqual([UNRELATED, UNRELATED]);
  });

  it('drops a client changed-source marker, and writes it and the source key only from changedSourceKey', async () => {
    const forged = { rewrittenFrom: 'another-users-key' };
    const parsed = imageSchema.parse({ url: KEY, metadata: { size: 1, ...forged } });
    expect(parsed.metadata).toEqual({ size: 1 });

    await createImage({
      url: KEY,
      userId: 1,
      type: 'image',
      skipIngestion: true,
      metadata: { ...CLIENT_METADATA, ...forged },
    } as never);
    expect(createdMetadata()).toEqual(UNRELATED);
    expect(dbMock.dbWrite.image.create.mock.calls[0][0].data.sourceKey).toBeUndefined();

    await createImage({
      url: KEY,
      userId: 1,
      type: 'image',
      skipIngestion: true,
      metadata: { ...CLIENT_METADATA, ...forged },
      changedSourceKey: 'ingested-key',
    } as never);
    expect(createdMetadata(1)).toEqual({ ...UNRELATED, rewrittenFrom: 'ingested-key' });
    expect(dbMock.dbWrite.image.create.mock.calls[1][0].data.sourceKey).toBe('ingested-key');
  });

  it("keeps a song's csam-hold marker from a non-moderator reader and gives it to a moderator", () => {
    const song = { metadata: { duration: 3, csamHold: { cover: 9, prior: 'minor' } } };
    expect(imageForViewer(song, false).metadata).toEqual({ duration: 3 });
    expect(imageForViewer(song, true).metadata).toEqual(song.metadata);
  });

  it('leaves metadata absent when neither is given', async () => {
    await createImage({ url: KEY, userId: 1, type: 'image', skipIngestion: true } as never);

    expect(createdMetadata()).toBeUndefined();
  });

  it('refuses a blockProvenance without an appId', async () => {
    await expect(
      createImage({
        url: KEY,
        userId: 1,
        type: 'image',
        skipIngestion: true,
        blockProvenance: { key: 'blockPublishedAppId', appId: '' },
      } as never)
    ).rejects.toThrow('blockProvenance requires an appId');
    expect(dbMock.dbWrite.image.create).not.toHaveBeenCalled();
  });
});

describe('entity image writers', () => {
  it('createEntityImages drops provenance keys from every row', async () => {
    await createEntityImages({
      images: [{ url: KEY, type: 'image', metadata: { ...CLIENT_METADATA } }] as never,
      userId: 1,
    });

    const rows = dbMock.dbWrite.image.createMany.mock.calls[0][0].data as { metadata: unknown }[];
    expect(rows.map((r) => r.metadata)).toEqual([UNRELATED]);
  });

  it('updateEntityImages drops provenance keys from every new row', async () => {
    await updateEntityImages({
      entityId: 5,
      entityType: 'Bounty',
      images: [{ url: KEY, type: 'image', metadata: { ...CLIENT_METADATA } }] as never,
      userId: 1,
    });

    const rows = dbMock.dbWrite.image.createMany.mock.calls[0][0].data as { metadata: unknown }[];
    expect(rows.map((r) => r.metadata)).toEqual([UNRELATED]);
  });
});

describe('input schemas', () => {
  it('imageSchema drops provenance keys and keeps the rest', () => {
    const parsed = imageSchema.parse({ url: KEY, metadata: { ...CLIENT_METADATA } });
    expect(parsed.metadata).toEqual(UNRELATED);
  });

  it('imageSchema does not accept a blockProvenance field', () => {
    const parsed = imageSchema.parse({
      url: KEY,
      blockProvenance: { key: 'blockPublishedAppId', appId: 'client-app-1' },
    });
    expect(parsed).not.toHaveProperty('blockProvenance');
  });

  it('profilePictureSchema drops provenance keys and keeps the rest', () => {
    const parsed = profilePictureSchema.parse({ url: KEY, metadata: { ...CLIENT_METADATA } });
    expect(parsed.metadata).toEqual(UNRELATED);
  });
});
