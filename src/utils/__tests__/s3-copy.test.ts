import { describe, expect, it } from 'vitest';
import { copyObject } from '~/utils/s3-copy';

const MB = 1024 * 1024;

type Sent = { name: string; input: Record<string, unknown> };

/**
 * A bucket holding one source object. Part copies are refused once `rewriteAfterParts` parts have
 * been copied and the source's ETag no longer matches the one a part is pinned to.
 */
function fakeBucket({
  size,
  etag = '"v1"',
  failPart,
  rewriteAfterParts,
}: {
  size?: number;
  etag?: string;
  failPart?: number;
  rewriteAfterParts?: number;
}) {
  const sent: Sent[] = [];
  let currentETag = etag;
  let partsCopied = 0;
  const client = {
    send: async (command: { constructor: { name: string }; input: Record<string, unknown> }) => {
      const name = command.constructor.name.replace(/Command$/, '');
      sent.push({ name, input: command.input });
      switch (name) {
        case 'HeadObject':
          return { ContentLength: size, ETag: currentETag };
        case 'CreateMultipartUpload':
          return { UploadId: 'up-1' };
        case 'UploadPartCopy': {
          const part = command.input.PartNumber as number;
          if (part === failPart) throw new Error(`part ${part} failed`);
          if (command.input.CopySourceIfMatch !== currentETag)
            throw new Error('PreconditionFailed');
          partsCopied++;
          if (rewriteAfterParts !== undefined && partsCopied >= rewriteAfterParts)
            currentETag = '"v2"';
          return { CopyPartResult: { ETag: `"p${part}"` } };
        }
        default:
          return {};
      }
    },
  };
  return { client: client as never, sent, names: () => sent.map((s) => s.name) };
}

const run = (bucket: ReturnType<typeof fakeBucket>, size: number) =>
  copyObject({
    client: bucket.client,
    bucket: 'b',
    sourceKey: 'uploads/a b.mp4',
    destKey: 'files/held',
    size,
    partBytes: 10 * MB,
  });

describe('copyObject', () => {
  it('copies an object of one part or less in a single CopyObject', async () => {
    const bucket = fakeBucket({ size: 10 * MB });
    await run(bucket, 10 * MB);
    expect(bucket.names()).toEqual(['CopyObject']);
    expect(bucket.sent[0].input).toMatchObject({
      Key: 'files/held',
      CopySource: 'b/uploads/a%20b.mp4',
    });
  });

  it('copies whole when the stored object is smaller than the caller expected', async () => {
    const bucket = fakeBucket({ size: 5 * MB });
    await run(bucket, 30 * MB);
    expect(bucket.names()).toEqual(['HeadObject', 'CopyObject']);
  });

  it('copies a larger object in parts that cover every byte exactly once, then completes', async () => {
    const size = 25 * MB + 7;
    const bucket = fakeBucket({ size });
    await run(bucket, size);
    const parts = bucket.sent.filter((s) => s.name === 'UploadPartCopy');
    expect(parts.map((p) => [p.input.PartNumber, p.input.CopySourceRange])).toEqual([
      [1, `bytes=0-${10 * MB - 1}`],
      [2, `bytes=${10 * MB}-${20 * MB - 1}`],
      [3, `bytes=${20 * MB}-${size - 1}`],
    ]);
    const complete = bucket.sent.find((s) => s.name === 'CompleteMultipartUpload');
    expect(complete?.input).toMatchObject({
      UploadId: 'up-1',
      MultipartUpload: {
        Parts: [
          { ETag: '"p1"', PartNumber: 1 },
          { ETag: '"p2"', PartNumber: 2 },
          { ETag: '"p3"', PartNumber: 3 },
        ],
      },
    });
    expect(bucket.names()).not.toContain('CopyObject');
    expect(bucket.names()).not.toContain('AbortMultipartUpload');
  });

  it('pins every part to the source version it started from', async () => {
    const bucket = fakeBucket({ size: 30 * MB, etag: '"abc"' });
    await run(bucket, 30 * MB);
    const pins = bucket.sent
      .filter((s) => s.name === 'UploadPartCopy')
      .map((p) => p.input.CopySourceIfMatch);
    expect(pins).toEqual(['"abc"', '"abc"', '"abc"']);
  });

  it('fails, and aborts the upload, when the source is rewritten mid-copy', async () => {
    const bucket = fakeBucket({ size: 30 * MB, rewriteAfterParts: 1 });
    await expect(run(bucket, 30 * MB)).rejects.toThrow(/PreconditionFailed/);
    expect(bucket.names()).toContain('AbortMultipartUpload');
    expect(bucket.names()).not.toContain('CompleteMultipartUpload');
  });

  it('aborts the upload and rethrows when a part fails', async () => {
    const bucket = fakeBucket({ size: 30 * MB, failPart: 2 });
    await expect(run(bucket, 30 * MB)).rejects.toThrow('part 2 failed');
    const abort = bucket.sent.find((s) => s.name === 'AbortMultipartUpload');
    expect(abort?.input).toMatchObject({ Key: 'files/held', UploadId: 'up-1' });
    expect(bucket.names()).not.toContain('CompleteMultipartUpload');
  });
});
