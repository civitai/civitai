import { afterEach, describe, expect, test } from 'vitest';
import { cleanup } from 'vitest-browser-react';
import { page, userEvent } from 'vitest/browser';
import { renderWithProviders } from '../../../test/component-setup';
import { ScriptedTrpcNetwork } from '../../../test/scriptedTrpcNetwork';
import { VotableTagAdd } from '~/components/VotableTags/VotableTagAdd';

import '~/styles/globals.css';

// Longer than the component's 300 ms search debounce, so a gated query has had its chance to fire.
const PAST_DEBOUNCE_MS = 600;
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function mount(autosuggest?: boolean) {
  const calls: unknown[] = [];
  const answer = (path: string, input: unknown) => {
    if (path !== 'tag.getAll') return undefined;
    calls.push(input);
    return { items: [], nextCursor: undefined };
  };
  renderWithProviders(
    <ScriptedTrpcNetwork answer={answer} staleTime={Infinity}>
      <VotableTagAdd addTag={() => undefined} autosuggest={autosuggest} />
    </ScriptedTrpcNetwork>
  );
  return calls;
}

afterEach(async () => {
  await cleanup();
});

describe('VotableTagAdd tag search', () => {
  test('without autosuggest it never asks for tags, on mount or while typing', async () => {
    const calls = mount();
    await expect.element(page.getByText('Tag')).toBeVisible();
    await wait(PAST_DEBOUNCE_MS);
    expect(calls).toEqual([]);

    await userEvent.click(page.getByText('Tag'));
    await userEvent.type(page.getByPlaceholder('Type your tag'), 'cat');
    await wait(PAST_DEBOUNCE_MS);
    expect(calls).toEqual([]);
  });

  test('with autosuggest it asks once, for the typed text, and not on mount', async () => {
    const calls = mount(true);
    await expect.element(page.getByText('Tag')).toBeVisible();
    await wait(PAST_DEBOUNCE_MS);
    expect(calls).toEqual([]);

    await userEvent.click(page.getByText('Tag'));
    await userEvent.type(page.getByPlaceholder('Type to search...'), 'Cat ');
    await expect.poll(() => calls.length).toBe(1);
    expect(calls).toEqual([
      {
        limit: 10,
        entityType: ['Image'],
        types: ['UserGenerated', 'Label'],
        query: 'cat',
        include: ['nsfwLevel'],
      },
    ]);
  });
});
