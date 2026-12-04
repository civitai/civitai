import { describe, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import type * as TrpcModule from '~/utils/trpc';
import {
  LOADABLE_IMAGE_DATA_URI,
  PHONE_VIEWPORT,
  nextLayout,
  renderAtViewport,
} from '../../../test/geometry-setup';
import { makeTrpcProxy } from '../../../test/trpcProxyStub';

const coverImage = {
  entityType: 'Model',
  entityId: 1,
  id: 10,
  url: LOADABLE_IMAGE_DATA_URI,
  width: 512,
  height: 640,
  name: null,
  type: 'image',
  eventDecoration: {
    id: 99,
    data: { type: 'hat', event: 'birthday2026', url: LOADABLE_IMAGE_DATA_URI },
  },
};

vi.mock('~/hooks/useCurrentUser', () => ({ useCurrentUser: () => ({ id: 1 }) }));
vi.mock('~/utils/trpc', async (importOriginal) => ({
  ...(await importOriginal<typeof TrpcModule>()),
  trpc: makeTrpcProxy({
    'image.getEntitiesCoverImage': {
      useQuery: () => ({ data: [coverImage], isLoading: false, isRefetching: false }),
    },
  }),
}));

import { ShowcaseItemsInput } from '~/components/Profile/ShowcaseItemsInput';

describe('ShowcaseItemsInput on a phone', () => {
  test('a hatted item has no hat, and its delete button is the topmost thing at its centre', async () => {
    const onChange = vi.fn();
    const { observed } = await renderAtViewport(
      <ShowcaseItemsInput value={[{ entityType: 'Model', entityId: 1 }]} onChange={onChange} />,
      PHONE_VIEWPORT
    );
    expect(observed.width).toBe(390);
    await nextLayout();

    const button = document.querySelector(
      'button.selectedItemRemove, button[class*="selectedItemRemove"]'
    );
    expect(button, 'the remove button rendered').not.toBeNull();
    expect(document.querySelector('[data-event-decoration="hat"]')).toBeNull();

    const rect = button!.getBoundingClientRect();
    const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
    expect(button!.contains(hit)).toBe(true);

    await page.elementLocator(button!).click();
    expect(document.querySelector('button[class*="selectedItemRemove"]')).toBeNull();
  });

  test('a touch on the tile scrolls the page; only the grip starts a drag', async () => {
    await renderAtViewport(
      <ShowcaseItemsInput value={[{ entityType: 'Model', entityId: 1 }]} onChange={vi.fn()} />,
      PHONE_VIEWPORT
    );
    await nextLayout();

    const grip = page.getByLabelText('Reorder item').element() as HTMLElement;
    const tile = grip.parentElement!;
    expect(getComputedStyle(grip).touchAction).toBe('none');
    expect(getComputedStyle(tile).touchAction).toBe('auto');
    expect(tile.getAttribute('aria-roledescription')).toBeNull();

    const rect = grip.getBoundingClientRect();
    const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
    expect(grip.contains(hit), 'the grip is not covered by the card').toBe(true);
  });

  test('dragging a grip reorders; the same drag from the tile body does not', async () => {
    const onChange = vi.fn();
    const items = [
      { entityType: 'Model' as const, entityId: 1 },
      { entityType: 'Model' as const, entityId: 2 },
    ];
    await renderAtViewport(
      <ShowcaseItemsInput value={items} onChange={onChange} />,
      PHONE_VIEWPORT
    );
    await nextLayout();
    onChange.mockClear();

    const [firstGrip, secondGrip] = document.querySelectorAll('[aria-label="Reorder item"]');
    const target = secondGrip.parentElement!.getBoundingClientRect();
    const endX = target.left + target.width / 2;
    const endY = target.top + target.height / 2;

    const tileBody = firstGrip.parentElement!.getBoundingClientRect();
    await dragWithPointer(
      firstGrip.parentElement!,
      tileBody.left + 4,
      tileBody.bottom - 4,
      endX,
      endY
    );
    expect(onChange).not.toHaveBeenCalled();

    const grip = firstGrip.getBoundingClientRect();
    await dragWithPointer(firstGrip, grip.left + 4, grip.top + 4, endX, endY);
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith([items[1], items[0]]);
  });
});

async function dragWithPointer(target: Element, x: number, y: number, endX: number, endY: number) {
  const init = { bubbles: true, isPrimary: true, pointerId: 1, button: 0, buttons: 1 };
  target.dispatchEvent(new PointerEvent('pointerdown', { ...init, clientX: x, clientY: y }));
  await nextLayout();
  document.dispatchEvent(new PointerEvent('pointermove', { ...init, clientX: x + 10, clientY: y }));
  await nextLayout();
  document.dispatchEvent(
    new PointerEvent('pointermove', { ...init, clientX: endX, clientY: endY })
  );
  await nextLayout();
  document.dispatchEvent(new PointerEvent('pointerup', { ...init, clientX: endX, clientY: endY }));
  await nextLayout();
}
