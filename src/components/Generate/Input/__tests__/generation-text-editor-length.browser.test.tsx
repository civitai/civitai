import { useState } from 'react';
import { describe, expect, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
// `test/` lives outside `src`, so the `~` alias doesn't reach it — relative import.
import { renderWithProviders } from '../../../../../test/component-setup';
import { GenerationTextEditor } from '~/components/Generate/Input/GenerationTextEditor';
import { textDef } from '~/shared/form-graph/generation/defs';

/**
 * The form store runs a field's `coerce` on every write (typing, paste, remix, enhance), and
 * `textDef`'s coerce cuts text past the cap. The cut value is valid, so no error ever shows: users
 * lost the end of long prompts without being told. The editor must warn at the cap.
 */
const MAX = 20;
const coerce = textDef('prompt', MAX).coerce;

function Harness({ initial = '' }: { initial?: string }) {
  // A remix writes through the same coerce, without passing through the editor.
  const [value, setValue] = useState(() => coerce(initial));
  return (
    <GenerationTextEditor
      value={value}
      onChange={(next) => setValue(coerce(next))}
      label="Prompt"
      maxLength={MAX}
    />
  );
}

async function typeInto(text: string) {
  // The editor mounts after first render (immediatelyRender: false).
  await expect.element(page.getByText('Prompt')).toBeInTheDocument();
  await expect.poll(() => document.querySelector('.ProseMirror')).not.toBeNull();
  await userEvent.click(document.querySelector('.ProseMirror') as Element);
  await userEvent.keyboard(text);
}

describe('GenerationTextEditor length cap', () => {
  test('warns when typing goes past the cap', async () => {
    renderWithProviders(<Harness />);
    await typeInto('a'.repeat(MAX + 5));

    await expect.element(page.getByRole('alert')).toHaveTextContent('is cut off');
    await expect.element(page.getByText(`${MAX} / ${MAX}`)).toBeInTheDocument();
  });

  test('warns when a value written from outside the editor was cut', async () => {
    renderWithProviders(<Harness initial={'b'.repeat(MAX + 50)} />);

    await expect.element(page.getByRole('alert')).toHaveTextContent('is cut off');
  });

  test('shows the counter near the cap without a warning', async () => {
    renderWithProviders(<Harness />);
    await typeInto('a'.repeat(MAX - 2));

    await expect.element(page.getByText(`${MAX - 2} / ${MAX}`)).toBeInTheDocument();
    expect(page.getByRole('alert').query()).toBeNull();
  });
});
