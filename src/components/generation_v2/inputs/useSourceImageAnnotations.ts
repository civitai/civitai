import { useEffect, useMemo, useState } from 'react';
import { toOriginalEdgeUrl } from '~/client-utils/edge-url';
import { readBlobVerdict } from '~/components/ImageGeneration/utils/unratedOutputRefetch';
import { isOrchestratorUrl } from '~/server/common/constants';
import type { NsfwLevel } from '~/server/common/enums';
import {
  browsingLevelLabels,
  orchestratorNsfwLevelMap,
} from '~/shared/constants/browsingLevel.constants';
import { UNMARKED_SOURCE_IMAGE_HINT } from '~/shared/constants/mature-source.constants';
import { fetchBlobAsFile } from '~/utils/file-utils';
import { ExifParser } from '~/utils/metadata';
import type { ImageStatusAnnotation } from './ImageUploadMultipleInput';

/** Per-image badges: the graph's own annotations win, otherwise a source that limits the run's rating says so. */
export function useSourceImageAnnotations(
  images: { url: string }[] | null | undefined,
  graphAnnotations: (ImageStatusAnnotation | null)[] | undefined
): (ImageStatusAnnotation | null)[] | undefined {
  const limits = useContentLimitAnnotations(images);
  return useMemo(() => {
    if (!graphAnnotations && !limits) return undefined;
    if (!graphAnnotations) return limits;
    if (!limits) return graphAnnotations;
    const len = Math.max(graphAnnotations.length, limits.length);
    const merged: (ImageStatusAnnotation | null)[] = [];
    for (let i = 0; i < len; i++) {
      merged.push(graphAnnotations[i] ?? limits[i] ?? null);
    }
    return merged;
  }, [graphAnnotations, limits]);
}

type SourceLimit = { ceiling: NsfwLevel } | { unconfirmed: true } | null;

function useContentLimitAnnotations(
  images: { url: string }[] | null | undefined
): (ImageStatusAnnotation | null)[] | undefined {
  const [results, setResults] = useState<Record<string, SourceLimit>>({});

  useEffect(() => {
    if (!images?.length) return;

    for (const { url } of images) {
      if (url in results) continue;
      readSourceLimit(url).then((limit) => {
        if (limit !== undefined) setResults((prev) => ({ ...prev, [url]: limit }));
      });
    }
  }, [images]); // eslint-disable-line react-hooks/exhaustive-deps

  return useMemo(() => {
    if (!images?.length) return undefined;
    return images.map(({ url }): ImageStatusAnnotation | null => {
      const limit = results[url];
      if (!limit) return null;
      if ('unconfirmed' in limit)
        return {
          label: 'May limit to PG-13',
          color: 'yellow',
          tooltip: UNMARKED_SOURCE_IMAGE_HINT,
        };
      const label = browsingLevelLabels[limit.ceiling];
      return {
        label: `${label} limit`,
        color: 'yellow',
        tooltip: `Results made from this image are limited to ${label}.`,
      };
    });
  }, [images, results]);
}

// The orchestrator's ceiling is the limit the run gets; the file only stands in when it can't answer.
async function readSourceLimit(url: string): Promise<SourceLimit | undefined> {
  if (isOrchestratorUrl(url)) {
    const verdict = await readBlobVerdict(url).catch(() => undefined);
    if (verdict) {
      const ceiling = verdict.outputCeiling && orchestratorNsfwLevelMap[verdict.outputCeiling];
      return ceiling ? { ceiling } : null;
    }
  }
  // An image.civitai.com variant (`width=1024/...`) is re-encoded by the CDN and has often lost
  // the generation metadata its stored original still carries.
  const file = await fetchBlobAsFile(toOriginalEdgeUrl(url));
  if (!file) return undefined;
  const parser = await ExifParser(file);
  const meta = await parser.getMetadata();
  return Object.keys(meta).length > 0 || parser.isMadeOnSite() ? null : { unconfirmed: true };
}
