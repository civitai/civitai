import { afterEach, describe, expect, it, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { cleanup } from 'vitest-browser-react';
import { renderAtViewport } from '../../../../test/geometry-setup';
import { CosmeticSelect } from '~/libs/form/components/CosmeticSelect';
import { CosmeticType } from '~/shared/utils/prisma/enums';

// The "In use" pill straddles its tile's top edge, so it can cover the description's descenders.
afterEach(() => cleanup());

const items = (inUseId: number | null) =>
  [1, 2, 3].map((id) => ({
    id,
    type: CosmeticType.SidebarBackground,
    name: `Background ${id}`,
    equippedToId: null,
    equippedToType: null,
    inUse: id === inUseId,
    obtainedAt: new Date(),
    claimKey: 'k',
    data: {},
  }));

async function renderPicker(inUseId: number | null) {
  // 360px wraps the description onto two lines, as on mobile.
  await renderAtViewport(
    <div style={{ width: 360 }}>
      <CosmeticSelect
        label="Sidebar background"
        description="Shown behind your profile picture, fading into the sidebar below. Select it again to remove it"
        data={items(inUseId)}
      />
    </div>,
    { width: 400, height: 600 }
  );
  const description = document.querySelector('.mantine-InputWrapper-description')!;
  const grid = description.nextElementSibling!;
  return { description: description.getBoundingClientRect(), grid };
}

describe('CosmeticSelect "In use" label', () => {
  it('sits below the description instead of covering its descenders', async () => {
    const { description } = await renderPicker(1);
    const pill = document.querySelector('.mantine-Indicator-indicator')!.getBoundingClientRect();
    expect(pill.top).toBeGreaterThanOrEqual(description.bottom);
  });

  it('adds no extra space when nothing is in use', async () => {
    const { grid } = await renderPicker(null);
    expect(document.querySelector('.mantine-Indicator-indicator')).toBeNull();
    expect(getComputedStyle(grid).paddingTop).toBe('0px');
  });
});

describe('CosmeticSelect onItemHover', () => {
  it('reports the item under the pointer or focus, and null when it leaves', async () => {
    const onItemHover = vi.fn();
    await renderAtViewport(
      <div style={{ width: 360 }}>
        <CosmeticSelect label="Sidebar background" data={items(null)} onItemHover={onItemHover} />
        <button type="button">outside</button>
      </div>,
      { width: 400, height: 600 }
    );
    const tile = document.querySelectorAll<HTMLElement>('.mantine-SimpleGrid-root button')[0];
    const outside = Array.from(document.querySelectorAll('button')).find(
      (b) => b.textContent === 'outside'
    )!;
    // The pointer keeps its position across tests and files; an earlier one can leave it over a tile.
    await userEvent.hover(outside);
    onItemHover.mockClear();
    await userEvent.hover(tile);
    await userEvent.hover(outside);
    tile.focus();
    outside.focus();
    expect(onItemHover.mock.calls.map(([item]) => item?.id ?? null)).toEqual([1, null, 1, null]);
  });
});
