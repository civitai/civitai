import { create } from 'zustand';

/**
 * Whether the image feed on screen asked for Hot and was answered in another sort. The feed
 * knows it from its first page, the sort menu is the one that says so, and they share no parent.
 */
export const useRefusedHotStore = create<{ refused: boolean }>(() => ({ refused: false }));

export const setRefusedHot = (refused: boolean) => {
  if (useRefusedHotStore.getState().refused !== refused) useRefusedHotStore.setState({ refused });
};
