import type {
  MultimodalEmbeddingStepTemplate,
  WorkflowTemplate,
} from '@civitai/orchestration-client';
import { safeImageOrigin } from '../scan-probe/workflow';

export const EMBED_DIMENSIONS = 256;

// event-engine vector-sync's image variant (`embedder.ts` EMBED_IMAGE_PARAMS / imageEdgeUrl). The
// orchestrator caches embeddings by a hash of the whole step input, so this URL and the step input
// below must stay byte-identical to vector-sync's for the two to share cache entries.
const EMBED_IMAGE_PARAMS = 'anim=false,width=800,optimized=true';

/** vector-sync's embed URL for an image key, or null when the key is not a plain storage key. */
export function embedImageUrl(key: string): string | null {
  const base = safeImageOrigin(key);
  if (!base) return null;
  const name = key.replaceAll('%', '').replace(/\.[^./]*$/, '');
  return `${base}/${key}/${EMBED_IMAGE_PARAMS}/${name}.jpeg`;
}

/**
 * 🔴 `ephemeral: true` is a condition of running the Lab at all: without it the workflow document,
 * embedding included, lands in the orchestrator's 31-day telemetry store. Pinned in
 * `v3-lab-workflow.test.ts`, which also fails if a submit goes out of `service.ts` any other way.
 *
 * Like the scan probe: no callbacks, no metadata, nothing naming a user or an image.
 */
export function buildEmbedWorkflow(imageUrl: string) {
  const step: MultimodalEmbeddingStepTemplate = {
    $type: 'multimodalEmbedding',
    name: 'embed',
    priority: 'low',
    input: { model: 'wemm-2b', dimensions: EMBED_DIMENSIONS, precision: 'float32', imageUrl },
  };
  return {
    steps: [step],
    tier: 'paid',
    allowMatureContent: true,
    ephemeral: true,
    tags: ['mod-v3-lab'],
  } satisfies Omit<WorkflowTemplate, 'callbacks' | 'metadata'> & { ephemeral: true };
}

type RawStep = {
  $type?: string;
  status?: string;
  output?: { embedding?: unknown; precision?: unknown; dimensions?: unknown };
};

/** The embedding from a finished workflow, or null when the step did not produce a usable one. */
export function readEmbedding(steps: unknown): number[] | null {
  if (!Array.isArray(steps)) return null;
  const step = (steps as RawStep[]).find((s) => s?.$type === 'multimodalEmbedding');
  const out = step?.status === 'succeeded' ? step.output : undefined;
  const embedding = out?.embedding;
  if (!Array.isArray(embedding) || embedding.length !== EMBED_DIMENSIONS) return null;
  if (out?.precision !== undefined && out.precision !== 'float32') return null;
  if (!embedding.every((v) => typeof v === 'number' && Number.isFinite(v))) return null;
  return embedding as number[];
}
