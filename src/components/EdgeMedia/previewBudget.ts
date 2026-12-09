// Zoomed far out, every card in a feed is in view; each playing preview holds a file fetch and a
// decoder, and enough of them crash the tab. Six keeps a screenful animated and stays well under
// the per-page decoder limits browsers enforce.
export const MAX_CONCURRENT_PREVIEWS = 6;

type Waiter = { ratio: number; seq: number; grant: () => void };

const playing = new Set<symbol>();
const waiting = new Map<symbol, Waiter>();
let seq = 0;

function drain() {
  while (playing.size < MAX_CONCURRENT_PREVIEWS && waiting.size > 0) {
    // Most visible first; ties go to whoever has waited longest.
    let bestId: symbol | undefined;
    let best: Waiter | undefined;
    for (const [id, w] of waiting) {
      if (!best || w.ratio > best.ratio || (w.ratio === best.ratio && w.seq < best.seq)) {
        bestId = id;
        best = w;
      }
    }
    waiting.delete(bestId!);
    playing.add(bestId!);
    best!.grant();
  }
}

/**
 * Ask for one of the autoplay slots. `grant` runs once a slot is held (possibly immediately).
 * The returned function gives the slot (or the place in line) back; call it when the preview
 * leaves view or unmounts.
 */
export function requestPreviewSlot(ratio: number, grant: () => void): () => void {
  const id = Symbol('preview');
  waiting.set(id, { ratio, seq: seq++, grant });
  drain();
  return () => {
    waiting.delete(id);
    if (playing.delete(id)) drain();
  };
}
