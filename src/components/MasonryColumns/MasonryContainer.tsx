import type { BoxProps } from '@mantine/core';
import React from 'react';
import type { MasonryContextState } from '~/components/MasonryColumns/MasonryProvider';
import { MasonryProvider, useMasonryContext } from '~/components/MasonryColumns/MasonryProvider';
import styles from './MasonryContainer.module.scss';
import clsx from 'clsx';

type MasonryContainerProps = Omit<BoxProps, 'children'> & {
  children: React.ReactNode | ((state: MasonryContextState) => React.ReactNode);
  /** Reaches the inner `MasonryProvider`; give the surrounding one the same width. */
  columnWidth?: number;
};

export function MasonryContainer({ children, ...boxProps }: MasonryContainerProps) {
  const masonryProviderState = useMasonryContext();
  const { columnCount } = masonryProviderState;

  const state = {
    ...masonryProviderState,
  };

  return (
    <MasonryProvider
      px="md"
      {...boxProps}
      className={clsx('@container', boxProps.className)}
      maxColumnCount={columnCount}
    >
      <MasonryContainerQueries>
        {typeof children === 'function' ? children(state) : children}
      </MasonryContainerQueries>
    </MasonryProvider>
  );
}

/**
 * Sized from the INNER provider, which measures the padded `@container` box the stylesheet's
 * container queries read. The outer provider measures the box outside that padding; sizing from it
 * moves the grid after hydration at widths where the two fit different column counts.
 */
function MasonryContainerQueries({ children }: { children: React.ReactNode }) {
  const { columnCount, combinedWidth } = useMasonryContext();
  return (
    <div
      style={{
        width: columnCount > 1 && combinedWidth ? combinedWidth : undefined,
      }}
      className={styles.queries}
    >
      {children}
    </div>
  );
}
