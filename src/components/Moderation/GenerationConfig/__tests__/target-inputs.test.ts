import { describe, expect, it } from 'vitest';
import { baseModelTargetOptions } from '~/components/Moderation/GenerationConfig/target-inputs';

describe('the gate-rule page’s base model targets', () => {
  const values = (groups: { items: { value: string }[] }[]) =>
    groups.flatMap((g) => g.items.map((i) => i.value));

  it('offer the few-step builds, and keep a saved key the catalogue no longer lists', () => {
    expect(values(baseModelTargetOptions([]))).toContain('Anima Turbo');
    expect(values(baseModelTargetOptions(['Retired Model']))).toContain('Retired Model');
  });
});
