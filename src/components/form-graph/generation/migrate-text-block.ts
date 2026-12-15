import { scopedAddress } from 'form-graph';
import { TEXT_BLOCK_SCOPE } from '~/shared/form-graph/generation/shared';

/** Text-block fields that were stored at their bare key before the block took its own scope. */
const TEXT_BLOCK_KEYS = ['prompt', 'negativePrompt', 'snippets'] as const;

/**
 * Moves text-block values from their bare key to the block's scope. Left at the bare key, an audio
 * or 3D prompt with nothing of its own falls back to the old image prompt, and its first write
 * deletes it. Returns undefined when there is nothing to move.
 */
export function moveTextBlockAddress(
  intent: Record<string, unknown>
): Record<string, unknown> | undefined {
  if (!TEXT_BLOCK_KEYS.some((key) => key in intent)) return undefined;
  const next = { ...intent };
  for (const key of TEXT_BLOCK_KEYS) {
    if (!(key in next)) continue;
    const address = scopedAddress(key, TEXT_BLOCK_SCOPE);
    if (!(address in next)) next[address] = next[key];
    delete next[key];
  }
  return next;
}

/** Runs `moveTextBlockAddress` on the stored form record, before the store loads it. */
export function migrateTextBlockStorage(storageKey: string) {
  if (typeof localStorage === 'undefined') return;
  try {
    const raw = localStorage.getItem(storageKey);
    if (!raw) return;
    const intent = JSON.parse(raw);
    if (typeof intent !== 'object' || intent === null) return;
    const moved = moveTextBlockAddress(intent as Record<string, unknown>);
    if (moved) localStorage.setItem(storageKey, JSON.stringify(moved));
  } catch {
    // Quota/privacy-mode failures or an unreadable record: leave it to the store.
  }
}
