import { DeleteObjectCommand } from '@aws-sdk/client-s3';
import { describe, expect, it } from 'vitest';
import { deleteEveryVersion, purgeObjectVersions } from '../s3-purge-versions';
import { fakeVersionedBucket } from '../testing/fake-versioned-bucket';

const KEY = 'a1b2c3/original.jpeg';
const SIBLING = `${KEY}.json`; // shares the prefix, must survive

function seeded(pageSize?: number) {
  const bucket = fakeVersionedBucket({ pageSize });
  bucket.putVersion(KEY);
  bucket.putVersion(KEY);
  bucket.putDeleteMarker(KEY);
  bucket.putVersion(SIBLING);
  return bucket;
}

describe('purgeObjectVersions', () => {
  it('a key-only delete leaves every version behind', async () => {
    const bucket = seeded();
    await bucket.send(new DeleteObjectCommand({ Bucket: 'b', Key: KEY }));
    expect(bucket.entriesFor(KEY)).toHaveLength(4);
  });

  it('deletes every version and delete marker and reads back zero', async () => {
    const bucket = seeded();
    await expect(purgeObjectVersions({ client: bucket, bucket: 'b', key: KEY })).resolves.toEqual({
      versionsDeleted: 3,
      remaining: 0,
    });
    expect(bucket.entriesFor(KEY)).toHaveLength(0);
    expect(bucket.entriesFor(SIBLING)).toHaveLength(1);
    expect(bucket.calls.at(-1)).toBe('list');
  });

  it('follows the listing across pages', async () => {
    const bucket = seeded(1);
    await expect(purgeObjectVersions({ client: bucket, bucket: 'b', key: KEY })).resolves.toEqual({
      versionsDeleted: 3,
      remaining: 0,
    });
    expect(bucket.entriesFor(KEY)).toHaveLength(0);
  });

  // A request that drops its paging markers would otherwise list page one forever.
  it('the fake bucket fails a listing that never advances', async () => {
    const bucket = seeded(1);
    const client = {
      send: (command: { input: { KeyMarker?: string; VersionIdMarker?: string } }) => {
        command.input.KeyMarker = undefined;
        command.input.VersionIdMarker = undefined;
        return bucket.send(command);
      },
    };
    await expect(
      purgeObjectVersions({ client: client as never, bucket: 'b', key: KEY })
    ).rejects.toThrow(/more than 50 listings/);
  });

  it('reports what is left when the store keeps versions', async () => {
    const bucket = seeded();
    bucket.pinVersions(KEY);
    await expect(purgeObjectVersions({ client: bucket, bucket: 'b', key: KEY })).resolves.toEqual({
      versionsDeleted: 3,
      remaining: 3,
    });
  });
});

describe('deleteEveryVersion', () => {
  it('deletes every version and marker of the key and leaves a prefix neighbour', async () => {
    const bucket = seeded();
    await expect(deleteEveryVersion({ client: bucket, bucket: 'b', key: KEY })).resolves.toEqual({
      remaining: 0,
    });
    expect(bucket.entriesFor(KEY)).toHaveLength(0);
    expect(bucket.entriesFor(SIBLING)).toHaveLength(1);
  });

  it('reports what a second listing still finds', async () => {
    const bucket = seeded();
    bucket.pinVersions(KEY);
    await expect(deleteEveryVersion({ client: bucket, bucket: 'b', key: KEY })).resolves.toEqual({
      remaining: 3,
    });
  });

  it('on a timeout returns error and writes no delete marker', async () => {
    const bucket = seeded();
    const timeout = Object.assign(new Error('timed out'), { name: 'TimeoutError' });
    bucket.failListings(timeout);
    await expect(deleteEveryVersion({ client: bucket, bucket: 'b', key: KEY })).resolves.toEqual({
      error: timeout,
    });
    expect(bucket.calls).not.toContain('delete-key');
    expect(bucket.entriesFor(KEY)).toHaveLength(3);
  });

  it('on a store without versioning deletes the object itself', async () => {
    const bucket = seeded();
    bucket.failListings(
      Object.assign(new Error('not implemented'), { $metadata: { httpStatusCode: 501 } })
    );
    await expect(deleteEveryVersion({ client: bucket, bucket: 'b', key: KEY })).resolves.toEqual({
      remaining: 0,
    });
    expect(bucket.calls).toContain('delete-key');
  });

  it('on a store without versioning reports a plain delete that fails', async () => {
    const bucket = seeded();
    bucket.failListings(
      Object.assign(new Error('not implemented'), { $metadata: { httpStatusCode: 501 } })
    );
    const down = new Error('down');
    const client = {
      send: (command: unknown, options?: unknown) =>
        command instanceof DeleteObjectCommand
          ? Promise.reject(down)
          : bucket.send(command as never, options as never),
    };
    await expect(deleteEveryVersion({ client, bucket: 'b', key: KEY })).resolves.toEqual({
      error: down,
    });
  });
});
