import { describe, expect, it } from 'vitest';
import { buildAudioPeaksStep, readMeasuredPeaks } from '~/server/services/audio-scan/song-peaks';
import { SONG_WAVEFORM_PEAKS } from '~/shared/constants/song-waveform.constants';

const measured = Array.from({ length: SONG_WAVEFORM_PEAKS }, (_, i) => i % 256);
const finished = (peaks: unknown) => ({ status: 'succeeded', steps: [{ output: { peaks } }] });

describe('buildAudioPeaksStep', () => {
  it('asks the orchestrator for the resolution the player draws', () => {
    expect(buildAudioPeaksStep('https://cdn.test/song.mp3')).toEqual({
      $type: 'audioPeaks',
      name: 'peaks',
      input: { mediaUrl: 'https://cdn.test/song.mp3', peakCount: SONG_WAVEFORM_PEAKS },
    });
  });
});

describe('readMeasuredPeaks', () => {
  it('returns the peaks of a finished measurement', () => {
    expect(readMeasuredPeaks(finished(measured))).toEqual({ state: 'measured', peaks: measured });
  });

  it.each(['unassigned', 'preparing', 'scheduled', 'processing'])(
    'reports a %s workflow as still running',
    (status) => {
      expect(readMeasuredPeaks({ status })).toEqual({ state: 'running' });
    }
  );

  it.each([
    ['a failed workflow', { status: 'failed' }],
    ['no workflow', undefined],
    ['the wrong number of peaks', finished([1, 2, 3])],
    ['a level above 255', finished(measured.map((p, i) => (i === 0 ? 256 : p)))],
    ['a fractional level', finished(measured.map((p, i) => (i === 0 ? 0.5 : p)))],
  ])('stores nothing for %s', (_case, workflow) => {
    expect(readMeasuredPeaks(workflow)).toEqual({ state: 'unusable' });
  });
});
