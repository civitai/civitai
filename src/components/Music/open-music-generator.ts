import { generationGraphPanel, generationGraphStore } from '~/store/generation-graph.store';

/** A patch, so the generator keeps the last music model (the form remembers it per output type) and every other setting. */
export const MUSIC_GENERATOR_DATA = {
  params: { workflow: 'txt2music' },
  resources: [],
  runType: 'patch',
} as const satisfies Parameters<typeof generationGraphStore.setData>[0];

export function openMusicGenerator() {
  generationGraphPanel.open();
  generationGraphStore.setData(MUSIC_GENERATOR_DATA);
}
