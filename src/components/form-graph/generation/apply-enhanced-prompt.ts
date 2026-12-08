import type { GenerationStore } from '~/components/form-graph/generation/store';

/**
 * Puts an enhanced prompt back into the form. It goes back to the form first: a family that keeps
 * its prompt per ecosystem (the music generators) only takes the write once its arm is active
 * again, so a prompt written while the enhance panel is open is dropped on the way back.
 */
export function applyEnhancedPrompt(
  store: GenerationStore,
  back: () => void,
  prompt: string,
  negativePrompt?: string
) {
  back();
  store.set({ prompt });
  if (negativePrompt) store.set({ negativePrompt });
}
