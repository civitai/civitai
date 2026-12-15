import { useEffect, useState } from 'react';
import { useMusicPlayerStore } from '~/store/music-player.store';

/**
 * The height of the music player bar while it is on screen, else 0. The bar is the page's last row,
 * so something pinned to the viewport's bottom (`position: fixed`) has to sit this far up to clear it.
 * Measured, not assumed: the phone bar is shorter and both grow by the safe-area inset.
 */
export function useMusicPlayerBarHeight() {
  const shown = useMusicPlayerStore((s) => !!s.current && s.view === 'bar');
  const [height, setHeight] = useState(0);

  useEffect(() => {
    const bar = shown ? document.querySelector<HTMLElement>('[data-music-player-bar]') : null;
    if (!bar) {
      setHeight(0);
      return;
    }
    const measure = () => setHeight(bar.getBoundingClientRect().height);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(bar);
    return () => observer.disconnect();
  }, [shown]);

  return height;
}
