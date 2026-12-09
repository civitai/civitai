import { describe, expect, it } from 'vitest';
import { generationHub } from '~/shared/form-graph/generation/hub.graph';
import type { GenerationCtx } from '~/shared/generation/context';

/** Reported by a tester: dragging ACE's BPM slider gave decimals, and ACE only takes whole BPM. */
const EXT: GenerationCtx = {
  limits: { maxQuantity: 8, maxResources: 9, vidQuantity: 4 },
  user: { isMember: true, tier: 'gold' },
  flags: { wildcards: true },
  gateRules: [],
};

function aceForm() {
  const store = generationHub.createStore({ ext: EXT });
  store.set({ workflow: 'txt2music', ecosystem: 'Ace' });
  // BPM is a Custom-mode field.
  store.set({ aceAudioMode: 'custom' });
  return store;
}

const bpmOf = (store: ReturnType<typeof aceForm>) =>
  (store.getSnapshot().state as { bpm?: number }).bpm;

describe('ACE BPM', () => {
  it('rounds a dragged value to a whole BPM', () => {
    const store = aceForm();
    store.set({ bpm: 97.4 });
    expect(bpmOf(store)).toBe(97);
    store.set({ bpm: 132.6 });
    expect(bpmOf(store)).toBe(133);
  });

  it('still keeps the BPM within its range', () => {
    const store = aceForm();
    store.set({ bpm: 250.7 });
    expect(bpmOf(store)).toBe(200);
  });

  it('steps the slider by one BPM', () => {
    const store = aceForm();
    expect((store.getField('bpm')?.meta as { step?: number } | undefined)?.step).toBe(1);
  });
});
