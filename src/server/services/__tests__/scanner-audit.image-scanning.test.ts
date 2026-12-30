import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as ClickhouseClient from '~/server/clickhouse/client';

const { mockInsert } = vi.hoisted(() => ({ mockInsert: vi.fn() }));

vi.mock('~/server/clickhouse/client', async (importOriginal) => ({
  ...(await importOriginal<typeof ClickhouseClient>()),
  clickhouse: { insert: mockInsert },
}));

import { recordImageScanningResult } from '~/server/services/scanner-audit.service';
import {
  decideMinor,
  MINOR_DECISION_ROUTE,
  MINOR_DECISION_SOURCE,
  MINOR_EXPLICIT_ORIGIN,
  type AgeVerdict,
  type MinorAuditDecision,
  type MinorExplicitHit,
} from '~/server/utils/tag-rules';

const detection = (ageBand: string, under18Probability: number, isMinor: boolean) =>
  ({ ageBand, under18Probability, isMinor } as never);

const scan = {
  nsfwLevel: 'r' as const,
  tags: {},
  csam: false,
  // The highest under-18 probability is not the first detection.
  ageDetections: [detection('21-24', 0.1, false), detection('16-17', 0.7, true)],
  minorDetected: true,
  aiRecognition: { label: 'AI', score: 0.9 },
  animeRecognition: { label: 'Real', score: 0.6 },
  blockedReason: null,
  ageFrames: [] as AgeVerdict[],
  flagFrames: [],
};

type Row = Record<string, unknown>;
const insertedRows = () => mockInsert.mock.calls[0][0].values as Row[];
const row = (label: string) => insertedRows().find((r) => r.label === label);

describe('recordImageScanningResult', () => {
  beforeEach(() => mockInsert.mockReset().mockResolvedValue(undefined));

  it('writes version 2 rows for the rating, csam, the joint age model and both recognizers', async () => {
    await recordImageScanningResult({ workflowId: 'wf', imageId: 1, scan });

    const rows = insertedRows();
    expect(rows.map((r) => [r.label, r.labelValue, r.score, r.triggered])).toEqual([
      ['r', 'nsfw_level', 1, 1],
      ['csam', '', 0, 0],
      ['minor', '21-24, 16-17', 0.7, 1],
      ['ai', 'ai_recognition', 0.9, 1],
      ['real', 'anime_recognition', 0.6, 1],
    ]);
    expect(rows.every((r) => r.version === '2' && r.modelVersion === '2')).toBe(true);
    expect(rows.every((r) => r.scanner === 'image_ingestion')).toBe(true);
  });

  it('records a positive csam result as triggered', async () => {
    await recordImageScanningResult({
      workflowId: 'wf',
      imageId: 1,
      scan: { ...scan, csam: true },
    });
    expect(row('csam')).toMatchObject({ score: 1, triggered: 1 });
  });

  it('writes no csam row when the scanner did not report one', async () => {
    await recordImageScanningResult({
      workflowId: 'wf',
      imageId: 1,
      scan: { ...scan, csam: null },
    });
    expect(row('csam')).toBeUndefined();
  });

  it('does not trigger the minor row when only adults were detected', async () => {
    await recordImageScanningResult({
      workflowId: 'wf',
      imageId: 1,
      scan: {
        ...scan,
        ageDetections: [detection('21-24', 0.1, false), detection('25+', 0.2, false)],
        minorDetected: false,
      },
    });
    expect(row('minor')).toMatchObject({ labelValue: '21-24, 25+', score: 0.2, triggered: 0 });
  });

  it('writes no minor row when nobody was detected', async () => {
    await recordImageScanningResult({
      workflowId: 'wf',
      imageId: 1,
      scan: { ...scan, ageDetections: [], minorDetected: false },
    });
    expect(row('minor')).toBeUndefined();
  });
});

// Written with the age-verdict flag off too, so the off period counts what on would decide.
describe('the minor decision row', () => {
  beforeEach(() => mockInsert.mockReset().mockResolvedValue(undefined));
  const decisionRow = () =>
    insertedRows().find((r) =>
      (Object.values(MINOR_DECISION_ROUTE) as unknown[]).includes(r.label)
    );
  const offDecision = (minorFrame: boolean, tagMinor: boolean) => {
    const tagRule = { minor: tagMinor, review: false };
    const decided = decideMinor({
      on: false,
      ageFrames: [
        { state: 'ran', skipReason: null, minor: minorFrame, child: false, personCount: 1 },
      ],
      explicitTagHit: false,
      tagRule,
      checkedLevel: 4,
      isVideo: false,
      standingClearRuling: false,
    });
    return { record: decided.record, tagRuleMinor: tagRule.minor };
  };

  it.each([
    [
      'sent to review',
      { flags: ['minor' as const, 'child' as const], applied: true },
      { label: 'md_f1', labelValue: 'minor,child', triggered: 1 },
    ],
    [
      'matched, not sent',
      { flags: ['csam' as const], applied: false },
      { label: 'md_f1', labelValue: 'csam', triggered: 0 },
    ],
    [
      'no realism reading',
      { flags: [], applied: false },
      { label: 'md_f0', labelValue: '', triggered: 0 },
    ],
  ])('records the realistic-flag rule: %s', async (_, realisticFlags, expected) => {
    await recordImageScanningResult({
      workflowId: 'wf',
      imageId: 1,
      scan,
      minorDecision: { ...offDecision(false, false), realisticFlags },
    });
    expect(row(expected.label)).toMatchObject(expected);
    expect(decisionRow()).toBeUndefined();
  });

  it('records what on would decide while off, with whether the tag rule flagged', async () => {
    await recordImageScanningResult({
      workflowId: 'wf',
      imageId: 1,
      scan,
      minorDecision: offDecision(true, false),
    });
    expect(decisionRow()).toMatchObject({
      label: MINOR_DECISION_ROUTE.review,
      labelValue: MINOR_DECISION_SOURCE.model,
      score: 1,
      triggered: 0,
    });
  });

  it('records a tag-rule flag the verdict clears', async () => {
    await recordImageScanningResult({
      workflowId: 'wf',
      imageId: 1,
      scan,
      minorDecision: offDecision(false, true),
    });
    expect(decisionRow()).toMatchObject({
      label: MINOR_DECISION_ROUTE.none,
      labelValue: MINOR_DECISION_SOURCE.none,
      triggered: 1,
    });
  });

  it('writes no row when neither flags', async () => {
    await recordImageScanningResult({
      workflowId: 'wf',
      imageId: 1,
      scan,
      minorDecision: offDecision(false, false),
    });
    expect(decisionRow()).toBeUndefined();
  });

  describe('an explicit-tag hit gets a second row, for measurement only', () => {
    const explicitRow = () =>
      insertedRows().find((r) =>
        (Object.values(MINOR_EXPLICIT_ORIGIN) as unknown[]).includes(r.label)
      );
    const withExplicit = (
      explicit: MinorExplicitHit,
      { state = 'ran', minorFrame = false, tagMinor = false, on = false, ruled = false } = {}
    ) => {
      const tagRule = { minor: tagMinor, review: false };
      const decided = decideMinor({
        on,
        ageFrames: [
          { state, skipReason: null, minor: minorFrame, child: false, personCount: 1 },
        ] as AgeVerdict[],
        explicitTagHit: true,
        tagRule,
        checkedLevel: 4,
        isVideo: false,
        standingClearRuling: ruled,
      });
      return { record: decided.record, tagRuleMinor: tagRule.minor, explicit };
    };
    const record = (minorDecision: MinorAuditDecision) =>
      recordImageScanningResult({ workflowId: 'wf', imageId: 1, scan, minorDecision });

    it.each([
      [
        'stored, new ids, alone',
        withExplicit({ stored: true, prompt: false, newOnly: true }),
        { label: 'md_x1', labelValue: 'md_e1', score: 1, triggered: 0 },
      ],
      [
        'new ids under a standing ruling, with no other minor tag',
        withExplicit({ stored: true, prompt: false, newOnly: true }, { on: true, ruled: true }),
        { label: 'md_x1', labelValue: 'md_e1', score: 0, triggered: 0 },
      ],
      [
        'prompt, with an existing id',
        withExplicit({ stored: false, prompt: true, newOnly: false }),
        { label: 'md_x2', labelValue: 'md_e0', score: 0 },
      ],
      [
        'both, new ids, but the tag fallback marks it anyway',
        withExplicit(
          { stored: true, prompt: true, newOnly: true },
          { state: 'unknown', tagMinor: true }
        ),
        { label: 'md_x3', labelValue: 'md_e1', score: 0 },
      ],
      [
        'new ids, but the model marks it anyway',
        withExplicit({ stored: true, prompt: false, newOnly: true }, { minorFrame: true }),
        { label: 'md_x1', labelValue: 'md_e1', score: 0 },
      ],
    ])('%s', async (_, minorDecision, expected) => {
      await record(minorDecision);
      expect(explicitRow()).toMatchObject(expected);
    });

    it('is not written without an explicit hit', async () => {
      await record(offDecision(true, false));
      expect(decisionRow()).toBeDefined();
      expect(explicitRow()).toBeUndefined();
    });
  });

  it('a row it cannot build is skipped, and the other rows are still written', async () => {
    const broken = {
      get record(): never {
        throw new Error('unreadable');
      },
      tagRuleMinor: true,
    };
    await expect(
      recordImageScanningResult({ workflowId: 'wf', imageId: 1, scan, minorDecision: broken })
    ).resolves.toBeUndefined();
    expect(decisionRow()).toBeUndefined();
    expect(row('csam')).toBeDefined();
  });
});
