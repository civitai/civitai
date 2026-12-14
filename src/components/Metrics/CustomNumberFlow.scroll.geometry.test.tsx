import { afterEach, describe, expect, test } from 'vitest';
import { AnimatedCount } from '~/components/Metrics/AnimatedCount';
import cardClasses from '~/components/Cards/Cards.module.css';
import imagesCardClasses from '~/components/Image/Infinite/ImagesCard.module.scss';
import { nextLayout, renderWithProviders } from '../../../test/geometry-setup';

/**
 * The boxes that clip a count (a digit's window, the one-row reaction bar) must not be scrollable.
 * `overflow: hidden` still makes a scroll container: focus, scrollIntoView and find-in-page scroll
 * it to reach their target, and nothing scrolls it back, so the digits or reactions sit shifted
 * until a refresh. `overflow: clip` clips the same way but cannot be scrolled.
 */

afterEach(() => {
  document.documentElement.style.fontSize = '';
});

describe('clipped count boxes cannot be scrolled', () => {
  test('a digit window stays put when one of its rows is scrolled into view', async () => {
    await renderWithProviders(<AnimatedCount value={3456} />);
    await nextLayout();
    const digit = document.querySelector<HTMLElement>('[data-testid="cnf-digit"]')!;
    const stackRows = [...digit.firstElementChild!.children];

    // Find-in-page does this to the row holding the match.
    stackRows[7].scrollIntoView({ block: 'center' });
    await nextLayout();

    expect(digit.scrollTop).toBe(0);
  });

  test('the one-row reaction bar stays put when a button clipped out of it takes focus', async () => {
    await renderWithProviders(
      <div className={imagesCardClasses.actionsFooter} style={{ width: 120 }}>
        <div
          className={[cardClasses.actions, cardClasses.oneLine, imagesCardClasses.fitRow].join(' ')}
        >
          <div
            className={imagesCardClasses.fitReactions}
            data-testid="bar"
            style={{ display: 'flex' }}
          >
            {/* More reactions than the bar is wide: the last ones sit past its edge, clipped. */}
            {['a', 'b', 'c', 'd'].map((l) => (
              <button key={l} type="button" style={{ width: 60, flex: 'none' }}>
                {l}
              </button>
            ))}
          </div>
        </div>
      </div>
    );
    await nextLayout();
    const bar = document.querySelector<HTMLElement>('[data-testid="bar"]')!;
    expect(bar.scrollWidth, 'the buttons overflow the bar').toBeGreaterThan(bar.clientWidth);

    document.querySelectorAll('button')[3].focus();
    await nextLayout();

    expect([bar.scrollLeft, bar.scrollTop]).toEqual([0, 0]);
  });
});
