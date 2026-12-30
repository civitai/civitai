/**
 * The "Sponsored" label shares the card's top row with the type, base model and status chips. It
 * must not cover any of them, and it must take a click although the row lets clicks fall through.
 *
 * Geometry tier: the row only wraps and the click only falls through with the real cascade.
 */
import { expect, test } from 'vitest';
import { page } from 'vitest/browser';
import cardStyles from '~/components/CardTemplates/AspectRatioCard.module.scss';
import { ModelCardChips } from '~/components/Cards/ModelCardChips';
import { SponsoredBadge } from '~/components/Promotion/SponsoredBadge';
import { FixedFeatureFlagsProvider } from '~/providers/FeatureFlagsContext';
import { nextLayout, renderAtViewport } from '../../../test/geometry-setup';

const label = () => page.getByRole('button', { name: /^Sponsored/ });

/** The card's own header, with the 30px button column that sits beside the chips. */
const renderHeader = (width: number, sponsored: boolean, extra?: React.ReactNode) =>
  renderAtViewport(
    <FixedFeatureFlagsProvider flags={{ sponsoredModelSlots: true }}>
      <div data-testid="card" className="relative" style={{ width, height: 400 }}>
        {extra}
        <div className={cardStyles.header}>
          <div className="flex w-full items-start justify-between">
            <ModelCardChips
              sponsored={sponsored}
              modFlagLabels={[]}
              isPrivate={false}
              type="TextualInversion"
              baseModel="SD 1.5"
              baseModels={['SD 1.5']}
              isNew
              isUpdated={false}
              isEarlyAccess={false}
              isPaidAccess
              isNonCommercial={false}
              isArchived
              href="/models/1"
            />
            <div style={{ width: 30, height: 30, flexShrink: 0 }} />
          </div>
        </div>
      </div>
    </FixedFeatureFlagsProvider>
  );

function chipsUnderLabel() {
  const labelElement = label().element();
  const box = labelElement.getBoundingClientRect();
  const chips = Array.from(
    document.querySelectorAll('[data-testid="card"] .mantine-Badge-root')
  ).filter((chip) => !labelElement.contains(chip));
  // Type and base model, recency, paid access, archived.
  expect(chips).toHaveLength(4);
  return chips.filter((chip) => {
    const other = chip.getBoundingClientRect();
    return (
      box.left < other.right &&
      other.left < box.right &&
      box.top < other.bottom &&
      other.top < box.bottom
    );
  });
}

test.each([320, 200])('at %ipx wide the label covers no other chip', async (width) => {
  await renderHeader(width, true);
  await nextLayout();
  expect(chipsUnderLabel().map((chip) => chip.textContent)).toEqual([]);
});

test('control: a label floated over the row is seen covering a chip', async () => {
  await renderHeader(
    320,
    false,
    <SponsoredBadge kind="model" className="absolute left-1/2 top-2 -translate-x-1/2" />
  );
  await nextLayout();
  expect(chipsUnderLabel().length).toBeGreaterThan(0);
});

test('a click on the label explains it', async () => {
  await renderHeader(320, true);
  await label().click();
  await expect.element(page.getByText('Why am I seeing this?')).toBeVisible();
});

test('a card that is not sponsored carries no label', async () => {
  await renderHeader(320, false);
  await expect.element(page.getByText('New')).toBeVisible();
  expect(label().elements()).toHaveLength(0);
});
