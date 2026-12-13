import type { CSSProperties } from 'react';
import React, { useEffect, useRef, useState } from 'react';
import { useInView, type IntersectionOptions } from 'react-intersection-observer';
import { useScrollAreaRef } from '~/components/ScrollArea/ScrollAreaContext';

const BACKOFF_BASE_MS = 1000;
const BACKOFF_MAX_MS = 30_000;

/** A react-query `fetchNextPage` resolves (never rejects) with `isError` when the page failed. */
const isFailedLoad = (result: unknown) =>
  typeof result === 'object' &&
  result !== null &&
  (result as { isError?: unknown }).isError === true;

export function InViewLoader({
  children,
  loadFn,
  loadCondition,
  loadTimeout = 500,
  className,
  style,
  inViewOptions,
}: {
  children: React.ReactNode;
  loadFn: () => unknown | Promise<unknown>;
  loadCondition: boolean;
  loadTimeout?: number;
  className?: string;
  style?: CSSProperties;
  inViewOptions?: IntersectionOptions;
}) {
  const scrollAreaRef = useScrollAreaRef();
  const { ref, inView } = useInView({ root: scrollAreaRef?.current, rootMargin: '400px 0px' });
  const [initialCanLoad, setInitialCanLoad] = useState(false);
  const [canLoad, setCanLoad] = useState(true);
  const failures = useRef(0);

  useEffect(() => {
    setTimeout(() => {
      setInitialCanLoad(true);
    }, 1500);
  }, []);

  useEffect(() => {
    if (inView && loadCondition && initialCanLoad && canLoad) {
      const handleLoad = async () => {
        let failed = false;
        try {
          failed = isFailedLoad(await loadFn());
        } catch {
          failed = true;
        }
        // A shed or failing server gets exponentially more room until a load succeeds.
        failures.current = failed ? failures.current + 1 : 0;
        const delay = failed
          ? Math.min(BACKOFF_BASE_MS * 2 ** (failures.current - 1), BACKOFF_MAX_MS)
          : loadTimeout;
        setTimeout(() => setCanLoad(true), delay);
      };

      setCanLoad(false);
      handleLoad();
    }
  }, [inView, loadCondition, initialCanLoad, canLoad]); // eslint-disable-line

  return (
    <div ref={ref} className={className} style={{ minHeight: 36, ...style }}>
      {inView && children}
    </div>
  );
}
