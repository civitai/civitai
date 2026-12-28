import { describe, expect, it } from 'vitest';
import { getGenerationSettings, resolveBaseModel } from '@civitai/shared/basemodel2';
import { ideogramVersionIds } from '~/shared/form-graph/generation/image/ideogram.graph';
import { getWorkflowCapability } from '~/shared/generation/workflow-capability';

// Ideogram 4.0 generation is switched off; a user opening Ideogram must not land on it and fail at submit.
const v40 = ideogramVersionIds['v4.0'];

describe('Ideogram generator default', () => {
  it.each(['txt2img', 'img2img:edit'])('%s neither defaults to nor offers 4.0', (workflow) => {
    const capability = getWorkflowCapability('Ideogram', workflow);
    expect(capability?.defaultModelId).toBe(ideogramVersionIds['v4.6']);
    expect(JSON.stringify(capability?.versions)).not.toContain(String(v40));
  });

  it('the Ideogram surface opens on 4.6', () => {
    const baseModel = resolveBaseModel('Ideogram');
    expect(getGenerationSettings(baseModel!)?.defaultVersionId).toBe(ideogramVersionIds['v4.6']);
  });
});
