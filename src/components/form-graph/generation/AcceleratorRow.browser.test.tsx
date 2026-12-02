import { beforeEach, describe, expect, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
// `test/` lives outside `src`, so the `~` alias doesn't reach it — relative import.
import { renderWithProviders } from '../../../../test/component-setup';
import type { ResourcesAcceleratorMeta } from '~/shared/form-graph/generation/accelerator';
import type { ResourceData } from '~/shared/form-graph/generation/defs';

import { useDialogStore } from '~/components/Dialog/dialogStore';
import { AcceleratorRow } from '~/components/form-graph/generation/AcceleratorRow';
import { ResourceDataProvider } from '~/components/generation_v2/inputs/ResourceDataProvider';

type Kind = ResourcesAcceleratorMeta['accelerators'][number]['kind'];
const lora = { id: 9000003, baseModel: 'MOSS Image', model: { id: 1, type: 'LORA' } };

const meta = (over: Partial<ResourcesAcceleratorMeta> = {}, kinds: Kind[] = ['turbo']) =>
  ({
    accelerators: kinds.map((kind) => ({ kind })),
    full: false,
    active: undefined,
    activeKind: undefined,
    withoutAccelerator: [],
    options: { canGenerate: true, resources: [], excludeIds: [] },
    ...over,
  } as unknown as ResourcesAcceleratorMeta);

type PickerProps = { title: string; options: object; onSelect: (r: unknown) => void };
/** The props of the resource picker the row opened, if it opened one. */
const opened = () => useDialogStore.getState().dialogs.map((d) => d.props as PickerProps);
const openedWith = () => opened()[0];

beforeEach(() => useDialogStore.setState({ dialogs: [], closing: [] }));

describe('AcceleratorRow', () => {
  test('switching it on opens the picker pinned to the kind, and a pick turns it on', async () => {
    const onChange = vi.fn();
    renderWithProviders(<AcceleratorRow accelerator={meta()} onChange={onChange} />);
    await userEvent.click(page.getByRole('checkbox', { name: 'Turbo' }));
    expect(onChange).not.toHaveBeenCalled();
    expect(openedWith()).toMatchObject({
      title: 'Choose a Turbo LoRA',
      options: { acceleratorOnly: 'turbo' },
    });
    openedWith().onSelect(lora);
    expect(onChange).toHaveBeenCalledWith(expect.objectContaining({ id: lora.id }));
  });

  test('switching it off removes the LoRA', async () => {
    const onChange = vi.fn();
    const active = lora as unknown as ResourceData;
    renderWithProviders(
      <ResourceDataProvider>
        <AcceleratorRow accelerator={meta({ active, activeKind: 'turbo' })} onChange={onChange} />
      </ResourceDataProvider>
    );
    await expect.element(page.getByRole('checkbox', { name: 'Turbo' })).toBeChecked();
    await userEvent.click(page.getByRole('checkbox', { name: 'Turbo' }));
    expect(onChange).toHaveBeenCalledWith(undefined);
    expect(opened()).toEqual([]);
  });

  test('cannot be switched on with every resource slot taken', async () => {
    renderWithProviders(<AcceleratorRow accelerator={meta({ full: true })} onChange={vi.fn()} />);
    await expect.element(page.getByRole('checkbox', { name: 'Turbo' })).toBeDisabled();
  });

  test('with several kinds, the picker opens pinned to the kind chosen', async () => {
    renderWithProviders(
      <AcceleratorRow accelerator={meta({}, ['turbo', 'lightning'])} onChange={vi.fn()} />
    );
    await userEvent.click(page.getByText('Lightning', { exact: true }));
    await userEvent.click(page.getByRole('checkbox', { name: 'Accelerator' }));
    expect(openedWith()).toMatchObject({
      title: 'Choose a Lightning LoRA',
      options: { acceleratorOnly: 'lightning' },
    });
  });
});
