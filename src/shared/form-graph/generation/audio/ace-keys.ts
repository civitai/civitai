import type { AceStepAudioInput } from '@civitai/orchestration-client';

type AceKey = NonNullable<AceStepAudioInput['key']>;

/** Not a key: the form's choice to have one drafted from the song. Never sent to ACE. */
export const ACE_KEY_AUTO = 'auto';

// A Record, so a key the orchestrator adds or drops fails typecheck here.
const aceKeys: Record<AceKey, true> = {
  'C major': true,
  'C# major': true,
  'Db major': true,
  'D major': true,
  'D# major': true,
  'Eb major': true,
  'E major': true,
  'F major': true,
  'F# major': true,
  'Gb major': true,
  'G major': true,
  'G# major': true,
  'Ab major': true,
  'A major': true,
  'A# major': true,
  'Bb major': true,
  'B major': true,
  'C minor': true,
  'C# minor': true,
  'Db minor': true,
  'D minor': true,
  'D# minor': true,
  'Eb minor': true,
  'E minor': true,
  'F minor': true,
  'F# minor': true,
  'Gb minor': true,
  'G minor': true,
  'G# minor': true,
  'Ab minor': true,
  'A minor': true,
  'A# minor': true,
  'Bb minor': true,
  'B minor': true,
};

export const ACE_KEYS = Object.keys(aceKeys) as AceKey[];
