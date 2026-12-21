import type { ImageGenStepTemplateWritable } from '@civitai/orchestration-client';
import type { StepInput } from './handlers';

type CoverImage = { url: string; width?: number | null; height?: number | null };
type CoverData = { prompt?: string; generateCover?: boolean; images?: CoverImage[] };

/**
 * The song's generated cover, as a step placed before the music steps: the queue shows its image
 * over the song and posting the song links it (`linkGeneratedSongCover`), so its own output stays
 * hidden.
 */
export function songCoverSteps(data: CoverData): StepInput[] {
  if (!data.generateCover) return [];
  const step: ImageGenStepTemplateWritable & { metadata: { suppressOutput: true } } = {
    $type: 'imageGen',
    input: {
      engine: 'flux2',
      model: 'klein',
      operation: 'createImage',
      modelVersion: '4b',
      steps: 8,
      width: 1024,
      height: 1024,
      prompt: `Generate an album cover for a song with the following description (dont include text): ${
        data.prompt ?? ''
      }`,
    },
    metadata: { suppressOutput: true },
  };
  return [step];
}

/**
 * The cover the creator uploaded, when none is generated, kept on the song step, where posting the
 * song reads it (`readUploadedCover`).
 */
export function songCoverMetadata(data: CoverData) {
  const cover = !data.generateCover ? data.images?.[0] : undefined;
  return cover
    ? { metadata: { coverImage: { url: cover.url, width: cover.width, height: cover.height } } }
    : {};
}
