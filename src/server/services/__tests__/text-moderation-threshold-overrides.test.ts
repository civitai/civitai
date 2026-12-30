import type { XGuardModerationOutput } from '@civitai/orchestration-client';
import { describe, expect, it } from 'vitest';
import { applyThresholdOverrides } from '~/server/services/text-moderation-threshold-overrides';

const overrides = { TrackLyrics: { Nsfw: 0.5 } };

/** Every label's scanner threshold is 0.3, and any label at or above it triggers and blocks. */
function scan(scores: Record<string, number>) {
  const triggeredLabels = Object.keys(scores).filter((label) => scores[label] >= 0.3);
  return {
    blocked: triggeredLabels.length > 0,
    triggeredLabels,
    results: Object.entries(scores).map(([label, score]) => ({ label, score, threshold: 0.3 })),
  } as XGuardModerationOutput;
}

const judge = (output: XGuardModerationOutput, entityType = 'TrackLyrics') =>
  applyThresholdOverrides({ entityType, output, overrides });

describe('applyThresholdOverrides', () => {
  it('unblocks when the only triggered label scores under its override', () => {
    const { output, scannerVerdict } = judge(scan({ Nsfw: 0.4, Explicit: 0.1 }));
    expect(output).toMatchObject({ blocked: false, triggeredLabels: [] });
    expect(output.results).toEqual(scan({ Nsfw: 0.4, Explicit: 0.1 }).results);
    expect(scannerVerdict).toEqual({
      blocked: true,
      triggeredLabels: ['Nsfw'],
      overrides: { Nsfw: 0.5 },
    });
  });

  it('stays blocked while another label is triggered', () => {
    const { output } = judge(scan({ Nsfw: 0.4, Explicit: 0.4 }));
    expect(output).toMatchObject({ blocked: true, triggeredLabels: ['Explicit'] });
  });

  it('stays blocked while a label is triggered only in the per-label results', () => {
    const output = scan({ Nsfw: 0.4, Explicit: 0.1 });
    output.results[1].triggered = true;
    expect(judge(output).output).toMatchObject({ blocked: true, triggeredLabels: [] });
  });

  it.each(['Unlisted', 'unlisted ', 'UNLISTED'])(
    'ignores a value stored for a label that may not be raised, spelled "%s"',
    (label) => {
      const output = scan({ Nsfw: 0.4, Unlisted: 0.4 });
      const stored = { TrackLyrics: { Nsfw: 0.5, [label]: 1 } };
      expect(
        applyThresholdOverrides({ entityType: 'TrackLyrics', output, overrides: stored }).output
      ).toMatchObject({ blocked: true, triggeredLabels: ['Unlisted'] });
    }
  );

  it('matches a label whatever its casing', () => {
    expect(judge(scan({ NSFW: 0.4 })).output.blocked).toBe(false);
  });

  it('finds the score when the result spells the label differently', () => {
    const output = { ...scan({ 'nsfw ': 0.4 }), triggeredLabels: ['Nsfw'] };
    expect(judge(output).output).toMatchObject({ blocked: false, triggeredLabels: [] });
  });

  it.each([
    ['a score equal to the override', scan({ Nsfw: 0.5 }), 'TrackLyrics'],
    ['a label with no override', scan({ Explicit: 0.4 }), 'TrackLyrics'],
    ['another entity type', scan({ Nsfw: 0.4 }), 'Article'],
    [
      'a triggered label with no score to compare',
      { blocked: true, triggeredLabels: ['Nsfw'], results: [] },
      'TrackLyrics',
    ],
    [
      'a label the scanner failed on',
      {
        blocked: true,
        triggeredLabels: ['Nsfw'],
        results: [{ label: 'Nsfw', score: 0, threshold: 0.3, error: 'timed out' }],
      } as unknown as XGuardModerationOutput,
      'TrackLyrics',
    ],
    [
      'a block that names no label',
      { blocked: true, triggeredLabels: [], results: [] },
      'TrackLyrics',
    ],
  ])('leaves the verdict alone for %s', (_name, output, entityType) => {
    expect(judge(output, entityType)).toEqual({ output });
  });
});
