import type { Modifier } from '@dnd-kit/core';

/** For lists that only reorder up and down. */
export const restrictToVerticalAxis: Modifier = ({ transform }) => ({ ...transform, x: 0 });
