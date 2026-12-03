import { afterEach, describe, expect, it } from 'vitest';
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
