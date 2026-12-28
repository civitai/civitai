import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { datasetLogRef } from './dataset-ref';

afterEach(() => {
  delete process.env.TRAINING_STUDIO_LOG_REF_SECRET;
});

describe('datasetLogRef', () => {
  it('is left out when no secret is set', () => {
    expect(datasetLogRef(['a', 'b'])).toBeUndefined();
  });

  it('gives one id per set of files, whatever the order, case or form', () => {
    process.env.TRAINING_STUDIO_LOG_REF_SECRET = 'k1';
    const ref = datasetLogRef(['abc', 'def']);
    expect(datasetLogRef(['DEF', 'abc', 'abc'])).toBe(ref);
    expect(datasetLogRef(['urn:air:x:other:civitai:1@def', 'abc'])).toBe(ref);
    expect(datasetLogRef(['abc', 'deg'])).not.toBe(ref);
  });

  it('cannot be made from the blob ids alone', () => {
    process.env.TRAINING_STUDIO_LOG_REF_SECRET = 'k1';
    const ref = datasetLogRef(['abc', 'def'])!;
    const plain = createHash('sha256').update('abc\ndef').digest('hex');
    expect(plain.startsWith(ref)).toBe(false);
    process.env.TRAINING_STUDIO_LOG_REF_SECRET = 'k2';
    expect(datasetLogRef(['abc', 'def'])).not.toBe(ref);
  });
});
