import { removeEmpty } from '~/utils/object-helpers';

/**
 * Only an image file can carry `imageMetadata`. Video and audio provenance rides on the workflow
 * metadata (`remix-provenance.ts`), and stricter orchestrator inputs (Flux 3 Max) reject the member.
 */
const STEP_TYPES_WITH_IMAGE_METADATA: readonly string[] = [
  'imageGen',
  'imageFaceFix',
  'imageUpscaler',
];

export function withImageMetadata(input: object, type: string, imageMetadata: string): object {
  if (!STEP_TYPES_WITH_IMAGE_METADATA.includes(type)) return input;
  return { ...input, imageMetadata };
}

export function resourcesToImageMetadataResources(resources?: Record<string, unknown>[]) {
  return resources
    ?.filter((r) => {
      // Raw-AIR training epochs (negative synthetic ids) have no ModelVersion: writing their id
      // into image metadata creates orphan ImageResourceNew rows on post, and remix/copy resolve
      // it to nothing. The queue rebuilds epochs from workflow metadata, not from here.
      const id = r.id ?? r.modelVersionId;
      return !(typeof id === 'number' && id < 0);
    })
    .map((r) =>
      removeEmpty({
        // Form-supplied resources carry `id`; source metadata extracted from an
        // image's EXIF carries `modelVersionId`. Fall back so upscale/enhance
        // workflows don't drop the version IDs of the original resources.
        modelVersionId: r.id ?? r.modelVersionId,
        strength: r.strength,
        type: (r.model as Record<string, unknown>)?.type ?? r.type,
      })
    );
}
