import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CopyObjectCommand,
  CreateMultipartUploadCommand,
  HeadObjectCommand,
  UploadPartCopyCommand,
  type S3Client,
} from '@aws-sdk/client-s3';

/**
 * A server-side copy sends nothing back until the store has copied every byte, and the S3 clients
 * time out on socket inactivity (`s3-client-factory`), so one CopyObject of a large object fails on
 * every retry. Above one part, the copy is made in ranged parts that each finish well inside that.
 */
export const COPY_PART_BYTES = 64 * 1024 ** 2;
const COPY_CONCURRENCY = 8;

type CopyInput = {
  client: Pick<S3Client, 'send'>;
  bucket: string;
  sourceKey: string;
  destKey: string;
  /**
   * The size the caller expects: at or under one part, the object is copied whole without a HEAD;
   * above, a source of any other size is refused. Left out, whatever is at the source is copied.
   */
  size?: number;
  partBytes?: number;
  /** Copy only the source version with this ETag; any other version fails the copy. */
  ifMatch?: string;
  /** Aborts every request in flight; a started multipart upload is still aborted on the way out. */
  abortSignal?: AbortSignal;
};

/**
 * Copies `sourceKey` to `destKey` in the same bucket, in parts when it is larger than one part.
 * Every part is pinned to the source's ETag at the start, so a source rewritten mid-copy fails the
 * copy instead of producing an object stitched from two versions.
 */
export async function copyObject({
  client,
  bucket,
  sourceKey,
  destKey,
  size: expectedSize,
  partBytes = COPY_PART_BYTES,
  abortSignal,
  ifMatch,
}: CopyInput) {
  const opts = { abortSignal };
  const CopySource = encodeURI(`${bucket}/${sourceKey}`);
  const copyWhole = async () => {
    await client.send(new CopyObjectCommand({ Bucket: bucket, Key: destKey, CopySource, CopySourceIfMatch: ifMatch }),
      opts
    );
  };
  if (expectedSize !== undefined && expectedSize <= partBytes) return copyWhole();

  const head = await client.send(new HeadObjectCommand({ Bucket: bucket, Key: sourceKey }), opts);
  const size = head?.ContentLength;
  // The source may have been rewritten since the caller measured it: never copy what was not expected.
  if (expectedSize !== undefined && size !== expectedSize)
    throw new Error(`multipart copy: source is ${size} bytes, expected ${expectedSize}`);
  if (typeof size !== 'number' || size <= partBytes) return copyWhole();
  if (!head?.ETag) throw new Error('multipart copy: source has no ETag');
  if (ifMatch !== undefined && head.ETag !== ifMatch)
    throw new Error('multipart copy: source is not the expected version');
  const CopySourceIfMatch = head.ETag;

  const { UploadId } = await client.send(
    new CreateMultipartUploadCommand({ Bucket: bucket, Key: destKey }),
    opts
  );
  if (!UploadId) throw new Error('multipart copy: no upload id');

  try {
    const count = Math.ceil(size / partBytes);
    const parts: { ETag: string; PartNumber: number }[] = new Array(count);
    let next = 0;
    let failed = false;
    const worker = async () => {
      while (next < count && !failed) {
        const index = next++;
        const start = index * partBytes;
        const end = Math.min(start + partBytes, size) - 1;
        const { CopyPartResult } = await client.send(
          new UploadPartCopyCommand({
            Bucket: bucket,
            Key: destKey,
            UploadId,
            PartNumber: index + 1,
            CopySource,
            CopySourceIfMatch,
            CopySourceRange: `bytes=${start}-${end}`,
          }),
          opts
        );
        if (!CopyPartResult?.ETag) throw new Error(`multipart copy: no ETag for part ${index + 1}`);
        parts[index] = { ETag: CopyPartResult.ETag, PartNumber: index + 1 };
      }
    };
    // Not limitConcurrency: a failed part must stop the other workers taking new parts, and every
    // part in flight must settle before the abort, or one finishing after it can outlive it.
    const settled = await Promise.allSettled(
      Array.from({ length: Math.min(COPY_CONCURRENCY, count) }, () =>
        worker().catch((error) => {
          failed = true;
          throw error;
        })
      )
    );
    const rejected = settled.find((s): s is PromiseRejectedResult => s.status === 'rejected');
    if (rejected) throw rejected.reason;
    await client.send(
      new CompleteMultipartUploadCommand({
        Bucket: bucket,
        Key: destKey,
        UploadId,
        MultipartUpload: { Parts: parts },
      }),
      opts
    );
  } catch (error) {
    await client
      .send(new AbortMultipartUploadCommand({ Bucket: bucket, Key: destKey, UploadId }))
      .catch(() => null);
    throw error;
  }
}
