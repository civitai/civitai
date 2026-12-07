import { describe, expect, it } from 'vitest';
import { hidesLastVisibleOutput } from '~/components/ImageGeneration/utils/hidesLastVisibleOutput';

type Args = Parameters<typeof hidesLastVisibleOutput>[0];

const step = (
  name: string,
  outputIds: string[],
  over: { status?: string; suppressOutput?: boolean; output?: Args['stepMeta'] } = {}
) =>
  ({
    $type: 'imageGen',
    name,
    status: over.status ?? 'succeeded',
    metadata: { suppressOutput: over.suppressOutput, output: over.output },
    output: outputIds.map((id) => ({ id, type: 'image' })),
  } as unknown as Args['steps'][number]);

// An intermediate step (Wan 2.2's first pass, a ControlNet preprocess) whose later step failed:
// the queue shows the intermediate outputs, since they are all the user got.
const shownIntermediate = () => [
  step('first', ['a', 'b'], { suppressOutput: true }),
  step('final', [], { status: 'failed' }),
];

// Deleting the workflow is permanent on the orchestrator, so only a hide may ever trigger it.
describe('hidesLastVisibleOutput', () => {
  it('never deletes on a like of a shown intermediate output', () => {
    expect(
      hidesLastVisibleOutput({
        steps: shownIntermediate(),
        stepName: 'first',
        stepMeta: { a: { feedback: 'liked' } },
        hiddenIds: [],
      })
    ).toBe(false);
  });

  it('never deletes from a cached copy that predates the outputs', () => {
    expect(
      hidesLastVisibleOutput({
        steps: [step('0', [])],
        stepName: '0',
        stepMeta: { a: { feedback: 'liked' } },
        hiddenIds: [],
      })
    ).toBe(false);
    expect(
      hidesLastVisibleOutput({
        steps: [step('0', [])],
        stepName: '0',
        stepMeta: { a: { hidden: true } },
        hiddenIds: ['a'],
      })
    ).toBe(false);
  });

  it('keeps the workflow when one of two shown intermediate outputs is deleted', () => {
    expect(
      hidesLastVisibleOutput({
        steps: shownIntermediate(),
        stepName: 'first',
        stepMeta: { a: { hidden: true } },
        hiddenIds: ['a'],
      })
    ).toBe(false);
  });

  it('deletes once every shown output is hidden', () => {
    expect(
      hidesLastVisibleOutput({
        steps: [step('0', ['a', 'b'], { output: { a: { hidden: true } } })],
        stepName: '0',
        stepMeta: { a: { hidden: true }, b: { hidden: true } },
        hiddenIds: ['b'],
      })
    ).toBe(true);
    expect(
      hidesLastVisibleOutput({
        steps: shownIntermediate(),
        stepName: 'first',
        stepMeta: { a: { hidden: true }, b: { hidden: true } },
        hiddenIds: ['a', 'b'],
      })
    ).toBe(true);
    // A succeeded intermediate is never shown, so its outputs cannot be hidden and must not block.
    expect(
      hidesLastVisibleOutput({
        steps: [step('first', ['a'], { suppressOutput: true }), step('final', ['b'])],
        stepName: 'final',
        stepMeta: { b: { hidden: true } },
        hiddenIds: ['b'],
      })
    ).toBe(true);
  });

  it('judges every step of a batch upscale, legacy metadata included', () => {
    const steps = (otherMeta: Record<string, unknown>) => [
      step('0', ['a']),
      { ...step('1', ['b']), metadata: otherMeta } as unknown as Args['steps'][number],
    ];
    const hideA = { stepName: '0', stepMeta: { a: { hidden: true } }, hiddenIds: ['a'] };
    expect(hidesLastVisibleOutput({ steps: steps({}), ...hideA })).toBe(false);
    expect(
      hidesLastVisibleOutput({ steps: steps({ images: { b: { hidden: true } } }), ...hideA })
    ).toBe(true);
  });

  // The shape seen deleted in production: a hi-res pass whose upscale failed.
  it('handles a failed hi-res upscale: likes keep it, hiding every shown output deletes it', () => {
    const hires = [
      step('gen', ['a', 'b'], { suppressOutput: true }),
      step('upscale', [], { suppressOutput: true, status: 'failed' }),
      step('final', [], { status: 'canceled' }),
    ];
    const run = (stepMeta: Args['stepMeta'], hiddenIds: string[]) =>
      hidesLastVisibleOutput({ steps: hires, stepName: 'gen', stepMeta, hiddenIds });
    expect(run({ a: { feedback: 'liked' } }, [])).toBe(false);
    expect(run({ a: { hidden: true } }, ['a'])).toBe(false);
    expect(run({ a: { hidden: true }, b: { hidden: true } }, ['a', 'b'])).toBe(true);
  });

  it('keeps the workflow while a sibling step may still produce output', () => {
    expect(
      hidesLastVisibleOutput({
        steps: [step('0', ['a']), step('1', [], { status: 'processing' })],
        stepName: '0',
        stepMeta: { a: { hidden: true } },
        hiddenIds: ['a'],
      })
    ).toBe(false);
  });
});
