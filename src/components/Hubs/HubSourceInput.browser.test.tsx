import { useState } from 'react';
import { describe, expect, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { HubSourceInput } from '~/components/Hubs/HubSourceInput';
import { renderWithProviders } from '../../../test/component-setup';
import { ScriptedTrpcNetwork } from '../../../test/scriptedTrpcNetwork';

const model = (targetId: number, alias: string) => ({
  type: 'Model' as const,
  targetId,
  alias,
  imageCount: 12,
});
const catalogue = [1, 2, 3, 4, 5, 6, 7].map((id) => model(id, `Model ${id}`));

function Picker(props: Partial<React.ComponentProps<typeof HubSourceInput>>) {
  const [added, setAdded] = useState<number[]>([]);
  return (
    <HubSourceInput
      isAdded={(source) => added.includes(source.targetId)}
      onAdd={(source) => setAdded([...added, source.targetId])}
      onRemove={(source) => setAdded(added.filter((id) => id !== source.targetId))}
      onAddMany={() => undefined}
      remaining={50}
      initialScope="my-models"
      {...props}
    />
  );
}

function answer(path: string, input: unknown) {
  if (path !== 'userHub.sourceScope') return undefined;
  const { scope, query } = input as { scope: string; query: string };
  if (scope !== 'my-models') return { items: [], total: 0, elsewhere: [] };
  const items = catalogue.filter((item) => item.alias.includes(query));
  return items.length
    ? { items, total: 7, elsewhere: [] }
    : { items, total: 0, elsewhere: [{ scope: 'tags', count: 3 }] };
}

const show = (props?: Partial<React.ComponentProps<typeof HubSourceInput>>) =>
  renderWithProviders(
    <ScriptedTrpcNetwork answer={answer}>
      <Picker {...props} />
    </ScriptedTrpcNetwork>
  );

describe('the hub source picker', () => {
  test('at rest it previews five, counts the rest and offers them all', async () => {
    show();
    await expect.element(page.getByText('Showing 5 of 7 models you published')).toBeVisible();
    await expect.element(page.getByRole('button', { name: 'Add 7' })).toBeVisible();
    await expect.element(page.getByText('2 more — search to find them')).toBeVisible();
    await expect.element(page.getByText('Model 5')).toBeVisible();
    expect(page.getByText('Model 6').elements()).toHaveLength(0);
  });

  test('adds and removes a row', async () => {
    show();
    const row = page.getByRole('button', { name: /Model 2/ });
    await row.click();
    await expect.element(row).toHaveAttribute('aria-pressed', 'true');
    await row.click();
    await expect.element(row).toHaveAttribute('aria-pressed', 'false');
  });

  test('a search counts its matches, and says where they were when there are none here', async () => {
    show();
    const box = page.getByPlaceholder('Search models you published — or paste a link');
    await userEvent.fill(box, 'Model 6');
    await expect.element(page.getByText('1 match')).toBeVisible();
    await expect.element(page.getByText('Model 6')).toBeVisible();

    await userEvent.fill(box, 'mecha');
    await expect.element(page.getByText('No match in My models.')).toBeVisible();
    await page.getByRole('button', { name: '3 in Tags →' }).click();
    await expect.element(page.getByPlaceholder('Search tags — or paste a link')).toBeVisible();
  });

  test('a pinned tab has no tabs, no bulk add for tags, and asks for a search first', async () => {
    show({ only: 'tags' });
    await expect
      .element(page.getByText('Search for a tag — mecha, portraits, landscapes.'))
      .toBeVisible();
    expect(page.getByRole('button', { name: 'My models' }).elements()).toHaveLength(0);
  });

  test('the keep-out box shows no list until something is typed', async () => {
    show({ exclude: true });
    const box = page.getByPlaceholder(/to keep out/);
    await expect.element(box).toBeVisible();
    expect(page.getByText(/Showing|No match/).elements()).toHaveLength(0);
    await userEvent.fill(box, 'mecha');
    await expect.element(page.getByText('No match.')).toBeVisible();
  });
});
