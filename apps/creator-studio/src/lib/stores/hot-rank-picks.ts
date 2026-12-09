import { LocalState } from '$lib/state/local-state.svelte';

// Model ids the creator picked on the Hot rank chart. null = not chosen yet, so the chart opens on its defaults.
export const hotRankPicks = new LocalState<number[] | null>('hot-rank-picks', null);
