import { useState } from 'react';
import { afterEach, describe, expect, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { installTrpcWire, renderWithTrpcWire } from '../../../../test/trpcWireHarness';
import { PostEditProvider, usePostEditParams } from '~/components/Post/EditV2/PostEditProvider';

/**
 * The editor's params come from the URL, and they change without a remount: the generator puts
 * `src` in the query of a create page that is already open, and the dropzone reads it from here.
 */

let wire: ReturnType<typeof installTrpcWire> | undefined;
let mounted: { unmount: () => void } | undefined;
afterEach(() => {
  mounted?.unmount();
  wire?.restore();
  mounted = wire = undefined;
});

async function mount(ui: React.ReactElement) {
  wire = installTrpcWire({});
  mounted = await renderWithTrpcWire(ui, { viewer: { id: 1, username: 'poster' }, flags: {} });
}

function Src() {
  const { src, continues } = usePostEditParams();
  return <p>{`src=${src ?? 'none'} continues=${continues ?? 'none'}`}</p>;
}

describe('PostEditProvider params', () => {
  test('a query change on the open page reaches usePostEditParams', async () => {
    function CreatePage() {
      const [src, setSrc] = useState<string>();
      return (
        <PostEditProvider params={{ continues: 29, src }}>
          <button onClick={() => setSrc('generator')}>hand over</button>
          <Src />
        </PostEditProvider>
      );
    }
    await mount(<CreatePage />);
    await expect.element(page.getByText('src=none continues=29')).toBeVisible();

    await userEvent.click(page.getByRole('button', { name: 'hand over' }));
    await expect.element(page.getByText('src=generator continues=29')).toBeVisible();
  });

  test('a JSX confirm title does not put React state into the params key', async () => {
    // In dev an element carries the fiber that made it; stringifying it walks that component's
    // state, and a BigInt there throws in render and takes the model wizard's post step down.
    function WizardStep() {
      const [count] = useState(BigInt(1));
      return (
        <PostEditProvider params={{ continues: 29 }} confirmTitle={<b>{`Publish ${count}`}</b>}>
          <Src />
        </PostEditProvider>
      );
    }
    await mount(<WizardStep />);
    await expect.element(page.getByText('src=none continues=29')).toBeVisible();
  });
});
