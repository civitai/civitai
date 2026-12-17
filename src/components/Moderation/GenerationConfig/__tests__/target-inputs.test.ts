import { describe, expect, it } from 'vitest';
import { baseModelTargetOptions } from '~/components/Moderation/GenerationConfig/target-inputs';
import { UNGATEABLE_BASE_MODELS } from '~/shared/generation/gates';

describe('the gate-rule page’s base model targets', () => {
  const values = (groups: { items: { value: string }[] }[]) =>
    groups.flatMap((g) => g.items.map((i) => i.value));

  it('leave out the builds no rule can match, but keep one a rule already names', () => {
    const [build] = [...UNGATEABLE_BASE_MODELS];
    expect(values(baseModelTargetOptions([]))).not.toContain(build);
    expect(values(baseModelTargetOptions([]))).toContain('Anima');
    expect(values(baseModelTargetOptions([build]))).toContain(build);
  });
});
