import { useRouter } from 'next/router';
import { afterEach, describe, expect, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { ClaimCosmetic } from '~/components/Claim/ClaimCosmetic';
import { DialogProvider } from '~/components/Dialog/DialogProvider';
import { dialogStore } from '~/components/Dialog/dialogStore';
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

// A content decoration is placed on one piece of content from the picker, never equipped.
const copy = (equippedToId: number | null) => ({
  id: ID,
  name: 'Test Cosmetic',
  type: 'ContentDecoration',
  claimKey: 'claimed',
  data: {},
  equippedToType: equippedToId ? 'Image' : null,
  equippedToId,
});

function renderDecoration(status: typeof claimed, held: ReturnType<typeof copy>[]) {
  const answer = (path: string) => {
    if (path === 'cosmetic.getById') return cosmetic('ContentDecoration');
    if (path === 'user.cosmeticStatus') return status;
    if (path === 'user.getCosmetics') return { contentDecorations: held };
    if (path === 'event.getPlaceableContentPage') return { items: [], nextCursor: null };
    return undefined;
  };
  renderWithProviders(
    <ScriptedTrpcNetwork answer={answer}>
      <ClaimCosmetic id={ID} />
      <DialogProvider />
    </ScriptedTrpcNetwork>,
    { user: { id: 1, username: 'ellie' } }
  );
}

// The store is global and each test renders its own DialogProvider: empty it between tests.
afterEach(() => dialogStore.closeAll());

describe('a claimed content decoration', () => {
  test('offers the picker, not Equip, and opens it', async () => {
    renderDecoration(claimed, [copy(null)]);
    const choose = page.getByRole('button', { name: 'Choose where it goes' });
    await expect.element(choose).toBeEnabled();
    expect(page.getByRole('button', { name: 'Equip' }).query()).toBeNull();
    await userEvent.click(choose);
    await expect.element(page.getByText('Where should Test Cosmetic go?')).toBeInTheDocument();
  });

  test('equipped by the old flow with no target is still offered a place', async () => {
    renderDecoration({ ...claimed, equipped: true }, [copy(null)]);
    await expect.element(page.getByRole('button', { name: 'Choose where it goes' })).toBeEnabled();
    expect(page.getByRole('button', { name: 'Move it' }).query()).toBeNull();
  });

  test('on a piece of content, offers to move it', async () => {
    renderDecoration({ ...claimed, equipped: true }, [copy(55)]);
    await expect.element(page.getByRole('button', { name: 'Move it' })).toBeEnabled();
    expect(page.getByText('It is on your content. Move it any time.').query()).not.toBeNull();
  });
});

// A tester asked for a way back from the claim screen; with no in-app history it falls back home.
describe('the way back', () => {
  test('Back leaves the claim page', async () => {
    const router = useRouter();
    renderClaim('Badge', () => ({}));
    await page.getByRole('button', { name: 'Back' }).click();
    expect(router.push).toHaveBeenCalledWith('/', undefined, {});
  });
});
