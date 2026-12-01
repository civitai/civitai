import { describe, expect, test } from 'vitest';
import { HeroBulbs } from '~/components/Events/ScoredEvent/HeroBulbs';
import {
  nextLayout,
  renderWithProviders,
  withReducedMotion,
} from '../../../../test/geometry-setup';

/**
 * The bulbs twinkle for as long as the hero shows, so their animations must be ones the compositor
 * runs on its own (opacity, transform). Any other animated property repaints the page every frame.
 */

const COMPOSITED = new Set([
  'opacity',
  'transform',
  'offset',
  'easing',
  'composite',
  'computedOffset',
]);

async function bulbAnimations() {
  const { container } = await renderWithProviders(
    <div style={{ position: 'relative', width: 600, height: 120 }}>
      <HeroBulbs colors={['#f08c00', '#1971c2']} count={6} />
    </div>
  );
  await nextLayout();
  return container.getAnimations({ subtree: true }) as CSSAnimation[];
}

describe('HeroBulbs twinkle', () => {
  test('animates only composited properties, on the same timing', async () => {
    const animations = await bulbAnimations();

    expect(animations.length, 'the bulbs twinkle').toBeGreaterThan(0);
    for (const a of animations) {
      const effect = a.effect as KeyframeEffect;
      const animated = effect.getKeyframes().flatMap((frame) => Object.keys(frame));
      expect(
        animated.filter((p) => !COMPOSITED.has(p)),
        `${a.animationName} on ${effect.pseudoElement ?? 'the bulb'}`
      ).toEqual([]);
      const timing = effect.getTiming();
      expect([timing.duration, timing.iterations, timing.direction]).toEqual([
        2400,
        Infinity,
        'alternate',
      ]);
    }
  });

  test('does not twinkle with reduced motion', async () => {
    await withReducedMotion(async () => {
      expect(await bulbAnimations()).toEqual([]);
    });
  });
});
