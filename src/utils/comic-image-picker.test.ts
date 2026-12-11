import { afterEach, describe, expect, it } from 'vitest';
import { useDialogStore } from '~/components/Dialog/dialogStore';
import { openGeneratorImagePicker } from '~/utils/comic-image-picker';

const openedPickerProps = () => {
  const { dialogs } = useDialogStore.getState();
  return dialogs[dialogs.length - 1]?.props as Record<string, unknown> | undefined;
};

const open = (maxSelections?: number) =>
  openGeneratorImagePicker({
    title: 'Pick Cover from Generator',
    fileNameBase: 'cover',
    uploadFn: async () => ({ id: 'key' }),
    onSuccess: () => undefined,
    maxSelections,
  });

describe('openGeneratorImagePicker', () => {
  afterEach(() => useDialogStore.getState().closeAll());

  it('opens the generator picker in single mode when it takes one image', () => {
    open();
    expect(openedPickerProps()).toMatchObject({
      title: 'Pick Cover from Generator',
      selectSource: 'generation',
      videoAllowed: false,
      single: true,
    });
  });

  it('opens it in multi-select when it takes several images', () => {
    open(20);
    expect(openedPickerProps()).toMatchObject({ selectSource: 'generation', single: false });
  });
});
