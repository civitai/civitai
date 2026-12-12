import { useState } from 'react';
import { showErrorNotification } from '~/utils/notifications';

export type SpotlightRowAction = 'save' | 'enable' | 'disable' | 'delete' | 'up' | 'down';

/**
 * One write at a time, so a reorder never races an edit: each write notifies on failure, then
 * reloads the list. Resolves true when the write took.
 */
export function useSpotlightWrites(refetch: () => Promise<unknown>) {
  const [pending, setPending] = useState<{ rowId: number; action: SpotlightRowAction } | null>(
    null
  );
  const [adding, setAdding] = useState(false);

  const write = async (failure: string, action: () => Promise<unknown>) => {
    try {
      await action();
      return true;
    } catch (e) {
      showErrorNotification({ title: failure, error: e as Error });
      return false;
    } finally {
      await refetch();
    }
  };
  const writeRow = async (
    rowId: number,
    rowAction: SpotlightRowAction,
    action: () => Promise<unknown>,
    failure = 'Could not save the row'
  ) => {
    setPending({ rowId, action: rowAction });
    try {
      return await write(failure, action);
    } finally {
      setPending(null);
    }
  };
  const add = async (action: () => Promise<unknown>, failure = 'Could not add the row') => {
    setAdding(true);
    try {
      return await write(failure, action);
    } finally {
      setAdding(false);
    }
  };

  return {
    busy: !!pending || adding,
    /** The action in flight on `rowId`, or null. */
    pendingFor: (rowId: number) => (pending?.rowId === rowId ? pending.action : null),
    writeRow,
    add,
  };
}
