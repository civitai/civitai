import { useState } from 'react';
import { describe, expect, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
// `test/` lives outside `src`, so the `~` alias doesn't reach it — relative import.
import { renderWithProviders } from '../../../test/component-setup';
import { ScriptedTrpcNetwork } from '../../../test/scriptedTrpcNetwork';
import type { PickedTag } from './TagMultiPicker';
import { TagMultiPicker } from './TagMultiPicker';

const tags = [
  { id: 1, name: 'cat ears' },
  { id: 2, name: 'cats' },
];
const answer = (path: string, input: unknown) => {
  if (path !== 'tag.getAll') return undefined;
  const { query = '' } = input as { query?: string };
  return { items: tags.filter((tag) => tag.name.startsWith(query)), nextCursor: undefined };
};

let picked: PickedTag[] = [];
function Picker({ single, initial = [] }: { single?: boolean; initial?: PickedTag[] }) {
  const [value, setValue] = useState<PickedTag[]>(initial);
  return (
    <TagMultiPicker
      aria-label="Tags"
      placeholder="Search tags"
      value={value}
      onChange={(next) => {
        picked = next;
        setValue(next);
      }}
      single={single}
    />
  );
}

async function pickBoth(single?: boolean) {
  picked = [];
  renderWithProviders(
    <ScriptedTrpcNetwork answer={answer}>
      <Picker single={single} />
    </ScriptedTrpcNetwork>
  );
  const input = page.getByRole('textbox', { name: 'Tags' });
  await userEvent.fill(input, 'cat');
  await userEvent.click(page.getByRole('option', { name: 'cat ears', exact: true }));
  await userEvent.fill(input, 'cat');
  await userEvent.click(page.getByRole('option', { name: 'cats', exact: true }));
}

describe('the tag picker', () => {
  test('keeps every tag picked by default', async () => {
    await pickBoth();
    await expect.poll(() => picked.map((tag) => tag.name)).toEqual(['cat ears', 'cats']);
  });

  test('in single mode, a second tag replaces the first', async () => {
    await pickBoth(true);
    await expect.poll(() => picked.map((tag) => tag.name)).toEqual(['cats']);
  });

  test('a picked tag under a stand-in id is listed once when the search finds it', async () => {
    renderWithProviders(
      <ScriptedTrpcNetwork answer={answer}>
        <Picker single initial={[{ id: -1, name: 'cats' }]} />
      </ScriptedTrpcNetwork>
    );
    await userEvent.fill(page.getByRole('textbox', { name: 'Tags' }), 'cat');
    await expect.element(page.getByRole('option', { name: 'cat ears', exact: true })).toBeVisible();
    expect(page.getByRole('option', { name: 'cats', exact: true }).elements()).toHaveLength(1);
  });
});
