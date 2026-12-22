import { describe, expect, it } from 'vitest';
import { getImagesLimit } from '~/shared/generation/images-limit';
import { generationHub } from '../hub.graph';
import { normalizeSelection } from '../base-model';
import type { GenerationCtx } from '~/shared/generation/context';
import { qwen21AspectRatios } from '~/shared/constants/qwen21.constants';

const EXT: GenerationCtx = {
  limits: { maxQuantity: 4, maxResources: 9, vidQuantity: 4 },
  user: { isMember: true, tier: 'gold' },
  flags: {},
  gateRules: [],
};
const IMAGE = { url: 'https://example.com/reference.png', width: 896, height: 1152 };
const parse = (raw: Record<string, unknown>) => {
  const result = generationHub.parse(
    normalizeSelection({ ecosystem: 'Qwen21', prompt: 'A ceramic teapot', seed: 42, ...raw }),
    EXT
  );
  if (!result.success)
    throw new Error(`Qwen 2.1 did not validate: ${JSON.stringify(result.errors)}`);
  return result.data;
};

describe('Qwen Image 2.1 generator contract', () => {
  it('loads the official checkpoint by default and keeps it locked', () => {
    expect(parse({ workflow: 'txt2img' })).toMatchObject({ model: { id: 3352534 } });
    // The picker is model-locked, so a checkpoint from another Qwen release substitutes back
    // rather than reaching the handler — which now submits it as `diffusionModel`.
    expect(parse({ workflow: 'txt2img', model: { id: 2552908 } })).toMatchObject({
      model: { id: 3352534 },
    });
  });

  it.each(['txt2img', 'img2img:edit'])(
    'opens Qwen 2.1 Turbo on its own checkpoint with the Turbo sliders for %s',
    (workflow) => {
      const turbo = {
        workflow,
        ecosystem: undefined,
        baseModel: 'Qwen 2.1 Turbo',
        images: [IMAGE],
      };
      expect(parse(turbo)).toMatchObject({
        model: { id: 3400828 },
        cfgScale: 1,
        qwen21Mode: 'turbo',
      });
      expect(parse(turbo)).not.toHaveProperty('steps');
      expect(parse({ ...turbo, cfgScale: 5 })).toMatchObject({ cfgScale: 2 });
    }
  );

  it('uses the unified model defaults without overwriting tuned settings', () => {
    expect(parse({ workflow: 'txt2img' })).toMatchObject({
      steps: 25,
      cfgScale: 1,
      resolution: '1K',
    });
    expect(parse({ workflow: 'txt2img', steps: 37, cfgScale: 2.5 })).toMatchObject({
      steps: 37,
      cfgScale: 2.5,
    });
  });

  it.each(Object.entries(qwen21AspectRatios))(
    'keeps every %s create preset within backend bounds',
    (resolution, ratios) => {
      for (const ratio of ratios) {
        const result = parse({ workflow: 'txt2img', resolution, aspectRatio: ratio.value });
        expect(result).toMatchObject({ aspectRatio: { width: ratio.width, height: ratio.height } });
        for (const dimension of [ratio.width, ratio.height]) {
          expect(dimension % 32).toBe(0);
          expect(dimension).toBeGreaterThanOrEqual(64);
          expect(dimension).toBeLessThanOrEqual(2048);
        }
      }
    }
  );

  it('sizes every 1K ratio to about one megapixel', () => {
    for (const { width, height } of qwen21AspectRatios['1K']) {
      const megapixels = (width * height) / 1_000_000;
      expect(megapixels).toBeGreaterThanOrEqual(0.95);
      expect(megapixels).toBeLessThanOrEqual(1.1);
    }
  });

  it.each([1, 3, 10])(
    'preserves all %i editing references and excludes stale aspect ratios',
    (count) => {
      const images = Array.from({ length: count }, (_, index) => ({
        ...IMAGE,
        url: `https://example.com/${index}.png`,
      }));
      const result = parse({
        workflow: 'img2img:edit',
        images,
        aspectRatio: '16:9',
        resolution: '2K',
      });
      expect(result).toMatchObject({ images, resolution: '2K' });
      expect(result).not.toHaveProperty('aspectRatio');
    }
  );

  it('drops stale references from text-to-image requests', () => {
    expect(parse({ workflow: 'txt2img', images: [IMAGE] })).not.toHaveProperty('images');
  });

  it('limits only Qwen 2.1 to ten references', () => {
    expect(getImagesLimit('Qwen21', 'img2img:edit')).toEqual({ min: 1, max: 10 });
    for (const ecosystem of ['Qwen', 'Qwen2', 'Qwen3']) {
      expect(getImagesLimit(ecosystem, 'img2img:edit')).toEqual({ min: 1, max: 3 });
    }
  });

  it('keeps Qwen 2.1 LoRAs and filters adapters for the older weights', () => {
    const compatible = { id: 135, baseModel: 'Qwen 2.1', model: { type: 'LORA' }, strength: 0.6 };
    const old = { id: 136, baseModel: 'Qwen', model: { type: 'LORA' }, strength: 0.8 };
    expect(parse({ workflow: 'txt2img', resources: [compatible, old] })).toMatchObject({
      resources: [compatible],
    });
  });
});
