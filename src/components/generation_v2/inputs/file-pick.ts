import { createContext, useContext } from 'react';
import { formatKBytes } from '~/utils/number-helpers';
import type { GenerationFileChoice } from '~/shared/types/generation.types';

export function fileChoiceLabel(choice: GenerationFileChoice) {
  return [choice.label, formatKBytes(choice.sizeKB)].filter(Boolean).join(' · ');
}

/** Whether a saved file pick is still one of the version's choices; the server refuses one that is not. */
export function isFilePickOffered(
  fileId: number | null | undefined,
  choices: GenerationFileChoice[] | undefined
) {
  return fileId == null || !!choices?.some((choice) => choice.id === fileId);
}

/** Each resource the last settled quote covered, and whether the generation uses it. */
export const QuotedResourceUseContext = createContext<ReadonlyMap<number, boolean> | undefined>(
  undefined
);

/**
 * Whether the last settled quote says the generation uses this resource, so a file picked for it
 * applies; undefined while no quote covers it.
 */
export function useQuotedResourceUse(versionId: number | undefined) {
  const used = useContext(QuotedResourceUseContext);
  return versionId == null ? undefined : used?.get(versionId);
}

export function withFilePick<T extends object>(
  hydrated: T,
  value: { fileId?: number | null }
): T & { fileId?: number } {
  return { ...hydrated, fileId: value.fileId ?? undefined };
}
