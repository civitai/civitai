import { create } from 'zustand';

/**
 * Whether the image feed on screen asked for Hot and was answered in another sort. A store
 * because the feed and the sort menu share no parent.
 */
export const useRefusedHotStore = create<{ refused: boolean }>(() => ({ refused: false }));

export const setRefusedHot = (refused: boolean) => {
  if (useRefusedHotStore.getState().refused !== refused) useRefusedHotStore.setState({ refused });
};
