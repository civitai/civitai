import { describe, expect, it } from 'vitest';
import {
  buildAudioPeaksStep,
  nextSongPeaksStep,
  readMeasuredPeaks,
} from '~/server/services/audio-scan/song-peaks';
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

describe('nextSongPeaksStep', () => {
  const song = (peaks: number[] = []) => ({ type: 'audio', urlAllowed: true, track: { peaks } });
  const ask = (over: Partial<Parameters<typeof nextSongPeaksStep>[0]> = {}) =>
    nextSongPeaksStep({
      visible: true,
      song: song(),
      failed: false,
      runningWorkflowId: null,
      ...over,
    });

  it('measures a visible song with nothing stored', () => {
    expect(ask()).toEqual({ action: 'measure' });
  });

  it('answers with the stored peaks without measuring', () => {
    expect(ask({ song: song([1, 2, 3]) })).toEqual({ action: 'return', peaks: [1, 2, 3] });
  });

  it('gives a song the viewer cannot open nothing, even when peaks are stored', () => {
    expect(ask({ visible: false, song: song([1, 2, 3]) })).toEqual({ action: 'return', peaks: [] });
  });

  it('answers with the stored peaks even while a failure is remembered', () => {
    expect(ask({ failed: true, song: song([1, 2, 3]) })).toEqual({
      action: 'return',
      peaks: [1, 2, 3],
    });
  });

  it('reads the measurement already running instead of starting another', () => {
    expect(ask({ runningWorkflowId: 'wf-1' })).toEqual({ action: 'read', workflowId: 'wf-1' });
  });

  it.each([
    ['a song that recently failed', { failed: true }],
    ['an image that is not a song', { song: { ...song(), type: 'image' } }],
    [
      'a song whose file the orchestrator may not fetch',
      { song: { ...song(), urlAllowed: false } },
    ],
    ['a missing image', { song: null }],
  ])('does not measure %s', (_case, over) => {
    expect(ask(over)).toEqual({ action: 'return', peaks: [] });
  });
});
