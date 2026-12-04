import { describe, expect, it } from 'vitest';
import { cardByType, cardsForMedia, KOHYA_FLAG_KEY } from '$lib/data/trainingModels';
import {
  buildTrainingRuns,
  cardFromPrice,
  CUSTOM_VERSION_KEY,
  defaultRunParams,
  networkDimSizeHint,
  newRun,
  runEngine,
  versionOptions,
  withEngine,
  type Img,
  type Run,
} from './trainingFlow';

const NOOBAI_FLAG = 'noobai-training';
const VPRED_AIR = 'urn:air:sdxl:checkpoint:civitai:833294@1190596';
const EPS_AIR = 'urn:air:sdxl:checkpoint:civitai:833294@1116447';

const card = () => {
  const c = cardByType('noobai');
  if (!c) throw new Error('no noobai card');
  return c;
};
const keys = (flags: string[], engine?: string) =>
  versionOptions(card(), new Set(flags), engine)
    .map((v) => v.key)
    .filter((k) => k !== CUSTOM_VERSION_KEY);

const images: Img[] = [1, 2].map((id) => ({
  id,
  name: `${id}.png`,
  previewUrl: '',
  mediaType: 'image',
  status: 'uploaded',
  progress: 1,
  blobId: `blob-${id}`,
  tags: ['ohwx'],
  caption: '',
}));

const build = (r: Run) =>
  buildTrainingRuns(
    { media: 'image', loraType: 'character', runs: [r] },
    images,
    'ohwx',
    'test',
    [{ run: r, params: defaultRunParams(r) }],
    [{ id: 0, text: 'ohwx, a portrait' }],
    ['blue'],
    'tag'
  )[0]!;

describe('NoobAI card', () => {
  it('is offered only behind its own flag', () => {
    expect(cardsForMedia('image', new Set()).map((c) => c.type)).not.toContain('noobai');
    expect(cardsForMedia('image', new Set([NOOBAI_FLAG])).map((c) => c.type)).toContain('noobai');
  });

  it('names both official checkpoints with the NoobAI base model', () => {
    expect(card().versions.map((v) => [v.air, v.baseModel])).toEqual([
      [EPS_AIR, 'NoobAI'],
      [VPRED_AIR, 'NoobAI'],
    ]);
  });

  it('offers Eps on both engines and V-Pred on Kohya only', () => {
    expect(keys([NOOBAI_FLAG, KOHYA_FLAG_KEY], 'ai-toolkit')).toEqual(['noobai_eps']);
    expect(keys([NOOBAI_FLAG, KOHYA_FLAG_KEY], 'kohya')).toEqual(['noobai_eps', 'noobai_vpred']);
  });

  it('hides V-Pred from a viewer without the Kohya gate', () => {
    expect(keys([NOOBAI_FLAG])).toEqual(['noobai_eps']);
    expect(keys([NOOBAI_FLAG], 'kohya')).toEqual(['noobai_eps']);
    expect(newRun(card(), new Set([NOOBAI_FLAG])).versionKey).toBe('noobai_eps');
  });

  it('moves a V-Pred run to Eps when it switches to AI Toolkit', () => {
    const vpred: Run = { ...newRun(card()), versionKey: 'noobai_vpred', engine: 'kohya' };
    const flags = new Set([NOOBAI_FLAG, KOHYA_FLAG_KEY]);
    expect(withEngine(vpred, 'ai-toolkit', flags).versionKey).toBe('noobai_eps');
  });

  it('trains a V-Pred run on Kohya even when the run names no engine', () => {
    expect(runEngine({ ...newRun(card()), versionKey: 'noobai_vpred' })).toBe('kohya');
  });

  it('sends v-prediction and zero terminal SNR on for V-Pred, and leaves Eps on auto', () => {
    const vpred = build({ ...newRun(card()), versionKey: 'noobai_vpred', engine: 'kohya' });
    expect(vpred).toMatchObject({
      engine: 'kohya',
      model: VPRED_AIR,
      kohya: { vParameterization: true, zeroTerminalSnr: true },
    });
    const eps = build({ ...newRun(card()), versionKey: 'noobai_eps', engine: 'kohya' });
    expect(eps.model).toBe(EPS_AIR);
    expect(eps.kohya?.vParameterization).toBeUndefined();
    expect(eps.kohya?.zeroTerminalSnr).toBeUndefined();
  });

  it('trains Eps on AI Toolkit as SDXL', () => {
    const eps = build({ ...newRun(card()), versionKey: 'noobai_eps' });
    expect(eps).toMatchObject({ engine: 'ai-toolkit', ecosystem: 'sdxl', model: EPS_AIR });
    expect(eps).not.toHaveProperty('kohya');
  });

  it('prices as SDXL and sizes the LoRA like SDXL', () => {
    expect(cardFromPrice({ sdxl: 500 }, 'noobai')).toBe(500);
    expect(networkDimSizeHint('noobai', 32)).toBe(
      ' At dim 32 the file is about 218MB (≈6.8MB per dim).'
    );
  });
});
