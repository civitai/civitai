import { describe, expect, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { ClaimCosmetic } from '~/components/Claim/ClaimCosmetic';
// `test/` lives outside `src`, so the `~` alias doesn't reach it — relative import.
import { renderWithProviders } from '../../../test/component-setup';
import { ScriptedTrpcNetwork, scriptedError } from '../../../test/scriptedTrpcNetwork';

const ID = 4882;
const claimed = { available: true, obtained: true, equipped: false, data: {} };

function cosmetic(type: string) {
  return {
    id: ID,
    name: 'Test Cosmetic',
    description: 'a test',
    type,
    source: 'Claim',
    availableStart: null,
    availableEnd: null,
    data: type === 'NamePlate' ? { color: 'red' } : {},
  };
}

function renderClaim(type: string, equipAnswer: () => unknown, status = claimed) {
  const answer = (path: string) => {
    if (path === 'cosmetic.getById') return cosmetic(type);
    if (path === 'user.cosmeticStatus') return status;
    if (path === 'user.equipCosmetic') return equipAnswer();
    return undefined;
  };
  renderWithProviders(
    <ScriptedTrpcNetwork answer={answer}>
      <ClaimCosmetic id={ID} />
    </ScriptedTrpcNetwork>,
    { user: { id: 1, username: 'ellie' } }
  );
}

const equippedText = () => page.getByText('This cosmetic is equipped');

// The page once showed "equipped" the moment Equip was clicked, before the server answered and
// even when it refused; a player then looked for a cosmetic that was never equipped.
describe('Equip says equipped only once the server has equipped it', () => {
  test('not while the equip is unanswered', async () => {
    let asked = false;
    renderClaim('NamePlate', () => {
      asked = true;
      return undefined;
    });
    await userEvent.click(page.getByRole('button', { name: 'Equip' }));
    await expect.poll(() => asked).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(equippedText().query()).toBeNull();
  });

  test('not after the server refuses it', async () => {
    let asked = false;
    renderClaim('NamePlate', () => {
      asked = true;
      return scriptedError('BAD_REQUEST', 'refused');
    });
    await userEvent.click(page.getByRole('button', { name: 'Equip' }));
    await expect.poll(() => asked).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(equippedText().query()).toBeNull();
    expect(page.getByRole('button', { name: 'Equip' }).query()).not.toBeNull();
  });

  test('once the server has equipped it', async () => {
    renderClaim('NamePlate', () => ({ count: 1 }));
    await userEvent.click(page.getByRole('button', { name: 'Equip' }));
    await expect.element(equippedText()).toBeInTheDocument();
  });
});

// A content decoration a player equipped through the old flow still has no visible target.
describe.each([
  ['claimed', claimed],
  ['already equipped', { ...claimed, equipped: true }],
])('a %s content decoration', (_, status) => {
  test('offers no Equip and points to the image menu', async () => {
    renderClaim('ContentDecoration', () => ({ count: 1 }), status);
    const equip = page.getByRole('button', { name: 'Equip' });
    const directions = page.getByText(/choose Add Content Decoration/);
    // Wait for whichever state renders, so the checks below cannot run before any.
    await expect
      .poll(() => !!(equip.query() ?? equippedText().query() ?? directions.query()))
      .toBe(true);
    expect(equip.query()).toBeNull();
    expect(equippedText().query()).toBeNull();
    await expect
      .element(page.getByRole('link', { name: 'Go to my images' }))
      .toHaveAttribute('href', '/user/ellie/images');
  });
});
