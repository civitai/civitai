import { beforeEach, describe, expect, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
// `test/` lives outside `src`, so the `~` alias doesn't reach it — relative import.
import { renderWithProviders } from '../../../../test/component-setup';
import type { ResourcesAcceleratorMeta } from '~/shared/form-graph/generation/accelerator';
import type { ResourceData } from '~/shared/form-graph/generation/defs';

const mocks = vi.hoisted(() => ({ openResourceSelectModal: vi.fn() }));

vi.mock('~/components/Dialog/triggers/resource-select', () => ({
  openResourceSelectModal: mocks.openResourceSelectModal,
}));
vi.mock('~/components/generation_v2/inputs/ResourceSelectInput', () => ({
  ResourceSelectInput: () => <div data-testid="swap" />,
}));

const { AcceleratorRow } = await import('~/components/form-graph/generation/AcceleratorRow');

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

const openedWith = () => mocks.openResourceSelectModal.mock.calls[0][0];

beforeEach(() => mocks.openResourceSelectModal.mockReset());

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
      <AcceleratorRow accelerator={meta({ active, activeKind: 'turbo' })} onChange={onChange} />
    );
    await expect.element(page.getByTestId('swap')).toBeInTheDocument();
    await userEvent.click(page.getByRole('checkbox', { name: 'Turbo' }));
    expect(onChange).toHaveBeenCalledWith(undefined);
    expect(mocks.openResourceSelectModal).not.toHaveBeenCalled();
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
