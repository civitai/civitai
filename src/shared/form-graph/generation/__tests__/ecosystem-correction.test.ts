import { describe, expect, it } from 'vitest';
import { getSurfaceKeyFor } from '@civitai/shared/basemodel2';
import { resolveCompatibleBaseModel } from '../surface-gates';
import { generationHub } from '../hub.graph';
import { normalizeSelection } from '../base-model';

const EXT = {
  limits: { maxQuantity: 4, maxResources: 9, vidQuantity: 4 },
  user: { isMember: true, tier: 'gold' },
  flags: {},
  gateRules: [],
  workflow: 'txt2img',
} as never;

const ACE = normalizeSelection({ ecosystem: 'Ace' }).baseModel as string;

describe('a base model the workflow does not offer', () => {
  const parsed = () =>
    generationHub.parse(
      normalizeSelection({ workflow: 'txt2img', ecosystem: 'Ace', prompt: 'a cat' }),
      EXT
    );

  it('is corrected rather than refused', () => {
    const result = parsed();
    expect(result.success).toBe(true);
    if (!result.success) return;
    const data = result.data as Record<string, unknown>;
    expect(data.baseModel).not.toBe(ACE);
    expect(data.surface).not.toBe('Ace');
  });

  it('says why, so the UI and the metrics tap can read it', () => {
    const result = parsed();
    expect(result.notes).toContainEqual(
      expect.objectContaining({ key: 'baseModel', kind: 'base_model_workflow_unavailable' })
    );
  });

  // The hazard in correcting what the DISCRIMINATOR derives from: if the branch resolved before the
  // correction landed, the payload would carry audio fields under an image surface.
  it('takes the family branch of the corrected value, not the submitted one', () => {
    const result = parsed();
    if (!result.success) throw new Error('parse failed');
    expect(Object.keys(result.data as Record<string, unknown>)).toEqual(
      expect.arrayContaining(['clipSkip', 'controlNets', 'vae'])
    );
  });
});

describe('the redirect target', () => {
  // The default comes from the usable set; the workflow's default base model is its list's first
  // and cannot see the gate, so without this the redirect can land on a disabled surface the
  // output schema then refuses.
  it('skips a gated surface instead of landing on it', () => {
    const ungated = getSurfaceKeyFor(
      resolveCompatibleBaseModel('txt2img', ACE, ['SDXL', 'Illustrious'])
    );
    const usable = ['SDXL', 'Illustrious'].filter((k) => k !== ungated);
    const gated = getSurfaceKeyFor(resolveCompatibleBaseModel('txt2img', ACE, usable));
    expect(gated).not.toBe(ungated);
    expect(usable).toContain(gated);
  });

  it('leaves a base model the workflow already offers alone', () => {
    expect(resolveCompatibleBaseModel('txt2img', 'SDXL Lightning', ['SDXL', 'Illustrious'])).toBe(
      'SDXL Lightning'
    );
  });
});
