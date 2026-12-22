import { useEffect } from 'react';
import { useInView } from '~/hooks/useInView';

/**
 * Sits after the last mounted home block and asks for the next one once it nears the viewport.
 * Remount it (a new `key`) after each block mounts: a sentinel still in view after a short block
 * sends no new intersection change, so only a freshly observed one reports it.
 */
export function HomeBlockSentinel({ onNear }: { onNear: () => void }) {
  const { ref, inView } = useInView();
  useEffect(() => {
    if (inView) onNear();
  }, [inView, onNear]);
  return <div ref={ref} className="min-h-[50vh]" aria-hidden />;
}
