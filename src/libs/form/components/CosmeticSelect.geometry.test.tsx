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

describe('CosmeticSelect None tile and blocked items', () => {
  it('puts None first, selected when nothing is chosen, and picking it clears the value', async () => {
    const onChange = vi.fn();
    const data = items(null);
    await renderAtViewport(
      <CosmeticSelect label="Badge" data={data} value={data[0]} withNone onChange={onChange} />,
      { width: 400, height: 600 }
    );
    const first = document.querySelector<HTMLElement>('.mantine-SimpleGrid-root > *')!;
    expect(first.textContent).toBe('None');
    expect(first.getAttribute('aria-pressed')).toBe('false');
    await userEvent.click(first);
    expect(onChange).toHaveBeenCalledWith(null);
  });

  it('marks None selected with no value', async () => {
    await renderAtViewport(<CosmeticSelect label="Badge" data={items(null)} withNone />, {
      width: 400,
      height: 600,
    });
    const first = document.querySelector<HTMLElement>('.mantine-SimpleGrid-root > *')!;
    expect(first.getAttribute('aria-pressed')).toBe('true');
  });

  it('a blocked item changes nothing and shows the reason', async () => {
    const onChange = vi.fn();
    await renderAtViewport(
      <CosmeticSelect
        label="Badge"
        data={items(null)}
        onChange={onChange}
        getBlockedReason={(item) => (item.id === 2 ? 'That badge is hidden.' : undefined)}
      />,
      { width: 400, height: 600 }
    );
    const tiles = document.querySelectorAll<HTMLElement>('.mantine-SimpleGrid-root button');
    expect(tiles[1].getAttribute('aria-disabled')).toBe('true');
    // aria-disabled: Playwright won't click it without force; a mouse still can.
    await userEvent.click(tiles[1], { force: true });
    expect(onChange).not.toHaveBeenCalled();
    expect(document.querySelector('[role="status"]')?.textContent).toBe('That badge is hidden.');
    await userEvent.click(tiles[0]);
    expect(onChange).toHaveBeenCalledWith(expect.objectContaining({ id: 1 }));
    expect(document.querySelector('[role="status"]')).toBeNull();
  });

  it('a blocked item that is already chosen can still be cleared', async () => {
    const onChange = vi.fn();
    const data = items(null);
    await renderAtViewport(
      <CosmeticSelect
        label="Badge"
        data={data}
        value={data[1]}
        onChange={onChange}
        getBlockedReason={(item) => (item.id === 2 ? 'That badge is hidden.' : undefined)}
      />,
      { width: 400, height: 600 }
    );
    const tiles = document.querySelectorAll<HTMLElement>('.mantine-SimpleGrid-root button');
    expect(tiles[1].getAttribute('aria-disabled')).toBeNull();
    await userEvent.click(tiles[1]);
    expect(onChange).toHaveBeenCalledWith(null);
  });

  it('the message goes once the conflict is resolved elsewhere', async () => {
    const data = items(null);
    const blocked = (blockedId: number | null) => (
      <CosmeticSelect
        label="Badge"
        data={data}
        getBlockedReason={(item) => (item.id === blockedId ? 'That badge is hidden.' : undefined)}
      />
    );
    const view = await (await renderAtViewport(blocked(2), { width: 400, height: 600 })).result;
    const tiles = document.querySelectorAll<HTMLElement>('.mantine-SimpleGrid-root button');
    await userEvent.click(tiles[1], { force: true });
    expect(document.querySelector('[role="status"]')?.textContent).toBe('That badge is hidden.');
    await view.rerender(blocked(null));
    await expect.poll(() => document.querySelector('[role="status"]')).toBeNull();
  });
});
