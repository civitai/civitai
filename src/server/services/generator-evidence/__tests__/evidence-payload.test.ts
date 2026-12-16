import { createHash } from 'crypto';
import { describe, expect, it } from 'vitest';
import {
  EXCLUDED_FILES_NOTICE,
  evidenceReportInfo,
  promptFileDetails,
  readVerifiedEvidence,
  trimEdgeSymbols,
} from '~/server/services/generator-evidence/evidence-payload';
import { trimNonAlphanumeric } from '~/utils/string-helpers';
import type { StoredEvidenceBlob } from '~/server/services/generator-evidence/preserve-blob';
import type { StoredEvidenceJob } from '~/server/services/generator-evidence/evidence-meta';

/** Reading a preserved copy back for a send or a view. Bytes and keys are invented. */

const chunks = [Buffer.from('first chunk, '), Buffer.from('second chunk, '), Buffer.from('last')];
const whole = Buffer.concat(chunks);
const blob: StoredEvidenceBlob = {
  blobId: 'OUTPUT000000001.png',
  role: 'output',
  status: 'preserved',
  evidenceKey: 'generator-evidence/7/job/OUTPUT000000001.png',
  sha256: createHash('sha256').update(whole).digest('hex'),
  contentType: 'image/png',
};

const LIMIT = 1024;

async function* streamed(parts: Uint8Array[], failAfter = Infinity) {
  for (const [i, part] of parts.entries()) {
    if (i >= failAfter) throw new Error('connection reset');
    yield part;
  }
}

describe('readVerifiedEvidence', () => {
  it('returns every byte of a copy streamed in several chunks, once its hash matches', async () => {
    const read = await readVerifiedEvidence(
      blob,
      async () => ({ chunks: streamed(chunks) }),
      LIMIT
    );

    expect(read.ok).toBe(true);
    if (!read.ok) return;
    expect(Buffer.from(await read.body.arrayBuffer()).equals(whole)).toBe(true);
    expect(read.body.type).toBe('image/png');
  });

  it('refuses a copy whose last chunk changed', async () => {
    const changed = [...chunks.slice(0, -1), Buffer.from('LAST')];

    const read = await readVerifiedEvidence(
      blob,
      async () => ({ chunks: streamed(changed) }),
      LIMIT
    );

    expect(read).toMatchObject({ ok: false, shaMismatch: true });
  });

  it('stops reading a copy that runs past the size it was recorded at', async () => {
    let pulled = 0;
    async function* counted() {
      for (const chunk of chunks) {
        pulled++;
        yield chunk;
      }
    }

    const read = await readVerifiedEvidence(
      { ...blob, bytes: chunks[0].length },
      async () => ({ chunks: counted() }),
      LIMIT
    );

    expect(read).toMatchObject({ ok: false, shaMismatch: true });
    expect(pulled).toBe(2);
  });

  it('stops reading a copy with no recorded size once it runs past the limit', async () => {
    let pulled = 0;
    async function* long() {
      for (let i = 0; i < 10; i++) {
        pulled++;
        yield chunks[0];
      }
    }

    const read = await readVerifiedEvidence(
      { ...blob, bytes: undefined },
      async () => ({ chunks: long() }),
      chunks[0].length * 3
    );

    expect(read).toMatchObject({ ok: false, overLimit: true });
    expect(pulled).toBe(4);
  });

  it('refuses a copy whose stream fails part way, as a failed read', async () => {
    const read = await readVerifiedEvidence(
      blob,
      async () => ({ chunks: streamed(chunks, 1) }),
      LIMIT
    );

    expect(read).toEqual({ ok: false, reason: 'read failed: connection reset' });
  });
});

describe('the EXIF trim', () => {
  // Word characters, symbols, whitespace, non-Latin text, an astral emoji and a lone surrogate.
  const alphabet = ['a', 'Z', '0', '_', '!', '<', ' ', '\n', '漢', '😀', '\uD800', '…'];

  it('returns what trimNonAlphanumeric returns, on every input tried', () => {
    let seed = 7;
    const next = () => (seed = (seed * 1103515245 + 12345) % 2 ** 31) >>> 16;
    const inputs = [
      undefined,
      '',
      '!!!',
      'abc',
      '  a  ',
      '😀',
      '!a!',
      '漢字 ok 漢字',
      '_',
      '!_x_!',
    ];
    for (let i = 0; i < 5_000; i++)
      inputs.push(
        Array.from({ length: next() % 12 }, () => alphabet[next() % alphabet.length]).join('')
      );

    for (const input of inputs) expect(trimEdgeSymbols(input)).toBe(trimNonAlphanumeric(input));
  });

  it('takes linear time on a generation prompt that is a long run of symbols', () => {
    const long = `a${'!'.repeat(200_000)}b`;

    const started = Date.now();
    const { details } = promptFileDetails({ prompt: long });

    expect(Date.now() - started).toBeLessThan(2_000);
    expect(details?.[0].valuePair[0].value).toBe(long);
  });
});

describe('the report lines for files a report cannot carry', () => {
  const WITHHELD_LINE = (n: number) =>
    `${n} generated file(s) were withheld by the generator's own screening and could not be read for this report; they are being retained.`;
  const details = (blobs: StoredEvidenceBlob[]) => ({
    generatorEvidence: { version: 1 as const },
    generatedImages: [{ jobId: 'wf', source: 'workflow' as const, blobs }],
  });
  const withheld = (blobId: string): StoredEvidenceBlob => ({
    blobId,
    role: 'output',
    status: 'blocked-unreadable',
  });
  // An input a preserve run's manifest names, which the run found blocked: no copy exists.
  const manifestStub = (
    blobId: string,
    over: Partial<StoredEvidenceBlob> = {}
  ): StoredEvidenceBlob => ({
    blobId,
    role: 'input',
    status: 'blocked-unreadable',
    fromManifest: true,
    ...over,
  });

  it('counts the generated files the generator withheld, and no input known only from a manifest', () => {
    const lines = evidenceReportInfo(
      details([withheld('W1'), withheld('W2'), manifestStub('S1'), manifestStub('S2')])
    );

    expect(lines).toEqual([WITHHELD_LINE(2)]);
  });

  it('adds no preserved-content notice for a manifest-only input a moderator excluded', () => {
    const lines = evidenceReportInfo(
      details([withheld('W1'), manifestStub('S1', { status: 'excluded' })])
    );

    expect(lines).toEqual([WITHHELD_LINE(1)]);
    expect(lines).not.toContain(EXCLUDED_FILES_NOTICE);
  });

  it('adds the preserved-content notice for a manifest-only input excluded with its copy', () => {
    const lines = evidenceReportInfo(
      details([withheld('W1'), manifestStub('S1', { status: 'excluded', evidenceKey: 'k-S1' })])
    );

    expect(lines).toEqual([WITHHELD_LINE(1), EXCLUDED_FILES_NOTICE]);
  });

  it.each<[string, StoredEvidenceBlob, string[]]>([
    [
      'no notice for an input excluded with no copy',
      { blobId: 'X1', role: 'input', status: 'excluded' },
      [WITHHELD_LINE(1)],
    ],
    [
      'the notice for an input excluded with its copy',
      { blobId: 'X1', role: 'input', status: 'excluded', evidenceKey: 'k-X1' },
      [WITHHELD_LINE(1), EXCLUDED_FILES_NOTICE],
    ],
    [
      'no notice for an output excluded with no copy',
      { blobId: 'X1', role: 'output', status: 'excluded' },
      [WITHHELD_LINE(1)],
    ],
    [
      'the notice for an output excluded with its copy',
      { blobId: 'X1', role: 'output', status: 'excluded', evidenceKey: 'k-X1' },
      [WITHHELD_LINE(1), EXCLUDED_FILES_NOTICE],
    ],
  ])('%s', (_, excludedBlob, expected) => {
    expect(evidenceReportInfo(details([withheld('W1'), excludedBlob]))).toEqual(expected);
  });
});

describe('the report line for a workflow whose input files were not all retrieved', () => {
  const ID = '7-20261101000000000000';
  const job = (over: Partial<StoredEvidenceJob>): StoredEvidenceJob => ({
    // A job id other than the workflow id, so the line is seen to name the workflow.
    jobId: 'job-of-7',
    source: 'workflow',
    workflowId: ID,
    blobs: [{ blobId: 'OUT', role: 'output', status: 'preserved', evidenceKey: 'k' }],
    ...over,
  });
  const linesFor = (...jobs: StoredEvidenceJob[]) =>
    evidenceReportInfo({ generatorEvidence: { version: 1 }, generatedImages: jobs });
  const input = (blobId: string, status: StoredEvidenceBlob['status'] = 'preserved') =>
    ({ blobId, role: 'input', status, evidenceKey: `k-${blobId}` } as StoredEvidenceBlob);
  // An input known only from a manifest, with no copy: a blocked stub, or one a moderator excluded.
  const stub = (blobId: string, status: StoredEvidenceBlob['status'] = 'blocked-unreadable') =>
    ({ blobId, role: 'input', status, fromManifest: true } as StoredEvidenceBlob);

  const ZERO = `Generation workflow ${ID}: no input files were retrieved when this report was prepared; whether it had any input files could not be confirmed.`;
  const SOME_OF = (n: number, m: number) =>
    `Generation workflow ${ID}: ${n} of ${m} input files were retrieved when this report was prepared; the rest were not.`;
  const GAP = (n: number) =>
    `Generation workflow ${ID}: ${n} input file(s) were retrieved when this report was prepared; whether it had other input files could not be confirmed.`;
  const SOME_OF_KNOWN = (n: number, m: number) =>
    `Generation workflow ${ID}: ${n} of ${m} known input files were retrieved when this report was prepared; whether it had other input files could not be confirmed.`;

  it.each<[string, Partial<StoredEvidenceJob>, string[]]>([
    // The manifest confirms the read.
    ['every known input retrieved', { storedInputs: 'from-manifest', blobs: [input('IN1')] }, []],
    ['no known input', { storedInputs: 'from-manifest' }, []],
    [
      'some declared inputs missing',
      {
        storedInputs: 'from-manifest-partial',
        missingInputs: ['M1', 'M2'],
        blobs: [input('IN1'), stub('M1')],
      },
      [SOME_OF(1, 3)],
    ],
    [
      'an input the generator read names that the report holds no copy of',
      { storedInputs: 'from-manifest', blobs: [input('IN1'), input('IN2', 'gone')] },
      [`1 file(s) had already expired from the generator's storage.`, SOME_OF(1, 2)],
    ],
    [
      'an input excluded with no copy of it',
      { storedInputs: 'from-manifest', blobs: [input('IN1'), stub('M1', 'excluded')] },
      [SOME_OF(1, 2)],
    ],
    [
      'an input from another source counts as known and not retrieved',
      {
        storedInputs: 'from-manifest',
        blobs: [
          input('IN1'),
          { blobId: 'external:example.invalid/a.png', role: 'input', status: 'external' },
        ],
      },
      ['1 input file(s) came from another source and are not attached.', SOME_OF(1, 2)],
    ],
    [
      'an input the generator read names, excluded with no copy of it',
      {
        storedInputs: 'from-manifest',
        blobs: [input('IN1'), { blobId: 'IN2', role: 'input', status: 'excluded' }],
      },
      [SOME_OF(1, 2)],
    ],
    [
      'an input excluded with its copy',
      { storedInputs: 'from-manifest', blobs: [input('IN1'), input('IN2', 'excluded')] },
      [EXCLUDED_FILES_NOTICE],
    ],
    // Nothing confirms the workflow had no other inputs.
    ['no manifest, no known input', { storedInputs: 'not-read-no-manifest' }, [ZERO]],
    [
      'not in the supplied manifest, no known input',
      { storedInputs: 'not-read-not-in-manifest' },
      [ZERO],
    ],
    [
      'a manifest that does not confirm the read, no known input',
      { storedInputs: 'not-confirmed-no-run-counts' },
      [ZERO],
    ],
    [
      'no manifest, every known input retrieved',
      { storedInputs: 'not-read-no-manifest', blobs: [input('IN1')] },
      [GAP(1)],
    ],
    [
      'an unconfirmed read, every known input retrieved',
      { storedInputs: 'not-confirmed-no-run-counts', blobs: [input('IN1'), input('IN2')] },
      [GAP(2)],
    ],
    [
      'an unconfirmed read, some known inputs missing',
      {
        storedInputs: 'not-confirmed-no-run-counts',
        missingInputs: ['M1'],
        blobs: [input('IN1'), input('IN2', 'excluded')],
      },
      [EXCLUDED_FILES_NOTICE, SOME_OF_KNOWN(2, 3)],
    ],
    [
      'no manifest, no known input retrieved',
      { storedInputs: 'not-read-no-manifest', blobs: [input('IN1', 'unavailable')] },
      [`1 file(s) could not be read for this report.`, SOME_OF_KNOWN(0, 1)],
    ],
    ['a filing from before stored inputs were recorded', {}, []],
  ])('%s', (_, over, expected) => {
    expect(linesFor(job(over))).toEqual(expected);
  });

  it('counts an input as retrieved when another workflow of the report holds its copy', () => {
    const other = '7-20261102000000000000';
    const lines = linesFor(
      job({ storedInputs: 'from-manifest-partial', missingInputs: ['X'] }),
      job({ jobId: other, workflowId: other, storedInputs: 'from-manifest', blobs: [input('X')] })
    );

    expect(lines).toEqual([]);
  });

  it.each<[string, Partial<StoredEvidenceJob>, string]>([
    ['an unconfirmed read', { storedInputs: 'not-confirmed-no-run-counts' }, GAP(1)],
    [
      'a confirmed read with another declared input missing',
      { storedInputs: 'from-manifest-partial', missingInputs: ['Y'], declaredInputs: ['X', 'Y'] },
      SOME_OF(1, 2),
    ],
  ])(
    'counts a declared input another workflow holds as known and retrieved, after %s',
    (_, over, expected) => {
      const other = '7-20261102000000000000';
      const lines = linesFor(
        job({ blobs: [], declaredInputs: ['X'], ...over }),
        job({ jobId: other, workflowId: other, storedInputs: 'from-manifest', blobs: [input('X')] })
      );

      expect(lines).toEqual([expected]);
    }
  );

  it('writes one line per affected workflow and none for a trigger', () => {
    const other = '7-20261102000000000000';
    const lines = linesFor(
      job({ storedInputs: 'not-read-no-manifest' }),
      job({
        jobId: other,
        workflowId: other,
        storedInputs: 'not-confirmed-no-run-counts',
        blobs: [input('IN1')],
      }),
      { jobId: 'restriction-1:0', source: 'trigger', restrictionId: 1, blobs: [] }
    );

    expect(lines).toEqual([
      ZERO,
      `Generation workflow ${other}: 1 input file(s) were retrieved when this report was prepared; whether it had other input files could not be confirmed.`,
    ]);
  });
});
