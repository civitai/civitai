import { beforeEach, describe, expect, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
// `test/` lives outside `src`, so the `~` alias doesn't reach it — relative import.
import { renderWithProviders } from '../../../../test/component-setup';
import type { ResourcesSamplingModeMeta } from '~/shared/form-graph/generation/sampling-mode';
import type { ResourceData } from '~/shared/form-graph/generation/defs';

import { useDialogStore } from '~/components/Dialog/dialogStore';
import { SamplingModeRow } from '~/components/form-graph/generation/SamplingModeRow';
import { ResourceDataProvider } from '~/components/generation_v2/inputs/ResourceDataProvider';
import { useResourceDataStore } from '~/store/resource-data.store';

const render = (ui: React.ReactElement) =>
  renderWithProviders(<ResourceDataProvider>{ui}</ResourceDataProvider>);

type Mode = ResourcesSamplingModeMeta['modes'][number]['mode'];
const lora = { id: 9000003, baseModel: 'MOSS Image', model: { id: 1, type: 'LORA' } };

const meta = (over: Partial<ResourcesSamplingModeMeta> = {}, modes: Mode[] = ['turbo']) =>
  ({
    modes: modes.map((mode) => ({ mode })),
    full: false,
    active: undefined,
    activeMode: undefined,
    withoutSamplingMode: [],
    options: { canGenerate: true, resources: [], excludeIds: [] },
    ...over,
  } as unknown as ResourcesSamplingModeMeta);

type PickerProps = { title: string; options: object; onSelect: (r: unknown) => void };
/** The props of the resource picker the row opened, if it opened one. */
const opened = () => useDialogStore.getState().dialogs.map((d) => d.props as PickerProps);
const openedWith = () => opened()[0];

const seedResourceStore = (
  found: { id: number; canGenerate: boolean }[],
  notFound: number[] = []
) =>
  useResourceDataStore.setState({
    resources: new Map(
      found.map((r) => [
        r.id,
        { ...lora, id: r.id, canGenerate: r.canGenerate, strength: 1 } as never,
      ])
    ),
    notFound: new Set(notFound),
  });

beforeEach(() => {
  useDialogStore.setState({ dialogs: [], closing: [] });
  seedResourceStore([]);
});

describe('SamplingModeRow', () => {
  test('switching it on opens the picker pinned to the mode, and a pick turns it on', async () => {
    const onChange = vi.fn();
    render(<SamplingModeRow samplingMode={meta()} onChange={onChange} />);
    await userEvent.click(page.getByRole('checkbox', { name: 'Turbo' }));
    expect(onChange).not.toHaveBeenCalled();
    expect(openedWith()).toMatchObject({
      title: 'Choose a Turbo LoRA',
      options: { samplingModeOnly: 'turbo' },
    });
    openedWith().onSelect(lora);
    expect(onChange).toHaveBeenCalledWith(expect.objectContaining({ id: lora.id }));
  });

  test('switching Turbo on adds the pick, without the picker', async () => {
    seedResourceStore([{ id: 9000011, canGenerate: true }]);
    const onChange = vi.fn();
    const turboPick = { id: 9000011, model: { type: 'LORA' } } as ResourceData;
    render(<SamplingModeRow samplingMode={meta({ turboPick })} onChange={onChange} />);
    await userEvent.click(page.getByRole('checkbox', { name: 'Turbo' }));
    expect(onChange).toHaveBeenCalledWith(expect.objectContaining({ id: 9000011 }));
    expect(opened()).toEqual([]);
  });

  test("adds the base model's default when the pick can't be generated with", async () => {
    seedResourceStore([
      { id: 9000011, canGenerate: false },
      { id: 9000013, canGenerate: true },
    ]);
    const onChange = vi.fn();
    const turboPick = { id: 9000011, model: { type: 'LORA' } } as ResourceData;
    const turboDefault = { id: 9000013, model: { type: 'LORA' } } as ResourceData;
    render(
      <SamplingModeRow samplingMode={meta({ turboPick, turboDefault })} onChange={onChange} />
    );
    const turbo = page.getByRole('checkbox', { name: 'Turbo' });
    await expect.element(turbo).toBeEnabled();
    await userEvent.click(turbo);
    expect(onChange).toHaveBeenCalledWith(expect.objectContaining({ id: 9000013 }));
    expect(opened()).toEqual([]);
  });

  test('opens the picker when no turbo LoRA can be added', async () => {
    seedResourceStore([], [9000011]);
    const onChange = vi.fn();
    const turboPick = { id: 9000011, model: { type: 'LORA' } } as ResourceData;
    render(<SamplingModeRow samplingMode={meta({ turboPick })} onChange={onChange} />);
    await userEvent.click(page.getByRole('checkbox', { name: 'Turbo' }));
    expect(onChange).not.toHaveBeenCalled();
    expect(openedWith()).toMatchObject({ options: { samplingModeOnly: 'turbo' } });
  });

  test('switching it off removes the LoRA', async () => {
    const onChange = vi.fn();
    const active = lora as unknown as ResourceData;
    render(
      <SamplingModeRow samplingMode={meta({ active, activeMode: 'turbo' })} onChange={onChange} />
    );
    await expect.element(page.getByRole('checkbox', { name: 'Turbo' })).toBeChecked();
    await userEvent.click(page.getByRole('checkbox', { name: 'Turbo' }));
    expect(onChange).toHaveBeenCalledWith(undefined);
    expect(opened()).toEqual([]);
  });

  test('cannot be switched on with every resource slot taken', async () => {
    render(<SamplingModeRow samplingMode={meta({ full: true })} onChange={vi.fn()} />);
    await expect.element(page.getByRole('checkbox', { name: 'Turbo' })).toBeDisabled();
  });

  test('with several modes, the picker opens pinned to the mode chosen', async () => {
    render(<SamplingModeRow samplingMode={meta({}, ['turbo', 'lightning'])} onChange={vi.fn()} />);
    await userEvent.click(page.getByText('Lightning', { exact: true }));
    await userEvent.click(page.getByRole('checkbox', { name: 'Sampling mode' }));
    expect(openedWith()).toMatchObject({
      title: 'Choose a Lightning LoRA',
      options: { samplingModeOnly: 'lightning' },
    });
  });
});
