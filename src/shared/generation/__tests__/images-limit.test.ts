import { describe, expect, it } from 'vitest';
import { baseModelKeys, isSupported } from '@civitai/shared/basemodel2';
import { getWorkflowsFor } from '~/shared/generation/config/workflow-availability';
import { getImagesLimit } from '../images-limit';

/**
 * Every generating base model that answers `getImagesLimit` for at least one of its workflows,
 * frozen by key. The count assertion below catches a pair that stops answering; this catches it
 * by KEY, which is the difference between "something was lost" and knowing what.
 *
 * A new base model does not belong here until it has an image-taking workflow — adding one
 * is additive and no assertion fails.
 */
const BASE_MODELS_WITH_A_LIMIT: string[] = [
  'ACE Audio',
  'Anima',
  'Anima Turbo',
  'Boogu',
  'Boogu Turbo',
  'Chroma',
  'Ernie',
  'Ernie Turbo',
  'Fibo 2.0',
  'Fibo 2.0 Turbo',
  'Flux 3 Video',
  'Flux.1 D',
  'Flux.1 Kontext',
  'Flux.1 Krea',
  'Flux.1 S',
  'Flux.2 D',
  'Flux.2 Klein 4B',
  'Flux.2 Klein 4B-base',
  'Flux.2 Klein 9B',
  'Flux.2 Klein 9B-base',
  'Flux.3',
  'Flux.3 Klein',
  'Flux.3 Klein-base',
  'Gemini Omni',
  'Grok',
  'HappyHorse',
  'HappyWan',
  'HiDream',
  'HiDream-O1',
  'Hunyuan Video',
  'Ideogram 4.5',
  'Ideogram 4.6',
  'Illustrious',
  'Kling',
  'Krea 2',
  'Krea 2 Turbo',
  'Krea 3',
  'LTXV 2.3',
  'LTXV 2.5',
  'LTXV2',
  'Lens',
  'Lens Turbo',
  'MAI',
  'MOSS Image',
  'MOSS Image Turbo',
  'MageFlow',
  'MageFlow Turbo',
  'Ming Image Design 0.1',
  'MiniMax H3',
  'MiniMax H3 Image',
  'MiniMax Music 3',
  'Muse Image',
  'Muse Video',
  'Nano Banana',
  'NoobAI',
  'OpenAI',
  'Pixal3D',
  'PolyGen',
  'Pony',
  'Pony V7',
  'Qwen',
  'Qwen 2',
  'Qwen 2.1',
  'Qwen 3',
  'Qwen 3.5',
  'SD 1.4',
  'SD 1.5',
  'SD 1.5 Hyper',
  'SD 1.5 LCM',
  'SDXL 0.9',
  'SDXL 1.0',
  'SDXL 1.0 LCM',
  'SDXL Hyper',
  'SDXL Lightning',
  'Seed Audio',
  'Seedance',
  'Seedream',
  'Sonilo',
  'Trellis.2',
  'Tripo',
  'Upscaler',
  'Veo 3',
  'Vidu Q1',
  'Wan Image 2.7',
  'Wan Video 14B i2v 480p',
  'Wan Video 14B i2v 720p',
  'Wan Video 14B t2v',
  'Wan Video 2.2 I2V-A14B',
  'Wan Video 2.2 T2V-A14B',
  'Wan Video 2.2 TI2V-5B',
  'Wan Video 2.5 I2V',
  'Wan Video 2.5 T2V',
  'Wan Video 2.7',
  'Wan Video 3.0',
  'YuE2',
  'ZImageBase',
  'ZImageTurbo',
];

/**
 * `getImagesLimit` is a PROBE, not a table — it instantiates the hub for an
 * (base model, workflow) pin and reads the `images` field's meta. So its answers can
 * change without anyone editing a limit: a change to `probeFieldMeta`'s pin guard
 * moves them wholesale.
 *
 * The table below is the regression net: every pair whose answer is NOT the
 * `{min:1,max:1}` majority. A limit that changes deliberately changes a line here,
 * which is the review such a change deserves.
 */
const NON_DEFAULT_LIMITS: Array<[string, string, number, number]> = [
  ['ACE Audio', 'txt2music', 0, 1],
  ['Fibo 2.0 Turbo', 'img2img:edit', 1, 16],
  ['Fibo 2.0', 'img2img:edit', 1, 16],
  ['Flux 3 Video', 'img2vid', 1, 2],
  ['Flux 3 Video', 'img2vid:first-last', 1, 2],
  ['Flux 3 Video', 'img2vid:ref2vid', 1, 8],
  ['Flux.2 D', 'img2img:edit', 1, 7],
  ['Flux.2 Klein 4B', 'img2img:edit', 1, 7],
  ['Flux.2 Klein 4B-base', 'img2img:edit', 1, 7],
  ['Flux.2 Klein 9B', 'img2img:edit', 1, 4],
  ['Flux.2 Klein 9B-base', 'img2img:edit', 1, 4],
  ['Flux.3 Klein', 'img2img:edit', 1, 10],
  ['Flux.3 Klein-base', 'img2img:edit', 1, 10],
  ['Flux.3', 'img2img:edit', 1, 10],
  ['Gemini Omni', 'img2vid', 1, 2],
  ['Gemini Omni', 'img2vid:first-last', 1, 2],
  ['Gemini Omni', 'img2vid:ref2vid', 3, 6],
  ['Grok', 'img2img:edit', 1, 7],
  ['Grok', 'img2vid:ref2vid', 1, 7],
  ['HappyHorse', 'img2vid:ref2vid', 1, 9],
  ['HappyHorse', 'vid2vid:edit', 1, 9],
  ['HappyWan', 'img2vid', 1, 2],
  ['HappyWan', 'img2vid:first-last', 1, 2],
  ['HappyWan', 'img2vid:ref2vid', 1, 50],
  ['HappyWan', 'vid2vid:edit', 0, 50],
  ['HiDream-O1', 'img2img:edit', 1, 4],
  ['Ideogram 4.5', 'img2img:edit', 1, 5],
  ['Ideogram 4.6', 'img2img:edit', 1, 5],
  ['Kling', 'img2vid:ref2vid', 1, 7],
  ['Kling', 'vid2vid:edit', 1, 10],
  ['Krea 2 Turbo', 'img2img:edit', 1, 2],
  ['Krea 2', 'img2img:edit', 1, 2],
  ['Krea 3', 'img2img:edit', 1, 6],
  ['LTXV 2.3', 'img2vid', 1, 2],
  ['LTXV 2.3', 'img2vid:first-last', 1, 2],
  ['LTXV 2.5', 'img2vid', 1, 2],
  ['LTXV 2.5', 'img2vid:first-last', 1, 2],
  ['LTXV2', 'img2vid', 1, 2],
  ['LTXV2', 'img2vid:first-last', 1, 2],
  ['MAI', 'img2img:edit', 1, 5],
  ['MageFlow Turbo', 'img2img:edit', 1, 3],
  ['MageFlow', 'img2img:edit', 1, 3],
  ['Ming Image Design 0.1', 'img2img:edit', 1, 3],
  ['MiniMax H3 Image', 'img2img:edit', 1, 16],
  ['MiniMax H3', 'img2vid', 1, 2],
  ['MiniMax H3', 'img2vid:first-last', 1, 2],
  ['MiniMax H3', 'img2vid:ref2vid', 1, 9],
  ['MiniMax Music 3', 'txt2music', 0, 1],
  ['Muse Image', 'img2img:edit', 1, 4],
  ['Muse Video', 'img2vid:ref2vid', 1, 20],
  ['Muse Video', 'vid2vid:edit', 0, 20],
  ['Muse Video', 'vid2vid:extend', 0, 20],
  ['Nano Banana', 'img2img:edit', 1, 7],
  ['OpenAI', 'img2img:edit', 1, 7],
  ['Qwen 2', 'img2img:edit', 1, 3],
  ['Qwen 2.1', 'img2img:edit', 1, 10],
  ['Qwen 2.1 Turbo', 'img2img:edit', 1, 10],
  ['Qwen 3', 'img2img:edit', 1, 3],
  ['Qwen 3.5', 'img2img:edit', 1, 10],
  ['Qwen', 'img2img:edit', 1, 3],
  ['Seedance', 'img2vid:ref2vid', 1, 9],
  ['Seedream', 'img2img:edit', 1, 7],
  ['Seed Audio', 'txt2music', 0, 1],
  ['Sonilo', 'txt2music', 0, 1],
  ['Tripo', 'img2model3d', 1, 4],
  ['Upscaler', 'img2img:upscale', 1, 10],
  ['Veo 3', 'img2vid:ref2vid', 1, 3],
  ['Vidu Q1', 'img2vid', 1, 2],
  ['Vidu Q1', 'img2vid:first-last', 1, 2],
  ['Vidu Q1', 'img2vid:ref2vid', 1, 7],
  ['Wan Image 2.7', 'img2img:edit', 1, 5],
  ['Wan Video 2.7', 'img2vid', 1, 2],
  ['Wan Video 2.7', 'img2vid:first-last', 1, 2],
  ['Wan Video 2.7', 'img2vid:ref2vid', 1, 5],
  ['Wan Video 3.0', 'img2vid', 1, 2],
  ['Wan Video 3.0', 'img2vid:first-last', 1, 2],
  ['YuE2', 'txt2music', 0, 1],
];

describe('getImagesLimit', () => {
  const pairs: Array<[string, string]> = [];
  for (const key of baseModelKeys.filter((k) => isSupported(k, 'generation'))) {
    for (const w of getWorkflowsFor(key)) pairs.push([key, w.graphKey]);
  }

  it('walks a meaningful number of pairs', () => {
    expect(pairs.length).toBeGreaterThan(200);
  });

  it.each(NON_DEFAULT_LIMITS)('%s/%s accepts %i to %i images', (baseModel, workflow, min, max) => {
    expect(getImagesLimit(baseModel, workflow)).toEqual({ min, max });
  });

  // The complement of the table: a pair that gains or loses a limit, or drifts off the
  // 1-image default, lands here. App Blocks fails CLOSED on undefined, so a probe that
  // returned undefined everywhere would satisfy the table above by vacuous `it.each`
  // rows alone — the count assertion is what stops that.
  it('answers {min:1,max:1} for every OTHER pair that has a limit at all', () => {
    const tabled = new Set(NON_DEFAULT_LIMITS.map(([e, w]) => `${e}/${w}`));
    const unexpected: string[] = [];
    let withLimit = 0;
    for (const [baseModel, workflow] of pairs) {
      const limit = getImagesLimit(baseModel, workflow);
      if (!limit) continue;
      withLimit++;
      if (tabled.has(`${baseModel}/${workflow}`)) continue;
      if (limit.min !== 1 || limit.max !== 1)
        unexpected.push(`${baseModel}/${workflow}: ${JSON.stringify(limit)}`);
    }
    expect(unexpected).toEqual([]);

    // Directional, not a loose floor. A base model launch only ADDS pairs, so a count that
    // went down means a pair stopped answering — and App Blocks fails closed on
    // `undefined`, so each one is "App Blocks refuses a source image the form accepts".
    // `toBeGreaterThan(250)` left 32 pairs of headroom for that to happen in silently,
    // and the loop above cannot catch it either: it `continue`s on a missing limit before
    // counting, so a lost pair is absent from `unexpected` rather than named in it.
    expect(
      withLimit,
      'fewer pairs answer than before — a limit was lost, not added'
    ).toBeGreaterThanOrEqual(427);

    // Which base models answer at all is frozen by key, so losing one reads as its own
    // key rather than as an arithmetic drop.
    const answering = new Set(pairs.filter(([e, w]) => getImagesLimit(e, w)).map(([e]) => e));
    expect(
      BASE_MODELS_WITH_A_LIMIT.filter((e) => !answering.has(e)),
      'these base models answered with an images limit and no longer do'
    ).toEqual([]);
  });

  // The probe answers for the route the engine really takes, which is NOT always the pin
  // it was handed: these five reach a sibling route (a Wan T2V build on img2vid, Kling's
  // first-last) by keeping the stated base model and correcting the model. An over-strict
  // pin guard reports "cannot determine" for them, and App Blocks then refuses a source
  // image the form accepts.
  it.each([
    ['Wan Video 14B t2v', 'img2vid'],
    ['Wan Video 14B i2v 720p', 'img2vid'],
    ['Wan Video 2.2 T2V-A14B', 'img2vid'],
    ['Wan Video 2.5 T2V', 'img2vid'],
    ['Kling', 'img2vid:first-last'],
  ])('answers for the sibling route %s/%s resolves to', (baseModel, workflow) => {
    expect(getImagesLimit(baseModel, workflow)).toEqual({ min: 1, max: 1 });
  });
});
