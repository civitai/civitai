import { describe, expect, it } from 'vitest';
import { baseModelTargetOptions } from '~/components/Moderation/GenerationConfig/target-inputs';

describe('the gate-rule page’s base model targets', () => {
  const values = (groups: { items: { value: string }[] }[]) =>
    groups.flatMap((g) => g.items.map((i) => i.value));

  it('leave out the builds no rule can match, but keep one a rule already names', () => {
    expect(values(baseModelTargetOptions([]))).not.toContain('Anima Turbo');
    expect(values(baseModelTargetOptions([]))).toContain('Anima');
    expect(values(baseModelTargetOptions(['Anima Turbo']))).toContain('Anima Turbo');
  });
});
