import { generationGraphPanel, generationGraphStore } from '~/store/generation-graph.store';

/**
 * Moves the generator onto the music workflow. A patch, so the generator keeps the music model
 * used last (the form remembers it per output type) and every other setting.
 */
export const MUSIC_GENERATOR_DATA = {
  params: { workflow: 'txt2music' },
  resources: [],
  runType: 'patch',
} as const satisfies Parameters<typeof generationGraphStore.setData>[0];

/** Opens the generator on music, as Create does on /music. */
export function openMusicGenerator() {
  generationGraphPanel.open();
  generationGraphStore.setData(MUSIC_GENERATOR_DATA);
}
