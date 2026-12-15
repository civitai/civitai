import type { MantineSpacing } from '@mantine/core';
import { useMediaQuery as useMantineMediaQuery } from '@mantine/hooks';
import { useCallback, useMemo } from 'react';
import {
  useContainerContext,
  useContainerProviderStore,
} from '~/components/ContainerProvider/ContainerProvider';
import { mantineContainerSizes } from '~/utils/mantine-css-helpers';

export function useContainerSize() {
  const { nodeRef, containerName } = useContainerContext();
  return useContainerProviderStore(
    useCallback((state) => {
      return (
        state[containerName] ?? {
          inlineSize: nodeRef.current?.offsetWidth ?? 0,
          blockSize: nodeRef.current?.offsetHeight ?? 0,
        }
      );
    }, [])
  );
}

export function useContainerQuery({
  type,
  width,
  unmeasured,
}: {
  type: 'min-width' | 'max-width';
  width: MantineSpacing;
  /** Answer while unmeasured (SSR, hydration); pass the request's device guess to avoid a shift at hydration. */
  unmeasured?: boolean;
}) {
  const size = typeof width === 'string' ? mantineContainerSizes[width] : width;
  const { inlineSize } = useContainerSize();

  return useMemo(() => {
    if (inlineSize === 0) return unmeasured ?? false;
    if (type === 'max-width') return size > inlineSize;
    else return size <= inlineSize;
  }, [inlineSize, type, size, unmeasured]);
}

export function useMediaQuery({
  type,
  width,
  unmeasured,
}: {
  type: 'min-width' | 'max-width';
  width: MantineSpacing;
  /**
   * The answer on the first render (server + hydration), corrected once mounted. Without it the
   * first client render already reads the media query, which the server cannot: right for a
   * subtree the server never renders, a hydration mismatch for one it does.
   */
  unmeasured?: boolean;
}) {
  const size = typeof width === 'string' ? mantineContainerSizes[width] : width;
  const queryString =
    type === 'min-width' ? `(min-width: ${size}px)` : `(max-width: ${size - 1}px)`;
  return useMantineMediaQuery(queryString, unmeasured ?? false, {
    getInitialValueInEffect: unmeasured !== undefined,
  });
}
