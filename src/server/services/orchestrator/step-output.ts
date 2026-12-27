import type {
  AudioBlob,
  BasicAnimationsBlobs,
  ImageBlob,
  Model3dBlob,
  VideoBlob,
  WorkflowStep,
} from '@civitai/orchestration-client';
import { getPolyGenPrimaryModel } from '~/server/orchestrator/polygen/polygen-output';

export type StepWithOutput = WorkflowStep & {
  input?: {
    seed?: number;
    aspectRatio?: string | { value?: string; width?: number; height?: number };
  };
  output?: {
    images?: ImageBlob[];
    video?: VideoBlob;
    // Extra videos produced by engines that batch multiple outputs in a single
    // job (e.g. LTX 2.3). Each slot uses Seed + slotIndex.
    additionalVideos?: VideoBlob[] | null;
    blobs?: ImageBlob[];
    image?: ImageBlob;
    // Audio steps bundle a cover image into a VideoBlob when they have one, so the
    // container type varies per result — discriminate on blob.type, not on $type.
    blob?: ImageBlob | VideoBlob | AudioBlob;
    // PolyGen: composite output with a primary 3D model, optional alternate-
    // format export, a 2D preview thumbnail, and optional rigged / animated
    // / motion-template sibling meshes (each with their own glb + fbx
    // exports, plus armature-only siblings for basicAnimations entries).
    model?: Model3dBlob;
    fbxModel?: Model3dBlob;
    thumbnail?: ImageBlob;
    riggedModel?: Model3dBlob;
    riggedFbxModel?: Model3dBlob;
    animatedModel?: Model3dBlob;
    animatedFbxModel?: Model3dBlob;
    basicAnimations?: BasicAnimationsBlobs;
    errors?: string[];
    externalTOSViolation?: boolean;
    message?: string;
  };
};

/**
 * Intermediate shape carried out of `normalizeStepOutput` — `formatStepOutputs`
 * turns it into a `NormalizedWorkflowStepOutput`. The `model3d` variant bundles
 * the primary model with its optional alternate-format export and thumbnail
 * so a single PolyGen step produces a single output card (not three).
 */
type NormalizedBlobItem =
  | ImageBlob
  | VideoBlob
  | AudioBlob
  | (Model3dBlob & {
      fbxModel?: Model3dBlob | null;
      thumbnail?: ImageBlob | null;
      riggedModel?: Model3dBlob | null;
      riggedFbxModel?: Model3dBlob | null;
      animatedModel?: Model3dBlob | null;
      animatedFbxModel?: Model3dBlob | null;
      basicAnimations?: BasicAnimationsBlobs | null;
    });

/**
 * Normalizes step output (images/videos/audio) to a common format
 */
export function normalizeStepOutput(step: StepWithOutput): NormalizedBlobItem[] {
  const output = step.output;
  if (!output) return [];

  switch (step.$type) {
    case 'comfy':
      return output.blobs?.map((blob) => ({ ...blob, type: 'image' as const })) ?? [];
    case 'imageGen':
    case 'imageFaceFix':
    case 'textToImage':
    // model3DPreview renders 2D preview image(s) of a prior polyGen mesh; its
    // output shape mirrors an image step. The queue card reads these as the
    // 3D thumbnail (the step is suppressOutput, so they don't render as cards).
    case 'model3DPreview':
      return output.images?.map((img) => ({ ...img, type: 'image' as const })) ?? [];
    case 'imageUpscaler':
    case 'preprocessImage':
      return output.blob ? [{ ...(output.blob as ImageBlob), type: 'image' as const }] : [];
    case 'imageBackgroundRemoval':
      return output.image ? [{ ...output.image, type: 'image' as const }] : [];
    case 'videoGen': {
      // LTX 2.3 batches multiple videos in a single job — primary in `video`,
      // remainder in `additionalVideos` (each slot uses Seed + slotIndex).
      const primary = output.video ? [{ ...output.video, type: 'video' as const }] : [];
      const additional =
        output.additionalVideos?.map((v) => ({ ...v, type: 'video' as const })) ?? [];
      return [...primary, ...additional];
    }
    case 'videoUpscaler':
    case 'videoEnhancement':
    case 'videoInterpolation':
      return output.video ? [{ ...output.video, type: 'video' as const }] : [];
    // vid2vid:preprocess emits the control map as its deliverable, so its
    // output is not suppressed and has to normalize here. The blob is a
    // VideoBlob, so it cannot share the preprocessImage case above.
    case 'preprocessVideo':
      return output.blob ? [{ ...(output.blob as VideoBlob), type: 'video' as const }] : [];
    case 'aceStepAudio':
      // Cover-image mode returns VideoBlob; audio-only returns AudioBlob. Discriminate on blob.type.
      if (!output.blob) return [];
      if (output.blob.type === 'video')
        return [{ ...(output.blob as VideoBlob), type: 'video' as const }];
      return [{ ...(output.blob as AudioBlob), type: 'audio' as const }];
    case 'miniMaxMusic3':
    case 'yuE2':
    case 'soniloAudioGen':
      return output.blob ? [{ ...(output.blob as AudioBlob), type: 'audio' as const }] : [];
    case 'seedAudioGen':
      return (
        (output.blobs as AudioBlob[] | undefined)?.map((blob) => ({
          ...blob,
          type: 'audio' as const,
        })) ?? []
      );
    case 'polyGen': {
      // Bundle every PolyGen sibling onto a single item — the format step
      // turns this into one NormalizedModel3DOutput per generated mesh
      // (regardless of how many rigged/animated/motion-template variants
      // the workflow emitted).
      const primary = getPolyGenPrimaryModel(output);
      if (!primary) return [];
      const fbxIsPrimary = primary === output.fbxModel;
      return [
        {
          ...primary,
          type: 'model3d' as const,
          fbxModel: fbxIsPrimary ? null : output.fbxModel ?? null,
          thumbnail: output.thumbnail ?? null,
          riggedModel: output.riggedModel ?? null,
          riggedFbxModel: output.riggedFbxModel ?? null,
          animatedModel: output.animatedModel ?? null,
          animatedFbxModel: output.animatedFbxModel ?? null,
          basicAnimations: output.basicAnimations ?? null,
        },
      ];
    }
    default:
      return [];
  }
}
