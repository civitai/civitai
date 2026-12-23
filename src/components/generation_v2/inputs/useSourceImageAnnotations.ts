import { useEffect, useMemo, useState } from 'react';
import { toOriginalEdgeUrl } from '~/client-utils/edge-url';
import { readBlobVerdict } from '~/components/ImageGeneration/utils/unratedOutputRefetch';
import { isOrchestratorUrl } from '~/server/common/constants';
import { UNMARKED_SOURCE_IMAGE_HINT } from '~/shared/constants/mature-source.constants';
import { fetchBlobAsFile } from '~/utils/file-utils';
import { ExifParser } from '~/utils/metadata';
import type { ImageStatusAnnotation } from './ImageUploadMultipleInput';

/**
 * Per-image badges for a source-images input: the graph's own `annotations`
 * computed (e.g. upscale) win, and otherwise each image shows whether it
 * carries AI metadata, so users can learn of a PG-13 cap before generating.
 */
export function useSourceImageAnnotations(
  images: { url: string }[] | null | undefined,
  graphAnnotations: (ImageStatusAnnotation | null)[] | undefined
): (ImageStatusAnnotation | null)[] | undefined {
  const aiMeta = useAiMetadataAnnotations(images);
  return useMemo(() => {
    if (!graphAnnotations && !aiMeta) return undefined;
    if (!graphAnnotations) return aiMeta;
    if (!aiMeta) return graphAnnotations;
    const len = Math.max(graphAnnotations.length, aiMeta.length);
    const merged: (ImageStatusAnnotation | null)[] = [];
    for (let i = 0; i < len; i++) {
      merged.push(graphAnnotations[i] ?? aiMeta[i] ?? null);
    }
    return merged;
  }, [graphAnnotations, aiMeta]);
}

function useAiMetadataAnnotations(
  images: { url: string }[] | null | undefined
): (ImageStatusAnnotation | null)[] | undefined {
  const [results, setResults] = useState<Record<string, boolean>>({});

  useEffect(() => {
    if (!images?.length) return;

    for (const { url } of images) {
      if (url in results) continue;
      readAiMeta(url).then((hasAiMeta) => {
        if (hasAiMeta !== undefined) setResults((prev) => ({ ...prev, [url]: hasAiMeta }));
      });
    }
  }, [images]); // eslint-disable-line react-hooks/exhaustive-deps

  return useMemo(() => {
    if (!images?.length) return undefined;
    return images.map(({ url }) => {
      if (!(url in results)) return null;
      return results[url]
        ? { label: 'AI Meta', color: 'green', tooltip: 'AI generation metadata detected' }
        : { label: 'No AI Meta', color: 'yellow', tooltip: UNMARKED_SOURCE_IMAGE_HINT };
    });
  }, [images, results]);
}

// The orchestrator's verdict is what decides the PG-13 cap; the file only stands in when it has none.
async function readAiMeta(url: string): Promise<boolean | undefined> {
  if (isOrchestratorUrl(url)) {
    const verdict = await readBlobVerdict(url).catch(() => undefined);
    if (verdict?.aiVerdict !== undefined) return verdict.aiVerdict;
  }
  // An image.civitai.com variant (`width=1024/...`) is re-encoded by the CDN and has often lost
  // the generation metadata its stored original still carries.
  const file = await fetchBlobAsFile(toOriginalEdgeUrl(url));
  if (!file) return undefined;
  const parser = await ExifParser(file);
  const meta = await parser.getMetadata();
  return Object.keys(meta).length > 0 || parser.isMadeOnSite();
}
