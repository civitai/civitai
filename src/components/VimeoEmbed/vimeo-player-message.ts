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
  const { event, method } = message as { event?: unknown; method?: unknown };
  if (event === 'ready' || method === 'ping') return 'ready';
  if (event === 'error') return 'error';
  return null;
}

/** A message from a Vimeo player frame. */
export const isVimeoOrigin = (origin: string) => {
  try {
    const { hostname, protocol } = new URL(origin);
    return protocol === 'https:' && (hostname === 'vimeo.com' || hostname.endsWith('.vimeo.com'));
  } catch {
    return false;
  }
};
