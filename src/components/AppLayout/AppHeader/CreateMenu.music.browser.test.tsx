import Router from 'next/router';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { page } from 'vitest/browser';
// `test/` lives outside `src`, so the `~` alias doesn't reach it — relative import.
import { renderWithProviders } from '../../../../test/component-setup';
import { ScriptedTrpcNetwork } from '../../../../test/scriptedTrpcNetwork';
import { CreateMenu } from '~/components/AppLayout/AppHeader/CreateMenu';
import { useGenerationGraphStore } from '~/store/generation-graph.store';
import { useGenerationPanelStore } from '~/store/generation-panel.store';

const renderMenu = () =>
  renderWithProviders(
    <ScriptedTrpcNetwork answer={() => undefined}>
      <CreateMenu />
    </ScriptedTrpcNetwork>
  );
const clickCreate = () => page.getByRole('button', { name: 'Create', exact: true }).click();
const pending = () => useGenerationGraphStore.getState().data;

beforeEach(() => {
  useGenerationPanelStore.setState({ opened: false });
  useGenerationGraphStore.getState().clearData();
});

afterEach(() => {
  Router.pathname = '/';
});

describe('the header Create button', () => {
  test('on /music opens the generator on the music workflow', async () => {
    Router.pathname = '/music';
    await renderMenu();
    await clickCreate();

    expect(useGenerationPanelStore.getState().opened).toBe(true);
    expect(pending()).toMatchObject({ params: { workflow: 'txt2music' }, runType: 'patch' });
  });

  test('elsewhere opens the generator as it was left', async () => {
    Router.pathname = '/images';
    await renderMenu();
    await clickCreate();

    expect(useGenerationPanelStore.getState().opened).toBe(true);
    expect(pending()).toBeFalsy();
  });
});
