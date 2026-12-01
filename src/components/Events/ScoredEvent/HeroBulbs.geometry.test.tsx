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
  test('animates only composited properties', async () => {
    const animations = await bulbAnimations();

    expect(animations.length, 'the bulbs twinkle').toBeGreaterThan(0);
    for (const a of animations) {
      const effect = a.effect as KeyframeEffect;
      const animated = effect.getKeyframes().flatMap((frame) => Object.keys(frame));
      expect(
        animated.filter((p) => !COMPOSITED.has(p)),
        `${a.animationName} on ${effect.pseudoElement ?? 'the bulb'}`
      ).toEqual([]);
    }
  });

  test("each bulb's glow runs in step with the bulb", async () => {
    const animations = await bulbAnimations();
    const effects = animations.map((a) => a.effect as KeyframeEffect);
    const bulbs = effects.filter((e) => !e.pseudoElement);
    const glows = effects.filter((e) => e.pseudoElement === '::after');

    expect(glows.length, 'every bulb has a glow').toBe(bulbs.length);
    // The bulbs are staggered, so a glow left on the default delay would drift from its bulb.
    expect(new Set(bulbs.map((b) => b.getTiming().delay)).size).toBeGreaterThan(1);
    for (const glow of glows) {
      const bulb = bulbs.find((b) => b.target === glow.target);
      expect(bulb, 'the glow belongs to an animated bulb').toBeDefined();
      const { delay, duration, iterations, direction, easing } = glow.getTiming();
      const own = bulb!.getTiming();
      expect([delay, duration, iterations, direction, easing]).toEqual([
        own.delay,
        own.duration,
        own.iterations,
        own.direction,
        own.easing,
      ]);
    }
  });

  test('does not twinkle with reduced motion', async () => {
    await withReducedMotion(async () => {
      expect(await bulbAnimations()).toEqual([]);
    });
  });
});
