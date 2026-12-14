type Playback = Pick<HTMLMediaElement, 'isConnected' | 'paused' | 'pause'>;

let current: { media: Playback; pause: () => void } | null = null;

/**
 * One player sounds at a time: call from a song player's `play` event (the global player and
 * the inline song players do), or when a video plays with its sound on, and the one playing before
 * it pauses. A player whose element follows a store passes `pause` so it is stopped through that
 * store rather than behind its back.
 */
export function claimPlayback(media: Playback, pause = () => media.pause()) {
  const before = current;
  current = { media, pause };
  if (before && before.media !== media && before.media.isConnected && !before.media.paused)
    before.pause();
}
