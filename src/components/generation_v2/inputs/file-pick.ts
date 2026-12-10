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

/** Hydrated resource data is per version; the file pick lives only on the form value. */
export function withFilePick<T extends object>(
  hydrated: T,
  value: { fileId?: number | null }
): T & { fileId?: number } {
  return { ...hydrated, fileId: value.fileId ?? undefined };
}
