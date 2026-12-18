import type { ContentDecorationCosmetic } from '~/server/selectors/cosmetic.selector';

type Frame = ContentDecorationCosmetic['data'];

/**
 * A content frame as a song wears it. A frame's lights hang in pairs down a portrait card's sides
 * (`CosmeticLights`), so a list row drops them, and a card keeps them only on a frame they hang
 * on: lights alone float over the cover. A frame with nothing left to draw is no frame.
 */
export function songFrame(frame: Frame | null | undefined, { row = false } = {}) {
  if (!frame) return undefined;
  const drawn = !!(frame.cssFrame || frame.texture || frame.url || frame.glow);
  if (!frame.lights) return drawn ? frame : undefined;
  if (!drawn) return undefined;
  if (!row) return frame;
  const { lights: _lights, ...rest } = frame;
  return rest;
}
