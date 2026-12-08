import { beforeEach, describe, expect, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { DialogProvider } from '~/components/Dialog/DialogProvider';
import { SubNavSettingsButton } from '~/components/HomeContentToggle/SubNavSettingsButton';
import type { ModelsLandingSection } from '~/shared/constants/models-landing.constants';
// `test/` lives outside `src`, so the `~` alias doesn't reach it — relative import.
import { renderWithProviders } from '../../../../test/component-setup';
import { ScriptedTrpcNetwork } from '../../../../test/scriptedTrpcNetwork';

/**
 * The /models gear: "Customize this page" opens the section modal, and Save writes the hidden
 * sections. Real gear, dialog store, modal and `~/utils/trpc` hooks; only the network is scripted.
 */

const io = {
  hidden: undefined as ModelsLandingSection[] | undefined,
  writes: [] as unknown[],
};

const answer = (path: string, input: unknown): unknown => {
  switch (path) {
    case 'user.getSettings':
      return io.hidden ? { modelsLanding: { hidden: io.hidden } } : {};
    case 'user.setSettings':
      io.writes.push(input);
      return {};
    default:
      return undefined;
  }
};

beforeEach(() => {
  io.hidden = undefined;
  io.writes = [];
});

async function openModal() {
  renderWithProviders(
    <ScriptedTrpcNetwork answer={answer} staleTime={Infinity}>
      <SubNavSettingsButton pageOption="models" />
      <DialogProvider />
    </ScriptedTrpcNetwork>,
    { user: { id: 1, username: 'me' } }
  );
  await userEvent.click(page.getByRole('button', { name: 'Customize page and navigation' }));
  await userEvent.click(page.getByRole('menuitem', { name: 'Customize this page' }));
  await expect.element(page.getByRole('dialog', { name: 'Customize this page' })).toBeVisible();
}

const save = () => userEvent.click(page.getByRole('button', { name: 'Save' }));

describe('models landing gear', () => {
  test('hides one section', async () => {
    await openModal();
    await userEvent.click(page.getByRole('switch', { name: 'Hot' }));
    await save();
    await expect.poll(() => io.writes).toEqual([{ modelsLanding: { hidden: ['hot'] } }]);
    await expect.element(page.getByRole('dialog')).not.toBeInTheDocument();
  });

  test('the all switch hides every section, in page order', async () => {
    await openModal();
    await userEvent.click(page.getByRole('switch', { name: 'All sections' }));
    await expect.element(page.getByRole('switch', { name: 'Featured' })).not.toBeChecked();
    await save();
    await expect
      .poll(() => io.writes)
      .toEqual([{ modelsLanding: { hidden: ['featured', 'hot', 'forYou', 'recent'] } }]);
  });

  test('starts from the saved choice and can show everything again', async () => {
    io.hidden = ['recent', 'forYou'];
    await openModal();
    await expect.element(page.getByRole('switch', { name: 'Recently viewed' })).not.toBeChecked();
    await expect.element(page.getByRole('switch', { name: 'Hot' })).toBeChecked();
    await expect.element(page.getByRole('switch', { name: 'All sections' })).not.toBeChecked();
    await userEvent.click(page.getByRole('switch', { name: 'All sections' }));
    await save();
    await expect.poll(() => io.writes).toEqual([{ modelsLanding: { hidden: [] } }]);
  });
});
