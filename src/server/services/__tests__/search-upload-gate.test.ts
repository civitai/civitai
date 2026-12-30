import { describe, expect, it } from 'vitest';
import {
  NO_HUMAN_LABEL,
  readSearchUploadScan,
  searchUploadVerdict,
  type SearchUploadScan,
} from '~/server/services/search-upload-gate';

const HASH = '50c5edb30c928ca5';

describe('reading the scan workflow', () => {
  const output = (over: Record<string, unknown> = {}) => ({
    nsfwLevel: 'pg',
    blockedReason: null,
    jointAgeClassification: {
      ran: true,
      minorDetected: false,
      childDetected: false,
      detections: [{ animeProbability: 0.3 }, { animeProbability: Number.NaN }],
    },
    ...over,
  });
  const succeeded = (out: unknown) => ({
    status: 'succeeded',
    steps: [
      { $type: 'imageScanning', output: out },
      { $type: 'mediaHash', output: { hashes: { perceptual: HASH } } },
    ],
  });

  it.each(['unassigned', 'preparing', 'scheduled', 'processing', undefined])(
    'is pending while the workflow is %s',
    (status) => {
      expect(readSearchUploadScan({ status, steps: [] })).toEqual({ state: 'pending' });
    }
  );

  it.each(['failed', 'expired', 'canceled'])('is failed when the workflow %s', (status) => {
    expect(readSearchUploadScan({ status, steps: [] })).toEqual({ state: 'failed' });
  });

  it('reads the level and the flags', () => {
    expect(readSearchUploadScan(succeeded(output()))).toEqual({
      state: 'done',
      completedAt: null,
      nsfwLevel: 1,
      blocked: false,
      minorDetected: false,
      childDetected: false,
      perceptualHash: HASH,
    });
  });

  it.each<[string, unknown]>([
    ['no hash step', undefined],
    ['a hash step with no output', { $type: 'mediaHash' }],
    ['an empty hash', { $type: 'mediaHash', output: { hashes: { perceptual: '' } } }],
    ['a hash that is not hex', { $type: 'mediaHash', output: { hashes: { perceptual: 'zz' } } }],
  ])('keeps what the scan found, with no hash, on %s', (_name, step) => {
    const { steps } = succeeded(output({ csam: true }));
    expect(readSearchUploadScan({ status: 'succeeded', steps: [steps[0], step] })).toMatchObject({
      state: 'done',
      blocked: true,
      perceptualHash: null,
    });
  });

  it('keeps what a finished scan found when the workflow failed, but no hash', () => {
    const { steps } = succeeded(output({ csam: true }));
    expect(readSearchUploadScan({ status: 'failed', steps })).toMatchObject({
      state: 'done',
      blocked: true,
      perceptualHash: null,
    });
  });

  it('takes an all-zero hash as a hash', () => {
    const zeros = '0'.repeat(16);
    const hash = { $type: 'mediaHash', output: { hashes: { perceptual: zeros } } };
    expect(
      readSearchUploadScan({ status: 'succeeded', steps: [succeeded(output()).steps[0], hash] })
    ).toMatchObject({ state: 'done', perceptualHash: zeros });
  });

  it.each<[string, unknown]>([
    ['no scan step', undefined],
    ['no age classification', output({ jointAgeClassification: undefined })],
    ['a level it cannot map', output({ nsfwLevel: 'na' })],
  ])('is failed on a succeeded workflow with %s', (_name, out) => {
    expect(readSearchUploadScan(succeeded(out))).toEqual({ state: 'failed' });
  });

  it('is failed when the age classifier did not run', () => {
    const age = { ...output().jointAgeClassification, ran: false };
    expect(readSearchUploadScan(succeeded(output({ jointAgeClassification: age })))).toEqual({
      state: 'failed',
    });
  });

  describe('an age classifier that skipped the image', () => {
    // The no-person rule was decided in civitai/civitai#11556.
    const noHumanSkip = (over: Record<string, unknown> = {}) => ({
      ran: false,
      status: 'skipped',
      skipReason: 'no_human_detection',
      error: null,
      detections: [],
      minorDetected: false,
      childDetected: false,
      ...over,
    });
    const noHuman = { ran: true, status: 'ran', label: NO_HUMAN_LABEL };
    /** `null` reads as a scan with no human recognition at all. */
    const readSkip = (
      over: Record<string, unknown> = {},
      human: Record<string, unknown> | null = {}
    ) =>
      readSearchUploadScan(
        succeeded(
          output({
            jointAgeClassification: noHumanSkip(over),
            humanRecognition: human && { ...noHuman, ...human },
          })
        )
      );
    const verdictOf = (read: SearchUploadScan) =>
      searchUploadVerdict(read, { verdict: 'rated', blockedReason: null }, { timedOut: false });

    it('passes when it and the human recognizer both found no person', () => {
      const read = readSkip();
      expect(read).toEqual({
        state: 'done',
        completedAt: null,
        nsfwLevel: 1,
        blocked: false,
        minorDetected: false,
        childDetected: false,
        perceptualHash: HASH,
      });
      expect(verdictOf(read)).toEqual({ verdict: 'ready' });
    });

    it('passes the skip reason the orchestrator sends', () => {
      const read = readSearchUploadScan(
        succeeded(
          output({
            jointAgeClassification: {
              ran: false,
              status: 'skipped',
              skipReason: 'no_human_recognition',
              detections: [],
            },
            humanRecognition: { ran: true, label: 'no_human' },
          })
        )
      );
      expect(read).toMatchObject({ state: 'done' });
      expect(verdictOf(read)).toEqual({ verdict: 'ready' });
    });

    it('passes an empty error string as no error', () => {
      expect(verdictOf(readSkip({ error: '' }))).toEqual({ verdict: 'ready' });
    });

    it.each<[string, Record<string, unknown>]>([
      ['another skip reason', { skipReason: 'some-other-reason' }],
      ['a missing skip reason', { skipReason: undefined }],
      ['a null skip reason', { skipReason: null }],
      ['an error set', { error: 'classifier unavailable' }],
      ['a status other than skipped', { status: 'failed' }],
      ['ran missing', { ran: undefined }],
      ['a detection', { detections: [{ animeProbability: 0.9 }] }],
      ['the minor flag', { minorDetected: true }],
      ['the child flag', { childDetected: true }],
    ])('is refused as scan-failed with %s', (_name, over) => {
      const read = readSkip(over);
      expect(read).toEqual({ state: 'failed' });
      expect(verdictOf(read)).toEqual({ verdict: 'refused', reason: 'scan-failed' });
    });

    it.each<[string, Record<string, unknown> | null]>([
      ['no human recognition', null],
      ['a human label', { label: 'human' }],
      ['a human recognizer that did not run', { ran: false }],
    ])('is refused as scan-failed with %s', (_name, human) => {
      const read = readSkip({}, human);
      expect(read).toEqual({ state: 'failed' });
      expect(verdictOf(read)).toEqual({ verdict: 'refused', reason: 'scan-failed' });
    });
  });

  it('still refuses a classifier that ran and found a minor', () => {
    const age = { ...output().jointAgeClassification, minorDetected: true };
    const read = readSearchUploadScan(succeeded(output({ jointAgeClassification: age })));
    expect(
      searchUploadVerdict(read, { verdict: 'rated', blockedReason: null }, { timedOut: false })
    ).toEqual({ verdict: 'refused', reason: 'minor' });
  });

  it('reads a block reason, a CSAM signal and the minor and child flags', () => {
    const read = (over: Record<string, unknown>) =>
      readSearchUploadScan(succeeded(output(over))) as Extract<SearchUploadScan, { state: 'done' }>;
    expect(read({ blockedReason: 'refused' }).blocked).toBe(true);
    expect(read({ csam: true }).blocked).toBe(true);
    const age = output().jointAgeClassification;
    expect(read({ jointAgeClassification: { ...age, minorDetected: true } }).minorDetected).toBe(
      true
    );
    expect(read({ jointAgeClassification: { ...age, childDetected: true } }).childDetected).toBe(
      true
    );
  });
});

describe('the upload verdict', () => {
  const done = (over: Partial<Extract<SearchUploadScan, { state: 'done' }>> = {}) =>
    ({
      state: 'done',
      nsfwLevel: 1,
      blocked: false,
      minorDetected: false,
      childDetected: false,
      ...over,
    } as SearchUploadScan);
  const clean = { verdict: 'rated' as const, blockedReason: null };
  const live = { timedOut: false };
  const timedOut = { timedOut: true };
  const verdict = (...args: Parameters<typeof searchUploadVerdict>) =>
    searchUploadVerdict(...args).verdict;

  it('passes a clean scan', () => {
    expect(verdict(done(), clean, live)).toBe('ready');
  });

  it('waits on the scan, then refuses once it has timed out', () => {
    expect(verdict({ state: 'pending' }, clean, live)).toBe('pending');
    expect(searchUploadVerdict({ state: 'pending' }, clean, timedOut)).toEqual({
      verdict: 'refused',
      reason: 'timed-out',
    });
  });

  it('waits on the blob verdict, then refuses once it has timed out', () => {
    expect(verdict(done(), { verdict: 'pending' }, live)).toBe('pending');
    expect(verdict(done(), { verdict: 'pending' }, timedOut)).toBe('refused');
  });

  it.each<[string, SearchUploadScan, string]>([
    ['a failed scan', { state: 'failed' }, 'scan-failed'],
    ['a blocked scan', done({ blocked: true }), 'blocked'],
    ['a minor flag', done({ minorDetected: true }), 'minor'],
    ['a child flag', done({ childDetected: true }), 'minor'],
  ])('refuses %s', (_name, s, reason) => {
    expect(searchUploadVerdict(s, clean, live)).toEqual({ verdict: 'refused', reason });
  });

  it('refuses when the orchestrator refused the blob', () => {
    const blocked = { verdict: 'rated' as const, blockedReason: 'refused' };
    expect(verdict(done(), blocked, live)).toBe('refused');
  });
});
