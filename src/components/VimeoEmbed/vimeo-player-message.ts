/** The player's `ready` or `error` message, from the player.js postMessage protocol. */
export function readVimeoPlayerMessage(data: unknown): 'ready' | 'error' | null {
  let message = data;
  if (typeof message === 'string') {
    try {
      message = JSON.parse(message);
    } catch {
      return null;
    }
  }
  if (!message || typeof message !== 'object') return null;
  const { event } = message as { event?: unknown };
  if (event === 'ready') return 'ready';
  if (event === 'error') return 'error';
  return null;
}

/** A message from a Vimeo player frame. */
export const isVimeoOrigin = (origin: string) => origin === 'https://player.vimeo.com';
