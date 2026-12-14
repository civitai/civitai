import type { WorkflowStepTemplate } from '@civitai/orchestration-client';
import { z } from 'zod';
import { SONG_WAVEFORM_PEAKS } from '~/shared/constants/song-waveform.constants';

/** The step that measures a song's waveform: `SONG_WAVEFORM_PEAKS` levels, 0-255 each. */
export function buildAudioPeaksStep(mediaUrl: string) {
  // The client's step types predate this step.
  return {
    $type: 'audioPeaks',
    name: 'peaks',
    input: { mediaUrl, peakCount: SONG_WAVEFORM_PEAKS },
  } as unknown as WorkflowStepTemplate;
}

const UNFINISHED = new Set(['unassigned', 'preparing', 'scheduled', 'processing']);

const measuredWorkflow = z.object({
  status: z.literal('succeeded'),
  steps: z
    .array(
      z.object({
        output: z.object({
          peaks: z.array(z.number().int().min(0).max(255)).length(SONG_WAVEFORM_PEAKS),
        }),
      })
    )
    .length(1),
});

export type MeasuredPeaks =
  | { state: 'measured'; peaks: number[] }
  | { state: 'running' }
  | { state: 'unusable' };

/** What a peaks workflow returned: its peaks, still running, or nothing worth storing. */
export function readMeasuredPeaks(workflow: { status?: string } | undefined): MeasuredPeaks {
  const parsed = measuredWorkflow.safeParse(workflow);
  if (parsed.success) return { state: 'measured', peaks: parsed.data.steps[0].output.peaks };
  return UNFINISHED.has(workflow?.status ?? '') ? { state: 'running' } : { state: 'unusable' };
}

export type SongPeaksStep =
  | { action: 'return'; peaks: number[] }
  | { action: 'read'; workflowId: string }
  | { action: 'measure' };

/**
 * What a request for a song's peaks does: answer with what is stored (nothing for a song the viewer
 * can't open, or one that recently failed), read the measurement already running, or start one.
 */
export function nextSongPeaksStep({
  visible,
  song,
  failed,
  runningWorkflowId,
}: {
  visible: boolean;
  song: { type: string; urlAllowed: boolean; track: { peaks: number[] } | null } | null;
  failed: boolean;
  runningWorkflowId: string | null;
}): SongPeaksStep {
  if (!visible || !song || song.type !== 'audio') return { action: 'return', peaks: [] };
  if (song.track?.peaks.length) return { action: 'return', peaks: song.track.peaks };
  if (failed || !song.urlAllowed) return { action: 'return', peaks: [] };
  if (runningWorkflowId) return { action: 'read', workflowId: runningWorkflowId };
  return { action: 'measure' };
}
